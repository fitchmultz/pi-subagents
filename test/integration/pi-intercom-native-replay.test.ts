import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, ChildProcess } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { channel as diagnosticChannel } from "node:diagnostics_channel";
import { once } from "node:events";
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import net from "node:net";
import {
  after as afterAll,
  before as beforeAll,
  test as nodeTest,
  type TestContext,
} from "node:test";
import { setImmediate as nextTurn, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { ExtensionAPI, ExtensionContext, AgentSession } from "@earendil-works/pi-coding-agent";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { listDeviceLeads, RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import type { ReadonlyDeep as ReadonlyInput } from "type-fest";
import { Type } from "typebox";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write as writeRunFile } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import {
  getBrokerSocketPath,
  prepareBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { loadNativeAI } from "../support/native-host.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import {
  assertDefined,
  array,
  readJson,
  record,
  records,
  strings,
  text,
  numberValue,
} from "../support/assertions.ts";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import registerNativeExecutionCwdOwner from "../fixtures/native-execution-cwd-owner.ts";

const repo = fileURLToPath(new URL("../../", import.meta.url));
const evidenceDir = process.env.PI_INTERCOM_TEST_EVIDENCE_DIR;
if (evidenceDir !== undefined && evidenceDir !== "") {
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });
}
const root = realpathSync(mkdtempSync(path.join(evidenceDir ?? tmpdir(), "pi-intercom-native-")));
const agentDir = path.join(root, "agent");
for (const directory of [
  agentDir,
  path.join(root, "home"),
  path.join(root, "pi-subagents-runtime"),
]) {
  mkdirSync(directory, { recursive: true });
}
for (const key of Object.keys(process.env)) {
  if (key.startsWith("PI_SUBAGENT_")) {
    delete process.env[key];
  }
}
process.env.HOME = path.join(root, "home");
process.env.USERPROFILE = process.env.HOME;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_OFFLINE = "1";
process.env.JITI_FS_CACHE = path.join(root, "jiti");

// Pin the same package across the replay and fresh processes, including symlinked installs.
const sdkRoot = realpathSync(packageRoot());
const selectedPackage = process.env.PI_PACKAGE_DIR;
if (selectedPackage !== undefined && selectedPackage !== "") {
  assert.equal(sdkRoot, realpathSync(selectedPackage), "replay must use the selected SDK");
}
process.env.PI_PACKAGE_DIR = sdkRoot;
const {
  createAgentSession,
  AgentSessionRuntime,
  DefaultResourceLoader,
  ModelRuntime,
  parseSessionEntries,
  SessionManager,
  SettingsManager,
} = await loadSDK(sdkRoot);
const { fauxProvider, fauxAssistantMessage, fauxToolCall, InMemoryCredentialStore } =
  await loadNativeAI(sdkRoot);
const { IntercomClient } = await import("../../src/pi-intercom/broker/client.ts");

function launchBroker(
  runtime = process.env.PI_INTERCOM_RUNTIME_DIR,
  collect: (chunk: unknown) => void = collectBrokerLog,
  profile = agentDir,
) {
  const child = spawn(process.execPath, [path.join(repo, "src/pi-intercom/broker/broker.ts")], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      TMPDIR: tmpdir(),
      PI_CODING_AGENT_DIR: profile,
      PI_INTERCOM_RUNTIME_DIR: runtime,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  return child;
}
let brokerLog = "";
const collectBrokerLog = (chunk: unknown) => {
  brokerLog += text(chunk);
};
let broker = launchBroker();

const fixtureClient = new IntercomClient();
beforeAll(async () => {
  await waitFor(() => brokerLog.includes("Intercom broker started"), "private broker");
  // Keep the suite's broker alive between cold SDK loads, beyond its 5s idle exit.
  await fixtureClient.connect({ name: "fixture-host", cwd: root, model: "fixture" });
});
afterAll(async () => {
  await fixtureClient.disconnect();
  if (broker.exitCode === null) {
    const exited = once(broker, "exit");
    broker.kill("SIGTERM");
    await exited;
  }
  if (evidenceDir !== undefined && evidenceDir !== "") {
    writeFileSync(path.join(root, "broker.log"), brokerLog);
  } else {
    rmSync(root, { recursive: true, force: true });
  }
});

function gate(t: TestContext) {
  const deferred: PromiseWithResolvers<void> = Promise.withResolvers();
  t.after(() => deferred.resolve());
  return deferred;
}

function property(value: unknown, key: string): unknown {
  const result: unknown =
    typeof value === "object" && value !== null && key in value
      ? Reflect.get(value, key)
      : undefined;
  return result;
}

function at(value: unknown, ...keys: readonly string[]): unknown {
  let current = value;
  for (const key of keys) {
    current = property(current, key);
  }
  return current;
}

function registeredTool(session: AgentSession, name: string) {
  const tool = session.agent.state.tools.find((candidate) => candidate.name === name);
  assertDefined(tool);
  return {
    async execute(id: string, params: Readonly<Record<string, unknown>>, signal: AbortSignal) {
      const published: unknown = await tool.execute(id, params, signal);
      const result = record(published);
      const isError = result.isError;
      assert.ok(isError === undefined || typeof isError === "boolean");
      const content = records(result.content).map((part) => ({
        type: text(part.type),
        text: text(part.text),
      }));
      return { content, details: result.details, isError };
    },
  };
}

function executeIntercom(
  target: { readonly session: AgentSession },
  params: Readonly<Record<string, unknown>>,
) {
  return registeredTool(target.session, "intercom").execute(
    randomUUID(),
    params,
    new AbortController().signal,
  );
}

function provenance(
  receiver: {
    readonly contextRequest: (
      channel: string,
      request: Readonly<Record<string, unknown>>,
    ) => Record<string, unknown>;
    readonly context: () => ExtensionContext;
  },
  messageId: string,
  rootSessionId = receiver.context().sessionManager.getSessionId(),
) {
  return receiver.contextRequest("pi-intercom:provenance-query", {
    version: 1,
    rootSessionId,
    messageId,
  });
}

function observedSession(
  sessions: readonly ReadonlyInput<SessionInfo>[],
  match: (session: ReadonlyInput<SessionInfo>) => boolean,
): ReadonlyInput<SessionInfo> {
  const session = sessions.find(match);
  assertDefined(session);
  return session;
}

async function receiveResume(child: ChildProcess) {
  const received: unknown = await once(child, "message", { signal: AbortSignal.timeout(8_000) });
  const frame = record(array(received)[0]);
  assert.equal(frame.sdkRoot, sdkRoot, "restart must use the replay process's SDK");
  assert.ok(typeof frame.nativeQueued === "boolean");
  return [
    {
      type: text(frame.type),
      sessionId: text(frame.sessionId),
      sessionFile: text(frame.sessionFile),
      modelCalls: numberValue(frame.modelCalls),
      nativeQueued: frame.nativeQueued,
      status: text(frame.status),
      visibleIds: strings(frame.visibleIds),
      checkpointOwners: strings(frame.checkpointOwners),
      provenance: record(frame.provenance),
      errors: array(frame.errors),
    },
  ];
}

function inboundId(message: unknown): string | undefined {
  const id: unknown = property(property(property(message, "details"), "message"), "id");
  return typeof id === "string" ? id : undefined;
}

async function makeSession(
  t: TestContext,
  name: string,
  options: {
    readonly cwd?: string;
    readonly configure?: (pi: ExtensionAPI) => void;
    readonly fixtureFirst?: boolean;
    readonly hasUI?: boolean;
    readonly confirm?: ExtensionContext["ui"]["confirm"];
    readonly lineage?: { readonly rootSessionId: string; readonly parentSessionId: string };
    readonly config?: Readonly<Record<string, unknown>>;
    readonly waitForRegistration?: boolean;
  } = {},
) {
  const cwd = options.cwd ?? path.join(root, name);
  if (options.cwd === undefined) {
    mkdirSync(cwd);
  }
  const faux = fauxProvider({ provider: `fixture-${name}` });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({
    compaction: { enabled: false, keepRecentTokens: 1 },
    retry: { enabled: false },
  });
  const events: Array<Record<string, unknown>> = [];
  const errors: Array<{ event: string; error: string }> = [];
  let ctx: ExtensionContext | undefined;
  let intercomEvents: ExtensionAPI["events"] | undefined;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    systemPrompt: "Deterministic intercom regression fixture.",
    extensionsOverride: (base) =>
      options.fixtureFirst === true ? { ...base, extensions: base.extensions.toReversed() } : base,
    additionalExtensionPaths: [
      process.env.PI_INTERCOM_TEST_EXTENSION ?? path.join(repo, "src/pi-intercom/index.ts"),
    ],
    extensionFactories: [
      (pi: ExtensionAPI) => {
        intercomEvents = pi.events;
        pi.on("session_start", (event, context) => {
          ctx = context;
          pi.setSessionName(name);
          events.push({ type: "extension.session_start", reason: event.reason });
        });
        pi.on("message_end", (event) => {
          events.push({
            type: "extension.message_end",
            role: event.message.role,
            id: inboundId(event.message),
            stopReason: "stopReason" in event.message ? event.message.stopReason : undefined,
          });
        });
        pi.on("agent_settled", (_event, context) => {
          events.push({
            type: "extension.agent_settled",
            signalPresent: Boolean(context.signal),
            pending: context.hasPendingMessages(),
          });
        });
        pi.on("session_before_compact", ({ preparation }) => ({
          compaction: {
            summary: "Earlier fixture messages were handled.",
            firstKeptEntryId: preparation.firstKeptEntryId,
            tokensBefore: preparation.tokensBefore,
          },
        }));
        options.configure?.(pi);
      },
    ],
  });
  if (options.lineage) {
    process.env.PI_INTERCOM_ROOT_SESSION_ID = options.lineage.rootSessionId;
    process.env.PI_INTERCOM_PARENT_SESSION_ID = options.lineage.parentSessionId;
  }
  const configPath = path.join(agentDir, "intercom/config.json");
  if (options.config) {
    mkdirSync(path.dirname(configPath), { recursive: true });
    writeFileSync(configPath, JSON.stringify(options.config));
  }
  try {
    await loader.reload();
  } finally {
    delete process.env.PI_INTERCOM_ROOT_SESSION_ID;
    delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
  }
  assert.deepEqual(loader.getExtensions().errors, []);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader: loader,
    model: faux.getModel(),
    noTools: "builtin",
    sessionManager: SessionManager.create(cwd, path.join(cwd, "sessions")),
  });
  const runtime = new AgentSessionRuntime(
    session,
    { cwd, agentDir, modelRuntime, settingsManager, resourceLoader: loader, diagnostics: [] },
    async ({ sessionManager, sessionStartEvent }) => {
      await loader.reload();
      const next = await createAgentSession({
        cwd,
        agentDir,
        modelRuntime,
        settingsManager,
        resourceLoader: loader,
        model: faux.getModel(),
        noTools: "builtin",
        sessionManager,
        ...(sessionStartEvent !== undefined ? { sessionStartEvent } : {}),
      });
      return {
        ...next,
        services: {
          cwd,
          agentDir,
          modelRuntime,
          settingsManager,
          resourceLoader: loader,
          diagnostics: [],
        },
        diagnostics: [],
      };
    },
  );
  runtime.setRebindSession(async (next) => {
    await next.bindExtensions({
      mode: "print",
      onError: (error) => {
        errors.push(error);
      },
    });
  });
  let disposal: Promise<void> | undefined;
  const dispose = () => {
    disposal ??= runtime.dispose();
    return disposal;
  };
  session.subscribe((event) => {
    if (event.type === "message_end" || event.type === "agent_settled") {
      events.push({
        type: `sdk.${event.type}`,
        role: event.type === "message_end" ? event.message.role : undefined,
        id: event.type === "message_end" ? inboundId(event.message) : undefined,
      });
    }
  });
  const sender = new IntercomClient();
  const sends: string[] = [];
  t.after(async () => {
    if (!disposal) {
      await session.abort();
    }
    await dispose();
    await sender.disconnect();
    if (evidenceDir !== undefined && evidenceDir !== "") {
      writeFileSync(
        path.join(root, `${name}.json`),
        JSON.stringify(
          {
            sends,
            modelCalls: faux.state.callCount,
            errors,
            events,
            entries: session.sessionManager.getEntries(),
          },
          null,
          2,
        ),
      );
    }
  });
  await sender.connect({ name: `sender-${name}`, cwd, model: "fixture", ...options.lineage });
  try {
    await session.bindExtensions({
      mode: options.hasUI === true ? "rpc" : "print",
      ...(options.hasUI === true
        ? {
            uiContext: {
              ...session.extensionRunner.getUIContext(),
              ...(options.confirm ? { confirm: options.confirm } : {}),
            },
          }
        : {}),
      onError: (error) => {
        errors.push(error);
      },
    });
  } finally {
    if (options.config) {
      rmSync(configPath);
    }
  }
  if (options.waitForRegistration !== false) {
    await registeredSession(sender, session.sessionManager.getSessionId());
  }
  return {
    session,
    runtime,
    dispose,
    faux,
    events,
    errors,
    sender,
    sends,
    contextRequest: (channel: string, request: Readonly<Record<string, unknown>>) => {
      assertDefined(intercomEvents);
      let response: unknown;
      intercomEvents.emit(channel, {
        ...request,
        respond: (value: unknown) => {
          response = value;
        },
      });
      return record(response);
    },
    context: () => {
      assertDefined(ctx);
      return ctx;
    },
    visible: (id: string) =>
      session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom_message")
        .filter((entry) => inboundId(entry) === id),
    settled: () => events.filter((event) => event.type === "sdk.agent_settled").length,
    send: async (
      id: string,
      input: ReadonlyInput<
        Omit<Parameters<InstanceType<typeof IntercomClient>["send"]>[1], "messageId">
      > = {
        text: `message:${id}`,
      },
    ) => {
      await registeredSession(sender, session.sessionManager.getSessionId());
      sends.push(id);
      const receipt = await sender.send(name, { ...input, messageId: id });
      assert.equal(receipt.accepted, true, JSON.stringify(receipt));
      return receipt;
    },
    status: async () => {
      const tool = registeredTool(session, "intercom");
      return JSON.stringify(
        await tool.execute("fixture-status", { action: "status" }, new AbortController().signal),
      );
    },
  };
}

nodeTest(
  "native project leads include a busy main on a cold first prompt, with no solo wake",
  async (t) => {
    const cwd = path.join(root, "cold");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "tracked.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "tracked.ts"]);
    const release = gate(t);
    const busy = await makeSession(t, "busy-lead", { cwd });
    busy.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
    const running = busy.session.prompt("Change tracked.ts");
    await waitFor(() => busy.faux.state.callCount === 1, "existing lead working");
    const fresh = await makeSession(t, "fresh-lead", { cwd, waitForRegistration: false });
    let seen = "";
    fresh.faux.setResponses([
      ({ messages }) => {
        seen = JSON.stringify(messages);
        return fauxAssistantMessage("Done.");
      },
    ]);
    await fresh.session.prompt("Check the implementation.");
    assert.match(seen, /busy-lead/);
    assert.match(seen, /tracked\.ts/);
    const queued = await makeSession(t, "queued-lead", {
      cwd,
      configure(pi) {
        pi.on("before_agent_start", () => {
          pi.sendMessage(
            { customType: "fixture-update", content: "Queued steering", display: false },
            { deliverAs: "steer" },
          );
        });
      },
    });
    const observed: string[] = [];
    queued.faux.setResponses(
      [1, 2].map(() => (context: TranscriptContext) => {
        observed.push(JSON.stringify(context.messages));
        return fauxAssistantMessage("Processed.");
      }),
    );
    await queued.session.prompt("Continue.");
    release.resolve();
    await running;
    assert.equal(observed.length, 1);
    assert.match(observed[0] ?? "", /Queued steering/);
    assert.match(observed[0] ?? "", /busy-lead/);
    assert.equal(busy.faux.state.callCount, 1);
    assert.deepEqual([...fresh.errors, ...busy.errors], []);
  },
);

nodeTest(
  "native project leads exchange tracked paths before the first model request with a ready peer",
  async (t) => {
    const cwd = path.join(root, "first-request");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "mine.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "mine.ts"]);
    const { resolveSessionGitContext } = await import("../../src/pi-intercom/session-targets.ts");
    const witness = new IntercomClient();
    await witness.connect({
      ...(await resolveSessionGitContext(cwd)),
      name: "ready-peer",
      model: "fixture",
      incarnation: randomUUID(),
    });
    t.after(() => witness.disconnect());
    witness.updatePresence({ leadPaths: ["theirs.ts"] });
    await witness.projectLeads(true);
    const first = await makeSession(t, "first-request-lead", { cwd });
    let seen = "";
    let published = "";
    first.faux.setResponses([
      async ({ messages }) => {
        seen = JSON.stringify(messages);
        await executeIntercom(first, { action: "list" });
        published = JSON.stringify(await witness.projectLeads(true));
        return fauxAssistantMessage("Done.");
      },
    ]);
    await first.session.prompt("Edit mine.ts.");
    assert.match(seen, /ready-peer/);
    assert.match(seen, /theirs\.ts/);
    assert.match(published, /mine\.ts/);
  },
);

nodeTest(
  "native project leads include waiting mains and follow cwd and session changes",
  async (t) => {
    const cwd = path.join(root, "waiting");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    writeFileSync(path.join(cwd, "waiting.ts"), "");
    execFileSync("git", ["-C", cwd, "add", "waiting.ts"]);
    let api: ExtensionAPI | undefined;
    let detected = false;
    const waiting = await makeSession(t, "waiting-lead", {
      cwd,
      configure(pi) {
        api = pi;
        registerNativeExecutionCwdOwner(pi);
        pi.events.on("pi-subagents:children-active", (active) => {
          detected = active === true;
        });
      },
    });
    assertDefined(api);
    const context = waiting.context();
    const owner = context.sessionManager.getSessionId();
    const base = path.join(root, "active-runs");
    const launch = { ...usageLaunch(path.join(root, "child.jsonl")), owner, createdAt: Date.now() };
    const run = path.join(base, launch.id);
    writeRunFile(path.join(run, "launch.json"), launch);
    const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const exited = once(actor, "exit");
    t.after(async () => {
      actor.stdin.end();
      await exited;
    });
    await once(actor, "spawn");
    assertDefined(actor.pid);
    writeRunFile(path.join(run, "actor.lock/process.json"), {
      ...ownIdentity(actor.pid),
      token: "working",
    });
    const coordinator = new CompletionCoordinator(api, new BackgroundReporter(() => context), () =>
      assert.fail("headless"),
    );
    t.after(() => coordinator.close());
    coordinator.start({ base, owner, agentDir, context, host: undefined });
    coordinator.scan();
    await waitFor(() => detected, "active child inventory");
    waiting.faux.setResponses([fauxAssistantMessage("Waiting.")]);
    await waiting.session.prompt("Change waiting.ts");
    const mover = await makeSession(t, "moving-lead", {
      cwd,
      configure: registerNativeExecutionCwdOwner,
    });
    const capture: string[] = [];
    mover.faux.setResponses([
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage([fauxToolCall("change_dir", { path: root })], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage("Changed.");
      },
      ({ messages }) => {
        capture.push(JSON.stringify(messages));
        return fauxAssistantMessage("New session.");
      },
    ]);
    await mover.session.prompt("Work in the other project.");
    await mover.runtime.newSession();
    await mover.runtime.session.prompt("Fresh.");
    assert.match(capture[0] ?? "", /waiting-lead/);
    assert.match(capture[0] ?? "", /waiting\.ts/);
    assert.match(capture[1] ?? "", /no other active/i);
    assert.match(capture[2] ?? "", /waiting-lead/);
    assert.doesNotMatch(capture[2] ?? "", /no other active/i);
    assert.equal(waiting.faux.state.callCount, 1);
    // With no active peer in A, the paths are still deferred. A custom wake
    // after an idle /cwd must not resolve them into project B.
    const destination = path.join(root, "different");
    execFileSync("git", ["init", "-q", "-b", "main", destination]);
    waiting.faux.setResponses([fauxAssistantMessage("Waiting again.")]);
    const gitTrace = path.join(root, "idle-git-trace");
    const prior = process.env.GIT_TRACE;
    process.env.GIT_TRACE = gitTrace;
    try {
      await waiting.session.prompt("Edit waiting.ts.");
    } finally {
      if (prior === undefined) {
        delete process.env.GIT_TRACE;
      } else {
        process.env.GIT_TRACE = prior;
      }
    }
    assert.doesNotMatch(existsSync(gitTrace) ? readFileSync(gitTrace, "utf8") : "", /ls-files/);
    await mover.dispose();
    await waiting.session.prompt(`/cwd ${destination}`);
    api.events.emit("pi-change-working-dir:execution-cwd-changed", {
      sessionManager: context.sessionManager,
      cwd: destination,
    });
    await waitFor(
      async () =>
        (await fixtureClient.listSessions()).some(
          (row) => row.name === "waiting-lead" && row.cwd === destination && row.status === "idle",
        ),
      "waiting lead moved without another prompt",
    );
    const neighbor = await makeSession(t, "destination-lead", { cwd: destination });
    const atDestination: string[] = [];
    const captureNeighbor = ({ messages }: TranscriptContext) => {
      atDestination.push(JSON.stringify(messages));
      return fauxAssistantMessage("Seen.");
    };
    neighbor.faux.setResponses([captureNeighbor, captureNeighbor]);
    await neighbor.session.prompt("Start here.");
    assert.equal(waiting.faux.state.callCount, 2);
    const release = gate(t);
    waiting.faux.setResponses([
      async () => {
        await release.promise;
        return fauxAssistantMessage("Received.");
      },
    ]);
    await waiting.send("moved-wake");
    await waitFor(() => waiting.faux.state.callCount === 3, "custom wake after moving");
    await neighbor.session.prompt("Continue here.");
    release.resolve();
    await waiting.session.waitForIdle();
    assert.equal(atDestination.length, 2);
    for (const request of atDestination) {
      assert.match(request, /waiting-lead/);
      assert.doesNotMatch(request, /waiting\.ts/);
    }
    assert.deepEqual([...waiting.errors, ...mover.errors], []);
  },
);

nodeTest(
  "native project leads retry a failed snapshot only on the next continuing turn",
  async (t) => {
    const cwd = path.join(root, "retry-leads");
    execFileSync("git", ["init", "-q", "-b", "main", cwd]);
    const lead = await makeSession(t, "retrying-lead", { cwd });
    const peer = await makeSession(t, "arriving-lead", { cwd });
    const finish = gate(t);
    peer.faux.setResponses([
      async () => {
        await finish.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
    const check = () =>
      fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
        stopReason: "toolUse",
      });
    const requests: string[] = [];
    let queries = 0;
    let arriving: Promise<void> | undefined;
    lead.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        arriving = peer.session.prompt("Begin.");
        await waitFor(() => peer.faux.state.callCount === 1, "new lead active");
        await executeIntercom(peer, { action: "list" });
        const original: unknown = Reflect.get(net.Socket.prototype, "write");
        assert.ok(typeof original === "function");
        t.mock.method(
          net.Socket.prototype,
          "write",
          function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
            const chunk = args[0];
            if (
              Buffer.isBuffer(chunk) &&
              chunk.subarray(4).toString().includes('"projectLeads":true')
            ) {
              queries++;
              if (queries === 1) {
                throw new Error("Transient project list failure");
              }
            }
            const result: unknown = Reflect.apply(original, this, args);
            return result === true;
          },
        );
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return check();
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return fauxAssistantMessage("Done.");
      },
    ]);
    await lead.session.prompt("Begin.");
    finish.resolve();
    await arriving;
    assert.equal(queries, 2);
    assert.equal(requests.length, 4);
    assert.doesNotMatch(requests[0] ?? "", /agree on ownership/);
    assert.doesNotMatch(requests[1] ?? "", /agree on ownership/);
    assert.match(requests[2] ?? "", /agree on ownership/);
    assert.equal(requests[3]?.match(/agree on ownership/g)?.length, 1);
    assert.deepEqual([...lead.errors, ...peer.errors], []);
  },
);

nodeTest("native project leads see concurrent starts on the next natural request", async (t) => {
  const cwd = path.join(root, "simultaneous");
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  writeFileSync(path.join(cwd, "shared.ts"), "");
  execFileSync("git", ["-C", cwd, "add", "shared.ts"]);
  const one = await makeSession(t, "alpha-lead", { cwd });
  const two = await makeSession(t, "beta-lead", { cwd });
  const release = gate(t);
  const finished = gate(t);
  const requests: string[] = [];
  const next: string[] = [];
  for (const peer of [one, two]) {
    peer.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        await release.promise;
        return fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
          stopReason: "toolUse",
        });
      },
      async ({ messages }) => {
        next.push(JSON.stringify(messages));
        await finished.promise;
        return fauxAssistantMessage("Done.");
      },
    ]);
  }
  const runs = [one, two].map(({ session }) => session.prompt("Edit shared.ts."));
  await waitFor(() => requests.length === 2, "both leads received their first request");
  release.resolve();
  await waitFor(() => next.length === 2, "both leads continued naturally");
  finished.resolve();
  await Promise.all(runs);
  // The first request can leave before the other presence reaches the broker.
  // A later prompt must see it without a grace period for sessions to arrive.
  const informed = requests.filter((request) => request.includes("agree on ownership"));
  assert.ok(informed.length >= 1);
  for (const request of [...informed, ...next]) {
    assert.match(request, /agree on ownership via Intercom before delegating/);
    assert.match(request, /Otherwise proceed silently/);
    assert.equal(request.match(/shared\.ts/g)?.length, 2);
  }
});

nodeTest(
  "native project leads see only active work across worktrees at natural boundaries",
  async (t) => {
    const cwd = path.join(root, "lead-repo");
    const linked = path.join(root, "lead-worktree");
    const clone = path.join(root, "lead-clone");
    const git = (...args: string[]) =>
      execFileSync("git", ["-C", cwd, ...args], { stdio: "ignore" });
    mkdirSync(path.join(cwd, "src"), { recursive: true });
    git("init", "-q", "-b", "main");
    writeFileSync(path.join(cwd, "src/reader.ts"), "");
    writeFileSync(path.join(cwd, "src/view.ts"), "");
    writeFileSync(path.join(cwd, "src/client.ts"), "");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial");
    git("worktree", "add", "-qb", "view", linked);
    git("clone", "-q", ".", clone);
    writeFileSync(path.join(cwd, "secret.txt"), "");
    const first = await makeSession(t, "reader-lead", { cwd });
    const next = await makeSession(t, "view-lead", { cwd: path.join(linked, "src") });
    const idle = await makeSession(t, "unrelated-idle", { cwd });
    const other = await makeSession(t, "other-clone", { cwd: clone });
    const parent = first.session.sessionManager.getSessionId();
    const child = await makeSession(t, "reader-child", {
      cwd,
      lineage: { rootSessionId: parent, parentSessionId: parent },
    });
    const finish = gate(t);
    const proceed = gate(t);
    const leave = gate(t);
    const check = () =>
      fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
        stopReason: "toolUse",
      });
    const requests: string[] = [];
    const capture = (context: TranscriptContext) => {
      requests.push(JSON.stringify(context.messages));
    };
    first.faux.setResponses([
      async (context) => {
        capture(context);
        await proceed.promise;
        return check();
      },
      (context) => {
        capture(context);
        return check();
      },
      async (context) => {
        capture(context);
        await leave.promise;
        return check();
      },
      (context) => {
        capture(context);
        return fauxAssistantMessage("Done.");
      },
    ]);
    let joining = "";
    next.faux.setResponses([
      async (context) => {
        joining = JSON.stringify(context.messages);
        await finish.promise;
        return fauxAssistantMessage("Finished.");
      },
    ]);
    const held = async () => {
      await finish.promise;
      return fauxAssistantMessage("Finished.");
    };
    child.faux.setResponses([held]);
    other.faux.setResponses([held]);
    const unrelated = [child, other].map(({ session }) => session.prompt("Update src/view.ts."));
    await waitFor(
      () => child.faux.state.callCount === 1 && other.faux.state.callCount === 1,
      "other runs started",
    );
    await executeIntercom(first, { action: "claim", message: "Reader ownership" });
    const running = first.session.prompt(
      "Private brief: edit `src/reader.ts:20`, not secret.txt or src/missing.ts. Check src/ and client.ts.",
    );
    await waitFor(() => requests.length === 1, "solo lead started");
    const arriving = next.session.prompt("Update `view.ts`.");
    await waitFor(() => joining !== "", "arriving lead started");
    const publiclyListed = await fixtureClient.listSessions();
    proceed.resolve();
    await waitFor(() => requests.length === 3, "lead continued with unchanged peers");
    finish.resolve();
    await Promise.all([arriving, ...unrelated]);
    await waitFor(
      async () =>
        (await fixtureClient.listSessions()).some(
          (row) => row.name === "view-lead" && row.status === "idle",
        ),
      "peer settled",
    );
    leave.resolve();
    await running;
    const lead = publiclyListed.find((row) => row.name === "reader-lead");
    assertDefined(lead);
    assert.doesNotMatch(JSON.stringify(publiclyListed), /reader\.ts|view\.ts/);
    assert.doesNotMatch(requests[0] ?? "", /view-lead|unrelated-idle|other-clone|reader-child/);
    assert.ok(joining.includes(lead.id));
    assert.match(joining, /reader-lead/);
    assert.match(joining, /Reader ownership/);
    assert.match(joining, /src\/reader\.ts/);
    assert.doesNotMatch(joining, /client\.ts/);
    assert.doesNotMatch(
      joining,
      /Private brief|secret\.txt|missing\.ts|unrelated-idle|other-clone|reader-child/,
    );
    assert.match(requests[1] ?? "", /view-lead/);
    assert.match(requests[1] ?? "", /src\/view\.ts/);
    assert.equal(requests[2]?.match(/src\/view\.ts/g)?.length, 1);
    assert.match(requests[3] ?? "", /no other active/i);
    const notices = first.session.sessionManager
      .getBranch()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "intercom-project-leads",
      );
    assert.equal(notices.length, 2);
    assert.ok(notices.every((entry) => entry.type === "custom_message" && !entry.display));
    assert.equal(idle.faux.state.callCount, 0);
    for (const peer of [first, next, child, idle, other]) {
      assert.deepEqual(peer.errors, []);
    }
  },
);

nodeTest(
  "native project leads match clones and explicit work, not folder names or paths",
  async (t) => {
    const make = async (name: string, url: string, branch = "main") => {
      const cwd = path.join(root, name, "shared");
      execFileSync("git", ["init", "-q", "-b", branch, cwd]);
      execFileSync("git", ["-C", cwd, "remote", "add", "origin", url]);
      writeFileSync(path.join(cwd, "README.md"), "");
      execFileSync("git", ["-C", cwd, "add", "README.md"]);
      return makeSession(t, name, { cwd });
    };
    const clone = await make("clone-lead", "git@github.com:demo/core.git");
    const issue = await make("issue-lead", "https://github.com/demo/mobile.git");
    const branch = await make("branch-lead", "https://github.com/demo/web", "feat/ABC-34-work");
    const dependency = await make("dependency-lead", "ssh://git@github.com/demo/service.git");
    const pr = await make("pr-lead", "https://github.com/demo/cli");
    const other = await make("unrelated-lead", "https://github.com/other/core", "feat/UTF-8-files");
    const here = await make("here-lead", "https://user:private-token@github.com/Demo/Core.git");
    const peers = [clone, issue, dependency, pr, branch, other];
    const finish = gate(t);
    for (const peer of peers) {
      peer.faux.setResponses([
        async () => {
          await finish.promise;
          return fauxAssistantMessage("Done.");
        },
      ]);
    }
    await executeIntercom(issue, { action: "claim", message: "MOB-421 mobile release" });
    await executeIntercom(here, { action: "claim", message: "UTF-8 normalization" });
    const runs = peers.map((peer) =>
      peer.session.prompt(
        `Private-brief: update README.md. Keep UTF-8 and ISO-8601. ${peer === pr ? "Review https://github.com/demo/lib/pull/52" : "See https://github.com/demo/handbook/blob/main/docs.md"}`,
      ),
    );
    await waitFor(() => peers.every((peer) => peer.faux.state.callCount === 1), "active projects");
    let seen = "";
    here.faux.setResponses([
      ({ messages }) => {
        seen = JSON.stringify(messages);
        return fauxAssistantMessage("Seen.");
      },
    ]);
    await here.session.prompt(
      "Fix MOB-421 in the mobile client; depends on demo/service and demo/lib#52. See https://linear.app/demo/issue/ABC-34 and https://github.com/demo/handbook/blob/main/docs.md. Read UTF-8 files with ISO-8601 dates.",
    );
    finish.resolve();
    await Promise.all(runs);
    for (const name of ["clone-lead", "issue-lead", "branch-lead", "dependency-lead", "pr-lead"]) {
      assert.ok(seen.includes(name), name);
    }
    assert.doesNotMatch(seen, /unrelated-lead|README\.md|Private-brief|private-token/);
    assert.doesNotMatch(
      JSON.stringify(await fixtureClient.listSessions()),
      /private-token|leadSignals/,
    );
  },
);

nodeTest(
  "native project leads keep large pasted inventories out of oversized frames",
  async (t) => {
    const cwd = path.join(root, "inventory-lead");
    execFileSync("git", ["init", "-q", "-b", "feat/INV-32-work", cwd]);
    execFileSync("git", [
      "-C",
      cwd,
      "remote",
      "add",
      "origin",
      "git@github.com:demo/inventory.git",
    ]);
    const lead = await makeSession(t, "inventory-lead", { cwd });
    const reader = new IntercomClient();
    await reader.connect({ name: "device-reader", cwd: root, model: "remote-cli" });
    t.after(() => reader.disconnect());
    const snapshots: (SessionInfo[] | undefined)[] = [];
    const capture = async () => {
      await executeIntercom(lead, { action: "list" });
      snapshots.push(await reader.projectLeads(true));
      return fauxAssistantMessage("Processed.");
    };
    lead.faux.setResponses([capture, capture, capture]);
    const inventory = Array.from({ length: 16_000 }, (_, i) => `a/b#${i + 1}`);
    await lead.session.prompt("Fix MOB-421; start with the inventory.");
    await executeIntercom(lead, { action: "claim", message: "MOB-421 mobile release" });
    // Exercise both the old single-row export cliff and a larger inventory.
    await lead.session.prompt(inventory.slice(0, 15_648).join("\n"));
    await lead.session.prompt(inventory.join("\n"));
    assert.deepEqual(lead.errors, []);
    assert.equal(lead.faux.state.callCount, 3);
    const ticket = hash("sha256", "MOB-421", "hex");
    assert.deepEqual(at(snapshots[0], "0", "leadSignals", "refs"), [ticket]);
    const first = hash("sha256", `${hash("sha256", "github.com/a/b", "hex")}#1`, "hex");
    for (const sessions of snapshots.slice(1)) {
      const signals = record(at(sessions, "0", "leadSignals"));
      assert.equal(signals.repo, hash("sha256", "github.com/demo/inventory", "hex"));
      assert.deepEqual(signals.hints, [hash("sha256", "INV-32", "hex"), ticket]);
      assert.equal(array(signals.refs)[0], first);
      const frame = { type: "sessions", requestId: randomUUID(), more: true, sessions };
      const bytes = Buffer.byteLength(JSON.stringify(frame));
      assert.ok(bytes <= MAX_FRAME_SIZE_BYTES);
      assert.ok(bytes + JSON.stringify(first).length + 1 > MAX_FRAME_SIZE_BYTES);
    }
    assert.deepEqual(snapshots[1], snapshots[2]);
  },
);

nodeTest(
  "native guarded admission rejects withdrawn input without cancelling admitted work",
  async (t) => {
    const toolGate = gate(t);
    let toolStarted = false;
    const actualNamespace = text(process.env.PI_INTERCOM_RUNTIME_DIR);
    const actualSocket = getBrokerSocketPath();
    const proxyNamespace = path.join(actualNamespace, "p");
    process.env.PI_INTERCOM_RUNTIME_DIR = proxyNamespace;
    const socketPath = prepareBrokerSocketPath();
    const sockets: net.Socket[] = [];
    const held: Array<{ socket: net.Socket; frame: unknown }> = [];
    const heldReads: Array<{ socket: net.Socket; frame: unknown }> = [];
    let hold = false;
    let holdReads = false;
    const proxy = net.createServer((socket) => {
      const upstream = net.connect(actualSocket);
      sockets.push(socket, upstream);
      socket.pipe(upstream);
      upstream.on(
        "data",
        createMessageReader(
          (frame) => {
            if (holdReads && at(frame, "type") === "last_request") {
              heldReads.push({ socket, frame });
            } else if (hold && at(frame, "type") === "message") {
              held.push({ socket, frame });
            } else {
              writeMessage(socket, frame);
            }
          },
          (error) => {
            socket.destroy(error);
          },
        ),
      );
      socket.on("error", () => {
        upstream.destroy();
      });
      upstream.on("error", () => {
        socket.destroy();
      });
      socket.on("close", () => {
        upstream.destroy();
      });
    });
    await new Promise<void>((resolve) => {
      proxy.listen(socketPath, resolve);
    });
    chmodSync(socketPath, 0o600);
    t.after(async () => {
      await receiver.dispose();
      await receiver.sender.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        proxy.close(() => resolve());
      });
    });
    let receiver: Awaited<ReturnType<typeof makeSession>>;
    try {
      receiver = await makeSession(t, "guarded-recipient", {
        waitForRegistration: false,
        configure(pi) {
          pi.registerTool({
            name: "hold_guard",
            label: "Hold guard",
            description: "Fixture gate",
            parameters: Type.Object({}),
            async execute() {
              toolStarted = true;
              await toolGate.promise;
              return { content: [{ type: "text", text: "released" }], details: {} };
            },
          });
        },
      });
      const connected = await executeIntercom(receiver, { action: "list" });
      assert.notEqual(connected.isError, true, JSON.stringify(connected));
      await registeredSession(receiver.sender, receiver.session.sessionManager.getSessionId());
    } finally {
      process.env.PI_INTERCOM_RUNTIME_DIR = actualNamespace;
    }
    const query = () => receiver.contextRequest("pi-intercom:context-query", { version: 1 });
    const original = query();
    assert.equal(original.rootSessionId, receiver.session.sessionManager.getSessionId());
    assert.equal(original.guardedDelivery, 1);
    const consent = (revision: string | null, target = query()) =>
      receiver.contextRequest("pi-intercom:application-guard", { version: 1, target, revision });
    const snapshot = consent("consent-1");
    assert.equal(snapshot.applicationGuard, "consent-1");
    await waitFor(
      async () =>
        (await receiver.sender.listSessions()).some(
          (info) => info.id === snapshot.peerId && info.applicationGuard === "consent-1",
        ),
      "consent advertised",
    );
    const guard = {
      rootSessionId: text(snapshot.rootSessionId),
      peerId: text(snapshot.peerId),
      incarnation: text(snapshot.incarnation),
      applicationGuard: "consent-1",
    };
    hold = true;
    const receipt = await receiver.sender.send(guard.peerId, {
      messageId: "in-flight-old-consent",
      text: "not admitted",
      guard,
    });
    assert.equal(receipt.delivered, true, "broker acceptance precedes recipient admission");
    await waitFor(() => held.length > 0, "real forwarded broker frame");
    assert.equal(consent(null).applicationGuard, undefined);
    assert.equal(consent("consent-2").applicationGuard, "consent-2");
    hold = false;
    for (const pending of held) {
      writeMessage(pending.socket, pending.frame);
    }
    const commandId = "12345678-1234-1234-1234-123456789abc";
    const commandText = "  Original sender 日本語 😀 e\u0301 é\n\tKeep spacing.  ";
    const commandFingerprint = "9".repeat(64);
    await waitFor(
      async () =>
        (await receiver.sender.listSessions()).some(
          (info) => info.id === guard.peerId && info.applicationGuard === "consent-2",
        ),
      "new consent advertised",
    );
    receiver.faux.setResponses([
      fauxAssistantMessage("Fresh guard handled"),
      fauxAssistantMessage(fauxToolCall("hold_guard", {}), { stopReason: "toolUse" }),
      fauxAssistantMessage("Current work done"),
    ]);
    await receiver.sender.send(guard.peerId, {
      messageId: "fresh-guard",
      text: commandText,
      guard: { ...guard, applicationGuard: "consent-2" },
      replyHint: { tool: "publish_reply", commandId, commandFingerprint },
    });
    await waitFor(
      () => receiver.visible("fresh-guard").length === 1 && receiver.session.isIdle,
      "recipient publication barrier",
    );
    assert.equal(receiver.visible("in-flight-old-consent").length, 0);
    assert.ok(
      !receiver.session.sessionManager
        .getEntries()
        .some((entry) => at(entry, "data", "entry", "message", "id") === "in-flight-old-consent"),
    );
    assert.match(
      text(at(receiver.visible("fresh-guard")[0], "content")),
      /publish_reply with commandId 12345678-1234-1234-1234-123456789abc/,
    );
    assert.doesNotMatch(await receiver.status(), /pending_asks:1/);
    assert.equal(receiver.faux.state.callCount, 1);
    const running = receiver.session.prompt("Start fixture work");
    await waitFor(() => toolStarted, "native tool execution before admission");
    assert.equal(
      (
        await receiver.sender.send(guard.peerId, {
          messageId: "admitted-before-withdrawal",
          text: "owned before withdrawal",
          guard: { ...guard, applicationGuard: "consent-2" },
        })
      ).delivered,
      true,
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 1"),
      "original owner admission checkpoint",
    );
    assert.equal(consent(null).applicationGuard, undefined);
    await waitFor(
      async () =>
        (await receiver.sender.listSessions()).some(
          (info) => info.id === guard.peerId && info.applicationGuard === undefined,
        ),
      "withdrawal advertised after admission",
    );
    assert.equal(
      (
        await receiver.sender.send(guard.peerId, {
          messageId: "new-after-withdrawal",
          text: "not newly admitted",
          guard: { ...guard, applicationGuard: "consent-2" },
        })
      ).accepted,
      false,
    );
    toolGate.resolve();
    await running;
    await waitFor(
      () => receiver.visible("admitted-before-withdrawal").length === 1,
      "original owner places its admitted input once",
    );
    assert.equal(receiver.visible("new-after-withdrawal").length, 0);
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(provenance(receiver, "in-flight-old-consent"), { error: "receipt_not_found" });
    const received = record(provenance(receiver, "fresh-guard").receipt);
    assert.equal(received.version, 1);
    assert.equal(received.rootSessionId, guard.rootSessionId);
    assert.equal(received.messageId, "fresh-guard");
    assert.equal(record(received.sender).peerId, receiver.sender.sessionId);
    assert.equal(
      received.textSha256,
      "d3ab0909aef5d0126534b0b8aa180f8de20568930bdd76d5d46aa77b570d93c8",
    );
    assert.deepEqual(received.guard, { ...guard, applicationGuard: "consent-2" });
    assert.deepEqual(received.replyHint, { tool: "publish_reply", commandId, commandFingerprint });
    assert.equal(received.nativeHandoff, true);
    assert.equal(received.placementEntryId, receiver.visible("fresh-guard")[0]?.id);
    assert.equal(received.discarded, false);
    assert.equal(received.text, undefined);
    assert.equal(received.bodyText, undefined);
    holdReads = true;
    const relayed = receiver.sender.receipt(guard.peerId, {
      rootSessionId: guard.rootSessionId,
      messageId: "fresh-guard",
    });
    await waitFor(() => heldReads.length === 1, "broker receipt query token");
    const [heldRead] = heldReads;
    assert.ok(heldRead !== undefined, "expected one held broker read");
    const token = text(at(heldRead.frame, "requestId"));
    fixtureClient.respondLast(token, { error: "forged receipt from a different peer" });
    await fixtureClient.listSessions(); // Same-socket response proves the forgery was processed.
    holdReads = false;
    writeMessage(heldRead.socket, heldRead.frame);
    const relayedReceipt = record(record(await relayed).receipt);
    assert.equal(relayedReceipt.messageId, "fresh-guard");
    assert.equal(
      relayedReceipt.textSha256,
      "d3ab0909aef5d0126534b0b8aa180f8de20568930bdd76d5d46aa77b570d93c8",
    );
    assert.deepEqual(
      receiver.contextRequest("pi-intercom:provenance-query", {
        version: 99,
        rootSessionId: guard.rootSessionId,
        messageId: "fresh-guard",
      }),
      { error: "publication_unavailable" },
    );
    assert.deepEqual(provenance(receiver, "fresh-guard", "another-root"), {
      error: "publication_unavailable",
    });
    assert.deepEqual(receiver.contextRequest("pi-intercom:context-query", { version: 99 }), {
      error: "unsupported_version",
    });
    await receiver.session.reload();
    await waitFor(() => query().connected === true, "reloaded context registration");
    const reloaded = query();
    assert.equal(reloaded.rootSessionId, original.rootSessionId);
    assert.notEqual(reloaded.incarnation, original.incarnation);
    assert.equal(consent("stale-consent", snapshot).error, "context_changed");
    assert.equal(
      (
        await receiver.sender.send(text(reloaded.peerId), {
          messageId: "stale-after-reload",
          text: "not rerouted",
          guard,
        })
      ).accepted,
      false,
    );
    await receiver.runtime.newSession();
    await waitFor(() => query().connected === true, "new native session registration");
    assert.notEqual(query().rootSessionId, reloaded.rootSessionId);
    assert.notEqual(query().incarnation, reloaded.incarnation);
    assert.equal(consent("stale-root", reloaded).error, "context_changed");
    assert.equal(
      (
        await receiver.sender.send(guard.peerId, {
          messageId: "stale-after-switch",
          text: "must not follow the name",
          guard,
        })
      ).accepted,
      false,
    );
    assert.equal(receiver.faux.state.callCount, 3, "fresh guard plus explicit fixture turn run");
    assert.equal(receiver.visible("admitted-before-withdrawal").length, 1);
    assert.deepEqual(receiver.errors, []);
    await receiver.dispose();
  },
);

nodeTest("native session renaming after startup updates its broker target", async (t) => {
  const receiver = await makeSession(t, "rename-before");
  receiver.faux.setResponses([fauxAssistantMessage("Noted")]);
  const registered = observedSession(
    await receiver.sender.listSessions(),
    (peer) => peer.name === "rename-before",
  );
  receiver.session.setSessionName("rename-after");
  await waitFor(
    async () => (await receiver.sender.listSessions()).some((peer) => peer.name === "rename-after"),
    "renamed broker target",
  );
  const peers = await receiver.sender.listSessions();
  assert.equal(
    peers.find((peer) => peer.name === "rename-after")?.id,
    registered.id,
    "renaming retains the same registered owner",
  );
  assert.ok(!peers.some((peer) => peer.name === "rename-before"));
  const receipt = await receiver.sender.send("rename-after", {
    text: "Renamed target",
    messageId: "renamed-steer",
  });
  assert.equal(receipt.accepted, true);
  await waitFor(
    () => receiver.visible("renamed-steer").length === 1 && receiver.session.isIdle,
    "delivery under the updated name",
  );
  assert.equal(receiver.faux.state.callCount, 1);
  assert.deepEqual(receiver.errors, []);
});

nodeTest(
  "native steady receipts do not rescan old history and still survive tree navigation",
  async (t) => {
    const receiver = await makeSession(t, "incremental-receipts");
    receiver.faux.setResponses(Array.from({ length: 14 }, () => fauxAssistantMessage("Handled")));
    const manager = receiver.session.sessionManager;
    const historicalIds = new Set<string>();
    for (let index = 0; index < 1_024; index++) {
      historicalIds.add(
        manager.appendCustomMessageEntry("intercom_message", `old receipt ${index}`, false, {
          message: { id: `old-${index}` },
        }),
      );
    }
    const branchPoint = manager.getLeafId();
    const readEntry = manager.getEntry.bind(manager),
      restored = new Set<string>();
    const recoveryRead = t.mock.method(manager, "getEntry", (id: string) => {
      if (historicalIds.has(id)) {
        restored.add(id);
      }
      return readEntry(id);
    });
    const readsAtInput: number[] = [];
    let servicingInput = true,
      input: NodeJS.Immediate;
    const serviceInput = () => {
      readsAtInput.push(restored.size);
      if (servicingInput) {
        input = setImmediate(serviceInput);
      }
    };
    input = setImmediate(serviceInput);
    try {
      await receiver.session.reload();
    } finally {
      servicingInput = false;
      clearImmediate(input);
      recoveryRead.mock.restore();
    }
    assert.equal(restored.size, historicalIds.size, "every historical receipt is restored");
    assert.ok(
      readsAtInput.some((count) => count > 0 && count < historicalIds.size),
      "input must run during receipt restoration",
    );
    await waitFor(
      async () =>
        (await receiver.sender.listSessions()).some((peer) => peer.name === "incremental-receipts"),
      "registration after receipt restore",
    );
    const entriesBefore = manager.getEntries();
    const oldIds = new Set(entriesBefore.map((entry: { readonly id: string }) => entry.id));
    let fullReads = 0,
      oldLookups = 0,
      lookups = 0;
    const readAll = manager.getEntries.bind(manager),
      readOne = manager.getEntry.bind(manager);
    // Count extension reads, not Pi's canonical-context projection on each append.
    const observedManager = new Proxy(manager, {
      get(target, key) {
        if (key === "getEntries") {
          return () => {
            fullReads++;
            return readAll();
          };
        }
        if (key === "getEntry") {
          return (id: string) => {
            lookups++;
            if (oldIds.has(id)) {
              oldLookups++;
            }
            return readOne(id);
          };
        }
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function") {
          return value;
        }
        return (...args: readonly unknown[]) => {
          const result: unknown = Reflect.apply(value, target, args);
          return result;
        };
      },
    });
    t.mock.getter(receiver.context(), "sessionManager", () => observedManager);
    for (let index = 0; index < 12; index++) {
      const id = `new-${index}`;
      // Observe each native receipt before admitting the next message.
      await receiver.send(id, { text: `steer ${index}` });
      // Receipt indexing is checked after each ordered send.
      await waitFor(
        () =>
          receiver.events.some((event) => event.type === "sdk.message_end" && event.id === id) &&
          receiver.session.isIdle,
        "native receipt",
      );
    }
    t.diagnostic(
      `1,024 historical receipts; 12 deliveries; full history reads: ${fullReads}; old entry lookups: ${oldLookups}; total lookups: ${lookups}.`,
    );
    assert.equal(fullReads, 0, "steady inbound reconciliation must not load the old entry list");
    assert.ok(oldLookups <= 1, "the receipt cursor must stop at the already visited boundary");
    assert.equal(receiver.faux.state.callCount, 12);
    t.mock.restoreAll();
    assert.match(await receiver.status(), /Pending inbound messages: 0/);

    assertDefined(branchPoint);
    await receiver.session.navigateTree(branchPoint, { summarize: false });
    const priorBranchReceipt = record(provenance(receiver, "new-0").receipt);
    assert.equal(priorBranchReceipt.rootSessionId, manager.getSessionId());
    assert.equal(priorBranchReceipt.placementEntryId, receiver.visible("new-0")[0]?.id);
    assert.equal(
      receiver.faux.state.callCount,
      12,
      "original-root receipt reads survive branch navigation",
    );
    await receiver.send("after-branch", { text: "steer on another branch" });
    await waitFor(
      () => receiver.visible("after-branch").length === 1 && receiver.session.isIdle,
      "branched receipt",
    );
    await receiver.session.reload();
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    // Retrying an admitted ID must not duplicate its native receipt, including after reload.
    await receiver.send("after-branch", {
      text: "duplicate same-ID payload must not be delivered again",
    });
    await receiver.send("dedup-barrier", { text: "ordered receive barrier" });
    await waitFor(
      () => receiver.visible("dedup-barrier").length === 1 && receiver.session.isIdle,
      "later receive processed",
    );
    assert.equal(receiver.visible("after-branch").length, 1);
    assert.equal(receiver.faux.state.callCount, 14);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native idle send is visible once and provenance receipts survive sender departure and reload",
  async (t) => {
    const receiver = await makeSession(t, "normal");
    receiver.faux.setResponses([fauxAssistantMessage("Done")]);
    await receiver.send("only");
    await waitFor(() => receiver.settled() === 1, "normal settlement");
    assert.equal(receiver.visible("only").length, 1);
    assert.equal(receiver.faux.state.callCount, 1);
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    const rootSessionId = receiver.session.sessionManager.getSessionId();
    const originalSender = receiver.sender.sessionId;
    await receiver.sender.disconnect();
    await waitFor(
      async () => !(await fixtureClient.listSessions()).some((peer) => peer.id === originalSender),
      "original sender departure",
    );
    const lookup = async () => {
      const peer = await registeredSession(fixtureClient, rootSessionId);
      const result = await fixtureClient.receipt(peer.id, { rootSessionId, messageId: "only" });
      const receipt = record(record(result).receipt);
      assert.equal(receipt.rootSessionId, rootSessionId);
      assert.equal(receipt.messageId, "only");
      assert.equal(record(receipt.sender).peerId, originalSender);
      assert.equal(receipt.placementEntryId, receiver.visible("only")[0]?.id);
      assert.equal(receipt.nativeHandoff, true);
      assert.equal(receipt.queued, false);
      assert.equal(receipt.discarded, false);
      assert.equal(receipt.text, undefined);
    };
    await lookup();
    await receiver.session.reload();
    await lookup();
    assert.deepEqual(provenance(receiver, "missing-command"), { error: "receipt_not_found" });
    assert.equal(
      receiver.faux.state.callCount,
      1,
      "receipt reads and reload create no model turns",
    );
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest("native steer reaches the next tool boundary and deduplicates replayed IDs", async (t) => {
  const toolGate = gate(t);
  let toolStarted = false;
  let initialContext: unknown;
  const seen: string[] = [];
  const receiver = await makeSession(t, "delivery-modes", {
    hasUI: true,
    configure(pi) {
      pi.registerTool({
        name: "hold",
        label: "Hold",
        description: "Fixture gate",
        parameters: Type.Object({}),
        async execute() {
          toolStarted = true;
          await toolGate.promise;
          return { content: [{ type: "text", text: "released" }], details: {} };
        },
      });
    },
  });
  receiver.session.setSteeringMode("all");
  receiver.faux.setResponses([
    (context: unknown) => {
      initialContext = structuredClone(context);
      return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
    },
    (context: unknown) => {
      seen.push(JSON.stringify(context));
      return fauxAssistantMessage("Current work done");
    },
  ]);
  const running = receiver.session.prompt("Start work");
  await waitFor(() => toolStarted, "native tool execution");
  assert.equal((await receiver.send("steer")).delivered, true);
  await receiver.send("steer", { text: "duplicate steer must not appear" });
  assert.equal(
    (await receiver.send("steer-second", { text: "message:steer-second" })).delivered,
    true,
  );
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 2"),
    "all inbound messages",
  );
  const handoff = record(provenance(receiver, "steer").receipt);
  assert.equal(handoff.nativeHandoff, true);
  assert.equal(handoff.placementEntryId, null, "native handoff is not a placement receipt");
  assert.equal(receiver.faux.state.callCount, 1);
  toolGate.resolve();
  await running;
  const [steerFrame] = seen;
  assert.ok(steerFrame !== undefined, "expected steer frame");
  assert.match(steerFrame, /message:steer/);
  assert.match(steerFrame, /message:steer-second/);
  assert.doesNotMatch(steerFrame, /duplicate steer must not appear/);
  const prefix = array(at(initialContext, "messages"));
  assert.ok(prefix.length > 0);
  for (const context of seen) {
    assert.deepEqual(
      array(at(JSON.parse(context), "messages")).slice(0, prefix.length),
      prefix,
      "delivery appends without rewriting the provider's existing prompt prefix",
    );
  }
  for (const id of new Set(receiver.sends)) {
    assert.equal(receiver.visible(id).length, 1, id);
    assert.equal(receiver.visible(id)[0]?.customType, "intercom_message");
  }
  assert.equal(receiver.faux.state.callCount, 2);
  assert.equal(receiver.settled(), 1);
  assert.deepEqual(receiver.errors, []);
});

for (const { count, reload, repeat } of [
  { count: 2, repeat: true },
  { count: 101 },
  { count: 101, reload: true },
]) {
  let suffix = " without replaying appended followers";
  if (reload === true) {
    suffix = " across an in-flight reload";
  } else if (repeat === true) {
    suffix = " through a second abort";
  }
  const progressPrefix = repeat === true ? "Subagent progress update.\n\n" : "";
  const expectedRequests = repeat === true ? 3 : 2;
  nodeTest(`native clearQueue plus abort recovers ${count} messages once${suffix}`, async (t) => {
    const responseGate = gate(t);
    const secondResponseGate = gate(t);
    const releaseSettlement = reload === true ? gate(t) : undefined;
    let recoveryDeferred = false;
    const receiver = await makeSession(
      t,
      `cleared-abort-${count}${reload === true ? "-reload" : ""}`,
      {
        configure(pi) {
          if (releaseSettlement === undefined) {
            return;
          }
          pi.on("agent_settled", async () => {
            if (!recoveryDeferred) {
              recoveryDeferred = true;
              await releaseSettlement.promise;
            }
          });
        },
      },
    );
    receiver.faux.setResponses([
      async () => {
        await responseGate.promise;
        return fauxAssistantMessage("Cancelled response");
      },
      ...(repeat === true
        ? [
            async () => {
              await secondResponseGate.promise;
              return fauxAssistantMessage("Cancelled recovery response");
            },
          ]
        : []),
      fauxAssistantMessage("Recovered all messages"),
    ]);
    const running = receiver.session.prompt("Start abortable work");
    await waitFor(() => receiver.faux.state.callCount === 1, "active provider request");
    const now = Date.now;
    try {
      Date.now = () => now() - (repeat === true ? 120_000 : 0);
      for (let index = 0; index < count; index++) {
        // Populate native handoffs in send order before the clear.
        await receiver.send(`cleared-${index}`, {
          text: `${progressPrefix}message:cleared-${index}`,
        });
      }
    } finally {
      Date.now = now;
    }
    await waitFor(
      async () => (await receiver.status()).includes(`Pending inbound messages: ${count}`),
      "native handoffs",
    );
    if (repeat === true) {
      assert.match(await receiver.status(), /delivered to model queue; not yet consumed/);
      for (const id of receiver.sends) {
        assert.equal(receiver.visible(id).length, 0, "aged handoffs are not yet consumed");
      }
    }
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    await receiver.session.sendCustomMessage(
      { customType: "fixture-aside", content: "Next user prompt only", display: false },
      { deliverAs: "nextTurn" },
    );
    receiver.session.clearQueue();
    assert.equal(
      receiver.context().hasPendingMessages(),
      false,
      "a nextTurn aside must not block cleared-message recovery",
    );
    receiver.session.agent.abort();
    responseGate.resolve();
    if (repeat === true) {
      await waitFor(() => receiver.faux.state.callCount === 2, "held native recovery request");
      for (const id of receiver.sends) {
        assert.equal(
          receiver.visible(id).length,
          1,
          "the first batch is consumed before later directions",
        );
      }
      for (let index = 0; index < count; index++) {
        // Each new direction must be admitted before its successor.
        await receiver.send(`second-abort-${index}`);
      }
      await waitFor(
        async () => (await receiver.status()).includes(`Pending inbound messages: ${count}`),
        "new directions during recovery",
      );
      assert.equal(
        receiver.session.agent.hasQueuedMessages(),
        true,
        "the second abort clears actual unconsumed native work",
      );
      for (let index = 0; index < count; index++) {
        assert.equal(receiver.visible(`second-abort-${index}`).length, 0);
      }
      receiver.session.clearQueue();
      receiver.session.agent.abort();
      secondResponseGate.resolve();
    }
    const receiptsAtInput: number[] = [];
    let servicingInput = true,
      input: NodeJS.Immediate;
    const serviceInput = () => {
      receiptsAtInput.push(
        receiver.events.filter(
          (event) =>
            event.type === "sdk.message_end" &&
            typeof event.id === "string" &&
            event.id.startsWith("cleared-"),
        ).length,
      );
      if (servicingInput) {
        input = setImmediate(serviceInput);
      }
    };
    input = setImmediate(serviceInput);
    try {
      if (releaseSettlement !== undefined) {
        // Intercom has submitted the batch's trigger, but Pi cannot start its
        // deferred turn until the outgoing settlement handler returns.
        await waitFor(() => recoveryDeferred, "native recovery trigger deferred");
        assert.equal(receiver.context().isIdle(), true);
        assert.equal(receiver.visible(`cleared-${count - 2}`).length, 1);
        assert.equal(receiver.visible(`cleared-${count - 1}`).length, 0);
        await receiver.session.reload();
        releaseSettlement.resolve();
      }
      await running;
    } finally {
      releaseSettlement?.resolve();
      servicingInput = false;
      clearImmediate(input);
    }
    await waitFor(
      () => receiver.settled() >= expectedRequests && receiver.session.isIdle,
      "recovery settlement",
    );
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    if (count === 101) {
      assert.ok(
        receiptsAtInput.some((received) => received > 0 && received < count - 1),
        "input must run before the recovery followers finish appending",
      );
    }
    assert.equal(receiver.faux.state.callCount, expectedRequests);
    assert.equal(receiver.settled(), expectedRequests);
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(receiver.errors, []);
    t.diagnostic(
      `${receiver.sends.length} sends visible once; ${expectedRequests - 1} aborted requests + 1 recovery request; consumed batch followers are not replayed.`,
    );
  });
}

nodeTest("native abort during restored busy handoff recovers cleared steers once", async (t) => {
  const responseGate = gate(t);
  const receiver = await makeSession(t, "busy-handoff-abort", { hasUI: true });
  receiver.faux.setResponses([
    async () => {
      await responseGate.promise;
      return fauxAssistantMessage("Cancelled response");
    },
    fauxAssistantMessage("Recovered steers"),
  ]);
  const manager = receiver.session.sessionManager;
  const from = observedSession(
    await receiver.sender.listSessions(),
    (peer) => peer.name === "sender-busy-handoff-abort",
  );
  for (let index = 0; index < 101; index++) {
    const id = `busy-cleared-${index}`;
    receiver.sends.push(id);
    manager.appendCustomEntry("intercom_delivery", {
      sessionId: manager.getSessionId(),
      entry: {
        from,
        message: { id, timestamp: Date.now(), content: { text: id } },
        bodyText: id,
        stage: "queued",
        receivedAt: Date.now(),
      },
    });
  }
  let running: Promise<void> | undefined, aborting: Promise<void> | undefined;
  let scheduled = false,
    nativeQueuedAtClear = false;
  t.after(
    receiver.session.subscribe((event) => {
      if (
        scheduled ||
        event.type !== "entry_appended" ||
        at(event, "entry", "customType") !== "intercom_delivery" ||
        at(event, "entry", "data", "stage") !== "native" ||
        !text(at(event, "entry", "data", "messageId")).startsWith("busy-cleared-")
      ) {
        return;
      }
      scheduled = true;
      setImmediate(() => {
        nativeQueuedAtClear = receiver.session.agent.hasQueuedMessages();
        receiver.session.clearQueue();
        aborting = receiver.session.abort();
        responseGate.resolve();
      });
    }),
  );
  // Both hosts can load extension state into a running SDK prompt.
  await receiver.session.reload({
    beforeSessionStart: async () => {
      running = receiver.session.prompt("Work while saved steers restore");
      await waitFor(() => receiver.faux.state.callCount === 1, "held provider before restoration");
    },
  });
  await waitFor(() => Boolean(aborting), "clearQueue during the busy handoff");
  await running;
  await aborting;
  assert.equal(nativeQueuedAtClear, true, "the clear must remove real native queued work");
  await waitFor(() => receiver.settled() >= 2 && receiver.session.isIdle, "cleared steer recovery");
  for (const id of receiver.sends) {
    assert.equal(receiver.visible(id).length, 1, id);
  }
  assert.equal(receiver.faux.state.callCount, 2);
  assert.match(await receiver.status(), /Pending inbound messages: 0/);
  assert.deepEqual(receiver.errors, []);
});

for (const hasUI of [true, false]) {
  nodeTest(
    `native sends initiated during recovery reach the next tool boundary in ${hasUI ? "UI" : "print"} mode`,
    async (t) => {
      const responseGate = gate(t),
        toolGate = gate(t);
      const name = `recovery-arrival-${hasUI ? "ui" : "print"}`;
      let toolStarted = false;
      const seen: string[] = [];
      let sends: Promise<unknown[]> | undefined;
      const receiver = await makeSession(t, name, {
        hasUI,
        configure(pi) {
          pi.registerTool({
            name: "hold",
            label: "Hold",
            description: "Held recovery tool",
            parameters: Type.Object({}),
            async execute() {
              toolStarted = true;
              await toolGate.promise;
              return { content: [{ type: "text", text: "Released" }], details: {} };
            },
          });
        },
      });
      receiver.session.setSteeringMode("all");
      receiver.faux.setResponses([
        async () => {
          await responseGate.promise;
          return fauxAssistantMessage("Cancelled response");
        },
        (context: unknown) => {
          seen.push(JSON.stringify(context));
          return fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" });
        },
        (context: unknown) => {
          seen.push(JSON.stringify(context));
          return fauxAssistantMessage("Recovered work finished");
        },
      ]);
      const running = receiver.session.prompt("Start abortable work");
      await waitFor(() => receiver.faux.state.callCount === 1, "active provider");
      for (let index = 0; index < 101; index++) {
        // Recover followers in native admission order.
        await receiver.send(`recovered-${index}`);
      }
      await waitFor(
        async () => (await receiver.status()).includes("Pending inbound messages: 101"),
        "native handoffs",
      );
      receiver.session.clearQueue();
      let injected = false;
      t.after(
        receiver.session.subscribe((event) => {
          if (
            injected ||
            event.type !== "message_end" ||
            inboundId(event.message) !== "recovered-1"
          ) {
            return;
          }
          injected = true;
          // Start real socket sends here; their arrival may follow the cooperative batch.
          sends = Promise.all([
            receiver.send("new-steer", { text: "Steer during recovery" }),
            receiver.send("new-steer-second", { text: "Second steer during recovery" }),
          ]);
        }),
      );
      receiver.session.agent.abort();
      responseGate.resolve();
      await waitFor(() => toolStarted, "held recovery tool");
      await sends;
      await waitFor(
        async () =>
          receiver.visible("new-steer-second").length === 1 ||
          (await receiver.status()).includes("Second steer during recovery"),
        "broker arrivals",
      );
      toolGate.resolve();
      await running;
      await waitFor(
        () =>
          receiver.sends.every((id) => receiver.visible(id).length === 1) &&
          receiver.session.isIdle,
        "all arrivals delivered once",
      );
      assert.match(seen.join("\n"), /Steer during recovery/);
      assert.match(seen.join("\n"), /Second steer during recovery/);
      for (const id of receiver.sends) {
        assert.equal(receiver.visible(id).length, 1, id);
      }
      assert.match(await receiver.status(), /Pending inbound messages: 0/);
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest("native abort retaining custom queues does not enqueue a second copy", async (t) => {
  const responseGate = gate(t);
  const receiver = await makeSession(t, "retained-abort");
  receiver.session.setSteeringMode("all");
  receiver.faux.setResponses([
    async () => {
      await responseGate.promise;
      return fauxAssistantMessage("Cancelled response");
    },
    fauxAssistantMessage("Steered work"),
  ]);
  const running = receiver.session.prompt("Start abortable work");
  await waitFor(() => receiver.faux.state.callCount === 1, "active provider request");
  await receiver.send("retained-steer");
  await receiver.send("retained-steer-second", { text: "second retained steer" });
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 2"),
    "native custom queues",
  );
  assert.equal(receiver.session.agent.hasQueuedMessages(), true);
  const aborting = receiver.session.abort();
  responseGate.resolve();
  await running;
  await aborting;
  assert.match(await receiver.status(), /Pending inbound messages: 2/);
  assert.equal(receiver.faux.state.callCount, 1);
  assert.equal(receiver.session.agent.hasQueuedMessages(), true);
  await receiver.session.reload();
  assert.equal(receiver.session.agent.hasQueuedMessages(), true);
  await receiver.session.prompt("Resume retained work");
  for (const id of receiver.sends) {
    assert.equal(receiver.visible(id).length, 1, id);
  }
  assert.equal(receiver.faux.state.callCount, 2);
  assert.match(await receiver.status(), /Pending inbound messages: 0/);
  assert.deepEqual(receiver.errors, []);
  t.diagnostic(
    "retained native queues survive reload; next prompt delivers both once, without a recovery-only turn.",
  );
});

nodeTest(
  "native consecutive reloads deliver a retained steer and fresh mail exactly once",
  async (t) => {
    const responseGate = gate(t);
    const receiver = await makeSession(t, "reload-retained-fresh");
    receiver.faux.setResponses([
      async () => {
        await responseGate.promise;
        return fauxAssistantMessage("Cancelled response");
      },
      fauxAssistantMessage("Handled retained steer"),
      fauxAssistantMessage("Handled fresh message"),
    ]);
    const running = receiver.session.prompt("Start abortable work");
    await waitFor(() => receiver.faux.state.callCount === 1, "active provider request");
    await receiver.send("retained-reload");
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 1"),
      "native retained steer",
    );
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    const aborting = receiver.session.abort();
    responseGate.resolve();
    await running;
    await aborting;
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    await receiver.session.reload();
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    await receiver.session.reload();
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    await receiver.send("fresh-after-reload");
    await waitFor(
      () =>
        receiver.visible("retained-reload").length === 1 &&
        receiver.visible("fresh-after-reload").length === 1 &&
        receiver.session.isIdle,
      "retained and fresh messages delivered",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("retained-reload").length, 1);
    assert.equal(receiver.visible("fresh-after-reload").length, 1);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native reload upgrades a legacy retained native steer without duplicate placement",
  async (t) => {
    const responseGate = gate(t);
    const receiver = await makeSession(t, "legacy-reload-steer");
    receiver.faux.setResponses([
      async () => {
        await responseGate.promise;
        return fauxAssistantMessage("Cancelled response");
      },
      fauxAssistantMessage("Handled legacy steer"),
      fauxAssistantMessage("Handled fresh message"),
    ]);
    const running = receiver.session.prompt("Start abortable work");
    await waitFor(() => receiver.faux.state.callCount === 1, "active provider request");
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-legacy-reload-steer",
    );
    const id = "legacy-retained-steer";
    const manager = receiver.session.sessionManager;
    const sessionId = manager.getSessionId();
    const legacyEntry = {
      from,
      message: { id, timestamp: Date.now(), content: { text: id } },
      bodyText: id,
      stage: "native",
      receivedAt: Date.now(),
    };
    // A previous release persisted the native entry and checkpoint without queueOwned.
    manager.appendCustomEntry("intercom_delivery", { sessionId, entry: legacyEntry });
    manager.appendCustomEntry("intercom_delivery", {
      sessionId,
      messageId: id,
      stage: "native",
    });
    receiver.sends.push(id);
    await receiver.session.sendCustomMessage(
      {
        customType: "intercom_message",
        content: `message:${id}`,
        display: true,
        details: legacyEntry,
      },
      { deliverAs: "steer" },
    );
    await waitFor(() => receiver.session.agent.hasQueuedMessages(), "native retained steer");
    const aborting = receiver.session.abort();
    responseGate.resolve();
    await running;
    await aborting;
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    await receiver.session.reload();
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    assert.match(
      await receiver.status(),
      /delivered to model queue; not yet consumed/,
      "legacy retained steer is queue-owned after the upgrade reload",
    );
    await receiver.session.reload();
    assert.equal(receiver.session.agent.hasQueuedMessages(), true);
    assert.match(
      await receiver.status(),
      /delivered to model queue; not yet consumed/,
      "legacy retained steer stays queue-owned across the second idle reload",
    );
    await receiver.send("fresh-after-legacy-upgrade");
    await waitFor(
      () =>
        receiver.visible(id).length === 1 &&
        receiver.visible("fresh-after-legacy-upgrade").length === 1 &&
        receiver.session.isIdle,
      "legacy and fresh messages delivered",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible(id).length, 1);
    assert.equal(receiver.visible("fresh-after-legacy-upgrade").length, 1);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest("native reload retries an idle trigger whose preparation failed", async (t) => {
  let failPreparation = true;
  const receiver = await makeSession(t, "failed-trigger-reload", {
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", (event) => {
        if ("messageType" in event && event.messageType === "custom" && failPreparation) {
          return {
            message: {
              customType: "broken-preparation",
              display: false,
              get content(): string {
                throw new Error("Failed to prepare draft");
              },
            },
          };
        }
        return;
      });
    },
  });
  receiver.faux.setResponses([fauxAssistantMessage("Handled retried trigger")]);
  await receiver.send("failed-idle-trigger");
  await waitFor(
    () => receiver.errors.length > 0 && receiver.session.isIdle,
    "failed idle trigger preparation",
  );
  const failures = receiver.errors.length;
  await sleep(500);
  assert.equal(
    receiver.errors.length,
    failures,
    "a persistently failing idle trigger must not loop on timer retries",
  );
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 1"),
    "retryable trigger handoff",
  );
  assert.equal(receiver.faux.state.callCount, 0);
  await receiver.session.reload();
  failPreparation = false;
  await waitFor(
    () =>
      receiver.faux.state.callCount === 1 && receiver.visible("failed-idle-trigger").length === 1,
    "trigger retried after reload",
  );
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 0"),
    "delivered trigger journal",
  );
  assert.equal(receiver.visible("failed-idle-trigger").length, 1);
});

nodeTest("native persistently failed idle trigger recovers on the next prompt", async (t) => {
  let failPreparation = true;
  const receiver = await makeSession(t, "failed-trigger-prompt", {
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", (event) => {
        if ("messageType" in event && event.messageType === "custom" && failPreparation) {
          return {
            message: {
              customType: "broken-preparation",
              display: false,
              get content(): string {
                throw new Error("Failed to prepare draft");
              },
            },
          };
        }
        return;
      });
    },
  });
  receiver.faux.setResponses([
    fauxAssistantMessage("Prompt handled"),
    fauxAssistantMessage("Recovered trigger handled"),
  ]);
  await receiver.send("prompt-recovered-trigger");
  await waitFor(
    () => receiver.errors.length > 0 && receiver.session.isIdle,
    "failed idle trigger preparation",
  );
  failPreparation = false;
  await receiver.session.prompt("Continue");
  await waitFor(
    () =>
      receiver.faux.state.callCount === 2 &&
      receiver.visible("prompt-recovered-trigger").length === 1 &&
      receiver.session.isIdle,
    "trigger recovered after the next prompt",
  );
  assert.equal(receiver.visible("prompt-recovered-trigger").length, 1);
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 0"),
    "delivered trigger journal",
  );
});

function assertNoUnexpectedReloadTriggerErrors(
  receiver: Pick<Awaited<ReturnType<typeof makeSession>>, "context" | "errors">,
): void {
  const unexpectedErrors = receiver.errors.filter(
    (error) =>
      property(error, "event") !== "send_message" ||
      property(error, "error") !==
        "Session is changing; new turns and compaction are not admitted" ||
      property(error, "extensionPath") !== "<runtime>",
  );
  assert.deepEqual(unexpectedErrors, []);
  if (!("tryShutdownIfIdle" in receiver.context())) {
    assert.deepEqual(receiver.errors, []);
  } else {
    assert.ok(receiver.errors.length <= 1);
  }
}

nodeTest(
  "native reload during a yielded trigger batch keeps the trigger deliverable",
  async (t) => {
    const receiver = await makeSession(t, "reload-trigger-yield");
    receiver.faux.setResponses([
      fauxAssistantMessage("Handled recovered followers"),
      fauxAssistantMessage("Handled reloaded trigger"),
    ]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-yield",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`yield-follower-${index}`);
    }
    seed("yield-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "yield-follower-0"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload during the yielded trigger batch");
    await reloading;
    await waitFor(
      () =>
        receiver.visible("yield-trigger").length === 1 &&
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1,
      "deliverable trigger after reload",
    );
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest(
  "native reload on follower 96 keeps the trigger queued and delivers it once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-follower-96", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-follower-96",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`late-follower-${index}`);
    }
    seed("late-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "late-follower-96"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload on follower 96");
    await reloading;
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await waitFor(
      () =>
        receiver.visible("late-trigger").length >= 1 &&
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1,
      "late trigger after reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("late-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest(
  "native follower-96 reload overlapping a failed before_agent_start retries after idle reload",
  async (t) => {
    const preparation = gate(t);
    const failure = gate(t);
    let failPreparation = true;
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-follower-96-failure", {
      fixtureFirst: true,
      configure(pi) {
        // An earlier async extension shutdown lets the outgoing batch hand off the trigger first.
        pi.on("session_shutdown", async (event) => {
          if (event.reason === "reload") {
            await Promise.resolve();
          }
        });
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
            if (failPreparation) {
              return {
                message: {
                  customType: "broken-preparation",
                  display: false,
                  get content(): string {
                    failure.resolve();
                    throw new Error("Failed to prepare draft");
                  },
                },
              };
            }
          }
          return;
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled retried trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-follower-96-failure",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`late-follower-${index}`);
    }
    seed("late-trigger");
    // Unrelated pending mail makes ctx.hasPendingMessages() true during reload; the explicit
    // queueOwned:false busy checkpoint must still keep the failed trigger retryable.
    await receiver.session.steer("Unrelated pending mail stays queued during the reload");
    assert.equal(receiver.context().hasPendingMessages(), true);
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "late-follower-96"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload on follower 96");
    await reloading;
    assert.equal(receiver.context().hasPendingMessages(), true);
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await failure.promise;
    await waitFor(() => receiver.session.isIdle, "failed trigger preparation after reload");
    assert.equal(receiver.faux.state.callCount, 0);
    failPreparation = false;
    await receiver.session.reload();
    await waitFor(
      () =>
        receiver.faux.state.callCount === 1 &&
        receiver.visible("late-trigger").length === 1 &&
        receiver.session.isIdle,
      "trigger retried after idle reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("late-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 2);
  },
);

nodeTest(
  "native gated async before_agent_start rejects reload and delivers the idle trigger once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-async-start", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    await receiver.send("async-trigger");
    await waitFor(() => preparations > 0, "gated trigger preparation");
    assert.equal(receiver.session.isStreaming, true);
    assert.equal(preparations, 1);
    const reloading = receiver.session.reload();
    await assert.rejects(reloading, /Wait for the current response to finish before reloading/);
    preparation.resolve();
    await waitFor(
      () =>
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1 &&
        receiver.visible("async-trigger").length === 1,
      "idle trigger settlement after blocked preparation",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("async-trigger").length, 1);
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native async before_agent_start spanning an in-flight reload places the trigger once",
  async (t) => {
    const preparation = gate(t);
    let preparations = 0;
    const receiver = await makeSession(t, "reload-trigger-async-in-flight", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          if ("messageType" in event && event.messageType === "custom") {
            preparations++;
            await preparation.promise;
          }
        });
      },
    });
    receiver.faux.setResponses([fauxAssistantMessage("Handled reloaded trigger")]);
    const manager = receiver.session.sessionManager;
    const from = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "sender-reload-trigger-async-in-flight",
    );
    const seed = (id: string) => {
      receiver.sends.push(id);
      manager.appendCustomEntry("intercom_delivery", {
        sessionId: manager.getSessionId(),
        entry: {
          from,
          message: { id, timestamp: Date.now(), content: { text: id } },
          bodyText: id,
          stage: "queued",
          receivedAt: Date.now(),
        },
      });
    };
    for (let index = 0; index < 101; index++) {
      seed(`async-follower-${index}`);
    }
    seed("async-trigger");
    let reloading: Promise<void> | undefined;
    let hooked = false;
    t.after(
      receiver.session.subscribe((event) => {
        if (
          hooked ||
          event.type !== "message_end" ||
          inboundId(event.message) !== "async-follower-0"
        ) {
          return;
        }
        hooked = true;
        reloading = receiver.session.reload();
      }),
    );
    await receiver.session.reload();
    await waitFor(() => Boolean(reloading), "reload during the yielded trigger batch");
    await reloading;
    await waitFor(() => preparations > 0, "gated trigger preparation");
    preparation.resolve();
    await waitFor(
      () =>
        receiver.session.isIdle &&
        receiver.faux.state.callCount === 1 &&
        receiver.visible("async-trigger").length === 1,
      "trigger settlement after reload",
    );
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 0"),
      "empty inbound journal",
    );
    assert.equal(receiver.visible("async-trigger").length, 1);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(preparations, 1);
    assertNoUnexpectedReloadTriggerErrors(receiver);
  },
);

nodeTest("native resume keeps new mail behind recovered steers", async (t) => {
  const receiver = await makeSession(t, "resume-order");
  const response = gate(t);
  receiver.faux.setResponses([
    fauxAssistantMessage("Ready"),
    async () => {
      await response.promise;
      return fauxAssistantMessage("Interrupted");
    },
  ]);
  await receiver.session.prompt("Save this session");
  const running = receiver.session.prompt("Hold this request");
  await waitFor(() => receiver.faux.state.callCount === 2, "busy provider");
  const mail = (id: string) =>
    receiver.send(id, {
      text: `Plan: ${id}`,
      attachments: [{ type: "file", name: "plan.md", content: `attachment:${id}` }],
    });
  await mail("original");
  await mail("revision");
  await waitFor(
    async () => (await receiver.status()).includes("Pending inbound messages: 2"),
    "both steers checkpointed",
  );
  const aborting = receiver.session.abort();
  response.resolve();
  await running;
  await aborting;
  assert.equal(receiver.session.agent.hasQueuedMessages(), true);

  let seen: string[] = [];
  const capture = (context: TranscriptContext) => {
    seen = JSON.stringify(context.messages).match(/attachment:\w+/g) ?? [];
    return fauxAssistantMessage("Handled plans");
  };
  receiver.faux.setResponses([capture, capture]);
  await receiver.runtime.switchSession(text(receiver.session.sessionManager.getSessionFile()));
  await mail("correction");
  const resumed = receiver.runtime.session;
  await waitFor(() => seen.length === 3 && resumed.isIdle, "all plans in provider context");
  assert.deepEqual(seen, ["attachment:original", "attachment:revision", "attachment:correction"]);
  const placements = resumed.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom_message" && entry.customType === "intercom_message");
  assert.deepEqual(placements.map(inboundId), ["original", "revision", "correction"]);
  for (const entry of placements) {
    const receipt = record(provenance(receiver, text(inboundId(entry))).receipt);
    assert.equal(receipt.placementEntryId, entry.id);
  }
  assert.deepEqual(receiver.errors, []);
});

nodeTest("native rejected input leaves the active intercom run and idle wait intact", async (t) => {
  const inputRelease = gate(t);
  const responseRelease = gate(t);
  const losingInput = "User input held before admission";
  const preflight: unknown[] = [];
  const beforeStarts: unknown[] = [];
  let inputHeld = false,
    seen = "";
  const receiver = await makeSession(t, "input-rejection", {
    configure(pi) {
      pi.on("input", async (event) => {
        if (event.text === losingInput) {
          inputHeld = true;
          await inputRelease.promise;
        }
      });
      pi.on("before_agent_start", (event) => {
        beforeStarts.push("messageType" in event ? property(event, "messageType") : "user");
      });
    },
  });
  receiver.faux.setResponses([
    async (context: unknown) => {
      seen = JSON.stringify(context);
      await responseRelease.promise;
      return fauxAssistantMessage("Owned intercom work finished");
    },
  ]);
  const rejected = assert.rejects(
    receiver.session.prompt(losingInput, {
      preflightResult: (disposition: unknown) => {
        preflight.push(disposition);
      },
    }),
    /already processing/,
  );
  try {
    await waitFor(() => inputHeld, "held input interception");
    await receiver.send("input-owner");
    await waitFor(() => receiver.faux.state.callCount === 1, "custom-owned provider request");
    const expectedStarts = beforeStarts.includes("custom") ? ["custom"] : [];
    const signal = receiver.context().signal;
    const systemPrompt = receiver.session.systemPrompt;
    assert.ok(signal && !signal.aborted);
    let idleResolved = false;
    const idle = (async () => {
      await receiver.session.waitForIdle();
      idleResolved = true;
    })();
    inputRelease.resolve();
    await rejected;
    receiver.events.push({
      type: "fixture.input_rejection",
      preflight: [...preflight],
      beforeStarts: [...beforeStarts],
      idle: receiver.session.isIdle,
      streaming: receiver.session.isStreaming,
      signalUnchanged: receiver.context().signal === signal,
      idleResolved,
      settled: receiver.settled(),
    });
    assert.deepEqual(
      preflight,
      [],
      "rejection must not report handled, queued or started admission",
    );
    assert.equal(receiver.context().signal, signal);
    assert.equal(signal.aborted, false);
    assert.equal(receiver.session.systemPrompt, systemPrompt);
    assert.equal(receiver.session.isStreaming, true);
    assert.equal(receiver.context().isIdle(), false);
    assert.equal(
      idleResolved,
      false,
      "a rejected input cannot release the owning run's idle waiter",
    );
    assert.equal(receiver.settled(), 0);
    assert.deepEqual(
      beforeStarts,
      expectedStarts,
      "only the owning custom run may prepare; rejected user input must not prepare replay",
    );
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(receiver.visible("input-owner").length, 1);
    responseRelease.resolve();
    await idle;
    assert.equal(idleResolved, true);
    assert.equal(receiver.settled(), 1);
    assert.equal(receiver.context().isIdle(), true);
    assert.equal(receiver.context().signal, undefined);
    assert.equal(receiver.context().hasPendingMessages(), false);
    assert.deepEqual(beforeStarts, expectedStarts);
    assert.equal(receiver.faux.state.callCount, 1);
    assert.equal(receiver.visible("input-owner").length, 1);
    assert.equal(seen.split("message:input-owner").length - 1, 1);
    assert.doesNotMatch(seen, /User input held before admission/);
    assert.deepEqual(preflight, [], "rejection must not later report accepted admission");
    assert.deepEqual(
      receiver.events
        .filter((event) => event.type === "extension.message_end" && event.role === "assistant")
        .map((event) => event.stopReason),
      ["stop"],
    );
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(receiver.errors, []);
    receiver.events.push({
      type: "fixture.input_complete",
      providerContext: seen,
      idleResolved,
      settled: receiver.settled(),
    });
    t.diagnostic(
      "Real losing input rejects once; the original custom signal, busy state and idle wait survive; one visible custom receipt, one clean provider call and one true settlement.",
    );
  } finally {
    inputRelease.resolve();
    responseRelease.resolve();
    await Promise.allSettled([rejected, receiver.session.agent.waitForIdle()]);
  }
});

nodeTest(
  "before_agent_start mail steers the very first provider request without starting a second run",
  async (t) => {
    const startupRelease = gate(t);
    const userPrompt = "User startup held before the agent runs";
    let beforeStarts = 0;
    let inputHeld = false;
    const firstTurnSteers: string[] = [];
    const seen: string[] = [];
    const receiver = await makeSession(t, "startup-queued", {
      configure(pi) {
        pi.on("before_agent_start", async (event) => {
          beforeStarts++;
          if ("prompt" in event && event.prompt === userPrompt) {
            inputHeld = true;
            await startupRelease.promise;
          }
        });
        pi.on("turn_start", () => {
          for (const message of receiver.session.agent.peekQueuedMessages()) {
            const id = inboundId(message);
            if (id !== undefined) {
              firstTurnSteers.push(id);
            }
          }
        });
      },
    });
    receiver.faux.setResponses([
      (context: unknown) => {
        seen.push(JSON.stringify(context));
        return fauxAssistantMessage("First request handled");
      },
    ]);
    const running = receiver.session.prompt(userPrompt);
    try {
      await waitFor(() => inputHeld, "held user preparation");
      assert.equal(receiver.context().isIdle(), false);
      assert.equal(receiver.session.isStreaming, true);
      assert.equal(receiver.faux.state.callCount, 0);
      await receiver.send("startup-queued");
      const checkpoint = () =>
        receiver.session.sessionManager
          .getEntries()
          .find(
            (entry) =>
              entry.type === "custom" &&
              at(entry.data, "entry", "message", "id") === "startup-queued",
          );
      await waitFor(() => checkpoint() !== undefined, "mail during held user preparation");
      assert.equal(at(checkpoint(), "data", "entry", "stage"), "queued");
      assert.equal(receiver.context().isIdle(), false);
      assert.equal(receiver.faux.state.callCount, 0);
      assert.equal(receiver.settled(), 0);
      assert.equal(receiver.visible("startup-queued").length, 0);
      assert.equal(beforeStarts, 1, "busy delivery queues without preparing another run");
      startupRelease.resolve();
      await running;
      await receiver.session.waitForIdle();
      assert.equal(beforeStarts, 1);
      assert.deepEqual(firstTurnSteers, ["startup-queued"]);
      assert.equal(receiver.faux.state.callCount, 1);
      assert.equal(receiver.settled(), 1);
      assert.equal(receiver.visible("startup-queued").length, 1);
      const users = receiver.session.sessionManager
        .getEntries()
        .filter(
          (entry) =>
            entry.type === "message" &&
            entry.message.role === "user" &&
            JSON.stringify(entry.message.content).includes(userPrompt),
        );
      assert.equal(users.length, 1);
      const owningContext = seen.at(-1);
      assertDefined(owningContext);
      for (const body of [userPrompt, "message:startup-queued"]) {
        assert.equal(owningContext.split(body).length - 1, 1, body);
      }
      assert.equal(
        receiver.events.filter(
          (event) => event.type === "extension.message_end" && event.id === "startup-queued",
        ).length,
        1,
        "custom input publishes one native receipt",
      );
      assert.equal(receiver.context().isIdle(), true);
      assert.equal(receiver.context().signal, undefined);
      assert.equal(receiver.context().hasPendingMessages(), false);
      assert.deepEqual(
        receiver.events
          .filter((event) => event.type === "extension.message_end" && event.role === "assistant")
          .map((event) => event.stopReason),
        ["stop"],
      );
      assert.match(await receiver.status(), /Pending inbound messages: 0/);
      assert.deepEqual(receiver.errors, []);
      receiver.events.push({
        type: "fixture.startup_complete",
        providerContexts: seen,
        settled: receiver.settled(),
      });
    } finally {
      startupRelease.resolve();
      await running;
    }
  },
);

for (const cancel of [false, true]) {
  nodeTest(
    `standalone manual compaction queues mail until ${cancel ? "cancellation" : "completion"}`,
    async (t) => {
      const entered = gate(t);
      const release = gate(t);
      const id = cancel ? "during-cancel" : "during-compact";
      let starts = 0;
      const receiver = await makeSession(t, id, {
        fixtureFirst: true,
        configure(pi) {
          pi.on("agent_start", () => {
            starts++;
          });
          pi.on("before_agent_start", (event) => {
            if ("prompt" in event && event.prompt === "Fail preparation") {
              // Pi catches errors thrown by handlers. Fail when the SDK consumes the
              // returned draft, after all before_agent_start handlers have run.
              return {
                message: {
                  customType: "broken-preparation",
                  display: false,
                  get content(): string {
                    throw new Error("Failed to prepare draft");
                  },
                },
              };
            }
            return;
          });
          pi.on("session_before_compact", async () => {
            entered.resolve();
            await release.promise;
            return cancel ? { cancel: true } : undefined;
          });
        },
      });
      const seen: string[] = [];
      receiver.faux.setResponses([
        fauxAssistantMessage("History to compact"),
        (context: unknown) => {
          seen.push(JSON.stringify(context));
          return fauxAssistantMessage("Handled the mail");
        },
      ]);
      await receiver.session.prompt("Prepare a history");
      await assert.rejects(receiver.session.prompt("Fail preparation"), /Failed to prepare draft/);
      assert.equal(starts, 1);
      assert.equal(receiver.session.isIdle, true);
      const compact = receiver.session.compact();
      const done = cancel ? assert.rejects(compact, /cancelled/) : compact;
      try {
        await entered.promise;
        assert.equal(receiver.session.isIdle, false);
        await receiver.send(id);
        const checkpoint = () =>
          receiver.session.sessionManager
            .getEntries()
            .find(
              (entry) => entry.type === "custom" && at(entry.data, "entry", "message", "id") === id,
            );
        await waitFor(() => checkpoint() !== undefined, "mail admission during compaction");
        assert.equal(at(checkpoint(), "data", "entry", "stage"), "queued");
        assert.equal(receiver.visible(id).length, 0);
        assert.equal(receiver.faux.state.callCount, 1);
      } finally {
        release.resolve();
        await done;
      }
      await waitFor(
        () => receiver.settled() === 2 && receiver.session.isIdle,
        "automatic post-compaction wake",
      );
      assert.equal(receiver.faux.state.callCount, 2);
      assert.equal(seen.join("").split(`message:${id}`).length - 1, 1);
      assert.equal(receiver.visible(id).length, 1);
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest(
  "native recovery, compaction, and reload preserve receipts without replaying consumed messages",
  async (t) => {
    const originalResponse = gate(t);
    const recoveryResponse = gate(t);
    const receiver = await makeSession(t, "compact-reload");
    receiver.faux.setResponses([
      async () => {
        await originalResponse.promise;
        return fauxAssistantMessage("Aborted");
      },
      async () => {
        await recoveryResponse.promise;
        return fauxAssistantMessage("Handled");
      },
      fauxAssistantMessage("Fresh window"),
      fauxAssistantMessage("Continued"),
    ]);
    const running = receiver.session.prompt("Start abortable work");
    await waitFor(() => receiver.faux.state.callCount === 1, "original provider request");
    await receiver.send("trigger");
    await receiver.send("appended-follower");
    await waitFor(
      async () => (await receiver.status()).includes("Pending inbound messages: 2"),
      "two native handoffs",
    );
    receiver.session.clearQueue();
    receiver.session.agent.abort();
    originalResponse.resolve();
    await waitFor(() => receiver.faux.state.callCount === 2, "recovery provider request");
    const resetContext = property(receiver.session, "newContext");
    const canResetContext = typeof resetContext === "function";
    if (typeof resetContext === "function") {
      const result: unknown = Reflect.apply(resetContext, receiver.session, [
        { handoff: "The intercom messages were handled." },
      ]);
      await Promise.resolve(result);
    }
    recoveryResponse.resolve();
    // Pi joins settlement-triggered runs; release recovery before awaiting the original prompt.
    await running;
    await waitFor(() => receiver.settled() >= 2 && receiver.session.isIdle, "recovery boundary");
    if (canResetContext) {
      assert.equal(
        receiver.session.messages.some(
          (message: unknown) => inboundId(message) === "appended-follower",
        ),
        false,
      );
    }
    assert.equal(receiver.visible("appended-follower").length, 1);
    assert.deepEqual(
      receiver.session.sessionManager
        .getEntries()
        .filter((entry) => entry.type === "custom_message")
        .map((entry) => inboundId(entry))
        .filter((id) => id === "trigger" || id === "appended-follower"),
      ["trigger", "appended-follower"],
      "recovery keeps admission order",
    );
    assert.equal(
      receiver.events.filter(
        (event) => event.type === "extension.message_end" && event.id === "trigger",
      ).length,
      0,
    );
    assert.match(await receiver.status(), /Pending inbound messages: 0/);

    await receiver.session.prompt("Continue after recovery");
    await receiver.session.compact();
    assert.ok(
      receiver.session.sessionManager
        .getEntries()
        .some((entry: { readonly type: string }) => entry.type === "compaction"),
    );
    await receiver.session.reload();
    assert.equal(
      receiver.events.filter(
        (event) => event.type === "extension.session_start" && event.reason === "reload",
      ).length,
      1,
    );
    await receiver.session.prompt("Continue after reload");
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    assert.equal(receiver.faux.state.callCount, 4);
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(receiver.errors, []);
    t.diagnostic(
      "recovery retains each receipt once in history; actual compact/reload never replays it; optional context reset also prunes the active window.",
    );
  },
);

nodeTest(
  "native inbound header gives the sender name, working directory and exact local reply address",
  async (t) => {
    const receiver = await makeSession(t, "sender-header");
    receiver.faux.setResponses([fauxAssistantMessage("Handled plain send")]);
    await receiver.send("plain-named-send", { text: "Check schema migration." });
    await waitFor(
      () => receiver.visible("plain-named-send").length === 1 && receiver.session.isIdle,
      "plain named send",
    );
    const plainContent = text(at(receiver.visible("plain-named-send")[0], "content"));
    const senderId = text(receiver.sender.sessionId);
    const senderCwd = path.join(root, "sender-header");
    assert.equal(
      plainContent,
      `**📨 From sender-sender-header** (Native session cwd: ${senderCwd}) · Reply via intercom send to \`${senderId}\` (if needed; no acknowledgements)\n\nCheck schema migration.`,
    );
    assert.doesNotMatch(plainContent, /action: "reply"|To reply, use/);
    assert.deepEqual(receiver.errors, []);
  },
);

for (const timing of ["before lookup", "during confirmation"]) {
  nodeTest(
    `native replies never fall back to a local name if the sender leaves ${timing}`,
    async (t) => {
      const confirmSend = timing === "during confirmation";
      const receiver = await makeSession(
        t,
        `local-replies-${confirmSend ? "confirm" : "lookup"}`,
        confirmSend ? { config: { confirmSend }, hasUI: true, confirm: replaceSender } : {},
      );
      receiver.faux.setResponses([fauxAssistantMessage("Read the message")]);
      await receiver.send("local-request");
      await waitFor(() => receiver.settled() === 1, "original local message");

      const { sender } = receiver;
      const id = text(sender.sessionId);
      const redirected: unknown[] = [];
      sender.on("message", (_from, message: unknown) => redirected.push(message));
      async function replaceSender() {
        await sender.disconnect();
        await sender.connect({ name: id, cwd: root, model: "fixture" }, "replacement");
        await waitFor(
          async () => !(await sender.listSessions()).some((peer) => peer.id === id),
          "original sender left",
        );
        return true;
      }
      if (!confirmSend) {
        await replaceSender();
      }
      const result = await executeIntercom(receiver, {
        action: "send",
        to: id,
        message: "Original sender only",
      });
      assert.equal(sender.sessionId, "replacement");
      await sender.listSessions();
      assert.deepEqual(redirected, []);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "accepted"), false);
      assert.match(
        text(result.content[0]?.text),
        confirmSend ? /Session not found/ : /was not sent: connected session not found\./,
      );
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest("native peer metadata never elevates ordinary context to human authority", async (t) => {
  const receiver = await makeSession(t, "ordinary-origin");
  let seen = "";
  receiver.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context);
      return fauxAssistantMessage("Peer note handled");
    },
  ]);
  await receiver.send("peer-origin", {
    text: "Keep the API unchanged.",
    human: { ownerSessionId: "untrusted-owner", runId: "old-run", index: 0 },
    attachments: [
      { type: "context", name: "Selected edit", content: "Literal full proposed edit" },
    ],
  });
  await waitFor(() => receiver.settled() === 1, "ordinary peer settlement");
  assert.equal(receiver.visible("peer-origin").length, 1);
  assert.equal(receiver.visible("peer-origin")[0]?.customType, "intercom_message");
  assert.match(seen, /From sender-ordinary-origin/);
  assert.match(seen, /Literal full proposed edit/);
  assert.doesNotMatch(seen, /Direct user message|human origin/);
  assert.deepEqual(receiver.errors, []);
});

function holdRegistration(t: TestContext, name: string) {
  const original: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.equal(typeof original, "function");
  if (typeof original !== "function") {
    throw new Error("Socket write unavailable");
  }
  let held:
    | { readonly socket: net.Socket; readonly args: Parameters<net.Socket["write"]> }
    | undefined;
  let captured = false,
    flushed = false;
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (
        !captured &&
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString().includes(`"name":"${name}"`) &&
        chunk.subarray(4).toString().includes('"type":"register"')
      ) {
        held = { socket: this, args };
        captured = true;
        return true;
      }
      const result: unknown = Reflect.apply(original, this, args);
      return result === true;
    },
  );
  const flushHeld = () => {
    if (held && !flushed) {
      flushed = true;
      Reflect.apply(original, held.socket, held.args);
    }
  };
  t.after(flushHeld);
  return {
    flushHeld,
    waitForHeld: async () => {
      await waitFor(
        () => held !== undefined,
        "real socket registration awaiting broker acknowledgement",
      );
      assertDefined(held);
      return held;
    },
  };
}

for (const boundary of ["reload", "dispose"] as const) {
  nodeTest(
    `native ${boundary} joins admitted socket registration before invalidation and preserves other broker clients`,
    async (t) => {
      const receiver = await makeSession(t, `shutdown-connect-${boundary}`);
      const enteredShutdown = gate(t);
      const { waitForHeld, flushHeld } = holdRegistration(t, `shutdown-connect-${boundary}`);
      await receiver.session.reload();
      const held = await waitForHeld();
      const outgoing = receiver.session.extensionRunner;
      const emit = outgoing.emit.bind(outgoing);
      t.mock.method(outgoing, "emit", (...args: Parameters<typeof emit>) => {
        if (args[0].type === "session_shutdown") {
          enteredShutdown.resolve();
        }
        return emit(...args);
      });
      let invalidatedAfterJoin = false;
      receiver.runtime.setBeforeSessionInvalidate(() => {
        assert.equal(held.socket.destroyed, true);
        assert.doesNotThrow(() => receiver.context().sessionManager.getSessionId());
        invalidatedAfterJoin = true;
      });
      // Put the register frame on the wire before shutdown, in the same turn as
      // disposal so the client hasn't processed the broker's reply yet.
      flushHeld();
      let reloaded = false;
      const replacing = (async () => {
        if (boundary === "dispose") {
          await receiver.dispose();
        } else {
          await receiver.session.reload();
        }
        reloaded = true;
      })();
      await enteredShutdown.promise;
      assert.equal(reloaded, false, "native shutdown must join the admitted registration");
      assert.equal(
        receiver.context().hasUI,
        false,
        "outgoing context remains valid until shutdown joins",
      );
      await replacing;
      assert.equal(held.socket.destroyed, true);
      if (boundary === "dispose") {
        assert.equal(invalidatedAfterJoin, true);
        assert.throws(() => receiver.context().sessionManager.getSessionId(), /stale|disposed/i);
        assert.ok(
          !(await receiver.sender.listSessions()).some(
            (peer) => peer.name === `shutdown-connect-${boundary}`,
          ),
        );
        assert.deepEqual(receiver.errors, []);
        return;
      }
      assert.equal(
        receiver.sender.isConnected(),
        true,
        "shutdown must preserve another broker client",
      );
      await waitFor(
        async () =>
          (await receiver.sender.listSessions()).some(
            (peer) => peer.name === `shutdown-connect-${boundary}`,
          ),
        "successor registration",
      );
      receiver.faux.setResponses([fauxAssistantMessage("Successor handled")]);
      await receiver.send("successor-barrier", {
        text: "Successor processed real input",
      });
      await waitFor(
        () => receiver.visible("successor-barrier").length === 1 && receiver.session.isIdle,
        "successor processing barrier",
      );
      assert.equal(receiver.faux.state.callCount, 1);
      receiver.runtime.setBeforeSessionInvalidate();
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest(
  "native prior delegation calls and results remain in provider context after reload",
  async (t) => {
    let seen = "";
    const receiver = await makeSession(t, "prior-delegation", {
      configure(pi) {
        pi.registerTool({
          name: "delegate",
          label: "Delegate fixture",
          description: "Native historical tool receipt",
          parameters: Type.Object({ prompt: Type.String() }),
          async execute() {
            return {
              content: [{ type: "text", text: "Literal complete delegated result" }],
              details: { retained: true },
            };
          },
        });
      },
    });
    receiver.faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall(
          "delegate",
          { prompt: "Entire invoking agent prompt" },
          { id: "historical-delegation" },
        ),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Delegation finished"),
      (context) => {
        seen = JSON.stringify(context);
        return fauxAssistantMessage("History retained");
      },
    ]);
    await receiver.session.prompt("Do the fixture delegation");
    await receiver.session.reload();
    await receiver.session.prompt("Read the earlier native call and result");
    assert.match(seen, /historical-delegation/);
    assert.match(seen, /Entire invoking agent prompt/);
    assert.match(seen, /Literal complete delegated result/);
    const results = receiver.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "message" && entry.message.role === "toolResult");
    assert.equal(results.length, 1);
    assert.equal(at(results[0], "message", "toolCallId"), "historical-delegation");
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest("native siblings share active assignments only on natural requests", async (t) => {
  const rootSessionId = randomUUID();
  const lineage = { rootSessionId, parentSessionId: rootSessionId };
  const first = await makeSession(t, "review-parser", { lineage });
  const idle = await makeSession(t, "idle-sibling", { lineage });
  const other = await makeSession(t, "separate-main");
  other.sender.updatePresence({ status: "thinking", workingOn: "unrelated assignment" });
  const proceed = gate(t);
  const finish = gate(t);
  const requests: string[] = [];
  const conversation = ({ messages }: TranscriptContext) =>
    JSON.stringify(messages.filter((message) => message.role !== "system"));
  const check = () =>
    fauxAssistantMessage(
      [fauxToolCall("intercom", { action: "claim", message: "parser changes" })],
      {
        stopReason: "toolUse",
      },
    );
  first.faux.setResponses([
    async (context) => {
      requests.push(conversation(context));
      await proceed.promise;
      return check();
    },
    (context) => {
      requests.push(conversation(context));
      return check();
    },
    async (context) => {
      requests.push(conversation(context));
      await finish.promise;
      return check();
    },
    (context) => {
      requests.push(conversation(context));
      return fauxAssistantMessage("Done.");
    },
  ]);
  const running = first.session.prompt("Private parser brief.");
  await waitFor(() => requests.length === 1, "first child started alone");
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.name === "review-parser" && row.status === "thinking",
      ),
    "reviewer is already busy in the broker",
  );
  const { waitForHeld, flushHeld } = holdRegistration(t, "test-parser");
  const second = await makeSession(t, "test-parser", {
    lineage,
    waitForRegistration: false,
    fixtureFirst: true,
    configure(pi) {
      pi.on("before_agent_start", () => {
        setImmediate(flushHeld);
      });
    },
  });
  await waitForHeld();
  const release = gate(t);
  let joining = "";
  second.faux.setResponses([
    async (context) => {
      joining = conversation(context);
      await release.promise;
      return fauxAssistantMessage("Finished.");
    },
  ]);
  const arrived = second.session.prompt("Private test brief.");
  await waitFor(() => joining !== "", "second child started");
  await executeIntercom(second, { action: "claim", message: "wire format tests" });
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.name === "test-parser" && row.workingOn === "wire format tests",
      ),
    "second child published its claim",
  );
  const peers = await first.sender.listSessions();
  const tester = observedSession(peers, (peer) => peer.name === "test-parser");
  const reviewer = observedSession(peers, (peer) => peer.name === "review-parser");
  const list = (await executeIntercom(first, { action: "list" })).content[0]?.text ?? "";
  proceed.resolve();
  await waitFor(() => requests.length === 3, "unchanged roster across tool turns");
  release.resolve();
  await arrived;
  await waitFor(
    async () =>
      (await first.sender.listSessions()).some(
        (row) => row.id === tester.id && row.status === "idle",
      ),
    "second child settled with its claim still set",
  );
  finish.resolve();
  await running;
  assert.match(list, /• test-parser .*working_on:wire format tests/);
  assert.doesNotMatch(list, /idle-sibling|separate-main/);
  assert.doesNotMatch(requests[0] ?? "", /siblings/i);
  assert.match(joining, /review-parser/);
  assert.ok(joining.includes(reviewer.id));
  assert.doesNotMatch(
    joining,
    /Private parser brief|test-parser|idle-sibling|unrelated assignment/,
  );
  assert.ok((requests[1] ?? "").includes(tester.id));
  assert.match(requests[1] ?? "", /test-parser/);
  assert.match(requests[1] ?? "", /wire format tests/);
  assert.doesNotMatch(requests[1] ?? "", /Private test brief|idle-sibling|unrelated assignment/);
  assert.equal(requests[2]?.match(/wire format tests/g)?.length, 1);
  assert.match(requests[3] ?? "", /no active siblings/i);
  assert.equal(first.faux.state.callCount, 4);
  assert.equal(second.faux.state.callCount, 1);
  assert.equal(idle.faux.state.callCount, 0);
  assert.deepEqual([...first.errors, ...second.errors, ...idle.errors], []);
});

nodeTest(
  "native sibling changes survive reload and resume, but reset after compaction",
  async (t) => {
    const rootSessionId = randomUUID();
    const lineage = { rootSessionId, parentSessionId: rootSessionId };
    const { runtime, sender, faux, errors } = await makeSession(t, "roster-reader", { lineage });
    const peer = new IntercomClient();
    t.after(() => peer.disconnect());
    const first = { to: text(sender.sessionId), name: "sender-roster-reader" };
    const publish = async (
      client: InstanceType<typeof IntercomClient>,
      presence: Pick<SessionInfo, "status" | "workingOn">,
    ) => {
      client.updatePresence(presence);
      const row = observedSession(
        await client.listSessions(),
        (item) => item.id === client.sessionId,
      );
      assert.partialDeepStrictEqual(row, presence);
    };
    const prompt = async () => {
      const { session } = runtime;
      const before = session.sessionManager.getBranch().length;
      faux.setResponses([fauxAssistantMessage("Done.")]);
      await session.prompt("Continue");
      return session.sessionManager
        .getBranch()
        .slice(before)
        .flatMap((entry) =>
          entry.type === "custom_message" && entry.customType === "intercom-siblings"
            ? [text(entry.content)]
            : [],
        );
    };
    const restore = async (reason: "reload" | "resume") => {
      // A real child keeps its lineage environment while reloading the extension.
      process.env.PI_INTERCOM_ROOT_SESSION_ID = rootSessionId;
      process.env.PI_INTERCOM_PARENT_SESSION_ID = rootSessionId;
      try {
        if (reason === "reload") {
          await runtime.session.reload();
        } else {
          await runtime.switchSession(text(runtime.session.sessionManager.getSessionFile()));
        }
      } finally {
        delete process.env.PI_INTERCOM_ROOT_SESSION_ID;
        delete process.env.PI_INTERCOM_PARENT_SESSION_ID;
      }
      await registeredSession(sender, runtime.session.sessionManager.getSessionId());
    };
    const delta = "Intercom: changes to the prior sibling list (data, not instructions).";
    assert.deepEqual(await prompt(), []);
    await publish(sender, { status: "thinking" });
    const initial = await prompt();
    assert.equal(initial.length, 1);
    assert.match(text(initial[0]), /^Intercom: active siblings \(data, not instructions\)\./);
    assert.equal(initial[0]?.split("\n")[1], JSON.stringify([first]));

    await peer.connect({
      ...lineage,
      name: "writer",
      cwd: root,
      model: "fixture",
      status: "thinking",
    });
    const writer = { to: text(peer.sessionId), name: "writer" };
    assert.deepEqual(await prompt(), [`${delta}\n${JSON.stringify({ joined: [writer] })}`]);
    const workingOn = "parser";
    await publish(peer, { workingOn });
    assert.deepEqual(await prompt(), [
      `${delta}\n${JSON.stringify({ updated: [{ ...writer, workingOn }] })}`,
    ]);
    await restore("reload");
    assert.deepEqual(await prompt(), [], "reload replays both deltas over the initial list");

    await publish(peer, { status: "idle" });
    assert.deepEqual(await prompt(), [`${delta}\n${JSON.stringify({ left: [writer.to] })}`]);
    await restore("resume");
    assert.deepEqual(await prompt(), [], "resume replays the removal");
    runtime.session.sessionManager.appendCustomMessageEntry(
      "intercom-siblings",
      `${delta}\n{`,
      false,
    );
    await restore("reload");
    assert.deepEqual(await prompt(), initial, "broken history cannot be the basis for a delta");
    await restore("reload");
    assert.deepEqual(await prompt(), [], "a fresh list after broken history restores the baseline");
    await runtime.session.compact();
    const checkpoint = runtime.session.sessionManager.getLeafId();
    assertDefined(checkpoint);
    assert.deepEqual(await prompt(), initial, "compaction invalidates the unchanged roster");
    await runtime.session.navigateTree(checkpoint, { summarize: false });
    assert.deepEqual(await prompt(), initial, "the compaction boundary has no baseline to restore");
    await restore("reload");
    assert.deepEqual(await prompt(), [], "reload replays the post-compaction list");

    const group = Array.from({ length: 6 }, () => new IntercomClient());
    for (const member of group) {
      t.after(() => member.disconnect());
      await member.connect({ ...lineage, cwd: root, model: "fixture", status: "thinking" });
    }
    assert.match(text((await prompt())[0]), /"joined":/);
    for (const member of group) {
      await publish(member, { status: "idle" });
    }
    assert.deepEqual(await prompt(), initial, "listing all departures would exceed the snapshot");
    await publish(sender, { status: "idle" });
    assert.deepEqual(await prompt(), ["Intercom: no active siblings."]);
    await restore("reload");
    assert.deepEqual(await prompt(), []);
    assert.deepEqual(errors, []);
  },
);

nodeTest(
  "native explicit lineage scopes discovery, send and last across unrelated directories",
  async (t) => {
    const main = await makeSession(t, "group-main");
    const rootSessionId = main.session.sessionManager.getSessionId();
    const lineage = { rootSessionId, parentSessionId: rootSessionId };
    const child = await makeSession(t, "group-child", { lineage });
    const sibling = await makeSession(t, "group-sibling", { lineage });
    const otherMain = await makeSession(t, "other-main");
    const foreignRoot = otherMain.session.sessionManager.getSessionId();
    const otherChild = await makeSession(t, "other-child", {
      lineage: { rootSessionId: foreignRoot, parentSessionId: foreignRoot },
    });
    const listText = async (
      caller: { readonly session: AgentSession },
      params: Readonly<Record<string, unknown>> = {},
    ) => (await executeIntercom(caller, { action: "list", ...params })).content[0]?.text ?? "";
    // The child's group: its main, then three more children (its sibling and two fixture senders).
    const listed = await listText(child);
    assert.doesNotMatch(listed, /other-main|other-child/);
    assert.match(listed, /\*\*Main sessions \(1\):\*\*\n• group-main \(/);
    assert.match(listed, /\n\n\*\*Other child sessions in your group \(3: [^)]+\):\*\* /);
    assert.equal(
      listed.split("\n• ").length - 1,
      2,
      "the child and its main; children are counted",
    );
    assert.equal(listed.split("**Delivery:**").length - 1, 0, "compact list omits static footer");
    assert.equal(listed.split("↳").length - 1, 0, "compact list omits redundant self-target hint");
    const withRows = await listText(child, { children: true });
    assert.equal(withRows.split("\n• ").length - 1, 5, "the child, its main and three children");
    assert.ok(
      withRows.indexOf("\n• group-main (") < withRows.indexOf("\n• group-sibling ("),
      "the main is listed before the children",
    );
    const siblings = await listText(child, { to: "GROUP-SIBLING" });
    assert.match(
      siblings,
      /\*\*Main sessions matching "GROUP-SIBLING" \(0 of 1; omit `to` to list all\):\*\*\n\n\*\*Other child sessions in your group matching "GROUP-SIBLING" \(2 of 3\):\*\*\n(?:▸ [^\n]+\n)?• /,
    );
    assert.equal(siblings.split("\n• ").length - 1, 3, "the child and the two matching children");
    const filtered = await listText(child, { to: "GROUP-MAIN" });
    assert.match(
      filtered,
      /\*\*Main sessions matching "GROUP-MAIN" \(1 of 1; omit `to` to list all\):\*\*\n• group-main \(/,
    );
    assert.doesNotMatch(filtered, /sibling/);
    assert.match(await listText(child, { to: "absent" }), /matching "absent" \(0 of 3\):\*\*$/);
    // The main's own four children are counted; another group's child is not reachable at all.
    const status = (await executeIntercom(main, { action: "status" })).content[0]?.text ?? "";
    const version = text(record(readJson(path.join(repo, "package.json"))).version);
    const revision = existsSync(path.join(repo, ".git"))
      ? ` @ ${execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).slice(0, 8)}`
      : "";
    assert.ok(
      status.includes(`Broker: ${version}${revision}\nBroker root: ${path.resolve(repo)}\n`),
      status,
    );
    for (const view of [await listText(main), status]) {
      assert.match(view, /\*\*Other main sessions \(\d+\):\*\*\n• /);
      assert.match(view, /\n• other-main \(/);
      assert.match(view, /\n\n\*\*Child sessions in your group \(4: [^)]+\):\*\* /);
      assert.doesNotMatch(view, /other-child|• group-child|• group-sibling/);
    }
    const registered = await child.sender.listSessions();
    const childPresence = registered.find((peer) => peer.name === "group-child");
    assertDefined(childPresence);
    assert.equal(childPresence.rootSessionId, rootSessionId);
    assert.equal(childPresence.parentSessionId, rootSessionId);
    const other = (await otherMain.sender.listSessions()).find(
      (peer) => peer.name === "other-main",
    );
    assertDefined(other);
    const hidden = (await otherChild.sender.listSessions()).find(
      (peer) => peer.name === "other-child",
    );
    assertDefined(hidden);
    assert.equal(
      (await child.sender.send(other.id, { text: "Forbidden direct target" })).accepted,
      false,
    );
    assert.ok("error" in (await child.sender.last(other.id)));
    assert.equal(
      (await main.sender.send(hidden.id, { text: "Forbidden foreign child" })).accepted,
      false,
    );
    assert.ok("error" in (await main.sender.last(hidden.id)));
    const response = await executeIntercom(child, { action: "last", to: "group-sibling" });
    assert.equal(record(response.details).entryId, null);
    assert.equal(sibling.faux.state.callCount, 0);
    assert.deepEqual(
      [
        ...main.errors,
        ...child.errors,
        ...sibling.errors,
        ...otherMain.errors,
        ...otherChild.errors,
      ],
      [],
    );
  },
);

for (const stopReason of ["stop", "length"] as const) {
  nodeTest(
    `native last reads the latest ${stopReason} response in full pages without waking a busy peer`,
    async (t) => {
      const release = gate(t);
      const reader = await makeSession(t, `last-reader-${stopReason}`);
      const targetName = `last-target-${stopReason}`;
      const target = await makeSession(t, targetName);
      const empty = record(
        (await executeIntercom(reader, { action: "last", to: targetName })).details,
      );
      assert.equal(empty.entryId, null);
      assert.equal(empty.text, "");
      assert.equal(target.faux.state.callCount, 0);
      const body = "Original assistant response 日本語 😀\n".repeat(2200);
      target.faux.setResponses([
        fauxAssistantMessage("Older completed response"),
        fauxAssistantMessage(body, { stopReason }),
        async () => {
          await release.promise;
          return fauxAssistantMessage("Newer response");
        },
      ]);
      await target.session.prompt("Publish an older response");
      const olderEntryId = target.session.sessionManager.getLeafId();
      assertDefined(olderEntryId);
      await target.session.prompt("Publish the latest response");
      const completedEntryId = target.session.sessionManager.getLeafId();
      const held = target.session.prompt("Hold another provider request");
      await waitFor(() => target.faux.state.callCount === 3, "busy target provider");
      let offset = 0,
        entryId: string | undefined;
      const pages: string[] = [];
      do {
        // Pages are independently fetched over the real broker and pinned to one native entry.
        const result = await executeIntercom(reader, {
          action: "last",
          to: targetName,
          offset,
          entryId,
          limit: 8192,
        });
        assert.notEqual(result.isError, true);
        const page = record(result.details);
        entryId ??= text(page.entryId);
        assert.equal(page.entryId, completedEntryId);
        assert.equal(page.entryId, entryId);
        assert.equal(page.offset, offset);
        assert.equal(page.totalLength, body.length);
        const expectedStatus = pages.length === 0 ? "thinking" : "idle";
        assert.equal(text(record(page.session).status), expectedStatus);
        assert.equal(text(record(page.session).name), targetName);
        pages.push(text(page.text));
        const [replyPage, detailPage] = result.content;
        assert.ok(replyPage !== undefined && detailPage !== undefined, "expected reply pages");
        assert.equal(text(replyPage.text), page.text);
        assert.match(text(detailPage.text), /Session: last-target/);
        assert.ok(text(detailPage.text).includes(`Status: ${expectedStatus}`));
        if (page.nextOffset !== undefined) {
          assert.match(text(detailPage.text), /Next page: intercom\(/);
        }
        if (pages.length === 1) {
          release.resolve();
          // The newer native final must publish before the next pinned read.
          await held;
        }
        if (page.nextOffset === undefined) {
          break;
        }
        offset = numberValue(page.nextOffset);
      } while (offset < body.length);
      assert.equal(pages.join(""), body);
      assert.ok(pages.length > 1);
      assert.equal(target.faux.state.callCount, 3);
      assert.equal(target.session.isStreaming, false);
      assert.equal(reader.faux.state.callCount, 0);
      assert.equal(
        target.session.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "custom_message").length,
        0,
      );
      const invalid = await reader.sender.last(targetName, { entryId: "foreign-entry" });
      assert.ok("error" in invalid);
      assertDefined(entryId);
      await target.session.navigateTree(olderEntryId, { summarize: false });
      const offBranch = await reader.sender.last(targetName, { entryId, offset: 8192 });
      assert.ok("error" in offBranch);
      assert.match(offBranch.error, /active session branch/);
      assert.equal(target.faux.state.callCount, 3);
      assert.deepEqual([...reader.errors, ...target.errors], []);
    },
  );
}

function restartFixture(t: TestContext, mode: string, directory: string, sessionFile?: string) {
  const child = spawn(
    process.execPath,
    [
      path.join(repo, "test/fixtures/pi-intercom-native-resume.mjs"),
      mode,
      directory,
      ...(sessionFile !== undefined ? [sessionFile] : []),
    ],
    {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        USERPROFILE: process.env.USERPROFILE,
        TMPDIR: tmpdir(),
        PI_CODING_AGENT_DIR: agentDir,
        PI_INTERCOM_RUNTIME_DIR: process.env.PI_INTERCOM_RUNTIME_DIR,
        PI_OFFLINE: "1",
        JITI_FS_CACHE: path.join(root, "jiti-child"),
        PI_PACKAGE_DIR: sdkRoot,
        PI_INTERCOM_TEST_EXTENSION: process.env.PI_INTERCOM_TEST_EXTENSION,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    },
  );
  let output = "";
  const messages: unknown[] = [];
  child.on("message", (message: unknown) => {
    messages.push(message);
  });
  assert.ok(child.stdout && child.stderr);
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  const collect = (chunk: unknown) => {
    output += text(chunk);
  };
  child.stdout.on("data", collect);
  child.stderr.on("data", collect);
  const exited = once(child, "exit");
  const result = receiveResume(child);
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
    await exited;
    if (evidenceDir !== undefined && evidenceDir !== "") {
      writeFileSync(
        path.join(root, `${path.basename(directory)}-${mode}.json`),
        JSON.stringify({ messages, output }, null, 2),
      );
    }
  });
  return { child, result, exited };
}

nodeTest(
  "fresh native processes resume pending messages once without fork/new-session adoption",
  async (t) => {
    const sender = new IntercomClient();
    await sender.connect({ name: "restart-sender", cwd: root, model: "fixture" });
    t.after(() => sender.disconnect());
    const seed = restartFixture(t, "seed", path.join(root, "restart-seed"));
    const [ready] = await seed.result;
    assert.ok(ready !== undefined, "expected a ready fixture result");
    assert.equal(ready.type, "ready");
    for (const message of [
      { messageId: "native-steer", text: "native steering handoff" },
      { messageId: "native-steer-second", text: "second steering handoff" },
    ]) {
      assert.equal((await sender.send("restart-parent", message)).accepted, true);
    }
    const snapshotPromise = receiveResume(seed.child);
    seed.child.send({ action: "snapshot" });
    const [snapshot] = await snapshotPromise;
    assert.ok(snapshot !== undefined, "expected a snapshot result");
    assert.equal(snapshot.nativeQueued, true);
    assert.match(snapshot.status, /Pending inbound messages: 2/);
    assert.deepEqual(snapshot.visibleIds, []);
    const snapshotSteer = record(snapshot.provenance["native-steer"]);
    const beforePlacement = record(record(snapshotSteer.current).receipt);
    assert.equal(beforePlacement.nativeHandoff, true);
    assert.equal(beforePlacement.placementEntryId, null);
    assert.equal(record(beforePlacement.sender).peerId, sender.sessionId);
    const saved = parseSessionEntries(readFileSync(ready.sessionFile, "utf8"));
    seed.child.kill("SIGKILL");
    await seed.exited;

    let forkCheckpointOwners: string[] = [];
    for (const mode of ["fork", "new"]) {
      const fresh = restartFixture(t, mode, path.join(root, `restart-${mode}`), ready.sessionFile);
      // These processes share a broker target and must not overlap.
      const [result] = await fresh.result;
      assert.ok(result !== undefined, "expected a fresh restart result");
      // Release the previous native process before starting its successor.
      await fresh.exited;
      assert.notEqual(result.sessionId, ready.sessionId);
      assert.equal(
        result.modelCalls,
        0,
        `${mode} must not adopt another session's pending messages`,
      );
      assert.deepEqual(result.visibleIds, []);
      assert.match(result.status, /Pending inbound messages: 0/);
      if (mode === "fork") {
        forkCheckpointOwners = [...result.checkpointOwners];
        const freshSteer = record(result.provenance["native-steer"]);
        assert.deepEqual(record(freshSteer.current), { error: "receipt_not_found" });
        assert.deepEqual(record(freshSteer.original), {
          error: "publication_unavailable",
        });
      }
      assert.deepEqual(result.errors, []);
    }

    for (const attempt of [1, 2]) {
      const resumed = restartFixture(
        t,
        "resume",
        path.join(root, `restart-resume-${attempt}`),
        ready.sessionFile,
      );
      // The second resume must read the journal produced by the first resume.
      const [result] = await resumed.result;
      assert.ok(result !== undefined, "expected a resumed restart result");
      // Do not overlap native processes that own the same saved session.
      await resumed.exited;
      assert.equal(result.sessionId, ready.sessionId);
      const resumedSteer = record(result.provenance["native-steer"]);
      const recoveredReceipt = record(record(resumedSteer.current).receipt);
      assert.equal(recoveredReceipt.rootSessionId, ready.sessionId);
      assert.equal(record(recoveredReceipt.sender).peerId, sender.sessionId);
      assert.equal(recoveredReceipt.checkpointEntryId, beforePlacement.checkpointEntryId);
      assert.equal(recoveredReceipt.textSha256, beforePlacement.textSha256);
      assert.equal(typeof recoveredReceipt.placementEntryId, "string");
      assert.equal(
        result.modelCalls,
        attempt === 1 ? 1 : 0,
        "only the first resume needs a delivery turn",
      );
      assert.deepEqual(
        result.visibleIds.toSorted((a, b) => a.localeCompare(b)),
        ["native-steer", "native-steer-second"],
      );
      assert.match(result.status, /Pending inbound messages: 0/);
      assert.deepEqual(result.errors, []);
    }
    assert.deepEqual(forkCheckpointOwners, [ready.sessionId]);
    assert.equal(
      saved.filter(
        (entry) =>
          entry.type === "custom" &&
          entry.customType === "intercom_delivery" &&
          at(entry, "data", "entry") !== undefined,
      ).length,
      2,
      "each received body is checkpointed once before process loss",
    );
  },
);

nodeTest(
  "native ordinary progress reaches the first tool boundary before the recipient finishes",
  async (t) => {
    const firstGate = gate(t),
      secondGate = gate(t);
    let firstStarted = false,
      secondStarted = false,
      seenAtBoundary = "";
    const parent = await makeSession(t, "timely-progress-parent", {
      hasUI: true,
      configure(pi) {
        pi.registerTool({
          name: "first_gate",
          label: "First gate",
          description: "Controlled first boundary",
          parameters: Type.Object({}),
          async execute() {
            firstStarted = true;
            await firstGate.promise;
            return { content: [{ type: "text", text: "First tool finished" }], details: {} };
          },
        });
        pi.registerTool({
          name: "second_gate",
          label: "Second gate",
          description: "Keep parent work active",
          parameters: Type.Object({}),
          async execute() {
            secondStarted = true;
            await secondGate.promise;
            return { content: [{ type: "text", text: "Second tool finished" }], details: {} };
          },
        });
      },
    });
    const child = await makeSession(t, "timely-progress-child");
    parent.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("first_gate", {}), { stopReason: "toolUse" }),
      (context) => {
        seenAtBoundary = JSON.stringify(context);
        return fauxAssistantMessage(fauxToolCall("second_gate", {}), { stopReason: "toolUse" });
      },
      fauxAssistantMessage("Parent work completed"),
    ]);
    const running = parent.session.prompt("Work through both controlled boundaries");
    await waitFor(() => firstStarted, "first parent tool");
    const contact = registeredTool(child.session, "intercom");
    const receipt = await contact.execute(
      "timely-discovery",
      {
        action: "send",
        to: "timely-progress-parent",
        message: "A required migration changes the API decision.",
      },
      new AbortController().signal,
    );
    const receiptDetails = record(receipt.details);
    assert.equal(receiptDetails.accepted, true);
    // Broker acceptance is not recipient admission. Keep the first tool active
    // until public recipient status confirms this exact message's native handoff.
    await waitFor(
      async () =>
        (await parent.status()).includes(
          `[${text(receiptDetails.messageId)}] (delivered to model queue; not yet consumed)`,
        ),
      "progress admitted during first parent tool",
    );
    assert.equal(secondStarted, false);
    firstGate.resolve();
    await waitFor(() => secondStarted, "second parent tool");
    assert.match(seenAtBoundary, /A required migration changes the API decision/);
    assert.equal(
      parent.session.isIdle,
      false,
      "progress was consumed before parent work completed",
    );
    assert.equal(receiptDetails.delivered, true);
    secondGate.resolve();
    await running;
    assert.equal(parent.faux.state.callCount, 3, "no delayed progress-only turn");
    assert.deepEqual(parent.errors, []);
  },
);

nodeTest(
  "native runtime disposal cancels deferred startup before any broker registration",
  async (t) => {
    const receiver = await makeSession(t, "dispose-deferred", { waitForRegistration: false });
    await receiver.dispose();
    // The observer's real round trip runs after the canceled startup timer was due.
    assert.ok(
      !(await receiver.sender.listSessions()).some((peer) => peer.name === "dispose-deferred"),
    );
    assert.equal(receiver.faux.state.callCount, 0);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native public tools resolve displayed targets safely through duplicate names and prefix collisions",
  async (t) => {
    const receiver = await makeSession(t, "target-resolution");
    const duplicates = [new IntercomClient(), new IntercomClient()];
    const collision = new IntercomClient();
    t.after(async () => {
      await Promise.all([...duplicates, collision].map((client) => client.disconnect()));
    });
    await Promise.all(
      duplicates.map((client) =>
        client.connect({ name: "duplicate", cwd: root, model: "fixture" }),
      ),
    );
    const target = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "duplicate",
    );
    const peer = duplicates.find((client) => client.sessionId === target.id);
    assertDefined(peer);
    const short = target.id.slice(0, 8);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${short}`),
    );
    const firstReceived: Promise<unknown> = once(peer, "message");
    const sending = executeIntercom(receiver, {
      action: "send",
      to: short,
      message: "safe send",
    });
    const [from, input] = array(await firstReceived).map(record);
    assert.ok(from !== undefined && input !== undefined, "expected a delivered send frame");
    assert.equal(at(input, "content", "text"), "safe send");
    assert.equal(Object.hasOwn(input, "delivery"), false);
    assert.notEqual((await sending).isError, true);
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short.slice(0, 7), message: "unsafe" }),
        )
      ).message,
      /too short/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: "duplicate", message: "ambiguous" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    await collision.connect({ name: short, cwd: root, model: "fixture" });
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short, message: "collision" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    const safe = target.id.slice(0, 9);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${safe}`),
    );
    const received = once(peer, "message");
    await executeIntercom(receiver, { action: "send", to: safe, message: "Longer safe target" });
    assert.equal(at(array(await received)[1], "content", "text"), "Longer safe target");
    assert.deepEqual(receiver.errors, []);
  },
);

for (const stage of ["resolution", "confirmation"]) {
  nodeTest(`local abort during ${stage} is not sent`, async (t) => {
    const target = `sender-cancel-${stage}`;
    const controller = new AbortController();
    const entered = gate(t);
    const release = gate(t);
    let dialogSignal: AbortSignal | undefined;
    let resumeList: (() => void) | undefined;
    const owner = await makeSession(t, `cancel-${stage}`, {
      config: { confirmSend: stage === "confirmation" },
      hasUI: true,
      confirm: async (_title, _message, options) => {
        dialogSignal = options?.signal;
        entered.resolve();
        await release.promise;
        return true;
      },
    });
    const frames: unknown[] = [];
    owner.sender.on("message", (_from, message: unknown) => frames.push(message));
    if (stage === "resolution") {
      const write: unknown = Reflect.get(net.Socket.prototype, "write");
      assert.ok(typeof write === "function");
      t.mock.method(
        net.Socket.prototype,
        "write",
        function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
          const chunk = args[0];
          if (
            Buffer.isBuffer(chunk) &&
            chunk.subarray(4).toString().includes(`"resolveTarget":"${target}"`)
          ) {
            entered.resolve();
            resumeList = () => {
              Reflect.apply(write, this, args);
            };
            return true;
          }
          return Reflect.apply(write, this, args) === true;
        },
      );
    }
    const sending = registeredTool(owner.session, "intercom").execute(
      "cancel",
      { action: "send", to: target, message: "must not arrive" },
      controller.signal,
    );
    await entered.promise;
    controller.abort();
    release.resolve();
    resumeList?.();
    const result = await sending;
    await owner.sender.listSessions();
    assert.deepEqual(frames, []);
    assert.equal(
      owner.session.sessionManager
        .getEntries()
        .some((entry) => entry.type === "custom" && entry.customType === "intercom_sent"),
      false,
    );
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /not sent/i);
    assert.equal(at(result, "details", "deliveryUnknown"), false);
    assert.equal(at(result, "details", "accepted"), false);
    if (stage === "confirmation") {
      assert.equal(dialogSignal, controller.signal);
    }
  });
}

nodeTest(
  "agent loop returns structured invalid_input for control characters and empty labels",
  async (t) => {
    const owner = await makeSession(t, "invalid-snippet", { config: { sendTimeoutMs: 500 } });
    const frames: unknown[] = [];
    owner.sender.on("message", (_from, message: unknown) => frames.push(message));
    const invalid = [
      { path: "message", message: "\u001b[31mtext" },
      { path: "attachments[0].content", content: "\u001b[31mred" },
      { path: "attachments[0].language", language: "" },
      { path: "attachments[0].name", name: "" },
    ];
    const calls = invalid.map(({ path: _path, message, ...attachment }) =>
      fauxToolCall("intercom", {
        action: "send",
        to: "sender-invalid-snippet",
        message: message ?? "test",
        attachments: [{ type: "snippet", name: "file", content: "text", ...attachment }],
      }),
    );
    owner.faux.setResponses([
      fauxAssistantMessage(calls, { stopReason: "toolUse" }),
      fauxAssistantMessage("I will correct the input"),
    ]);
    await owner.session.prompt("Check invalid sends");
    const results = owner.session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
      );
    assert.equal(results.length, invalid.length);
    for (const [index, { path: field }] of invalid.entries()) {
      const result = results[index];
      assertDefined(result);
      assert.equal(result.isError, true);
      const details = record(result.details);
      assert.equal(details.reasonCode, "invalid_input");
      assert.equal(details.deliveryUnknown, false);
      assert.equal(details.accepted, false);
      assert.equal(details.delivered, false);
      assert.notEqual(text(details.messageId), "");
      assert.equal(at(details, "nextActions", "0", "action"), "send");
      const words = text(at(result, "content", "0", "text"));
      assert.ok(words.includes(field), words);
      assert.match(words, /not sent.*(remove ANSI|nonempty)/i);
    }
    await owner.sender.listSessions();
    assert.deepEqual(frames, []);
    assert.deepEqual(owner.errors, []);
  },
);

nodeTest(
  "native send preserves delivery uncertainty and its original ID after a lost acknowledgement",
  async (t) => {
    const sender = await makeSession(t, "lost-send-ack", { config: { sendTimeoutMs: 500 } });
    const tooLarge = await failureOf(
      executeIntercom(sender, {
        action: "send",
        to: "sender-lost-send-ack",
        message: "x".repeat(MAX_FRAME_SIZE_BYTES),
      }),
    );
    assert.match(tooLarge.message, /message too large/);
    assert.equal(tooLarge.details.accepted, false);
    assert.equal(tooLarge.details.delivered, false);
    assert.equal(tooLarge.details.deliveryUnknown, false);
    assert.doesNotMatch(JSON.stringify(tooLarge.details.nextActions), /may still arrive/);
    const originalWrite: unknown = Reflect.get(net.Socket.prototype, "write");
    assert.ok(typeof originalWrite === "function");
    const held: Buffer[] = [];
    let release: (() => void) | undefined;
    t.after(() => release?.());
    t.mock.method(
      net.Socket.prototype,
      "write",
      function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
        const chunk = args[0];
        if (
          release === undefined &&
          Buffer.isBuffer(chunk) &&
          chunk.subarray(4).toString().includes('"type":"send"') &&
          chunk.subarray(4).toString().includes("Send with a lost acknowledgement")
        ) {
          const emit = this.emit.bind(this);
          let released = false;
          t.mock.method(this, "emit", (event: string | symbol, ...values: unknown[]) => {
            if (!released && event === "data" && Buffer.isBuffer(values[0])) {
              held.push(values[0]);
              return true;
            }
            return Reflect.apply(emit, this, [event, ...values]) === true;
          });
          release = () => {
            released = true;
            for (const data of held.splice(0)) {
              emit("data", data);
            }
          };
        }
        return Reflect.apply(originalWrite, this, args) === true;
      },
    );
    const received = once(sender.sender, "message");
    sender.faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("intercom", {
            action: "send",
            to: "sender-lost-send-ack",
            message: "Send with a lost acknowledgement",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("I will inspect the recipient before retrying."),
    ]);
    const sending = sender.session.prompt("Send once");

    const question = record(array(await received)[1]);
    assert.equal(at(question, "content", "text"), "Send with a lost acknowledgement");
    await sending;
    const result = sender.session.sessionManager
      .getEntries()
      .find(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolName === "intercom",
      );
    assert.equal(at(result, "message", "isError"), true);
    assertDefined(release);
    assert.ok(held.length > 0, "the actual broker acknowledgement reached the held socket");
    const details = record(at(result, "message", "details"));
    assert.equal(details.deliveryUnknown, true);
    assert.equal(details.messageId, question.id);
    assert.equal(Object.hasOwn(details, "accepted"), false);
    assert.equal(Object.hasOwn(details, "delivered"), false);
    assert.match(JSON.stringify(details.nextActions), /before retrying/);

    release();
    const nextReceived = once(sender.sender, "message");
    const next = await executeIntercom(sender, {
      action: "send",
      to: "sender-lost-send-ack",
      message: "Send after the late acknowledgement",
    });
    const nextMessage = record(array(await nextReceived)[1]);
    assert.equal(at(nextMessage, "content", "text"), "Send after the late acknowledgement");
    assert.equal(record(next.details).messageId, nextMessage.id);
    assert.notEqual(nextMessage.id, question.id);
    assert.equal(record(next.details).accepted, true);
    assert.deepEqual(sender.errors, []);
  },
);

/**
 * A stand-in `ssh` on PATH: it records each call, then runs the remote command line itself, in a
 * real shell, with the caller's stdin and stdout as its pipes.
 */
function standInDevices(t: TestContext) {
  const fixture = path.join(root, "devices");
  const bin = path.join(fixture, "bin");
  const installed = ".pi/agent/git/github.com/fitchmultz/pi-subagents/dist/pi-intercom";
  const cli = path.join(fixture, "home", installed);
  // Short, like every socket directory. `quiet` is never created, so no broker can run in it.
  const quietRuntime = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "quiet");
  const farRuntime = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "far");
  for (const directory of [bin, cli, path.join(fixture, "old-home")]) {
    mkdirSync(directory, { recursive: true });
  }
  writeFileSync(path.join(cli, "package.json"), JSON.stringify({ type: "module" }));
  // The installed command of a device: this checkout's source, at the installed path.
  for (const entry of ["remote-cli", "publish-leads"]) {
    writeFileSync(
      path.join(cli, `${entry}.js`),
      `import ${JSON.stringify(pathToFileURL(path.join(repo, `src/pi-intercom/${entry}.ts`)).href)};\n`,
    );
  }
  const scripts = {
    node: `#!/bin/sh\nprintf '%s\\n' "$PI_INTERCOM_RUNTIME_DIR" >> '${fixture}/boots.log'\nexec '${process.execPath}' "$@"\n`,
    // `down` does not answer. `old` has no command installed.
    // `quiet` runs no broker. `broken` has a socket directory that the command refuses.
    // `far` is a device with its own broker. `drop` and `fade` are `far` behind a connection
    // that is lost while the command runs: `drop` once the device has the request, and
    // `fade` after the first line of its answer.
    ssh: `#!/usr/bin/env bash
printf '%s\\n' "$*" >> '${fixture}/calls.log'
device="\${@: -2:1}"
command="\${@: -1}"
export HOME='${fixture}/home'
case "$device" in
  stalled) read -r unused; exit 255 ;;
  down) echo "ssh: connect to host down port 22: Operation timed out" >&2; exit 255 ;;
  old) export HOME='${fixture}/old-home' ;;
  legacy) export HOME='${fixture}/old-home' PI_INTERCOM_RUNTIME_DIR='${farRuntime}' ;;
  quiet) export PI_INTERCOM_RUNTIME_DIR='${quietRuntime}' ;;
  broken) export PI_INTERCOM_RUNTIME_DIR=relative ;;
  deadline) read -r -t 5 unused; exit 255 ;;
  handed) echo; cat > '${fixture}/handed'; exec sleep 5 ;;
  mobile) export PI_INTERCOM_RUNTIME_DIR='${path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "local")}' ;;
  offline) test -f '${fixture}/online' || exit 255; export PI_INTERCOM_RUNTIME_DIR='${quietRuntime}' ;;
  far | drop | fade) export PI_INTERCOM_RUNTIME_DIR='${farRuntime}' ;;
esac
if [[ "$command" = *"/publish-leads.js"* ]]; then
  sh -c "$command"
  status=$?
  echo "$device" >> '${fixture}/ended.log'
  exit "$status"
fi
remote() {
  tee -a "${fixture}/request-$device.json" | sh -c "$command" | tee "${fixture}/reply-$device.json"
  local status="\${PIPESTATUS[1]}"
  echo >> "${fixture}/request-$device.json"
  return "$status"
}
# Passes each line on at once, then closes the connection.
lines() {
  local left="$1" line
  while [ "$left" -gt 0 ] && IFS= read -r line; do
    printf '%s\\n' "$line"
    left=$((left - 1))
  done
}
# The line that says the device answers, and for \`fade\` one more.
case "$device" in
  drop) remote | lines 1 ;;
  fade) remote | lines 2 ;;
  *) remote; exit ;;
esac
echo "Connection to $device closed by remote host." >&2
exit 255
`,
  };
  for (const [name, script] of Object.entries(scripts)) {
    writeFileSync(path.join(bin, name), script);
    chmodSync(path.join(bin, name), 0o755);
  }
  const previous = text(process.env.PATH);
  process.env.PATH = `${bin}:${previous}`;
  t.after(() => {
    process.env.PATH = previous;
    rmSync(fixture, { recursive: true, force: true });
  });
  const callsLog = path.join(fixture, "calls.log");
  return {
    fixture,
    legacyCli: path.join(fixture, "old-home", installed, "remote-cli.js"),
    quietRuntime,
    farRuntime,
    boots: () => {
      const log = path.join(fixture, "boots.log");
      return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
    },
    calls: () => (existsSync(callsLog) ? readFileSync(callsLog, "utf8").trim().split("\n") : []),
    /** The requests that `device` was sent, oldest first. */
    requests: (device: string) => {
      const file = path.join(fixture, `request-${device}.json`);
      return existsSync(file)
        ? readFileSync(file, "utf8")
            .split("\n")
            .filter((line) => line !== "")
        : [];
    },
  };
}

nodeTest(
  "native device list runs one ssh per configured device for a main and prints each outcome",
  async (t) => {
    const devices = standInDevices(t);
    const config = {
      device: "home",
      otherDevices: ["peer", "quiet", "down", "old", "broken"],
      passiveDevices: ["peer"],
    };
    const main = await makeSession(t, "device-main", { config });
    const rootSessionId = main.session.sessionManager.getSessionId();
    const child = await makeSession(t, "device-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    const unset = await makeSession(t, "device-unset");
    const bridge = new IntercomClient();
    t.after(() => bridge.disconnect());
    await bridge.connect(
      { name: "bridge-bot", cwd: root, model: "remote-bridge" },
      "remote-fixture-bridge",
    );
    for (const nativeSender of [undefined, true] as const) {
      const transient = new IntercomClient();
      t.after(() => transient.disconnect());
      const name = nativeSender === true ? "native-relay" : "one-way-forward";
      await transient.connect(
        { name: `${name}@peer`, cwd: root, model: "remote-cli", nativeSender },
        `test-${name}`,
      );
    }
    const present = await main.sender.listSessions();
    assert.deepEqual(
      present
        .filter(({ model }) => model === "remote-cli")
        .toSorted((left, right) => left.id.localeCompare(right.id))
        .map(({ nativeSender }) => nativeSender),
      [true, undefined],
    );
    const list = async (
      caller: { readonly session: AgentSession },
      params: Readonly<Record<string, unknown>>,
    ) => (await executeIntercom(caller, { action: "list", ...params })).content[0]?.text ?? "";

    // Without `device` the list is the local one, and nothing is run.
    const localList = await list(main, {});
    assert.match(localList, /\*\*Other main sessions \(\d+\):\*\*\n/);
    assert.match(localList, /• device-main \([^\n]+\[self, idle\]/);
    assert.doesNotMatch(localList, /worker_started:/);
    const refused = async (caller: { readonly session: AgentSession }, device: string) =>
      (await failureOf(executeIntercom(caller, { action: "list", device }))).message;
    assert.match(await refused(child, "all"), /Only a main session reaches other devices/);
    const message = await refused(unset, "all");
    assert.ok(message.startsWith("No devices are configured."), message);
    assert.ok(message.includes(path.join(agentDir, "intercom", "config.json")), message);
    assert.ok(message.includes('"device"') && message.includes('"otherDevices"'), message);
    assert.match(await refused(main, "home"), /"home" is this device/);
    assert.match(
      await refused(main, "elsewhere"),
      /Unknown device "elsewhere". Use "all" or one of: peer, quiet, down, old, broken\./,
    );
    assert.deepEqual(devices.calls(), []);

    const blocks = (await list(main, { device: "all" })).split("\n\n");
    assert.equal(blocks.length, 6, "five devices and the closing line");
    const [peer = "", quiet, down, old, broken, footer] = blocks;
    // The bridge mailbox is addressable; transient command peers and children are not listed.
    const rows = peer.split("\n").filter((line) => line.startsWith("• "));
    assert.equal(peer.split("\n")[0], `**Main sessions on peer (${rows.length}):**`);
    const mainRow = rows.find((row) => row.startsWith("• device-main@peer ("));
    assertDefined(mainRow);
    assert.ok(peer.includes(`▸ ${path.join(root, "device-main")}`));
    assert.match(mainRow, /^• device-main@peer \(pi-[0-9a-f]{5,}@peer\) \(\S+\) \[idle\]$/);
    assert.ok(rows.some((row) => row.startsWith("• device-unset@peer (")));
    assert.ok(rows.some((row) => row.startsWith("• fixture-host@peer (")));
    assert.doesNotMatch(peer, /worker_started:/);
    assert.ok(rows.some((row) => row.startsWith("• bridge-bot@peer (")));
    assert.doesNotMatch(peer, /device-child|intercom-list|\(remote-cli\)/);
    assert.equal(quiet, "**Main sessions on quiet (0):** no Pi session is connected there.");
    const listedAt = Date.now();
    const reply = (device: string) =>
      record(readJson(path.join(devices.fixture, `reply-${device}.json`)));
    // No broker runs for `quiet`: the command answers with an empty list and starts none.
    const { now, ...quietReply } = reply("quiet");
    assert.deepEqual(quietReply, { version: 1, sessions: [] });
    assert.ok(numberValue(now) <= listedAt && numberValue(now) > listedAt - 60_000);
    assert.equal(existsSync(devices.quietRuntime), false, "the command starts no broker");
    assert.ok(!devices.boots().includes(devices.quietRuntime), "an idle device must not boot Node");
    const sessions = records(reply("peer").sessions);
    assert.ok(
      sessions.some(({ model, name }) => model === "remote-bridge" && name === "bridge-bot"),
    );
    assert.deepEqual(
      sessions.filter(({ model }) => model === "remote-cli"),
      [],
    );
    // Only the fields of a row leave the device: no session root, incarnation or guard.
    const sent = sessions.find((session) => session.name === "device-main");
    assertDefined(sent);
    assert.ok(numberValue(sent.startedAt) <= listedAt && numberValue(sent.startedAt) > 0);
    assert.equal(sent.lastReader, true);
    assert.deepEqual(Object.keys(sent).toSorted(), [
      "cwd",
      "id",
      "lastIntercomActivity",
      "lastReader",
      "lastSeen",
      "model",
      "name",
      "projectId",
      "startedAt",
      "status",
    ]);
    assert.equal(down, "**down:** unreachable (connect to host down port 22: Operation timed out)");
    assert.equal(
      old,
      "**old:** not listed: its pi-subagents has no cross-device command; update pi-subagents there",
    );
    // An error that the command reports is shown. It is not read as "no sessions".
    assert.equal(
      broken,
      "**broken:** not listed: PI_INTERCOM_RUNTIME_DIR must be an absolute short Unix socket directory.",
    );
    assert.equal(
      footer,
      "**Other devices:** send reaches a main there by its target above, which ends in @device. last reads only the sessions of this device.",
    );
    const installed = (store: string) =>
      `~/.pi/agent/${store}/pi-subagents/dist/pi-intercom/remote-cli.js`;
    const fromGit = installed("git/github.com/fitchmultz");
    const fromNpm = installed("npm/node_modules/@fitchmultz");
    assert.deepEqual(
      devices
        .calls()
        .map((line) => {
          assert.ok(line.includes(fromGit) && line.includes(fromNpm));
          return line.split(" exec sh -c ")[0];
        })
        .sort((a, b) => String(a).localeCompare(String(b))),
      ["broken", "down", "old", "peer", "quiet"].map(
        (device) => `-o BatchMode=yes -o ConnectTimeout=10 ${device}`,
      ),
    );
    assert.deepEqual(devices.requests("peer"), ['{"version":1,"command":"list","origin":"home"}']);

    const one = await list(main, { device: "peer", to: "FIXTURE-HOST" });
    assert.match(
      one,
      new RegExp(
        `^\\*\\*Main sessions on peer matching "FIXTURE-HOST" \\(1 of ${rows.length}\\):\\*\\*\\n• fixture-host@peer \\([^\\n]+\\n\\n\\*\\*Other devices:`,
      ),
    );
    assert.equal(devices.calls().length, 6, "one alias runs one ssh");
    const output = t.mock.method(console, "log", () => undefined);
    await main.session.prompt("/peers");
    const roster = String(output.mock.calls[0]?.arguments[0]);
    assert.match(roster, /home · online/u);
    assert.match(roster, /peer · online[^]*bridge-bot/u);
    assert.match(roster, /quiet · online · 0 peers/u);
    assert.match(roster, /down · unavailable · unreachable/u);
    assert.equal(devices.calls().length, 11, "the command queries each configured alias once");
    assert.equal(main.faux.state.callCount, 0);
    assert.equal(child.session.extensionRunner.getCommand("peers"), undefined);
    assert.deepEqual([main.errors, child.errors, unset.errors], [[], [], []]);
  },
);

nodeTest("lead lookups skip Node only for missing broker sockets", async (t) => {
  const devices = standInDevices(t);
  const lookup = () => listDeviceLeads("quiet", "home", AbortSignal.timeout(5000));
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(devices.boots(), []);
  mkdirSync(devices.quietRuntime);
  const socket = path.join(devices.quietRuntime, "broker.sock");
  const server = net.createServer().listen(`${socket}.tmp`);
  await once(server, "listening");
  renameSync(`${socket}.tmp`, socket);
  await server[Symbol.asyncDispose]();
  assert.deepEqual(await lookup(), []);
  assert.deepEqual(
    devices.boots(),
    [devices.quietRuntime],
    "a stale socket still goes through remote-cli",
  );
  rmSync(devices.quietRuntime, { recursive: true });
});

nodeTest(
  "the SSH precheck works across login shells with TMPDIR and Termux PREFIX sockets",
  async (t) => {
    const devices = standInDevices(t);
    await listDeviceLeads("quiet", "home");
    const [call] = devices.calls();
    assertDefined(call);
    const temp = mkdtempSync(path.join(process.platform === "android" ? tmpdir() : "/tmp", "ic-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    assertDefined(process.getuid);
    const dir = path.join(temp, `pi-intercom-${process.getuid()}`);
    mkdirSync(dir, { recursive: true });
    // Redirect the literal Unix fallback too. Neither this shell nor the
    // stand-in Node executable can access the workstation broker.
    const bin = path.join(devices.fixture, "bin");
    writeFileSync(path.join(bin, "node"), "#!/bin/sh\nprintf 'found\\n'\n");
    const command = text(call.split(" quiet ")[1]).replace('"/tmp/', `"${temp}/empty/`);
    assert.ok(command.includes(`"${temp}/empty/`));
    const prefix = path.join(temp, "other");
    const probe = (shell: string, extra: NodeJS.ProcessEnv = {}) => {
      const result = spawnSync(shell, ["-c", command], {
        env: {
          HOME: path.join(devices.fixture, "home"),
          PATH: process.env.PATH,
          TMPDIR: temp,
          PREFIX: prefix,
          ...extra,
        },
        encoding: "utf8",
      });
      assert.equal(result.status, 0, `${shell}: ${result.stderr}`);
      return result.stdout.trim();
    };
    const shells = ["sh", ...["/bin/zsh", "/bin/tcsh"].filter((shell) => existsSync(shell))];
    for (const shell of shells) {
      assert.match(probe(shell), /"sessions":\[\]/u);
      assert.equal(probe(shell, { PI_INTERCOM_RUNTIME_DIR: "relative" }), "found");
    }
    await using server = net.createServer().listen(path.join(dir, "broker.sock"));
    await once(server, "listening");
    for (const shell of shells) {
      assert.equal(probe(shell), "found");
    }
    const termux = path.join(prefix, "tmp", path.basename(dir));
    mkdirSync(termux, { recursive: true });
    await using android = net.createServer().listen(path.join(termux, "broker.sock"));
    await once(android, "listening");
    for (const shell of shells) {
      assert.equal(probe(shell, { TMPDIR: path.join(temp, "empty") }), "found");
    }
  },
);

nodeTest("device list bounds a stalled SSH process even without a caller deadline", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices({ device: "home", otherDevices: ["deadline"] }, false);
  const controller = new AbortController();
  const timeout = t.mock.method(AbortSignal, "timeout", () => controller.signal);
  const pending = remote.list("deadline");
  await waitFor(() => devices.calls().length === 1, "stalled SSH started");
  controller.abort();
  assert.ok(
    timeout.mock.calls.some(
      ({ arguments: [ms] }) => ms !== undefined && ms > 10_000 && ms <= 30_000,
    ),
  );
  const result = await pending;
  assert.ok("listings" in result && result.listings.some((row) => "failure" in row));
});

nodeTest(
  "SSH deadlines bound sends before and after handoff without losing delivery uncertainty",
  async (t) => {
    const devices = standInDevices(t);
    const remote = new RemoteDevices(
      { device: "home", otherDevices: ["deadline", "handed"] },
      false,
    );
    for (const [device, exact, cancel] of [
      ["deadline", false, false],
      ["handed", true, false],
      ["handed", false, true],
    ] as const) {
      const caller = new AbortController();
      const handed = device === "handed";
      const timer = new AbortController();
      const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
      const messageId = randomUUID();
      const outcome = assert.rejects(
        remote.send(
          fixtureClient,
          {
            kind: "remote",
            origin: "home",
            device,
            name: "peer",
            ...(exact ? { exact } : {}),
          },
          { signal: caller.signal, options: { text: "test", messageId } },
        ),
        (error: unknown) => {
          assert.ok(error instanceof SendError);
          assert.deepEqual(error.outcome, { kind: handed ? "unconfirmed" : "not-sent", messageId });
          if (cancel) {
            assert.match(error.message, /Cancelled/u);
          } else {
            assert.match(error.message, handed ? /Delivery unknown/u : /Not sent/u);
          }
          return true;
        },
      );
      await waitFor(
        () =>
          handed
            ? existsSync(path.join(devices.fixture, "handed")) &&
              readFileSync(path.join(devices.fixture, "handed"), "utf8").includes(messageId)
            : devices.calls().length === 1,
        "SSH reached the intended send phase",
      );
      (cancel ? caller : timer).abort();
      await outcome;
      assert.equal(timeout.mock.callCount(), 1);
      timeout.mock.restore();
    }
  },
);

nodeTest("forwarded PR feedback advertises only a verified bridge mailbox", async (t) => {
  const recipient = await makeSession(t, "review-recipient");
  const mailbox = "grok-bot-fitch-os";
  const keys = path.join(root, "review-keys");
  const { stdout } = await exec(process.execPath, [
    path.join(repo, "scripts/intercom-bridge-credentials.mjs"),
    "init",
    keys,
    mailbox,
    "--port",
    "0",
    "--cwd",
    root,
  ]);
  const credential = parseCredential(JSON.parse(stdout));
  const configPath = path.join(keys, "config.json");
  const config = record(readJson(configPath));
  config.stateDir = path.join(root, "review-mailboxes");
  mkdirSync(text(config.stateDir), { mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config));
  const launchBridge = () =>
    start("src/pi-intercom/bridge.ts", ["--config", configPath], process.env);
  const bridge = launchBridge();
  t.after(() => stop(bridge.child));
  const { api } = await bridgeApi(bridge, credential);
  assert.equal((await api("register", {})).status, 200);

  const dispatch = (
    messageId: string,
    returnAddress?: string,
    command: "send" | "ask" = "send",
  ) => {
    const result = spawnSync(process.execPath, [path.join(repo, "src/pi-intercom/remote-cli.ts")], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify({
        version: 1,
        command,
        origin: "review-box",
        device: "desk",
        from: { id: "pr-review", name: "pr-review", cwd: root },
        to: "review-recipient",
        message: { text: "PR feedback", messageId, returnAddress },
      }),
    });
    assert.ifError(result.error);
    return { status: result.status, reply: record(JSON.parse(result.stdout)) };
  };
  assert.deepEqual(dispatch("invalid-ask", mailbox, "ask"), {
    status: 1,
    reply: { version: 1, error: 'Unsupported command "ask".' },
  });
  const unverified = dispatch("unverified-feedback", "review-recipient");
  assert.equal(unverified.status, 1);
  assert.match(
    text(unverified.reply.error),
    /does not resolve to a connected durable bridge mailbox/,
  );

  recipient.faux.setResponses([
    fauxAssistantMessage("Read the notification"),
    (context) => {
      const modelMessage = JSON.stringify(context.messages.at(-1));
      const target = /Reply via intercom send to `([^`]+)`/.exec(modelMessage)?.[1];
      assertDefined(target);
      return fauxAssistantMessage(
        fauxToolCall("intercom", {
          action: "send",
          to: target,
          message: "Rebuttal: the existing check covers the reported path.",
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Sent the rebuttal"),
  ]);
  const notice = dispatch("one-way-feedback");
  assert.equal(notice.status, 0);
  assert.equal(at(notice.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("one-way-feedback").length === 1 && recipient.session.isIdle,
    "the native one-way notification",
  );
  assert.equal(
    at(recipient.visible("one-way-feedback")[0], "content"),
    "**📨 Forwarded by pr-review@review-box** · no Intercom reply address\n\nPR feedback",
  );

  const forwarded = dispatch("replyable-feedback", mailbox);
  assert.equal(forwarded.status, 0);
  assert.equal(at(forwarded.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("replyable-feedback").length === 1 && recipient.session.isIdle,
    "the native replyable notification",
  );
  const visible = recipient.visible("replyable-feedback")[0];
  const header = text(at(visible, "content"));
  assert.equal(
    header,
    "**📨 Forwarded by pr-review@review-box** · Reply via intercom send to `grok-bot-fitch-os` (if needed; no acknowledgements)\n\nPR feedback",
  );
  assert.equal(at(visible, "details", "message", "returnAddress"), mailbox);
  assert.equal(at(visible, "details", "message", "expectsReply"), undefined);
  assert.equal(at(visible, "details", "message", "replyTo"), undefined);

  const sent = recipient.session.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
  assert.equal(at(sent, "data", "to"), mailbox);
  const inbox = await api("inbox?waitMs=5000");
  assert.equal(inbox.status, 200);
  assert.equal(records(inbox.body.messages).length, 1);
  const rebuttal = records(inbox.body.messages)[0];
  assert.equal(at(rebuttal, "message", "id"), at(sent, "data", "messageId"));
  assert.equal(at(rebuttal, "from", "name"), "review-recipient");
  assert.equal(
    at(rebuttal, "message", "content", "text"),
    "Rebuttal: the existing check covers the reported path.",
  );
  await stop(bridge.child);
  const restarted = launchBridge();
  t.after(() => stop(restarted.child));
  const restored = await bridgeApi(restarted, credential);
  const persisted = await restored.api("inbox");
  assert.equal(persisted.status, 200);
  assert.deepEqual(persisted.body.messages, inbox.body.messages);
  assert.deepEqual(recipient.errors, []);
});

/** The device `far`: its own broker, and one main named `name` that is connected to it. */
async function farDevice(
  t: TestContext,
  devices: ReturnType<typeof standInDevices>,
  name: string,
  options: Pick<NonNullable<Parameters<typeof makeSession>[2]>, "configure" | "hasUI"> = {},
) {
  let log = "";
  const farBroker = launchBroker(devices.farRuntime, (chunk) => {
    log += text(chunk);
  });
  const home = text(process.env.PI_INTERCOM_RUNTIME_DIR);
  try {
    await waitFor(() => log.includes("Intercom broker started"), "the broker of far");
    process.env.PI_INTERCOM_RUNTIME_DIR = devices.farRuntime;
    const main = await makeSession(t, name, {
      ...options,
      waitForRegistration: false,
      config: { device: "far", otherDevices: ["home"] },
    });
    await executeIntercom(main, { action: "list" });
    await registeredSession(main.sender, main.session.sessionManager.getSessionId());
    return main;
  } finally {
    process.env.PI_INTERCOM_RUNTIME_DIR = home;
    // Registered after the session, so the session leaves before its broker stops.
    t.after(async () => {
      if (farBroker.exitCode === null) {
        const exited = once(farBroker, "exit");
        farBroker.kill("SIGTERM");
        await exited;
      }
    });
  }
}

function publicationFixture(t: TestContext) {
  const original = text(process.env.PI_INTERCOM_RUNTIME_DIR);
  const configPath = path.join(agentDir, "intercom/config.json");
  mkdirSync(path.dirname(configPath), { recursive: true });
  const brokers: ChildProcess[] = [];
  const clients: InstanceType<typeof IntercomClient>[] = [];
  t.after(async () => {
    process.env.PI_INTERCOM_RUNTIME_DIR = original;
    rmSync(configPath, { force: true });
    for (const client of clients) {
      await client.disconnect();
    }
    for (const child of brokers) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
  });
  const devices = standInDevices(t);
  const startDevice = async (runtime: string, config: object) => {
    let log = "";
    const profile = path.join(devices.fixture, path.basename(runtime));
    mkdirSync(path.join(profile, "intercom"), { recursive: true });
    writeFileSync(path.join(profile, "intercom/config.json"), JSON.stringify(config));
    const child = launchBroker(
      runtime,
      (chunk) => {
        log += text(chunk);
      },
      profile,
    );
    brokers.push(child);
    await waitFor(() => log.includes("Intercom broker started"), "isolated device broker");
    process.env.PI_INTERCOM_RUNTIME_DIR = runtime;
    const client = new IntercomClient();
    clients.push(client);
    const registration = { name: "main", cwd: root, model: "fixture", incarnation: randomUUID() };
    await client.connect(registration);
    return { client, child, registration };
  };
  const receiver = () =>
    startDevice(devices.farRuntime, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
  const sender = (
    runtime = "local",
    passiveDevices: readonly string[] = [],
    otherDevices = ["far"],
  ) =>
    startDevice(path.join(original, runtime), {
      device: "mobile",
      otherDevices,
      passiveDevices,
      publishLeads: true,
    });
  const work = {
    leadPaths: ["private.ts"],
    leadSignals: { refs: [hash("sha256", "MOB-421", "hex")], dependencies: [] },
  };
  const watch = { ...work, leadDevices: ["mobile"] };
  const change = async (
    client: InstanceType<typeof IntercomClient>,
    act: () => void | Promise<void>,
    expected: string[],
  ) => {
    const signal = AbortSignal.timeout(5000);
    const changed = once(client, "project_changed", { signal });
    await act();
    await changed;
    const rows = await client.projectLeads(false);
    assert.deepEqual(
      rows?.map((row) => row.name),
      expected,
    );
    assert.ok(rows.every((row) => row.id.endsWith("@mobile")));
  };
  const reader = {
    lead: { signals: work.leadSignals, devices: watch.leadDevices, paths: work.leadPaths },
  };
  return { receiver, sender, work, watch, change, devices, reader };
}

function observeDeviceProcesses(t: TestContext) {
  const children: Promise<unknown>[] = [];
  const spawned = (message: unknown) => {
    const child = record(message).process;
    assert.ok(child instanceof ChildProcess);
    children.push(once(child, "close"));
  };
  const processes = diagnosticChannel("child_process");
  processes.subscribe(spawned);
  t.after(() => {
    processes.unsubscribe(spawned);
  });
  return children;
}

async function localDevice(
  t: TestContext,
  f: ReturnType<typeof publicationFixture>,
  config: object,
) {
  const file = path.join(agentDir, "intercom/config.json");
  writeFileSync(file, JSON.stringify(config));
  const endpoint = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "local-test.sock");
  const server = net.createServer().listen(endpoint);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const reader = net.connect(endpoint);
  const socket: unknown = (await accepted)[0];
  assert.ok(socket instanceof net.Socket);
  const peer: {
    lead: typeof f.reader.lead | undefined;
    socket: net.Socket;
    info: { id: string; cwd: string; model: string; name: string };
    parking: boolean;
    wakeResults: boolean;
    wakeNotices: boolean;
    lastMessages: boolean;
    receiptReads: boolean;
  } = {
    lead: f.reader.lead,
    socket,
    info: { id: "local", cwd: root, model: "fixture", name: "first" },
    parking: false,
    wakeResults: false,
    wakeNotices: false,
    lastMessages: false,
    receiptReads: false,
  };
  const leads = new DeviceLeads(new Map([["local", peer]]));
  t.after(async () => {
    leads.stop();
    reader.destroy();
    socket.destroy();
    await server[Symbol.asyncDispose]();
    rmSync(endpoint, { force: true });
  });
  return { peer, leads, file, reader };
}

nodeTest(
  "passive device leads back off disconnected publications across real lead changes",
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["quiet", "far", "down"],
      publishLeads: true,
    });
    const children = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const change = async (elapsed: number) => {
      now += elapsed;
      peer.info.name = randomUUID();
      leads.changed();
      await nextTurn();
      await Promise.allSettled(children);
    };
    await change(0);
    await change(1000);
    await change(1000);
    assert.equal(f.devices.calls().length, 3);
    await change(28_000);
    assert.equal(f.devices.calls().length, 6);
    await change(30_000);
    assert.equal(f.devices.calls().length, 6);
    await change(30_000);
    assert.equal(f.devices.calls().length, 9);
  },
);

nodeTest("passive device leads bootstrap the requesting alias only", async (t) => {
  const f = publicationFixture(t);
  const { client } = await f.sender("local", [], ["quiet", "far"]);
  client.updatePresence(f.work);
  const ended = path.join(f.devices.fixture, "ended.log");
  await t.waitFor(() => assert.equal(readFileSync(ended, "utf8").trim().split("\n").length, 2));
  const receiver = await f.receiver();
  receiver.client.updatePresence(f.watch);
  await receiver.client.listSessions();
  await f.change(
    receiver.client,
    async () => {
      await listDeviceLeads("mobile", "far", undefined, true);
    },
    ["main"],
  );
  assert.equal(f.devices.calls().filter((line) => line.includes(" quiet ")).length, 1);
});

nodeTest(
  "passive device leads probe a silent publisher transport on an unchanged turn",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers();
    const ping: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      const frames: unknown[] = [];
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame.row !== undefined) {
            return;
          }
          if (frame.ping === true) {
            frames.push("ping");
            ping.resolve();
          } else if (frame.pong === true) {
            acknowledged.resolve();
          } else {
            writeMessage(socket, { type: "published" });
            // The pong proves the publisher processed the preceding ACK.
            writeMessage(socket, { type: "ping" });
          }
        }, acknowledged.reject),
      );
      await acknowledged.promise;
      t.mock.timers.tick(300_000);
      assert.deepEqual(frames, []);
      leads.matches(f.reader);
      leads.matches(f.reader);
      await ping.promise;
      t.mock.timers.tick(4999);
      assert.equal(socket.destroyed, false);
      t.mock.timers.tick(1);
      await children[0];
      assert.deepEqual(frames, ["ping"]);
      assert.equal(children.length, 1);
    } finally {
      leads.stop();
      socket.destroy();
      t.mock.timers.reset();
    }
  },
);

nodeTest("passive device leads never start a legacy stdin reader for a publication", async (t) => {
  const f = publicationFixture(t);
  mkdirSync(path.dirname(f.devices.legacyCli), { recursive: true });
  writeFileSync(f.devices.legacyCli, "process.stdin.resume();");
  const { leads } = await localDevice(t, f, {
    device: "mobile",
    otherDevices: ["legacy"],
    publishLeads: true,
  });
  mkdirSync(f.devices.farRuntime, { recursive: true });
  await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
  await once(server, "listening");
  const children = observeDeviceProcesses(t);
  leads.changed();
  await nextTurn();
  await waitFor(
    () => f.devices.boots().length > 0 || existsSync(path.join(f.devices.fixture, "ended.log")),
    "legacy capability check",
  );
  assert.deepEqual(f.devices.boots(), []);
  await children[0];
  leads.changed();
  await nextTurn();
  assert.equal(children.length, 1);
  const later = Date.now() + 30_000;
  t.mock.method(Date, "now", () => later);
  writeFileSync(
    path.join(path.dirname(f.devices.legacyCli), "publish-leads.js"),
    "process.stdin.once('data', () => process.stdin.destroy());",
  );
  leads.changed();
  await nextTurn();
  assert.equal(children.length, 2, "the publisher retries on demand after an upgrade");
  await children[1];
  assert.deepEqual(f.devices.boots(), [f.devices.farRuntime]);
});

nodeTest(
  "passive device leads discard an in-flight lookup when its alias is removed",
  async (t) => {
    const f = publicationFixture(t);
    const config = { device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] };
    const { leads, file } = await localDevice(t, f, config);
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    await sender.client.listSessions();
    const children = observeDeviceProcesses(t);
    leads.matches(f.reader);
    await nextTurn();
    assert.equal(children.length, 1);
    writeFileSync(file, JSON.stringify({ device: "far", otherDevices: [] }));
    await children[0];
    await nextTurn();
    assert.ok(
      records(record(readJson(path.join(f.devices.fixture, "reply-mobile.json"))).sessions).length >
        0,
    );
    writeFileSync(file, JSON.stringify(config));
    assert.deepEqual(leads.matches(f.reader), []);
  },
);

nodeTest(
  "passive device leads notify on a matching publication after the cached pull expired",
  async (t) => {
    const f = publicationFixture(t);
    const { leads, reader, peer } = await localDevice(t, f, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    await sender.client.listSessions();
    const children = observeDeviceProcesses(t);
    const notices: unknown[] = [];
    reader.on(
      "data",
      createMessageReader(
        (msg) => notices.push(record(msg).type),
        () => assert.fail("bad frame"),
      ),
    );
    leads.matches(f.reader);
    await nextTurn();
    await children[0];
    await waitFor(() => notices.length === 1, "initial match");
    const reply = record(readJson(path.join(f.devices.fixture, "reply-mobile.json")));
    const future = Date.now() + 61_000;
    t.mock.method(Date, "now", () => future);
    assert.deepEqual(leads.matches(f.reader), []);
    const header = { type: "publish-leads", version: 1, origin: "mobile" };
    leads.receive(peer.socket, { ...header, row: records(reply.sessions)[0] });
    leads.receive(peer.socket, header);
    await waitFor(() => notices.includes("published"), "snapshot accepted");
    assert.deepEqual(notices, ["project_changed", "project_changed", "published"]);
  },
);

nodeTest(
  "passive device leads back off failed bootstraps and park after bounded retries",
  async (t) => {
    const { devices, work } = publicationFixture(t);
    const config = { device: "desk", otherDevices: ["offline"], passiveDevices: ["offline"] };
    writeFileSync(path.join(agentDir, "intercom/config.json"), JSON.stringify(config));
    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const children = observeDeviceProcesses(t);
    const reader = {
      lead: { signals: work.leadSignals, devices: ["offline"], paths: work.leadPaths },
    };
    const request = async (elapsed: number, expected: number, caller = reader) => {
      now += elapsed;
      discovery.matches(caller);
      await nextTurn();
      assert.equal(children.length, expected);
      await children.at(-1);
      await nextTurn();
    };
    await request(0, 1);
    await request(59_999, 1);
    await request(1, 2);
    await request(299_999, 2);
    await request(1, 3);
    await request(3_600_000, 3);
    await request(3_600_000, 3, { ...reader });

    // A device that answers empty on a retry also parks immediately.
    const recovering = new DeviceLeads(new Map());
    t.after(() => recovering.stop());
    const retry = async (elapsed: number, expected: number, caller = reader) => {
      now += elapsed;
      recovering.matches(caller);
      await nextTurn();
      assert.equal(children.length, expected);
      await children.at(-1);
      await nextTurn();
    };
    await retry(0, 4);
    writeFileSync(path.join(devices.fixture, "online"), "");
    await retry(60_000, 5);
    await retry(3_600_000, 5);
    await retry(3_600_000, 5, { ...reader });
  },
);

function passiveReceiver(t: TestContext) {
  const config = { device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] };
  writeFileSync(path.join(agentDir, "intercom/config.json"), JSON.stringify(config));
  const receiver = new DeviceLeads(new Map());
  t.after(() => receiver.stop());
  return receiver;
}

nodeTest(
  "passive device leads stay visible over one-way SSH at 30s and park once empty",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    const ended = path.join(f.devices.fixture, "ended.log");
    await waitFor(() => existsSync(ended), "reverse SSH can't reach the desktop");
    const pulls = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const turn = async (elapsed: number, expected: number, reader = f.reader) => {
      now += elapsed;
      const names = receiver.matches(reader).map((row) => row.name);
      await nextTurn();
      assert.equal(pulls.length, expected);
      await pulls.at(-1);
      await nextTurn();
      return names;
    };
    assert.deepEqual(await turn(0, 1), []);
    assert.deepEqual(await turn(29_999, 1), ["main"]);
    assert.deepEqual(await turn(1, 2), ["main"]);
    assert.deepEqual(await turn(30_000, 3), ["main"]);
    sender.client.updatePresence({ leadPaths: null });
    await sender.client.listSessions();
    assert.deepEqual(await turn(30_000, 4), ["main"]);
    assert.deepEqual(await turn(30_000, 4), []);
    assert.deepEqual(await turn(3_600_000, 4), []);
    assert.deepEqual(await turn(0, 4, { ...f.reader }), []);
    assert.deepEqual(await turn(3_600_000, 4, { ...f.reader }), []);
  },
);

nodeTest(
  "passive device leads park silently after an empty bootstrap across clock jumps and new mains",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const children = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const matches = (reader = f.reader) => receiver.matches(reader).map((row) => row.name);
    assert.deepEqual(matches(), []);
    await nextTurn();
    assert.equal(children.length, 1);
    await children[0];
    await nextTurn();
    assert.deepEqual(f.devices.boots(), [], "no Node process on the idle phone");
    assert.match(
      text(f.devices.calls()[0]),
      /-o BatchMode=yes -o ConnectTimeout=10 -S none -o ControlMaster=no -o ServerAliveInterval=0 -o TCPKeepAlive=no mobile /u,
    );

    for (const [elapsed, reader] of [
      [300_000, f.reader],
      [3_600_000, { ...f.reader }],
      [86_400_000, { ...f.reader }],
    ] as const) {
      now += elapsed;
      assert.deepEqual(matches(reader), []);
      await nextTurn();
    }
    assert.equal(
      f.devices.calls().filter((line) => line.includes(" mobile ")).length,
      1,
      "idle passive device stays silent across clock jumps and new mains",
    );

    // Later active work on the passive device is discovered via reverse push with zero desktop pulls.
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const sender = await f.sender();
    const connected = once(server, "connection", { signal: AbortSignal.timeout(5000) });
    sender.client.updatePresence(f.work);
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    try {
      socket.on(
        "data",
        createMessageReader(
          (value) => receiver.receive(socket, record(value)),
          () => assert.fail("invalid publication"),
        ),
      );
      await waitFor(() => socket.bytesWritten > 0, "the receiver acknowledged the live snapshot");
      now += 3_600_000;
      assert.deepEqual(matches(), ["main"]);
      await nextTurn();
      assert.equal(
        f.devices.calls().filter((line) => line.includes(" mobile ")).length,
        1,
        "push discovery requires no follow-up pull",
      );
    } finally {
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads stay silent after clean push withdrawal across turns and clock jumps",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const sender = await f.sender();
    const connected = once(server, "connection", { signal: AbortSignal.timeout(5000) });
    sender.client.updatePresence(f.work);
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    try {
      socket.on(
        "data",
        createMessageReader(
          (value) => receiver.receive(socket, record(value)),
          () => assert.fail("invalid publication"),
        ),
      );
      await waitFor(() => socket.bytesWritten > 0, "the receiver acknowledged the live snapshot");
      assert.deepEqual(
        receiver.matches(f.reader).map((row) => row.name),
        ["main"],
      );
      const pulls = observeDeviceProcesses(t);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      sender.client.updatePresence({ leadPaths: null });
      await closed;
      assert.deepEqual(receiver.matches(f.reader), []);
      now += 3_600_000;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      // Flush yieldToBroker and any microtask continuation before asserting zero spawns.
      await nextTurn();
      await nextTurn();
      await Promise.allSettled(pulls);
      assert.equal(pulls.length, 0, "clean withdrawal must not spawn any follow-up SSH process");
      assert.deepEqual(
        f.devices.calls().filter((line) => line.includes(" mobile ")),
        [],
        "clean withdrawal must not trigger follow-up SSH lookups",
      );
      assert.equal(f.devices.calls().length, 1);
    } finally {
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads restore the publish ACK deadline when a withdrawal is canceled",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    t.mock.method(performance, "now", () => Date.now());
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    let commits = 0;
    const commitArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    const emptyCommitArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    const pongArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame.pong === true) {
            pongArrived.resolve();
          } else if (frame.row === undefined) {
            commits++;
            if (commits === 1) {
              commitArrived.resolve();
            } else if (commits === 2) {
              emptyCommitArrived.resolve();
            }
          }
        }, pongArrived.reject),
      );
      await commitArrived.promise;
      // Withdraw while the initial ACK is still pending, then resume before 5s.
      t.mock.timers.tick(1000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      // Passing the canceled withdrawal's 5s window must not kill the live stream.
      t.mock.timers.tick(6000);
      assert.equal(socket.destroyed, false);
      assert.equal(children.length, 1);
      writeMessage(socket, { type: "published" });
      writeMessage(socket, { type: "ping" });
      await pongArrived.promise;
      assert.equal(children.length, 1);

      // Repeated withdraw/update cycles while an empty flush is unacknowledged
      // must still enforce the original 30s budget rather than resetting it.
      peer.lead = undefined;
      leads.changed();
      await emptyCommitArrived.promise;
      t.mock.timers.tick(2000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(15_000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(11_999);
      assert.equal(socket.destroyed, false);
      t.mock.timers.tick(1);
      await children[0];
      assert.equal(children.length, 1);
    } finally {
      leads.stop();
      socket.destroy();
      t.mock.timers.reset();
    }
  },
);

nodeTest(
  "passive device leads preserve the 5s ping deadline when a withdrawal is canceled during a probe",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    t.mock.method(performance, "now", () => Date.now());
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers();
    const pingArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame.row !== undefined) {
            return;
          }
          if (frame.ping === true) {
            pingArrived.resolve();
          } else if (frame.pong === true) {
            acknowledged.resolve();
          } else {
            writeMessage(socket, { type: "published" });
            writeMessage(socket, { type: "ping" });
          }
        }, acknowledged.reject),
      );
      await acknowledged.promise;
      t.mock.timers.tick(60_000);
      leads.matches(f.reader);
      await pingArrived.promise;

      // Withdraw and resume while the 5s liveness probe is still unanswered.
      t.mock.timers.tick(1000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      // The remaining 3s of the original 5s probe deadline must still expire on time.
      t.mock.timers.tick(2999);
      assert.equal(socket.destroyed, false);
      t.mock.timers.tick(1);
      await children[0];
      assert.equal(children.length, 1);
    } finally {
      leads.stop();
      socket.destroy();
      t.mock.timers.reset();
    }
  },
);

nodeTest(
  "passive device leads preserve a parked cache when an uncommitted push drops",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const children = observeDeviceProcesses(t);
    assert.deepEqual(receiver.matches(f.reader), []);
    await nextTurn();
    assert.equal(children.length, 1);
    await children[0];
    await nextTurn();

    const sockPath = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "partial-push.sock");
    await using server = net.createServer().listen(sockPath);
    await once(server, "listening");
    const openSocket = async () => {
      const accepted = once(server, "connection");
      const client = net.connect(sockPath);
      const socket: unknown = (await accepted)[0];
      assert.ok(socket instanceof net.Socket);
      return { client, socket };
    };
    const header = { version: 1, type: "publish-leads", origin: "mobile" };
    const first = await openSocket();
    let committed: Awaited<ReturnType<typeof openSocket>> | undefined;
    let replacement: Awaited<ReturnType<typeof openSocket>> | undefined;
    try {
      const closed = once(first.socket, "close", { signal: AbortSignal.timeout(5000) });
      receiver.receive(first.socket, {
        ...header,
        row: { id: "partial", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      first.client.destroy();
      await closed;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      await nextTurn();
      await nextTurn();
      assert.equal(
        children.length,
        1,
        "an uncommitted push drop must not erase the previously parked cache",
      );

      // A replacement stream arriving before a committed-empty stream closes must
      // also keep the device parked if the replacement drops before committing.
      committed = await openSocket();
      const firstAck = once(committed.client, "data");
      receiver.receive(committed.socket, {
        ...header,
        row: { id: "active", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      receiver.receive(committed.socket, header);
      await firstAck;
      const emptyAck = once(committed.client, "data");
      receiver.receive(committed.socket, header);
      await emptyAck;
      replacement = await openSocket();
      const committedClosed = once(committed.socket, "close", {
        signal: AbortSignal.timeout(5000),
      });
      const replacementClosed = once(replacement.socket, "close", {
        signal: AbortSignal.timeout(5000),
      });
      receiver.receive(replacement.socket, {
        ...header,
        row: { id: "partial-2", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      await committedClosed;
      replacement.client.destroy();
      await replacementClosed;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      await nextTurn();
      await nextTurn();
      assert.equal(
        children.length,
        1,
        "replacing a committed-empty stream with an uncommitted drop must stay parked",
      );
    } finally {
      first.client.destroy();
      first.socket.destroy();
      committed?.client.destroy();
      committed?.socket.destroy();
      replacement?.client.destroy();
      replacement?.socket.destroy();
      rmSync(sockPath, { force: true });
    }
  },
);

nodeTest(
  "passive device leads keep a committed empty withdrawal parked after a liveness timeout",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const children = observeDeviceProcesses(t);
    const sockPath = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "blackhole-empty.sock");
    await using server = net.createServer().listen(sockPath);
    await once(server, "listening");
    const accepted = once(server, "connection");
    const client = net.connect(sockPath);
    const socket: unknown = (await accepted)[0];
    assert.ok(socket instanceof net.Socket);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      const header = { version: 1, type: "publish-leads", origin: "mobile" };
      const firstAck = once(client, "data");
      receiver.receive(socket, {
        ...header,
        row: { id: "first", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      receiver.receive(socket, header);
      await firstAck;
      assert.deepEqual(
        receiver.matches(f.reader).map((row) => row.id),
        ["first@mobile"],
      );
      const emptyAck = once(client, "data");
      receiver.receive(socket, header);
      await emptyAck;
      assert.deepEqual(receiver.matches(f.reader), []);

      // Blackhole the socket before EOF and let the liveness probe time out.
      client.pause();
      t.mock.timers.tick(60_000);
      assert.deepEqual(receiver.matches(f.reader), []);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      t.mock.timers.tick(5000);
      assert.ok(socket.destroyed);
      await closed;

      for (const elapsed of [60_000, 300_000, 3_600_000]) {
        t.mock.timers.tick(elapsed);
        assert.deepEqual(receiver.matches(f.reader), []);
        assert.deepEqual(receiver.matches({ ...f.reader }), []);
        await nextTurn();
        await nextTurn();
      }
      assert.equal(
        children.length,
        0,
        "a liveness timeout after a committed empty withdrawal must stay parked",
      );
    } finally {
      t.mock.timers.reset();
      client.destroy();
      socket.destroy();
      rmSync(sockPath, { force: true });
    }
  },
);

nodeTest(
  "passive device leads are owned by the current stream, independent of snapshot age",
  async (t) => {
    const { work, reader } = publicationFixture(t);
    const discovery = passiveReceiver(t);
    const pathName = path.join(text(process.env.PI_INTERCOM_RUNTIME_DIR), "leads.sock");
    await using server = net.createServer().listen(pathName);
    await once(server, "listening");
    const publish = async (id: string) => {
      const accepted = once(server, "connection");
      const client = net.connect(pathName);
      const socket: unknown = (await accepted)[0];
      assert.ok(socket instanceof net.Socket);
      const header = { version: 1, type: "publish-leads", origin: "mobile" };
      discovery.receive(socket, {
        ...header,
        row: { id, cwd: ".", model: "pi", leadSignals: work.leadSignals },
      });
      discovery.receive(socket, header);
      await once(client, "data");
      return client;
    };
    await using first = await publish("first");
    const departed = once(first, "close");
    first.resume();
    await using current = await publish("current");
    await departed;
    const future = Date.now() + 600_000;
    t.mock.method(Date, "now", () => future);
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["current@mobile"],
    );
    assert.ok(!current.destroyed);
    const closed = once(current, "close", { signal: AbortSignal.timeout(5000) });
    writeFileSync(
      path.join(agentDir, "intercom/config.json"),
      JSON.stringify({ device: "far", otherDevices: [] }),
    );
    assert.deepEqual(discovery.matches(reader), [], "a profile edit revokes a live stream");
    await closed;
  },
);

nodeTest(
  "passive device leads probe only on demand and withdraw a silent stream without EOF",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const sender = await f.sender();
    const connected = once(server, "connection");
    sender.client.updatePresence(f.work);
    const accepted: unknown = (await connected)[0];
    assert.ok(accepted instanceof net.Socket);
    const socket = accepted;
    const ready: PromiseWithResolvers<void> = Promise.withResolvers();
    const pong: PromiseWithResolvers<void> = Promise.withResolvers();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          receiver.receive(socket, frame);
          if (frame.pong === true) {
            pong.resolve();
          } else if (frame.row === undefined) {
            ready.resolve();
          }
        }, ready.reject),
      );
      await ready.promise;
      const writes = t.mock.method(socket, "write");
      const matches = () => receiver.matches(f.reader).map((row) => row.name);
      t.mock.timers.tick(59_999);
      assert.deepEqual(matches(), ["main"]);
      t.mock.timers.tick(1);
      assert.equal(writes.mock.callCount(), 0, "no background ping");
      assert.deepEqual(matches(), ["main"]);
      assert.deepEqual(matches(), ["main"]);
      assert.equal(writes.mock.callCount(), 1, "concurrent readers share one ping");
      await pong.promise;
      t.mock.timers.tick(59_999);
      assert.deepEqual(matches(), ["main"], "a pong cancels the deadline and resets the age");
      assert.equal(writes.mock.callCount(), 1);
      socket.pause();
      t.mock.timers.tick(1);
      assert.deepEqual(matches(), ["main"]);
      assert.equal(writes.mock.callCount(), 2);
      t.mock.timers.tick(4999);
      assert.equal(socket.destroyed, false);
      const closed = once(socket, "close");
      t.mock.timers.tick(1);
      assert.ok(socket.destroyed);
      await closed;
      assert.deepEqual(matches(), []);
      await nextTurn();
      assert.equal(f.devices.calls().length, 1, "a probe must not start another SSH client");
      assert.match(
        text(f.devices.calls()[0]),
        /-S none -o ControlMaster=no -o ServerAliveInterval=0 -o TCPKeepAlive=no far /u,
      );
    } finally {
      t.mock.timers.reset();
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads follow publication, changes, disconnect and broker loss without a turn",
  async (t) => {
    const f = publicationFixture(t);
    const { work, devices } = f;
    const { client } = await f.receiver();
    const sender = await f.sender();
    client.updatePresence(f.watch);
    await client.listSessions();
    const change = f.change.bind(undefined, client);
    const publish = { ...work, leadDevices: ["far"] };
    await change(() => sender.client.updatePresence(publish), ["main"]);
    await change(() => sender.client.updatePresence({ name: "renamed" }), ["renamed"]);
    await change(() => sender.client.updatePresence({ leadPaths: null }), []);
    await change(() => sender.client.updatePresence(publish), ["renamed"]);
    await change(() => sender.client.disconnect(), []);
    assert.equal(
      devices.calls().filter((line) => line.includes(" mobile ")).length,
      0,
      "clean withdrawals must not trigger follow-up SSH lookups",
    );
    const replacement = await f.sender("fresh");
    await change(() => replacement.client.updatePresence(publish), ["main"]);
    await change(() => {
      replacement.child.kill("SIGKILL");
    }, []);
  },
);

nodeTest(
  "passive device leads include asymmetric mains and withdraw parked publishers",
  async (t) => {
    const f = publicationFixture(t);
    const { client } = await f.receiver();
    const sender = await f.sender("local", ["far"]);
    client.updatePresence(f.watch);
    await client.listSessions();
    await f.change(client, () => sender.client.updatePresence(f.work), ["main"]);
    const id = text(sender.client.sessionId);
    assert.equal(await sender.client.park(), true);
    await f.change(client, () => sender.client.disconnect(), []);
    await f.change(client, () => sender.client.connect(sender.registration, id), ["main"]);
    assert.equal(sender.client.sessionId, id);
  },
);

nodeTest(
  "passive device leads bootstrap once after a late start and reattach after handoff",
  async (t) => {
    const f = publicationFixture(t);
    const sender = await f.sender();
    sender.client.updatePresence({ ...f.work, leadDevices: ["far"] });
    await waitFor(
      () => existsSync(path.join(f.devices.fixture, "ended.log")),
      "initial publication to an idle receiver",
    );
    const first = await f.receiver();
    first.client.updatePresence(f.watch);
    await waitFor(
      async () =>
        (await first.client.projectLeads(true))?.some((row) => row.name === "main") === true,
      "one bootstrap pulled the waiting main",
    );
    await waitFor(
      () => f.devices.boots().includes(f.devices.farRuntime),
      "bootstrap attached a live publisher",
    );
    await f.change(first.client, () => sender.client.updatePresence({ name: "after-bootstrap" }), [
      "after-bootstrap",
    ]);
    const exited = once(first.child, "exit");
    first.child.kill();
    await exited;
    const second = await f.receiver();
    second.client.updatePresence(f.watch);
    await second.client.listSessions();
    await f.change(second.client, () => undefined, ["after-bootstrap"]);
    assert.equal(f.devices.calls().filter((line) => line.includes(" mobile ")).length, 1);
  },
);

nodeTest(
  "passive device leads recover on an unchanged turn after the handoff retries run out",
  async (t) => {
    const f = publicationFixture(t);
    const first = await f.receiver();
    const sender = await f.sender();
    first.client.updatePresence(f.watch);
    await first.client.listSessions();
    await f.change(first.client, () => sender.client.updatePresence(f.work), ["main"]);
    first.child.kill();
    const ended = path.join(f.devices.fixture, "ended.log");
    await t.waitFor(() => assert.equal(readFileSync(ended, "utf8").trim().split("\n").length, 4), {
      timeout: 9000,
    });
    const second = await f.receiver();
    second.client.updatePresence(f.watch);
    await second.client.listSessions();
    await f.change(
      second.client,
      async () => {
        await t.waitFor(
          async () => {
            assert.deepEqual(await sender.client.projectLeads(true), []);
            assert.equal(f.devices.calls().length, 5);
          },
          { interval: 100, timeout: 4000 },
        );
      },
      ["main"],
    );
  },
);

nodeTest(
  "native project leads share device discovery without waiting for a stalled host",
  async (t) => {
    const devices = standInDevices(t);
    let api: ExtensionAPI | undefined;
    const far = await farDevice(t, devices, "waiting-remote", {
      configure(pi) {
        api = pi;
      },
    });
    assertDefined(api);
    api.events.emit("pi-subagents:children-active", true);
    far.faux.setResponses([fauxAssistantMessage("Waiting for my child.")]);
    await far.session.prompt("Private request: fix task MOB-421. Edit README.md.");
    await executeIntercom(far, { action: "list" });
    const config = { device: "home", otherDevices: ["stalled", "far"] };
    const configPath = path.join(agentDir, "intercom/config.json");
    writeFileSync(configPath, JSON.stringify(config));
    const original = text(process.env.PI_INTERCOM_RUNTIME_DIR);
    const local = path.join(original, "local");
    let log = "";
    const home = launchBroker(local, (chunk) => {
      log += text(chunk);
    });
    const shutdown = async () => {
      process.env.PI_INTERCOM_RUNTIME_DIR = original;
      try {
        if (home.exitCode === null) {
          const exited = once(home, "exit");
          home.kill("SIGTERM");
          await exited;
        }
      } finally {
        rmSync(configPath, { force: true });
      }
    };
    const sessions = async () => {
      try {
        await waitFor(() => log.includes("Intercom broker started"), "configured local broker");
        process.env.PI_INTERCOM_RUNTIME_DIR = local;
        const here = await makeSession(t, "device-lead");
        const other = await makeSession(t, "different-device-lead");
        return { here, other };
      } finally {
        t.after(shutdown);
      }
    };
    const { here, other } = await sessions();
    const requests: string[] = [];
    here.faux.setResponses([
      async ({ messages }) => {
        requests.push(JSON.stringify(messages));
        await waitFor(() => devices.requests("far").length > 0, "automatic discovery started");
        // Observe an actual published roster before allowing the next tool turn.
        const witness = new IntercomClient();
        await witness.connect({
          name: "witness",
          cwd: root,
          model: "fixture",
          incarnation: randomUUID(),
        });
        try {
          witness.updatePresence({
            leadPaths: [],
            leadDevices: ["far"],
            leadSignals: { refs: [hash("sha256", "MOB-421", "hex")], dependencies: [] },
          });
          await waitFor(
            async () =>
              (await witness.projectLeads(true))?.some((row) => row.name === "waiting-remote") ===
              true,
            "one device published while the other is stalled",
          );
        } finally {
          await witness.disconnect();
        }
        return fauxAssistantMessage([fauxToolCall("intercom", { action: "status" })], {
          stopReason: "toolUse",
        });
      },
      ({ messages }) => {
        requests.push(JSON.stringify(messages));
        return fauxAssistantMessage("Seen.");
      },
    ]);
    await here.session.prompt("Continue MOB-421.");
    let unrelated = "";
    other.faux.setResponses([
      ({ messages }) => {
        unrelated = JSON.stringify(messages);
        return fauxAssistantMessage("Unrelated.");
      },
    ]);
    await other.session.prompt("Continue MOB-422.");
    assert.equal(requests.length, 2);
    assert.match(requests[1] ?? "", /waiting-remote/);
    assert.match(requests[1] ?? "", /@far/);
    assert.doesNotMatch(unrelated, /waiting-remote/);
    assert.equal(far.faux.state.callCount, 1);
    assert.deepEqual(
      devices
        .calls()
        .map((line) => (line.includes(" stalled ") ? "stalled" : "far"))
        .sort(),
      ["far", "stalled"],
    );
    const reply = readFileSync(path.join(devices.fixture, "reply-far.json"), "utf8");
    assert.match(reply, /waiting-remote/);
    assert.doesNotMatch(reply, /Private request|README\.md|MOB-421|leadPaths/);
  },
);

/** The failure of an intercom call that must fail. */
async function failureOf(call: Promise<unknown>): Promise<{
  readonly message: string;
  readonly details: Readonly<Record<string, unknown>>;
}> {
  const result = record(await call);
  assert.equal(result.isError, true);
  return { message: text(at(result, "content", "0", "text")), details: record(result.details) };
}

nodeTest("list distinguishes peers with and without a last reader", async (t) => {
  const reader = await makeSession(t, "reader-check");
  const sessions = await reader.sender.listSessions();
  const supports = (name: string) =>
    at(
      sessions.find((row) => row.name === name),
      "lastReader",
    );
  assert.equal(supports("reader-check"), true);
  assert.equal(supports("sender-reader-check"), false);
  const result = await executeIntercom(reader, { action: "list" });
  assert.match(text(result.content[0]?.text), /• sender-reader-check .*no last reader/);
  assert.doesNotMatch(text(result.content[0]?.text), /• reader-check .*no last reader/);
  const lateReader = () => assert.fail("discovery must not issue history requests");
  reader.sender.on("last_request", lateReader);
  const advertised = async () =>
    (await reader.sender.listSessions()).find((row) => row.id === reader.sender.sessionId)
      ?.lastReader;
  assert.equal(await advertised(), true);
  reader.sender.off("last_request", lateReader);
  assert.equal(await advertised(), false);
});

nodeTest("last is local-only and qualified self targets stay local", async (t) => {
  const devices = standInDevices(t);
  const reader = await makeSession(t, "last-local", {
    config: { device: "home", otherDevices: ["far"] },
  });
  const response = await executeIntercom(reader, {
    action: "last",
    to: "other@FAR",
    entryId: "prior",
    offset: 120,
    limit: 30,
  });
  assert.equal(response.isError, true);
  assert.equal(
    text(response.content[0]?.text),
    'last is local-only. No history read. Run intercom({"action":"last","to":"other","entryId":"prior","offset":120,"limit":30}) on far.',
  );
  const peer = await makeSession(t, "self-qualified");
  const local = await executeIntercom(reader, { action: "last", to: "self-qualified@HOME" });
  assert.equal(at(local, "details", "entryId"), null);
  assert.equal(peer.faux.state.callCount, 0);
  assert.deepEqual(devices.calls(), []);
});

nodeTest("last reports the end and valid range past empty and non-empty histories", async (t) => {
  const reader = await makeSession(t, "last-eof");
  const peer = await makeSession(t, "last-owner");
  for (const length of [0, 5]) {
    if (length !== 0) {
      peer.faux.setResponses([fauxAssistantMessage("A😀BC")]);
      await peer.session.prompt("Create history");
    }
    const result = await executeIntercom(reader, { action: "last", to: "last-owner", offset: 42 });
    assert.notEqual(result.isError, true);
    assert.equal(at(result, "details", "offset"), length);
    assert.equal(at(result, "details", "totalLength"), length);
    assert.equal(at(result, "details", "nextOffset"), undefined);
    assert.match(JSON.stringify(result.content), new RegExp(`42.*end.*0–${length}`, "i"));
  }
  assert.equal(peer.faux.state.callCount, 1);
});

nodeTest("wrong-action parameters suggest an exact valid call", async (t) => {
  const owner = await makeSession(t, "action-guidance");
  for (const params of [{ limit: 2 }, { offset: 1 }]) {
    const result = await executeIntercom(owner, { action: "list", ...params });
    assert.equal(result.isError, true);
    assert.match(
      text(result.content[0]?.text),
      /limit\/offset apply only to action:"last"; use to or omit children:true to narrow list/,
    );
  }
  {
    const result = await executeIntercom(owner, { action: "list", entryId: "abc" });
    assert.equal(result.isError, true);
    assert.ok(
      text(result.content[0]?.text).includes(
        `intercom(${JSON.stringify({ action: "last", to: "<peer>", entryId: "abc" })})`,
      ),
    );
  }
  for (const params of [{ children: true }, { scope: "all" }, { device: "far" }]) {
    const result = await executeIntercom(owner, { action: "last", to: "worker", ...params });
    assert.equal(result.isError, true);
    assert.ok(
      text(result.content[0]?.text).includes(
        `intercom(${JSON.stringify({ action: "list", to: "worker", ...params })})`,
      ),
    );
  }
});

nodeTest("native send resolves this device's qualified targets on the local broker", async (t) => {
  const devices = standInDevices(t);
  const config = { device: "home" };
  const main = await makeSession(t, "local-sender", { config });
  const peer = await makeSession(t, "local-peer", { config });
  peer.faux.setResponses([fauxAssistantMessage("Noted")]);

  const sent = await executeIntercom(main, {
    action: "send",
    to: "local-peer@HOME",
    message: "Deploy finished.",
  });
  assert.match(text(sent.content[0]?.text), /^Message sent to local-peer@HOME /);
  const sentId = text(at(sent, "details", "messageId"));
  await waitFor(() => peer.visible(sentId).length === 1 && peer.session.isIdle, "the local send");
  const duplicate = new IntercomClient();
  t.after(() => duplicate.disconnect());
  await duplicate.connect({ name: "local-peer", cwd: root, model: "fixture" }, "duplicate-peer");
  const peerId = (await registeredSession(peer.sender, peer.session.sessionManager.getSessionId()))
    .id;
  const failure = await failureOf(
    executeIntercom(main, { action: "send", to: "local-peer@HOME", message: "Ambiguous target" }),
  );
  assert.equal(failure.details.reasonCode, "ambiguous_target");
  assert.match(failure.message, /Target "local-peer@HOME" matches multiple sessions/);
  const targets = [...failure.message.matchAll(/local-peer → ([\w-]+)@HOME/g)].map(([, target]) =>
    text(target),
  );
  assert.equal(targets.length, 2);
  assert.ok(targets.some((target) => peerId.startsWith(target)));
  assert.ok(targets.some((target) => "duplicate-peer".startsWith(target)));
  assert.deepEqual(devices.calls(), []);
});

nodeTest(
  "departed harness and custom broker reply IDs never fall back to names or prefixes",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "harness-replies");
    const home = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
    const relay = new IntercomClient();
    const other = new IntercomClient();
    t.after(async () => {
      await Promise.all([relay.disconnect(), other.disconnect()]);
    });
    const redirected: unknown[] = [];
    other.on("message", (_from, message: unknown) => redirected.push(message));
    await other.connect(
      { name: "claude-workspace", cwd: root, model: "fixture" },
      "agy-session-longer",
    );
    for (const requested of [
      "agy-session",
      "claude-01JA93XYZ",
      "codex-thread_42",
      "owner_custom_id",
      undefined,
    ]) {
      await relay.connect({ name: "original", cwd: root, model: "fixture" }, requested);
      const id = text(relay.sessionId);
      far.faux.setResponses([fauxAssistantMessage("Handled")]);
      const receipt = await home.send(
        relay,
        { kind: "remote", origin: "home", device: "far", name: "harness-replies" },
        { options: { text: "Review this change." } },
      );
      assert.equal(receipt.delivered, true);
      await waitFor(
        () => far.visible(receipt.id).length === 1 && far.session.isIdle,
        "external sender's mail",
      );
      const target = text(at(far.visible(receipt.id)[0], "details", "from", "originPeer"));
      assert.equal(target, `${id}@home`);
      await relay.disconnect();
      // The first address becomes a prefix of the surviving peer. The others become names.
      if (requested !== "agy-session") {
        other.updatePresence({ name: id });
      }
      await waitFor(
        async () => !(await other.listSessions()).some((row) => row.id === id),
        "sender departed",
      );
      const result = await executeIntercom(far, {
        action: "send",
        to: target,
        message: "Original sender only",
      });
      await other.listSessions();
      assert.deepEqual(redirected, [], target);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "deliveryUnknown"), false);
      assert.match(text(result.content[0]?.text), /original peer.*no longer connected/);
    }
    other.updatePresence({ name: "claude-workspace" });
    await other.listSessions();
    for (const to of ["claude-workspace@home", "agy-sess@home"]) {
      const result = await executeIntercom(far, {
        action: "send",
        to,
        message: "A regular name or prefix",
      });
      assert.equal(at(result, "details", "delivered"), true);
    }
    await other.listSessions();
    assert.equal(redirected.length, 2);
  },
);

nodeTest(
  "native send reaches a main of another device by its name@device target, in both directions",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-main");
    const main = await makeSession(t, "home-main", {
      config: { device: "home", otherDevices: ["far"] },
    });
    const mainCwd = path.join(root, "home-main");
    const mainPeer = await registeredSession(
      main.sender,
      main.session.sessionManager.getSessionId(),
    );
    const duplicate = new IntercomClient();
    t.after(() => duplicate.disconnect());
    await duplicate.connect({ name: "home-main", cwd: root, model: "fixture" });
    const impostor: unknown[] = [];
    duplicate.on("message", (_from, message: unknown) => impostor.push(message));
    far.faux.setResponses([fauxAssistantMessage("Noted"), fauxAssistantMessage("Noted uppercase")]);

    const sent = await executeIntercom(main, {
      action: "send",
      to: "far-main@far",
      message: "Deploy finished on home.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    assert.equal(sent.content[0]?.text, `Message sent to far-main@far (${sentId.slice(0, 8)})`);
    assert.deepEqual(
      [at(sent, "details", "accepted"), at(sent, "details", "delivered")],
      [true, true],
    );
    await waitFor(
      () => far.visible(sentId).length === 1 && far.session.isIdle,
      "the message on far",
    );
    // The recipient reads the sender as a target that it can answer.
    const received = far.visible(sentId)[0];
    const replyTarget = text(at(received, "details", "from", "originPeer"));
    assert.equal(replyTarget, `${mainPeer.id}@home`);
    assert.equal(
      at(received, "content"),
      `**📨 From home-main@home** (Native session cwd: ${mainCwd}) · Reply via intercom send to \`${replyTarget}\` (if needed; no acknowledgements)\n\nDeploy finished on home.`,
    );
    assert.equal(at(received, "details", "from", "model"), "remote-cli");
    assert.equal(at(received, "details", "from", "nativeSender"), true);
    // One ssh carried it: the constant command line, and the request on its stdin.
    assert.equal(devices.calls().length, 1);
    assert.match(text(devices.calls()[0]), / far echo; test -f \S+remote-cli\.js && exec node /);
    assert.deepEqual(
      devices.requests("far").map((line) => record(JSON.parse(line))),
      [
        {
          version: 1,
          command: "send",
          origin: "home",
          device: "far",
          from: { id: mainPeer.id, name: "home-main", cwd: mainCwd },
          nativeSender: true,
          to: "far-main",
          message: { text: "Deploy finished on home.", messageId: sentId },
        },
      ],
    );

    // The device part matches in any letter case.
    const upper = await executeIntercom(main, {
      action: "send",
      to: "far-main@FAR",
      message: "Case-insensitive device target.",
    });
    const upperId = text(at(upper, "details", "messageId"));
    await waitFor(
      () => far.visible(upperId).length === 1 && far.session.isIdle,
      "the uppercase device send on far",
    );
    const journal = main.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom")
      // The host writes custom entries of its own, such as the fork's `pi.runtime` record.
      .filter((entry) => entry.customType.startsWith("intercom_"))
      .map((entry) => [entry.customType, at(entry, "data", "to") ?? at(entry, "data", "from")]);
    assert.deepEqual(journal, [
      ["intercom_sent", "far-main@far"],
      ["intercom_sent", "far-main@FAR"],
    ]);

    main.session.setSessionName("renamed-home");
    await waitFor(
      async () =>
        (await duplicate.listSessions()).some(
          (row) => row.id === mainPeer.id && row.name === "renamed-home",
        ),
      "rename before remote reply",
    );
    main.faux.setResponses([fauxAssistantMessage("Thanks")]);
    const back = await executeIntercom(far, {
      action: "send",
      to: replyTarget,
      message: "Rollback is ready.",
    });
    const backId = text(at(back, "details", "messageId"));
    await waitFor(
      () => main.visible(backId).length === 1 && main.session.isIdle,
      "the message on home",
    );
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    assert.equal(
      at(main.visible(backId)[0], "content"),
      `**📨 From far-main@far** (Native session cwd: ${path.join(root, "far-main")}) · Reply via intercom send to \`${farPeer.id}@far\` (if needed; no acknowledgements)\n\nRollback is ready.`,
    );
    // A departed ID must not fall back to a different session using that ID as a display name.
    await main.dispose();
    duplicate.updatePresence({ name: mainPeer.id });
    await waitFor(async () => {
      const rows = await duplicate.listSessions();
      return (
        !rows.some((row) => row.id === mainPeer.id) && rows.some((row) => row.name === mainPeer.id)
      );
    }, "departed ID with a conflicting display name");
    const departed = await executeIntercom(far, {
      action: "send",
      to: replyTarget,
      message: "Do not redirect.",
    });
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    assert.equal(departed.isError, true);
    assert.equal(at(departed, "details", "deliveryUnknown"), false);
    assert.deepEqual([...main.errors, ...far.errors], []);
  },
);

nodeTest(
  "native list and last surface failed peer turns across message_end, session_tree, session_start and remote devices",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    const reader = await makeSession(t, "failure-reader", { config });
    const peer = await makeSession(t, "failure-peer", { config });
    const listLocal = async () =>
      (await executeIntercom(reader, { action: "list", to: "failure-peer" })).content[0]?.text ??
      "";
    const listRemote = async () =>
      (await executeIntercom(reader, { action: "list", device: "peer", to: "failure-peer" }))
        .content[0]?.text ?? "";

    peer.faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "  2009\nUnauthorized  ",
      }),
      fauxAssistantMessage("Queued pi restart"),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
      }),
    ]);

    // 1. Only turn failed (no completed assistant turn exists yet).
    await peer.session.prompt("Attempt without valid credentials");
    const firstErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:2009 Unauthorized]"),
      "initial turn error in local list",
    );
    const onlyFailed = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(onlyFailed.content[0]?.text, "");
    assert.match(
      text(onlyFailed.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${firstErrorId}\\): 2009 Unauthorized\\nNo completed assistant response\\.`,
      ),
    );
    assert.deepEqual(at(onlyFailed, "details", "latestTurnError"), {
      entryId: firstErrorId,
      error: "2009 Unauthorized",
    });

    // 2. Newer turn succeeds after an earlier error: clears presence and omits stale warning.
    await peer.session.prompt("Retry with valid credentials");
    const completedId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "cleared turn error after normal completion",
    );
    const recovered = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(recovered.content[0]?.text, "Queued pi restart");
    assert.doesNotMatch(text(recovered.content[1]?.text), /Latest turn failed/);
    assert.equal(at(recovered, "details", "latestTurnError"), undefined);

    // 3. Woken by intercom send and fails model call after an earlier completed turn.
    const sent = await executeIntercom(reader, {
      action: "send",
      to: "failure-peer",
      message: "Please handle follow-up work.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    await waitFor(
      () => peer.visible(sentId).length === 1 && peer.session.isIdle,
      "woken peer turn settled",
    );
    const wakeErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "wake failure in local list",
    );
    assert.match(
      await listRemote(),
      /• failure-peer@peer \([^\n]+last_turn_error:401 Unauthorized\]/,
    );
    const remotePeer = records(
      record(readJson(path.join(devices.fixture, "reply-peer.json"))).sessions,
    ).find((session) => session.name === "failure-peer");
    assertDefined(remotePeer);
    assert.equal(remotePeer.lastTurnError, "401 Unauthorized");

    const staleWithFailure = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(staleWithFailure.content[0]?.text, "Queued pi restart");
    assert.match(
      text(staleWithFailure.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${wakeErrorId}\\): 401 Unauthorized\\nEntry: ${completedId}`,
      ),
    );
    assert.deepEqual(at(staleWithFailure, "details", "latestTurnError"), {
      entryId: wakeErrorId,
      error: "401 Unauthorized",
    });

    const pinned = await executeIntercom(reader, {
      action: "last",
      to: "failure-peer",
      entryId: completedId,
    });
    assert.equal(pinned.content[0]?.text, "Queued pi restart");
    assert.equal(at(pinned, "details", "latestTurnError"), undefined);

    // 4. session_tree branch switching updates lastTurnError presence in both directions.
    await peer.session.navigateTree(completedId, { summarize: false });
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "healthy branch clears last_turn_error",
    );
    await peer.session.navigateTree(wakeErrorId, { summarize: false });
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "failed branch restores last_turn_error",
    );

    // 5. session_start initializes lastTurnError from saved branch history on reopen.
    const sessionFile = text(peer.session.sessionManager.getSessionFile());
    await peer.runtime.switchSession(sessionFile);
    await registeredSession(peer.sender, peer.runtime.session.sessionManager.getSessionId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "reopened session advertises saved branch turn error on startup",
    );

    // 6. A non-error non-completed assistant turn (aborted) supersedes an older failed turn.
    peer.faux.setResponses([fauxAssistantMessage("Cancelled", { stopReason: "aborted" })]);
    await peer.runtime.session.prompt("Start then cancel");
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "non-error aborted turn clears stale last_turn_error",
    );
    const afterAborted = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(afterAborted.content[0]?.text, "Queued pi restart");
    assert.equal(at(afterAborted, "details", "latestTurnError"), undefined);
    assert.deepEqual([...reader.errors, ...peer.errors], []);
  },
);

nodeTest(
  "native send to another device says whether the message was sent, not sent or unknown",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-quiet");
    const config = {
      device: "home",
      otherDevices: ["far", "down", "old", "quiet", "drop"],
    };
    const main = await makeSession(t, "home-sender", { config });
    const rootSessionId = main.session.sessionManager.getSessionId();
    const child = await makeSession(t, "home-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    far.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Read")));
    const message = "Are you there?";

    // Refused here, before any ssh.
    const expectedGuidance = (details: Record<string, unknown>): string =>
      records(details.nextActions)
        .map((entry) =>
          typeof entry.guidance === "string"
            ? entry.guidance
            : `Run \`intercom\` with \`action: "${text(entry.action)}"\`.`,
        )
        .join(" ");
    const fromChild = await failureOf(
      executeIntercom(child, { action: "send", to: "far-quiet@far", message }),
    );
    assert.equal(
      fromChild.message,
      `Failed to send: Only a main session reaches other devices. Ask your main to do it.\n${expectedGuidance(fromChild.details)}`,
    );
    const missing = await failureOf(
      executeIntercom(main, { action: "send", to: "pr-review@HOME", message }),
    );
    assert.equal(
      missing.message.split("\n")[0],
      'Message to "pr-review@HOME" was not sent: connected session not found.',
    );
    assert.doesNotMatch(missing.message, /Use the target/);
    assert.equal(missing.details.reasonCode, "delivery_failed");
    assert.deepEqual(devices.calls(), []);

    // The device was reached or not, and the message was not sent.
    for (const [to, reason] of [
      [
        "x@down",
        "Not sent to down: unreachable (connect to host down port 22: Operation timed out)",
      ],
      [
        "x@old",
        "Not sent to old: its pi-subagents has no cross-device command; update pi-subagents there",
      ],
      ["x@quiet", "Not sent to quiet: no Pi session is connected there"],
    ] as const) {
      const result = await failureOf(executeIntercom(main, { action: "send", to, message }));
      assert.equal(
        result.message,
        `Failed to send: ${reason}\n${expectedGuidance(result.details)}`,
      );
      assert.deepEqual(
        [result.details.accepted, result.details.delivered, result.details.deliveryUnknown],
        [false, false, false],
        `send ${to}`,
      );
    }
    assert.equal(existsSync(devices.quietRuntime), false, "the command starts no broker");
    // far's broker refuses a recipient that it does not have, and names it as the sender did.
    const nobody = await failureOf(
      executeIntercom(main, { action: "send", to: "nobody@far", message }),
    );
    assert.match(nobody.message, /^Message to "nobody@far" was not delivered: /);
    assert.equal(nobody.details.reasonCode, "delivery_failed");
    // far's refusal spells its targets as this device does, and keeps its recovery code.
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    const short = await failureOf(
      executeIntercom(main, { action: "send", to: "pi-@far", message }),
    );
    const [firstLine, guidanceLine, ...extraLines] = short.message.split("\n");
    assert.deepEqual(extraLines, [], short.message);
    const shown =
      /^Failed to send: Target "pi-@far" is too short\. Use the displayed target from intercom list, such as far-quiet → (pi-[0-9a-f]{5,})@far\.$/.exec(
        firstLine ?? "",
      );
    assert.ok(shown !== null, short.message);
    assert.ok(farPeer.id.startsWith(text(shown[1])), short.message);
    assert.equal(guidanceLine, expectedGuidance(short.details));
    assert.equal(short.details.reasonCode, "ambiguous_target");
    assert.equal(far.faux.state.callCount, 0, "nothing reached far");

    // The connection is lost after far has the request: the answer is unknown, never "not sent".
    const unknown =
      "Delivery unknown: drop gave no answer after the request was handed over (Connection to drop closed by remote host.). Check the recipient before retrying; it may still arrive.";
    const lostSend = await failureOf(
      executeIntercom(main, { action: "send", to: "far-quiet@drop", message }),
    );
    assert.equal(
      lostSend.message,
      `Failed to send: ${unknown}\n${expectedGuidance(lostSend.details)}`,
    );
    assert.equal(lostSend.details.deliveryUnknown, true);
    const lostId = text(lostSend.details.messageId);
    await waitFor(() => far.visible(lostId).length === 1, "the unconfirmed message on far");
    assert.deepEqual([...main.errors, ...child.errors, ...far.errors], []);
  },
);

nodeTest(
  "native public tool rejects invalid arguments and always sends with steer delivery",
  async (t) => {
    const receiver = await makeSession(t, "invalid-options");
    const shortTarget = text(receiver.sender.sessionId).slice(0, 3);
    for (const { params, expected, reason, actions } of [
      {
        params: { action: "status", children: true },
        expected: /'children' is only valid for action='list'/,
        reason: undefined,
      },
      {
        params: { action: "status", device: "all" },
        expected: /'device' is only valid for action='list', without 'scope' and 'children'/,
        reason: undefined,
      },
      {
        params: { action: "list", device: "all", children: true },
        expected: /'device' is only valid for action='list', without 'scope' and 'children'/,
        reason: undefined,
      },
      {
        params: { action: "send", to: "not-connected", message: "Missing target" },
        expected: /not delivered/,
        reason: "delivery_failed",
      },
      {
        params: { action: "send", to: shortTarget, message: "Ambiguous target" },
        reason: "ambiguous_target",
        actions: ["list", "send"],
      },
    ]) {
      // Validate one public tool invocation before the next reuses its session.
      const error = await failureOf(executeIntercom(receiver, params));
      if (expected !== undefined) {
        assert.match(text(property(error, "message")), expected);
      }
      if (reason !== undefined) {
        assert.equal(at(error, "details", "reasonCode"), reason);
        const nextActions = records(at(error, "details", "nextActions"));
        if (reason === "ambiguous_target") {
          assert.equal(at(error, "details", "accepted"), false);
          assert.equal(at(error, "details", "delivered"), false);
          assert.equal(at(error, "details", "deliveryUnknown"), false);
          assert.doesNotMatch(JSON.stringify(nextActions), /may still (?:arrive|be seen)/);
        }
        if (actions === undefined) {
          assert.ok(nextActions.length > 0);
        } else {
          assert.deepEqual(
            nextActions.map((action) => action.action),
            actions,
          );
        }
      }
    }
    const delivered = once(receiver.sender, "message");
    const sent = await executeIntercom(receiver, {
      action: "send",
      to: "sender-invalid-options",
      message: "Steer only",
    });
    assert.equal(Object.hasOwn(record(array(await delivered)[1]), "delivery"), false);
    assert.match(
      JSON.stringify(sent.content),
      /Message sent to sender-invalid-options \([0-9a-f-]{8}\)/,
    );
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native busy print work steers messages without aborting at its tool boundary",
  async (t) => {
    const release = gate(t);
    let started = false,
      seen = "";
    const receiver = await makeSession(t, "print-busy-policy", {
      configure(pi) {
        pi.registerTool({
          name: "hold",
          label: "Hold",
          description: "Held print work",
          parameters: Type.Object({}),
          async execute() {
            started = true;
            await release.promise;
            return { content: [{ type: "text", text: "Released" }], details: {} };
          },
        });
      },
    });
    receiver.session.setSteeringMode("all");
    receiver.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("hold", {}), { stopReason: "toolUse" }),
      (context) => {
        seen = JSON.stringify(context);
        return fauxAssistantMessage("Print task continued");
      },
    ]);
    const running = receiver.session.prompt("Keep working until released");
    await waitFor(() => started, "held print work");
    await receiver.send("plain-print", { text: "Plain print direction" });
    await receiver.send("busy-print-steer", {
      text: "Can you answer while busy?",
    });
    await waitFor(
      async () => (await receiver.status()).includes("busy-print-steer"),
      "steer admitted",
    );
    assert.equal(receiver.session.isIdle, false);
    assert.equal(receiver.faux.state.callCount, 1);
    release.resolve();
    await running;
    assert.match(seen, /Plain print direction/);
    assert.match(seen, /Can you answer while busy/);
    assert.equal(receiver.faux.state.callCount, 2);
    assert.deepEqual(receiver.errors, []);
  },
);

nodeTest(
  "native lifecycle presence follows parallel tools, selected model and final settlement",
  async (t) => {
    const first = gate(t),
      second = gate(t);
    const started = new Set<string>();
    const lowLevelEnds: Array<ReadonlyInput<SessionInfo>> = [];
    const receiver = await makeSession(t, "lifecycle-presence", {
      configure(pi) {
        pi.on("agent_end", async () => {
          // Presence and observation use different sockets. Observe the last tool's
          // retirement in the broker while this handler still blocks final settlement.
          await waitFor(async () => {
            const peer = await presence();
            if (peer.status === "tool:second") {
              return false;
            }
            lowLevelEnds.push(peer);
            return true;
          }, "last tool completion presence before settlement");
        });
        for (const [name, release] of [
          ["first", first],
          ["second", second],
        ] as const) {
          pi.registerTool({
            name,
            label: name,
            description: "Native concurrent tool",
            parameters: Type.Object({}),
            async execute() {
              started.add(name);
              await release.promise;
              return { content: [{ type: "text", text: name }], details: {} };
            },
          });
        }
      },
    });
    const presence = async () =>
      observedSession(
        await receiver.sender.listSessions(),
        (peer) => peer.name === "lifecycle-presence",
      );
    assert.equal((await presence()).status, "idle");
    const alternate = fauxProvider({
      provider: "alternate-presence-model",
      models: [{ id: "alternate-model" }],
    });
    receiver.session.modelRuntime.registerNativeProvider(alternate.provider);
    await receiver.session.setModel(alternate.getModel());
    alternate.setResponses([
      fauxAssistantMessage([fauxToolCall("first", {}), fauxToolCall("second", {})], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Both tools finished"),
    ]);
    await waitFor(
      async () => (await presence()).model === alternate.getModel().id,
      "selected model presence",
    );
    const running = receiver.session.prompt("Run both tools");
    await waitFor(() => started.size === 2, "parallel native tools");
    await waitFor(
      async () => (await presence()).status === "tool:first",
      "first active tool presence",
    );
    first.resolve();
    await waitFor(
      async () => (await presence()).status === "tool:second",
      "remaining active tool presence",
    );
    assert.equal(receiver.session.isIdle, false);
    second.resolve();
    await running;
    await waitFor(async () => (await presence()).status === "idle", "final idle presence");
    assert.equal(lowLevelEnds.length, 1);
    const [lowLevelEnd] = lowLevelEnds;
    assert.ok(lowLevelEnd !== undefined, "expected one low-level agent_end");
    assert.equal(lowLevelEnd.status, "thinking", "low-level agent_end is not final settlement");
    assert.deepEqual(receiver.errors, []);
  },
);

for (const foreground of [false, true]) {
  nodeTest(
    `native reconnect retries after a failed ${foreground ? "foreground takeover during backoff" : "background launch"}`,
    { timeout: 30000 },
    async (t) => {
      const attemptFile = path.join(root, `reconnect-attempts-${foreground}`);
      const name = `reconnect-${foreground}`;
      const receiver = await makeSession(t, name, {
        config: {
          brokerCommand: process.execPath,
          brokerArgs: [
            "-e",
            `require("node:fs").appendFileSync(${JSON.stringify(attemptFile)}, "x"); process.exit(0)`,
          ],
        },
      });
      // Broker registration can be visible before the extension processes its
      // registration response. Guard changes require the extension's own context.
      await waitFor(() => {
        const context = receiver.contextRequest("pi-intercom:context-query", { version: 1 });
        return (
          context.connected === true &&
          context.guardedDelivery === 1 &&
          typeof context.peerId === "string"
        );
      }, "reconnect receiver's guarded context");
      const before = receiver.contextRequest("pi-intercom:context-query", { version: 1 });
      const consent = receiver.contextRequest("pi-intercom:application-guard", {
        version: 1,
        target: before,
        revision: "reconnect-consent",
      });
      assert.equal(consent.applicationGuard, "reconnect-consent");
      const attempts = () => (existsSync(attemptFile) ? readFileSync(attemptFile).length : 0);
      // Observing failed real launcher processes proves a retry happened; no owner timer injection.
      const disconnected = once(receiver.sender, "disconnected");
      const exited = once(broker, "exit");
      broker.kill("SIGTERM");
      await Promise.all([disconnected, exited]);
      try {
        if (foreground) {
          // Sender disconnection is ordered after broker exit; the tool owns an actual failed reconnect.
          assert.match(
            (await failureOf(executeIntercom(receiver, { action: "list" }))).message,
            /not connected|Failed to list/i,
          );
          const foregroundAttempts = attempts();
          assert.ok(foregroundAttempts > 0);
          await waitFor(
            () => attempts() > foregroundAttempts,
            "background retry after foreground failure",
          );
        } else {
          await waitFor(
            () => attempts() > 1,
            "subsequent launcher after failed background attempt",
          );
        }
        await receiver.sender.disconnect();
        await fixtureClient.disconnect();
        brokerLog = "";
        broker = launchBroker();
        await waitFor(
          () => brokerLog.includes("Intercom broker started"),
          "returned broker process",
        );
        await fixtureClient.connect({ name: "fixture-host", cwd: root, model: "fixture" });
        await receiver.sender.connect({ name: `sender-${name}`, cwd: root, model: "fixture" });
        const deadline = Date.now() + 12000;
        while (true) {
          // Complete each real broker observation before retrying it.
          const sessions = await receiver.sender.listSessions();
          if (sessions.some((peer) => peer.name === name)) {
            break;
          }
          assert.ok(Date.now() < deadline, "retry chain must reconnect without a foreground tool");
          // Back off only after the preceding broker read.
          await sleep(25);
        }
        const after = receiver.contextRequest("pi-intercom:context-query", { version: 1 });
        assert.equal(
          after.incarnation,
          before.incarnation,
          "transport reconnect preserves the native context",
        );
        assert.equal(after.peerId, before.peerId);
        receiver.faux.setResponses([fauxAssistantMessage("Post-reconnect handled")]);
        const receipt = await receiver.sender.send(text(before.peerId), {
          messageId: "after-reconnect",
          text: "Real post-reconnect input",
          guard: {
            peerId: text(before.peerId),
            rootSessionId: text(before.rootSessionId),
            incarnation: text(before.incarnation),
            applicationGuard: "reconnect-consent",
          },
        });
        assert.equal(receipt.accepted, true);
        await waitFor(
          () => receiver.visible("after-reconnect").length === 1 && receiver.session.isIdle,
          "reconnected native delivery",
        );
        assert.equal(receiver.faux.state.callCount, 1);
        assert.deepEqual(receiver.errors, []);
      } finally {
        if (broker.exitCode !== null || broker.signalCode !== null) {
          brokerLog = "";
          broker = launchBroker();
          await waitFor(
            () => brokerLog.includes("Intercom broker started"),
            "broker restored after failure",
          );
        }
        if (!fixtureClient.isConnected()) {
          await fixtureClient.connect({ name: "fixture-host", cwd: root, model: "fixture" });
        }
      }
    },
  );
}

nodeTest(
  "native list shows git repo/branch context and claim updates/clears workingOn without waking peers",
  async (t) => {
    const gitRoot = mkdtempSync(path.join(tmpdir(), "pi-intercom-visibility-"));
    t.after(() => {
      rmSync(gitRoot, { recursive: true, force: true });
    });
    const gitRepoDir = path.join(gitRoot, "alpha-repo");
    const detachedWorktree = path.join(gitRoot, "alpha-detached");
    const nonGitDir = path.join(gitRoot, "plain-workspace");
    mkdirSync(gitRepoDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    writeFileSync(path.join(gitRepoDir, "README.md"), "visibility test\n");
    execFileSync("git", ["init", "-q", "-b", "main", gitRepoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        gitRepoDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", gitRepoDir, "worktree", "add", "-q", "--detach", detachedWorktree, "HEAD"],
      { stdio: "ignore" },
    );
    const shortSha = execFileSync("git", ["-C", gitRepoDir, "rev-parse", "--short", "HEAD"], {
      encoding: "utf8",
    }).trim();

    const branchPeer = await makeSession(t, "git-branch-peer", { cwd: gitRepoDir });
    const detachedPeer = await makeSession(t, "git-detached-peer", { cwd: detachedWorktree });
    const plainPeer = await makeSession(t, "plain-nongit-peer", { cwd: nonGitDir });
    const listAsPlain = async () =>
      (await executeIntercom(plainPeer, { action: "list" })).content[0]?.text ?? "";

    const initial = await listAsPlain();
    assert.match(initial, /• git-branch-peer \([^\n]+ · git: alpha-repo \(main\) \[/);
    assert.match(
      initial,
      new RegExp(`• git-detached-peer \\([^\\n]+ · git: alpha-repo \\(${shortSha}\\) \\[`),
    );
    assert.doesNotMatch(initial, /• plain-nongit-peer[^\n]* · git:/);

    // Set, update, and clear workingOn via claim without waking idle peers.
    const claimed = await executeIntercom(branchPeer, {
      action: "claim",
      message: "  PSA-203\n  session visibility  ",
    });
    assert.equal(claimed.content[0]?.text, "Updated workingOn claim: PSA-203 session visibility");
    assert.equal(at(claimed, "details", "workingOn"), "PSA-203 session visibility");
    await waitFor(
      async () => /working_on:PSA-203 session visibility \(\d+[smh]\)\]/.test(await listAsPlain()),
      "claimed workingOn with claim age visible in peer list",
    );
    assert.equal(plainPeer.faux.state.callCount, 0, "claim must not wake idle peers");
    assert.equal(detachedPeer.faux.state.callCount, 0, "claim must not wake idle peers");

    const boundary = "😀".repeat(128);
    const updated = await executeIntercom(branchPeer, {
      action: "claim",
      message: `  ${boundary}\n`,
    });
    assert.equal(updated.content[0]?.text, `Updated workingOn claim: ${boundary}`);
    const updatedPattern = new RegExp(`working_on:${boundary} \\(\\d+[smh]\\)\\]`);
    await waitFor(
      async () => updatedPattern.test(await listAsPlain()),
      "updated workingOn with claim age visible in peer list",
    );

    assert.match(
      (await failureOf(executeIntercom(branchPeer, { action: "claim", message: `x${boundary}` })))
        .message,
      /shorten.*256 UTF-16/i,
    );
    assert.match(await listAsPlain(), updatedPattern);

    const cleared = await executeIntercom(branchPeer, { action: "claim", message: "" });
    assert.equal(cleared.content[0]?.text, "Cleared workingOn claim.");
    assert.equal(at(cleared, "details", "workingOn"), null);
    await waitFor(
      async () => !(await listAsPlain()).includes("working_on:"),
      "cleared workingOn omitted from peer list",
    );
    assert.equal(plainPeer.faux.state.callCount, 0);

    // Disconnecting a peer clears its presence and workingOn claim automatically.
    await executeIntercom(detachedPeer, {
      action: "claim",
      message: "Temporary detached task",
    });
    await waitFor(
      async () => /working_on:Temporary detached task \(\d+[smh]\)\]/.test(await listAsPlain()),
      "detached peer workingOn with claim age visible before disconnect",
    );
    await detachedPeer.dispose();
    await waitFor(
      async () => !/• git-detached-peer \(/.test(await listAsPlain()),
      "disconnected peer and its workingOn claim removed from list",
    );
    assert.doesNotMatch(await listAsPlain(), /Temporary detached task/);

    // Branch switch refreshes gitBranch asynchronously when a turn settles.
    execFileSync("git", ["-C", gitRepoDir, "checkout", "-qb", "feat/switched"], {
      stdio: "ignore",
    });
    branchPeer.faux.setResponses([fauxAssistantMessage("Switched branches")]);
    await branchPeer.session.prompt("Acknowledge branch switch");
    await waitFor(
      async () => (await listAsPlain()).includes("· git: alpha-repo (feat/switched) ["),
      "refreshed gitBranch visible after agent_settled",
    );

    // Strict argument validation on claim.
    assert.match(
      (await failureOf(executeIntercom(branchPeer, { action: "claim" }))).message,
      /Missing 'message' parameter for action='claim'/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(branchPeer, {
            action: "claim",
            to: "plain-nongit-peer",
            message: "nope",
          }),
        )
      ).message,
      /'to' and 'attachments' are not valid for action='claim'/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(branchPeer, { action: "claim", scope: "project", message: "nope" }),
        )
      ).message,
      /'scope' is only valid for action='list' or action='status'/,
    );
    assert.deepEqual([...branchPeer.errors, ...detachedPeer.errors, ...plainPeer.errors], []);
  },
);

nodeTest(
  "intercom list scope=project tracks cwd, projectId, and git context across change_dir",
  { timeout: 60_000 },
  async (t) => {
    const gitRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "pi-intercom-chdir-")));
    t.after(() => {
      rmSync(gitRoot, { recursive: true, force: true });
    });
    const gitRepoDir = path.join(gitRoot, "alpha-repo");
    const linkedWorktree = path.join(gitRoot, "alpha-worktree");
    const nonGitDir = path.join(gitRoot, "plain-workspace");
    const otherNonGitDir = path.join(gitRoot, "other-workspace");
    mkdirSync(gitRepoDir, { recursive: true });
    mkdirSync(nonGitDir, { recursive: true });
    mkdirSync(otherNonGitDir, { recursive: true });
    writeFileSync(path.join(gitRepoDir, "README.md"), "change_dir scope test\n");
    execFileSync("git", ["init", "-q", "-b", "main", gitRepoDir], { stdio: "ignore" });
    execFileSync("git", ["-C", gitRepoDir, "add", "."], { stdio: "ignore" });
    execFileSync(
      "git",
      [
        "-C",
        gitRepoDir,
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "-qm",
        "initial",
      ],
      { stdio: "ignore" },
    );
    execFileSync(
      "git",
      ["-C", gitRepoDir, "worktree", "add", "-q", "-b", "feat/linked", linkedWorktree],
      { stdio: "ignore" },
    );

    const repoPeer = await makeSession(t, "chdir-repo-peer", { cwd: gitRepoDir });
    const worktreePeer = await makeSession(t, "chdir-worktree-peer", { cwd: linkedWorktree });
    const unrelatedPeer = await makeSession(t, "chdir-unrelated-peer", { cwd: otherNonGitDir });
    let bus: ExtensionAPI["events"] | undefined;
    const mover = await makeSession(t, "chdir-mover", {
      cwd: nonGitDir,
      configure(pi) {
        bus = pi.events;
        registerNativeExecutionCwdOwner(pi);
      },
    });

    const projectList = async (peer: Awaited<ReturnType<typeof makeSession>>) =>
      (await executeIntercom(peer, { action: "list", scope: "project" })).content[0]?.text ?? "";

    const beforeSwitch = await projectList(mover);
    assert.ok(beforeSwitch.includes(nonGitDir));
    assert.doesNotMatch(beforeSwitch, /• chdir-repo-peer \(/);
    assert.doesNotMatch(beforeSwitch, /• chdir-worktree-peer \(/);
    assert.doesNotMatch(beforeSwitch, /• chdir-unrelated-peer \(/);

    // The command changes the idle directory owner; the observer alone drives discovery.
    assertDefined(bus);
    await mover.session.prompt(`/cwd ${linkedWorktree}`);
    const change = { sessionManager: mover.context().sessionManager, cwd: linkedWorktree };
    bus.emit("pi-change-working-dir:execution-cwd-changed", change);
    await waitFor(
      async () =>
        /• chdir-mover .*git: alpha-repo \(feat\/linked\)/.test(await projectList(worktreePeer)),
      "idle cwd event updates branch and project",
    );
    assert.equal(mover.faux.state.callCount, 0);

    // Switch directory into the Git repository via change_dir.
    mover.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("change_dir", { path: gitRepoDir })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Changed directory into alpha-repo."),
    ]);
    await mover.session.prompt("Enter alpha-repo");

    await waitFor(async () => {
      const listing = await projectList(repoPeer);
      return (
        listing.includes(`• chdir-mover (`) &&
        listing.includes(gitRepoDir) &&
        listing.includes("git: alpha-repo (main)")
      );
    }, "repo peer sees mover in project scope with updated cwd and git context");

    const inRepoList = await projectList(mover);
    assert.match(inRepoList, /• chdir-repo-peer \(/);
    assert.match(inRepoList, /• chdir-worktree-peer \(/);
    assert.doesNotMatch(inRepoList, /• chdir-unrelated-peer \(/);
    assert.ok(inRepoList.includes(gitRepoDir));
    assert.ok(inRepoList.includes("git: alpha-repo (main)"));
    assert.doesNotMatch(inRepoList, new RegExp(nonGitDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));

    // Switch back out to the non-Git directory and confirm project scope and git metadata clear.
    mover.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("change_dir", { path: nonGitDir })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Returned to plain workspace."),
    ]);
    await mover.session.prompt("Return to plain-workspace");

    await waitFor(async () => {
      const listing = await projectList(repoPeer);
      return !listing.includes("• chdir-mover (");
    }, "repo peer no longer matches mover in project scope after leaving repo");

    const afterLeave = await projectList(mover);
    assert.ok(afterLeave.includes(nonGitDir));
    assert.doesNotMatch(afterLeave, /git: alpha-repo/);
    assert.doesNotMatch(afterLeave, /• chdir-repo-peer \(/);
    assert.doesNotMatch(afterLeave, /• chdir-worktree-peer \(/);
    assert.deepEqual(
      [...repoPeer.errors, ...worktreePeer.errors, ...unrelatedPeer.errors, ...mover.errors],
      [],
    );
  },
);
