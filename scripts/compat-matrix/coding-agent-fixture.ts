import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as ai from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { errorMessage, isRecord } from "../../src/shared/unknown.ts";
import { raceWithAbort } from "../process-cancellation.mjs";
import { SmokeProcesses } from "../real-pi-processes.mjs";
import {
  assertRecord,
  assertSame,
  assertString,
  type CellId,
  createShortTempDir,
  pollUntil,
  readPackageVersion,
  removeTempDir,
  removeRuntimeTempDir,
  runCommandSync,
} from "./common.ts";

export const HOST_CAPABILITIES_EVENT = "pi-subagents:host-capabilities";
export const EXPECTED_TOOLS = ["agent_runs", "delegate", "intercom"];

export interface SessionFixture {
  readonly root: string;
  readonly workDir: string;
  readonly agentDir: string;
  readonly icDir: string;
  readonly session: sdk.AgentSession;
  readonly processes: SmokeProcesses;
  readonly errors: unknown[];
  readonly events: sdk.AgentSessionEvent[];
  readonly close: () => Promise<void>;
}

function parseBuildInfoPayload(stdout: string): {
  readonly isFitch: boolean;
  readonly commit: string | null;
} {
  try {
    const parsed: unknown = JSON.parse(stdout);
    if (
      isRecord(parsed) &&
      isRecord(parsed["package"]) &&
      parsed["package"]["name"] === "@earendil-works/pi-coding-agent" &&
      "fork" in parsed
    ) {
      const commit =
        isRecord(parsed["fork"]) &&
        typeof parsed["fork"]["commit"] === "string" &&
        parsed["fork"]["commit"] !== ""
          ? parsed["fork"]["commit"]
          : null;
      return { isFitch: true, commit };
    }
  } catch {
    // Official Pi does not emit Fitch Pi's JSON --build-info payload.
  }
  return { isFitch: false, commit: null };
}

function resolveHostCli(hostRoot: string): string {
  const raw: unknown = JSON.parse(readFileSync(join(hostRoot, "package.json"), "utf8"));
  const manifest = assertRecord(raw, `${hostRoot}/package.json`);
  const bin = assertRecord(manifest["bin"], `${hostRoot}/package.json#bin`);
  const piBin = assertString(bin["pi"], `${hostRoot}/package.json#bin.pi`);
  return realpathSync(join(hostRoot, piBin));
}

export function verifyCodingAgentGraph(
  cell: CellId,
  expectedHostRoot: string,
  repoRoot: string,
): Record<string, string> {
  const resolvedEntry = realpathSync(
    fileURLToPath(import.meta.resolve("@earendil-works/pi-coding-agent")),
  );
  const expectedRealRoot = realpathSync(expectedHostRoot);
  const expectedEntry = realpathSync(join(expectedRealRoot, "dist/index.js"));
  assertSame(
    resolvedEntry,
    expectedEntry,
    `Cell ${cell} must resolve @earendil-works/pi-coding-agent to ${expectedEntry}, got ${resolvedEntry}`,
  );
  const version = readPackageVersion(expectedRealRoot);
  assertSame(version, "1.12.0", `Cell ${cell} expected Pi 1.12.0, got ${version}`);

  const cli = resolveHostCli(expectedRealRoot);
  const probeDir = createShortTempDir("ps-6cell-probe-");
  try {
    const probe = runCommandSync(process.execPath, [cli, "--build-info"], {
      cwd: probeDir,
      env: {
        ...process.env,
        PI_CODING_AGENT_DIR: join(probeDir, "agent"),
        PI_INTERCOM_RUNTIME_DIR: join(probeDir, "ic"),
        PI_OFFLINE: "1",
      },
      timeoutMs: 30_000,
    });
    const info =
      probe.status === 0 ? parseBuildInfoPayload(probe.stdout) : { isFitch: false, commit: null };
    if (cell === 1) {
      const expectedOfficialRoot = realpathSync(
        join(repoRoot, "node_modules/@earendil-works/pi-coding-agent"),
      );
      assertSame(
        expectedRealRoot,
        expectedOfficialRoot,
        "Cell 1 must use npm official pi-coding-agent",
      );
      assert.equal(info.isFitch, false, "Cell 1 host CLI must NOT be a Fitch Pi build");
    } else {
      assert.equal(info.isFitch, true, "Cell 2 host CLI must be a Fitch Pi build (--build-info)");
    }
    return {
      "@earendil-works/pi-coding-agent": `${version}@${expectedRealRoot}`,
      cli,
      fitchBuild: String(info.isFitch),
      ...(info.commit !== null ? { fitchCommit: info.commit } : {}),
    };
  } finally {
    removeTempDir(probeDir);
  }
}

export function buildProviderExtensionSource(
  piAiUrl: string,
  typeboxUrl: string,
  controlDir: string,
): string {
  return `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider, fauxAssistantMessage, fauxToolCall, getCurrentTools } from ${JSON.stringify(piAiUrl)};
import { Type } from ${JSON.stringify(typeboxUrl)};

function extractText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part && typeof part.text === "string" ? part.text : "")).join("\\n");
}

function allMessagesText(messages) {
  return messages.map((m) => extractText(m.content)).join("\\n---\\n");
}

export default function(pi) {
  const isChild = Boolean(process.env.PI_INTERCOM_PARENT_SESSION_ID);
  const faux = fauxProvider({ provider: "compat-probe", models: [{ id: "probe-1" }], tokensPerSecond: 1000000 });
  const control = ${JSON.stringify(controlDir)};

  if (isChild) {
    pi.registerTool({
      name: "compat_gate",
      label: "Compat Gate",
      description: "Deterministic wait gate for compatibility verification",
      parameters: Type.Object({ marker: Type.String(), release: Type.String() }),
      async execute(_id, input, signal) {
        writeFileSync(join(control, input.marker), "ready\\n");
        const releasePath = join(control, input.release);
        const deadline = Date.now() + 20000;
        while (!existsSync(releasePath) && Date.now() < deadline) {
          if (signal && signal.aborted) {
            throw new Error("GATE_ABORTED");
          }
          await delay(25);
        }
        return { content: [{ type: "text", text: "GATE_RELEASED" }], details: { released: true } };
      },
    });
  }

  let childStep = 0;
  faux.setResponses(
    Array.from({ length: 30 }, () => (context) => {
      if (!isChild) {
        const last = context.messages.at(-1);
        const lastText = last ? extractText(last.content) : "";
        if (lastText.includes("PARENT_SEED_FORK")) {
          return fauxAssistantMessage("PARENT_FORK_SECRET_TOKEN_ACK");
        }
        return fauxAssistantMessage("PARENT_ACK");
      }
      childStep += 1;
      const combined = allMessagesText(context.messages);
      if (combined.includes("[SCENARIO:READONLY]")) {
        const tools = getCurrentTools(context.messages).map((t) => t.name);
        if (childStep === 1 && (tools.includes("write") || tools.includes("edit"))) {
          const toolName = tools.includes("write") ? "write" : "edit";
          const targetFile = join(control, "readonly-target.txt");
          const args =
            toolName === "write"
              ? { path: targetFile, content: "MUTATED_BY_READONLY" }
              : { path: targetFile, oldText: "IMMUTABLE", newText: "MUTATED" };
          return fauxAssistantMessage(fauxToolCall(toolName, args), { stopReason: "toolUse" });
        }
        return fauxAssistantMessage("READONLY_TOOLS:" + tools.sort().join(","));
      }
      if (combined.includes("[SCENARIO:FORK]")) {
        const sawSecret = combined.includes("PARENT_FORK_SECRET_TOKEN");
        return fauxAssistantMessage(sawSecret ? "FORK_SAW_PARENT_SECRET" : "FORK_MISSING_SECRET");
      }
      if (combined.includes("[SCENARIO:STEER]")) {
        if (combined.includes("LIVE_STEER_MESSAGE")) {
          return fauxAssistantMessage("STEER_RECEIVED_OK");
        }
        if (childStep === 1) {
          return fauxAssistantMessage(
            fauxToolCall("compat_gate", { marker: "steer-ready", release: "steer-release" }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("STEER_NOT_SEEN");
      }
      if (combined.includes("[SCENARIO:STOP]")) {
        if (childStep === 1) {
          return fauxAssistantMessage(
            fauxToolCall("compat_gate", { marker: "stop-ready", release: "stop-never" }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("STOP_DID_NOT_HAPPEN");
      }
      if (combined.includes("[SCENARIO:INTERCOM]")) {
        if (combined.includes("HELLO_INTERCOM_CHILD")) {
          return fauxAssistantMessage("INTERCOM_CHILD_ACK");
        }
        if (childStep === 1) {
          return fauxAssistantMessage(
            fauxToolCall("compat_gate", { marker: "ic-ready", release: "ic-release" }),
            { stopReason: "toolUse" },
          );
        }
        return fauxAssistantMessage("INTERCOM_IDLE_DONE");
      }
      if (combined.includes("[SCENARIO:CONTINUE]")) {
        const sawPrior = combined.includes("DETACHED_CHILD_OK");
        return fauxAssistantMessage(
          sawPrior ? "CONTINUED_WITH_HISTORY_OK" : "CONTINUED_WITHOUT_HISTORY",
        );
      }
      return fauxAssistantMessage("DETACHED_CHILD_OK");
    }),
  );
  pi.registerProvider(faux.provider);
}
`;
}

export function cleanupCodingAgentFixture(
  root: string,
  runtimeDir: string | undefined,
  prevEnv: Readonly<Record<string, string | undefined>>,
  keepTemp: boolean,
): void {
  try {
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  } finally {
    if (!keepTemp) {
      try {
        removeRuntimeTempDir(runtimeDir);
      } finally {
        removeTempDir(root);
      }
    }
  }
}

export function startFixtureBroker(
  processes: SmokeProcesses,
  packageRoot: string,
  label: string,
): {
  assertRunning: () => void;
  stop: () => Promise<void>;
  checkExit: () => Promise<void>;
} {
  let stopping = false;
  let brokerErr: Error | undefined;
  const run = async () => {
    try {
      await processes.run(label, process.execPath, [
        join(packageRoot, "dist/pi-intercom/broker/broker.js"),
      ]);
      if (!stopping) {
        brokerErr = new Error(`${label} exited before fixture shutdown`);
      }
    } catch (error) {
      if (!stopping) {
        brokerErr = error instanceof Error ? error : new Error(errorMessage(error));
      }
    }
  };
  const exited = run();
  const assertRunning = () => {
    if (brokerErr !== undefined) {
      throw brokerErr;
    }
  };
  return {
    assertRunning,
    stop: (): Promise<void> => {
      stopping = true;
      return processes.stop();
    },
    async checkExit(): Promise<void> {
      await exited;
      assertRunning();
    },
  };
}

export async function openBaseSession(options: {
  readonly packageRoot: string;
  readonly hostRoot: string;
  readonly inMemory: boolean;
  readonly keepTemp: boolean;
  readonly signal: AbortSignal;
}): Promise<SessionFixture> {
  options.signal.throwIfAborted();
  const hostIndex = join(options.hostRoot, "dist/index.js");
  const hostRequire = createRequire(hostIndex);
  const piAiUrl = import.meta.resolve("@earendil-works/pi-ai");
  const typeboxUrl = pathToFileURL(hostRequire.resolve("typebox")).href;

  const prevEnv = {
    HOME: process.env["HOME"],
    PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    PI_INTERCOM_RUNTIME_DIR: process.env["PI_INTERCOM_RUNTIME_DIR"],
    PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
    PI_OFFLINE: process.env["PI_OFFLINE"],
  };
  let broker: ReturnType<typeof startFixtureBroker> | undefined;
  let session: sdk.AgentSession | undefined;
  let runtimeDir: string | undefined;
  const root = createShortTempDir("ps-6cell-base-");
  const close = async (): Promise<void> => {
    try {
      if (session !== undefined) {
        try {
          await session.abort();
        } finally {
          try {
            await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
          } finally {
            await Promise.try(session.dispose.bind(session));
          }
        }
      }
    } finally {
      let stopped = false;
      try {
        await broker?.stop();
        stopped = true;
        await broker?.checkExit();
      } finally {
        cleanupCodingAgentFixture(root, runtimeDir, prevEnv, options.keepTemp || !stopped);
      }
    }
  };
  try {
    const workDir = join(root, "work");
    const controlDir = join(root, "control");
    const agentDir = join(root, "agent");
    // Keep observation socket paths short even under macOS's per-user TMPDIR.
    const icDir = createShortTempDir("i");
    runtimeDir = icDir;
    mkdirSync(workDir, { recursive: true });
    mkdirSync(controlDir, { recursive: true });
    mkdirSync(join(agentDir, "extensions"), { recursive: true });

    writeFileSync(
      join(agentDir, "extensions", "provider.js"),
      buildProviderExtensionSource(piAiUrl, typeboxUrl, controlDir),
    );
    writeFileSync(
      join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [options.packageRoot],
        compaction: { enabled: false },
        retry: { enabled: false },
      }),
    );

    process.env["HOME"] = root;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    process.env["PI_INTERCOM_RUNTIME_DIR"] = icDir;
    process.env["PI_PACKAGE_DIR"] = options.hostRoot;
    process.env["PI_OFFLINE"] = "1";

    const processes = new SmokeProcesses({
      cwd: root,
      env: process.env,
      root,
      timeoutMs: 300_000,
      signal: new AbortController().signal,
    });
    const privateBroker = startFixtureBroker(processes, options.packageRoot, "private-broker");
    broker = privateBroker;

    await pollUntil(
      () => {
        privateBroker.assertRunning();
        return existsSync(join(icDir, "broker.pid"));
      },
      "private broker pid publication",
      15_000,
      25,
      options.signal,
    );

    const settingsManager = sdk.SettingsManager.create(workDir, agentDir, { projectTrusted: true });
    const loader = new sdk.DefaultResourceLoader({
      cwd: workDir,
      agentDir,
      settingsManager,
      noSkills: true,
      noContextFiles: true,
      noPromptTemplates: true,
      noThemes: true,
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, [], "extension loader errors must be empty");

    const modelRuntime = await sdk.ModelRuntime.create({
      credentials: new ai.InMemoryCredentialStore(),
      refreshOnCreate: false,
      modelsPath: null,
      modelsStorePath: join(agentDir, "models-store.json"),
      allowModelNetwork: false,
    });
    const parentProvider = ai.fauxProvider({
      provider: "compat-probe",
      models: [{ id: "probe-1" }],
    });
    modelRuntime.registerNativeProvider(parentProvider.provider);

    const sessionManager = options.inMemory
      ? sdk.SessionManager.inMemory(workDir)
      : sdk.SessionManager.create(workDir, join(root, "sessions"));

    const created = await sdk.createAgentSession({
      cwd: workDir,
      agentDir,
      settingsManager,
      resourceLoader: loader,
      modelRuntime,
      model: parentProvider.getModel(),
      thinkingLevel: "off",
      sessionManager,
      noTools: "builtin",
    });
    session = created.session;

    const errors: unknown[] = [];
    const events: sdk.AgentSessionEvent[] = [];
    session.subscribe((event) => {
      events.push(event);
    });
    await raceWithAbort(options.signal, () =>
      created.session.bindExtensions({
        mode: "print",
        onError: (err) => {
          errors.push(err);
        },
      }),
    );

    return {
      root,
      workDir,
      agentDir,
      icDir,
      session,
      processes,
      errors,
      events,
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        "Coding-agent fixture setup and cleanup failed",
        { cause: cleanupError },
      );
    }
    throw error;
  }
}

export async function execTool(
  session: sdk.AgentSession,
  name: string,
  input: Record<string, unknown>,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  signal.throwIfAborted();
  const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
  assert.ok(tool !== undefined, `Expected registered tool ${name}`);
  const result: unknown = await raceWithAbort(signal, () =>
    tool.execute(`call-${name}-${Date.now()}`, input, signal),
  );
  return assertRecord(result, `tool ${name} result`);
}

export async function waitForRunStatus(
  session: sdk.AgentSession,
  id: string,
  expectedStatuses: readonly string[],
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  let latest: Record<string, unknown> = {};
  await pollUntil(
    async () => {
      const inspected = await execTool(session, "agent_runs", { action: "inspect", id }, signal);
      const details = assertRecord(inspected["details"], "agent_runs inspect details");
      latest = details;
      return typeof details["status"] === "string" && expectedStatuses.includes(details["status"]);
    },
    `run ${id} to reach ${expectedStatuses.join("|")}`,
    30_000,
    25,
    signal,
  );
  return latest;
}
