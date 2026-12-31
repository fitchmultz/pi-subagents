import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import * as ai from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { errorMessage, isRecord } from "../../src/shared/unknown.ts";
import { installProcessCancellation, raceWithAbort } from "../process-cancellation.mjs";
import { SmokeProcesses } from "../real-pi-processes.mjs";
import {
  buildProviderExtensionSource,
  cleanupCodingAgentFixture,
  execTool as executeTool,
  EXPECTED_TOOLS,
  HOST_CAPABILITIES_EVENT,
  openBaseSession,
  startFixtureBroker,
  verifyCodingAgentGraph,
  waitForRunStatus as waitForStatus,
} from "./coding-agent-fixture.ts";
import {
  assertDeepSame,
  assertPathUnder,
  assertRecord,
  assertString,
  type CellCheckResult,
  type CellId,
  type CellReport,
  createShortTempDir,
  getProp,
  isCallable,
  pollUntil as poll,
  runCheck,
  runNodeChild,
  writeReportFile,
} from "./common.ts";

const cancellation = installProcessCancellation();
const { signal } = cancellation;
const execTool = (session: sdk.AgentSession, name: string, input: Record<string, unknown>) =>
  executeTool(session, name, input, signal);
const waitForRunStatus = (session: sdk.AgentSession, id: string, statuses: readonly string[]) =>
  waitForStatus(session, id, statuses, signal);
const pollUntil: typeof poll = (check, description, timeoutMs, intervalMs) =>
  poll(check, description, timeoutMs, intervalMs, signal);
const waitForIdle = (session: sdk.AgentSession) =>
  raceWithAbort(signal, () => session.waitForIdle());

async function runFileBackedLifecycle(
  checks: CellCheckResult[],
  packageRoot: string,
  hostRoot: string,
  keepTemp: boolean,
): Promise<void> {
  const fixture = await openBaseSession({
    packageRoot,
    hostRoot,
    inMemory: false,
    keepTemp,
    signal,
  });
  const controlDir = join(fixture.root, "control");
  try {
    let detachedId = "";
    await runCheck(checks, "file-backed: tools & intercom status", async () => {
      assertDeepSame([...fixture.session.getActiveToolNames()].sort(), EXPECTED_TOOLS);
      const status = await execTool(fixture.session, "intercom", { action: "status" });
      assert.match(JSON.stringify(status["content"]), /Connected: Yes/);
      return "delegate, agent_runs, intercom active & broker connected";
    });

    await runCheck(checks, "file-backed: delegate detached + completion receipt", async () => {
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:DETACHED] run detached probe",
        name: "detached-probe",
      });
      const details = assertRecord(launched["details"], "delegate details");
      assert.equal(details["receipt"], "launch");
      detachedId = assertString(details["id"], "delegate launch id");
      const settled = await waitForRunStatus(fixture.session, detachedId, ["completed"]);
      const output = assertRecord(settled["output"], "detached output");
      assert.equal(output["text"], "DETACHED_CHILD_OK");
      const sessionFile = assertString(settled["sessionFile"], "detached sessionFile");
      assert.ok(existsSync(sessionFile), "child session journal must exist");
      await pollUntil(
        () => {
          const entries = fixture.session.sessionManager.getEntries();
          return entries.some((entry) => {
            if (entry.type !== "custom_message" || entry.customType !== "agent-completion") {
              return false;
            }
            const serialized = JSON.stringify(entry);
            return serialized.includes(detachedId) && serialized.includes("DETACHED_CHILD_OK");
          });
        },
        `parent custom_message(agent-completion) receipt for ${detachedId}`,
        15_000,
      );
      await waitForIdle(fixture.session);
      return `run ${detachedId} completed & parent receipt delivered`;
    });

    await runCheck(checks, "file-backed: read-only child blocks file mutation", async () => {
      const targetFile = join(controlDir, "readonly-target.txt");
      writeFileSync(targetFile, "IMMUTABLE");
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:READONLY] inspect tools and try mutation",
        name: "readonly-probe",
        readOnly: true,
      });
      const details = assertRecord(launched["details"], "readonly delegate details");
      const id = assertString(details["id"], "readonly id");
      const settled = await waitForRunStatus(fixture.session, id, ["completed"]);
      assert.equal(readFileSync(targetFile, "utf8"), "IMMUTABLE", "read-only child mutated file!");
      const output = assertRecord(settled["output"], "readonly output");
      const text = assertString(output["text"], "readonly output text");
      assert.ok(
        !text.includes("write") && !text.includes("edit"),
        `unexpected write/edit tool in ${text}`,
      );
      await pollUntil(
        () =>
          fixture.session.sessionManager
            .getEntries()
            .some(
              (entry) =>
                entry.type === "custom_message" &&
                entry.customType === "agent-completion" &&
                JSON.stringify(entry).includes(id),
            ),
        "parent completion receipt for readonly-probe",
        15_000,
      );
      await waitForIdle(fixture.session);
      return `disk file immutable; ${text}`;
    });

    await runCheck(checks, "file-backed: fork inherits parent conversation", async () => {
      await waitForIdle(fixture.session);
      await raceWithAbort(signal, () =>
        fixture.session.prompt("PARENT_SEED_FORK PARENT_FORK_SECRET_TOKEN", {
          expandPromptTemplates: false,
          streamingBehavior: "followUp",
        }),
      );
      await waitForIdle(fixture.session);
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:FORK] check parent history",
        name: "fork-probe",
        context: "fork",
      });
      const details = assertRecord(launched["details"], "fork delegate details");
      const id = assertString(details["id"], "fork id");
      const settled = await waitForRunStatus(fixture.session, id, ["completed"]);
      const output = assertRecord(settled["output"], "fork output");
      assert.equal(output["text"], "FORK_SAW_PARENT_SECRET");
      return `fork child ${id} saw parent secret`;
    });

    await runCheck(checks, "file-backed: live steer while running", async () => {
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:STEER] wait for live steer",
        name: "steer-probe",
      });
      const details = assertRecord(launched["details"], "steer delegate details");
      const id = assertString(details["id"], "steer id");
      await pollUntil(() => existsSync(join(controlDir, "steer-ready")), "steer child gate ready");
      const inspectedRunning = await execTool(fixture.session, "agent_runs", {
        action: "inspect",
        id,
      });
      const runDir = dirname(
        assertString(
          assertRecord(inspectedRunning["details"], "running inspect details")["sessionFile"],
          "running child sessionFile",
        ),
      );
      const admissionsDir = join(runDir, "admissions");
      const steered = await execTool(fixture.session, "agent_runs", {
        action: "continue",
        id,
        prompt: "LIVE_STEER_MESSAGE",
      });
      assert.ok(isRecord(steered["details"]), "live steer must return receipt details");
      await pollUntil(
        () => {
          if (!existsSync(admissionsDir)) {
            return false;
          }
          return readdirSync(admissionsDir)
            .filter((file) => file.endsWith(".json"))
            .some((file) => {
              try {
                const raw: unknown = JSON.parse(readFileSync(join(admissionsDir, file), "utf8"));
                return isRecord(raw) && raw["action"] === "steer";
              } catch {
                return false;
              }
            });
        },
        "child runner steer admission receipt (action=steer)",
        15_000,
      );
      writeFileSync(join(controlDir, "steer-release"), "go\n");
      const settled = await waitForRunStatus(fixture.session, id, ["completed"]);
      const output = assertRecord(settled["output"], "steer output");
      assert.equal(output["text"], "STEER_RECEIVED_OK");
      return `steered running child ${id}`;
    });

    await runCheck(checks, "file-backed: settled continuation", async () => {
      const cont = await execTool(fixture.session, "agent_runs", {
        action: "continue",
        id: detachedId,
        prompt: "[SCENARIO:CONTINUE] verify history",
      });
      const details = assertRecord(cont["details"], "continue details");
      const successorId = assertString(details["id"], "continuation id");
      assert.notEqual(successorId, detachedId, "settled continuation creates a successor run");
      const settled = await waitForRunStatus(fixture.session, successorId, ["completed"]);
      const output = assertRecord(settled["output"], "continuation output");
      assert.equal(output["text"], "CONTINUED_WITH_HISTORY_OK");
      return `successor ${successorId} preserved history`;
    });

    await runCheck(checks, "file-backed: stop running child", async () => {
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:STOP] hold until stopped",
        name: "stop-probe",
      });
      const details = assertRecord(launched["details"], "stop delegate details");
      const id = assertString(details["id"], "stop id");
      await pollUntil(() => existsSync(join(controlDir, "stop-ready")), "stop child gate ready");
      await execTool(fixture.session, "agent_runs", { action: "stop", id });
      const stopped = await waitForRunStatus(fixture.session, id, ["stopped", "aborted", "failed"]);
      assert.equal(
        stopped["status"],
        "stopped",
        `expected stopped status, got ${String(stopped["status"])}`,
      );
      return `stopped child ${id}`;
    });

    await runCheck(checks, "file-backed: intercom send to running child", async () => {
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:INTERCOM] await intercom message",
        name: "intercom-probe",
      });
      const details = assertRecord(launched["details"], "intercom delegate details");
      const id = assertString(details["id"], "intercom child id");
      await pollUntil(() => existsSync(join(controlDir, "ic-ready")), "intercom child gate ready");
      await execTool(fixture.session, "intercom", {
        action: "send",
        to: "intercom-probe",
        message: "HELLO_INTERCOM_CHILD",
      });
      writeFileSync(join(controlDir, "ic-release"), "go\n");
      const settled = await waitForRunStatus(fixture.session, id, ["completed"]);
      const output = assertRecord(settled["output"], "intercom output");
      assert.equal(output["text"], "INTERCOM_CHILD_ACK");
      return `intercom message delivered to child ${id}`;
    });

    await runCheck(checks, "file-backed: zero extension errors & clean shutdown", async () => {
      assert.deepEqual(
        fixture.errors,
        [],
        `unexpected extension errors: ${JSON.stringify(fixture.errors)}`,
      );
      return "clean";
    });
  } finally {
    await fixture.close();
  }
}

async function runInMemoryLifecycle(
  checks: CellCheckResult[],
  packageRoot: string,
  hostRoot: string,
  keepTemp: boolean,
): Promise<void> {
  const fixture = await openBaseSession({
    packageRoot,
    hostRoot,
    inMemory: true,
    keepTemp,
    signal,
  });
  try {
    await runCheck(checks, "in-memory: delegate & completion", async () => {
      assertDeepSame([...fixture.session.getActiveToolNames()].sort(), EXPECTED_TOOLS);
      const launched = await execTool(fixture.session, "delegate", {
        prompt: "[SCENARIO:DETACHED] in-memory parent probe",
        name: "inmem-probe",
      });
      const details = assertRecord(launched["details"], "in-memory delegate details");
      const id = assertString(details["id"], "in-memory delegate id");
      const settled = await waitForRunStatus(fixture.session, id, ["completed"]);
      const output = assertRecord(settled["output"], "in-memory output");
      assert.equal(output["text"], "DETACHED_CHILD_OK");
      assert.deepEqual(fixture.errors, []);
      return `in-memory run ${id} completed`;
    });
  } finally {
    await fixture.close();
  }
}

async function teardownSession(session: sdk.AgentSession | undefined): Promise<void> {
  if (session === undefined) {
    return;
  }
  try {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  } finally {
    await Promise.try(session.dispose.bind(session));
  }
}

async function runConnectedMacToolHostCheck(
  checks: CellCheckResult[],
  packageRoot: string,
  hostRoot: string,
  keepTemp: boolean,
): Promise<void> {
  await runCheck(
    checks,
    "connected-mac tool-host handshake (zero broker/spawn/inference)",
    async () => {
      signal.throwIfAborted();
      const prevEnv = {
        HOME: process.env["HOME"],
        PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
        PI_INTERCOM_RUNTIME_DIR: process.env["PI_INTERCOM_RUNTIME_DIR"],
        PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
        PI_OFFLINE: process.env["PI_OFFLINE"],
      };
      let session: sdk.AgentSession | undefined;
      const root = createShortTempDir("ps-6cell-toolhost-");
      try {
        const workDir = join(root, "work");
        const agentDir = join(root, "agent");
        const icDir = join(root, "ic");
        mkdirSync(workDir, { recursive: true });
        mkdirSync(agentDir, { recursive: true });
        mkdirSync(icDir, { recursive: true });
        writeFileSync(
          join(agentDir, "settings.json"),
          JSON.stringify({
            packages: [packageRoot],
            compaction: { enabled: false },
            retry: { enabled: false },
          }),
        );

        process.env["HOME"] = root;
        process.env["PI_CODING_AGENT_DIR"] = agentDir;
        process.env["PI_INTERCOM_RUNTIME_DIR"] = icDir;
        process.env["PI_PACKAGE_DIR"] = hostRoot;
        process.env["PI_OFFLINE"] = "1";

        const eventBus = sdk.createEventBus();
        let capabilitiesQueried = false;
        eventBus.on(HOST_CAPABILITIES_EVENT, (payload: unknown) => {
          capabilitiesQueried = true;
          const reply = getProp(payload, "reply");
          if (isCallable(reply)) {
            reply({ toolHost: true });
          }
        });

        const settingsManager = sdk.SettingsManager.create(workDir, agentDir, {
          projectTrusted: true,
        });
        const loader = new sdk.DefaultResourceLoader({
          cwd: workDir,
          agentDir,
          settingsManager,
          eventBus,
          noSkills: true,
          noContextFiles: true,
          noPromptTemplates: true,
          noThemes: true,
        });
        await loader.reload();
        assert.deepEqual(loader.getExtensions().errors, []);
        assert.equal(
          capabilitiesQueried,
          true,
          `Extension did not emit ${HOST_CAPABILITIES_EVENT} handshake during factory load`,
        );

        let streamCalls = 0;
        const throwingProvider = ai.fauxProvider({
          provider: "toolhost-trap",
          models: [{ id: "trap-1" }],
        });
        const modelRuntime = await sdk.ModelRuntime.create({
          credentials: new ai.InMemoryCredentialStore(),
          refreshOnCreate: false,
          modelsPath: null,
          modelsStorePath: join(agentDir, "models-store.json"),
          allowModelNetwork: false,
        });
        modelRuntime.registerNativeProvider({
          ...throwingProvider.provider,
          streamSimple: () => {
            streamCalls += 1;
            throw new Error("FORBIDDEN_LOCAL_INFERENCE_IN_TOOL_HOST");
          },
        });

        const created = await sdk.createAgentSession({
          cwd: workDir,
          agentDir,
          settingsManager,
          resourceLoader: loader,
          modelRuntime,
          model: throwingProvider.getModel(),
          thinkingLevel: "off",
          sessionManager: sdk.SessionManager.inMemory(workDir),
          noTools: "builtin",
        });
        session = created.session;
        session.agent.streamFunction = () => {
          streamCalls += 1;
          throw new Error("FORBIDDEN_LOCAL_INFERENCE_IN_TOOL_HOST");
        };

        const errors: unknown[] = [];
        await raceWithAbort(signal, () =>
          created.session.bindExtensions({
            mode: "print",
            onError: (err) => {
              errors.push(err);
            },
          }),
        );

        const activeTools = session.getActiveToolNames();
        for (const forbidden of EXPECTED_TOOLS) {
          assert.equal(
            activeTools.includes(forbidden),
            false,
            `Tool-host session must not register ${forbidden}; active=${JSON.stringify(activeTools)}`,
          );
        }
        assert.deepEqual(readdirSync(icDir), [], "Tool-host session must not create broker state");
        assert.equal(
          existsSync(join(agentDir, "sessions")),
          false,
          "Tool-host session must not spawn child runs",
        );
        assert.equal(streamCalls, 0, "Tool-host session must not trigger local inference");
        assert.deepEqual(errors, [], `Tool-host session emitted errors: ${JSON.stringify(errors)}`);
        return "zero tools, zero broker enrollment, zero child spawn, zero local inference";
      } finally {
        try {
          await teardownSession(session);
        } finally {
          cleanupCodingAgentFixture(root, undefined, prevEnv, keepTemp);
        }
      }
    },
  );
}

async function runFitchSpecificChecks(
  checks: CellCheckResult[],
  packageRoot: string,
  hostRoot: string,
  repoRoot: string,
  keepTemp: boolean,
): Promise<void> {
  await runCheck(checks, "fitch: ctx.agentDir profile binding end-to-end", async () => {
    signal.throwIfAborted();
    const prevEnv = {
      HOME: process.env["HOME"],
      PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
      PI_INTERCOM_RUNTIME_DIR: process.env["PI_INTERCOM_RUNTIME_DIR"],
      PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
      PI_OFFLINE: process.env["PI_OFFLINE"],
    };
    let runtimeDir: string | undefined;
    let broker: ReturnType<typeof startFixtureBroker> | undefined;
    let session: sdk.AgentSession | undefined;
    const root = createShortTempDir("ps-6cell-fitch-profile-");
    try {
      const trapEnvDir = join(root, "trap-env-agent-dir");
      const profileDir = join(root, "profile-agent-dir");
      const controlDir = join(root, "control");
      const workDir = join(root, "work");
      const icDir = createShortTempDir("i");
      runtimeDir = icDir;
      mkdirSync(trapEnvDir, { recursive: true });
      mkdirSync(join(profileDir, "extensions"), { recursive: true });
      mkdirSync(controlDir, { recursive: true });
      mkdirSync(workDir, { recursive: true });

      const hostIndex = join(hostRoot, "dist/index.js");
      const hostRequire = createRequire(hostIndex);
      const piAiUrl = import.meta.resolve("@earendil-works/pi-ai");
      const typeboxUrl = pathToFileURL(hostRequire.resolve("typebox")).href;

      writeFileSync(
        join(profileDir, "extensions", "provider.js"),
        buildProviderExtensionSource(piAiUrl, typeboxUrl, controlDir),
      );
      writeFileSync(
        join(profileDir, "settings.json"),
        JSON.stringify({
          packages: [packageRoot],
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
      );

      process.env["HOME"] = root;
      process.env["PI_CODING_AGENT_DIR"] = trapEnvDir;
      process.env["PI_INTERCOM_RUNTIME_DIR"] = icDir;
      process.env["PI_PACKAGE_DIR"] = hostRoot;
      process.env["PI_OFFLINE"] = "1";

      const processes = new SmokeProcesses({
        cwd: root,
        env: process.env,
        root,
        timeoutMs: 300_000,
        signal: new AbortController().signal,
      });
      const profileBroker = startFixtureBroker(processes, packageRoot, "fitch-profile-broker");
      broker = profileBroker;

      await pollUntil(
        () => {
          profileBroker.assertRunning();
          return existsSync(join(icDir, "broker.pid"));
        },
        "fitch profile broker pid publication",
        15_000,
      );

      let observedCtxAgentDir: unknown;
      const settingsManager = sdk.SettingsManager.create(workDir, profileDir, {
        projectTrusted: true,
      });
      const loader = new sdk.DefaultResourceLoader({
        cwd: workDir,
        agentDir: profileDir,
        settingsManager,
        noSkills: true,
        noContextFiles: true,
        noPromptTemplates: true,
        noThemes: true,
        extensionFactories: [
          (pi) => {
            pi.on("session_start", (_event, ctx) => {
              observedCtxAgentDir = getProp(ctx, "agentDir");
            });
          },
        ],
      });
      await loader.reload();
      assert.deepEqual(loader.getExtensions().errors, []);

      const faux = ai.fauxProvider({ provider: "compat-probe", models: [{ id: "probe-1" }] });
      const modelRuntime = await sdk.ModelRuntime.create({
        credentials: new ai.InMemoryCredentialStore(),
        refreshOnCreate: false,
        modelsPath: null,
        modelsStorePath: join(profileDir, "models-store.json"),
        allowModelNetwork: false,
      });
      modelRuntime.registerNativeProvider(faux.provider);

      const created = await sdk.createAgentSession({
        cwd: workDir,
        agentDir: profileDir,
        settingsManager,
        resourceLoader: loader,
        modelRuntime,
        model: faux.getModel(),
        thinkingLevel: "off",
        sessionManager: sdk.SessionManager.create(workDir, join(profileDir, "sessions")),
        noTools: "builtin",
      });
      session = created.session;
      const errors: unknown[] = [];
      await raceWithAbort(signal, () =>
        created.session.bindExtensions({
          mode: "print",
          onError: (err) => {
            errors.push(err);
          },
        }),
      );
      assert.deepEqual(errors, [], `Fitch profile session errors: ${JSON.stringify(errors)}`);
      assert.equal(
        observedCtxAgentDir,
        profileDir,
        `Fitch Pi session_start must provide ctx.agentDir=${profileDir}, got ${String(observedCtxAgentDir)}`,
      );

      const launched = await execTool(session, "delegate", {
        prompt: "[SCENARIO:DETACHED] verify profileDir storage",
        name: "fitch-profile-child",
      });
      const details = assertRecord(launched["details"], "fitch profile delegate details");
      const childId = assertString(details["id"], "fitch profile child id");
      const settled = await waitForRunStatus(session, childId, ["completed"]);
      const sessionFile = assertString(settled["sessionFile"], "fitch profile child sessionFile");
      assertPathUnder(
        sessionFile,
        join(profileDir, "sessions", "agent-runs"),
        "fitch child sessionFile must live under profileDir/sessions/agent-runs",
      );
      assert.deepEqual(
        readdirSync(trapEnvDir),
        [],
        "Fitch session bound to profileDir must not write child runs into ambient PI_CODING_AGENT_DIR",
      );
      return `child ${childId} persisted under ${join(profileDir, "sessions", "agent-runs")}; trap env dir empty`;
    } finally {
      try {
        try {
          await session?.abort();
        } finally {
          await teardownSession(session);
        }
      } finally {
        let stopped = false;
        try {
          await broker?.stop();
          stopped = true;
          await broker?.checkExit();
        } finally {
          cleanupCodingAgentFixture(root, runtimeDir, prevEnv, keepTemp || !stopped);
        }
      }
    }
  });

  await runCheck(checks, "fitch: test:fork unit parity", async () => {
    const unitFiles = [
      join(repoRoot, "test/unit/pi-coding-agent-dir.test.ts"),
      join(repoRoot, "test/unit/agent-host-sdk-loader.test.ts"),
      join(repoRoot, "test/unit/agent-host-sdk-resolution.test.ts"),
    ];
    for (const file of unitFiles) {
      assert.ok(existsSync(file), `Expected fork parity unit test: ${file}`);
    }
    const res = await runNodeChild(
      [
        join(repoRoot, "scripts/run-tests.mjs"),
        "unit",
        "--fork",
        "--fork-dir",
        hostRoot,
        ...unitFiles,
      ],
      { cwd: repoRoot, env: process.env, timeoutMs: 120_000, signal },
    );
    signal.throwIfAborted();
    assert.equal(
      res.status,
      0,
      `test:fork parity failed (exit ${String(res.status)}):\n${res.stdout}\n${res.stderr}`,
    );
    return `${unitFiles.length} fork unit suites passed`;
  });
}

async function main(): Promise<void> {
  const cellNum = Number(process.env["COMPAT_CELL"]);
  assert.ok(
    cellNum === 1 || cellNum === 2,
    `Expected COMPAT_CELL=1 or 2, got ${String(process.env["COMPAT_CELL"])}`,
  );
  const cell: CellId = cellNum;
  const label = cell === 1 ? "Official Pi 1.12.0 (base)" : "Fitch Pi 1.12.0 (base)";
  const targetRoot = assertString(process.env["COMPAT_TARGET_ROOT"], "COMPAT_TARGET_ROOT");
  const hostRoot = assertString(process.env["COMPAT_HOST_ROOT"], "COMPAT_HOST_ROOT");
  const repoRoot = assertString(process.env["COMPAT_REPO_ROOT"], "COMPAT_REPO_ROOT");
  const reportFile = process.env["COMPAT_REPORT_FILE"];
  const keepTemp = process.env["COMPAT_KEEP_TEMP"] === "1";

  const startedAt = Date.now();
  const checks: CellCheckResult[] = [];
  let graph: Record<string, string> = {};

  globalThis.fetch = async () => {
    throw new Error(`Cell ${cell} forbids all network requests`);
  };

  try {
    await runCheck(checks, "graph: verify pi-coding-agent host identity", async () => {
      graph = verifyCodingAgentGraph(cell, hostRoot, repoRoot);
      return graph["@earendil-works/pi-coding-agent"];
    });
    await runFileBackedLifecycle(checks, targetRoot, hostRoot, keepTemp);
    await runInMemoryLifecycle(checks, targetRoot, hostRoot, keepTemp);
    await runConnectedMacToolHostCheck(checks, targetRoot, hostRoot, keepTemp);
    if (cell === 2) {
      await runFitchSpecificChecks(checks, targetRoot, hostRoot, repoRoot, keepTemp);
    }
    signal.throwIfAborted();
    const report: CellReport = {
      cell,
      label,
      passed: true,
      durationMs: Date.now() - startedAt,
      graph,
      checks,
    };
    writeReportFile(reportFile, report);
  } catch (error) {
    const report: CellReport = {
      cell,
      label,
      passed: false,
      durationMs: Date.now() - startedAt,
      graph,
      checks,
      error: error instanceof Error ? (error.stack ?? error.message) : errorMessage(error),
    };
    writeReportFile(reportFile, report);
    console.error(`[cell-${cell}] FAILED: ${errorMessage(error)}`);
    process.exitCode = 1;
  }
}

try {
  await main();
} finally {
  cancellation.finish();
}
