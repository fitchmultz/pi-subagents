import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import extension from "../../src/index.ts";
import agents from "../../src/agent/index.ts";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Observer } from "../../src/agent/observe.ts";
import { readJudgeCheckpoints, recordJudgeCheckpoint } from "../../src/agent/overseer-evidence.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { hasQueuedRun } from "../../src/agent/run-state.ts";
import {
  conversation,
  enqueue,
  latest,
  ownerDirectory,
  runDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import {
  createMessageReader,
  writeFrame,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import {
  agentObservationSocketPath,
  getBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import intercom from "../../src/pi-intercom/index.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import {
  PI_SUBAGENTS_HOST_CAPABILITIES_EVENT,
  queryHostCapabilities,
} from "../../src/shared/tool-host.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function isolatedRuntimeDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(
    path.join(process.platform === "android" ? os.tmpdir() : "/tmp", prefix),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function startFixtureBroker(runtimeDir: string): Promise<() => Promise<void>> {
  const broker: ChildProcess = spawn(process.execPath, ["src/pi-intercom/broker/broker.ts"], {
    cwd: process.cwd(),
    env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  await new Promise<void>((resolve, reject) => {
    const onData = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.includes("broker started")) {
        broker.stdout?.off("data", onData);
        broker.stderr?.off("data", onData);
        resolve();
      }
    };
    broker.stdout?.on("data", onData);
    broker.stderr?.on("data", onData);
    broker.once("exit", (code) => {
      reject(new Error(`Broker exited early (${String(code)}): ${output}`));
    });
  });
  return async () => {
    if (broker.pid !== undefined && broker.exitCode === null && broker.signalCode === null) {
      const exited = once(broker, "exit");
      broker.kill("SIGTERM");
      await exited;
    }
  };
}

function withEnv(t: TestContext, entries: Readonly<Record<string, string | undefined>>): void {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(entries)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });
}

nodeTest(
  "childEnvironment strips launcher, working-session, managed, and Roam control env",
  (t) => {
    const sdk = packageRoot();
    const agentDir = getPiAgentDir();
    withEnv(t, {
      PI_RESTART_SOCKET: "/tmp/restart.sock",
      PI_RESTART_HANDOFF: "1",
      PI_WORKING_SESSION_LAUNCH: "1",
      PI_WORKING_SESSION_WORKER: "1",
      PI_WORKING_SESSION_SOCKET: "/tmp/ws.sock",
      PI_WORKING_SESSION_EXIT_PATH: "/tmp/ws.exit",
      PI_MANAGED_CLI: "/opt/fitch-pi/bin/pi",
      PI_MANAGED_PROTOCOL: "1",
      PI_MANAGED_INVOCATION: "inv-1",
      PI_MANAGED_WORKER: "w-1",
      PI_MANAGED_INSTALL_ROOT: "/opt/fitch-pi",
      PI_ROAM_TOKEN: "secret",
      PI_ROAM_HOST: "roam.local",
      PI_PROVIDER: "parent-provider",
      PI_MODEL: "parent-model",
      PI_REASONING_LEVEL: "high",
    });
    const env = childEnvironment({ sdk, agentDir, owner: "owner-123" });
    for (const key of [
      "PI_RESTART_SOCKET",
      "PI_RESTART_HANDOFF",
      "PI_WORKING_SESSION_LAUNCH",
      "PI_WORKING_SESSION_WORKER",
      "PI_WORKING_SESSION_SOCKET",
      "PI_WORKING_SESSION_EXIT_PATH",
      "PI_MANAGED_CLI",
      "PI_MANAGED_PROTOCOL",
      "PI_MANAGED_INVOCATION",
      "PI_MANAGED_WORKER",
      "PI_ROAM_TOKEN",
      "PI_ROAM_HOST",
      "PI_PROVIDER",
      "PI_MODEL",
      "PI_REASONING_LEVEL",
    ]) {
      assert.equal(env[key], undefined, `${key} must be stripped from child env`);
    }
    assert.equal(env.PI_MANAGED_INSTALL_ROOT, "/opt/fitch-pi");
    assert.equal(env.PI_CODING_AGENT_DIR, agentDir);
    assert.equal(env.PI_INTERCOM_ROOT_SESSION_ID, "owner-123");
    assert.equal(env.PI_INTERCOM_PARENT_SESSION_ID, "owner-123");
    assert.equal(env.PI_PACKAGE_DIR, sdk);
  },
);

nodeTest(
  "factory capability handshake skips all tool/hook registration when host replies toolHost: true",
  async () => {
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      settingsManager: SettingsManager.inMemory(),
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      extensionFactories: [
        (pi: ExtensionAPI) => {
          pi.events.on(PI_SUBAGENTS_HOST_CAPABILITIES_EVENT, (payload) => {
            if (typeof payload === "object" && payload !== null && "reply" in payload) {
              const reply = Reflect.get(payload, "reply");
              if (typeof reply === "function") {
                Reflect.apply(reply, payload, [{ toolHost: true }]);
              }
            }
          });
          extension(pi);
        },
      ],
    });
    await loader.reload();
    const loaded = loader.getExtensions();
    assert.deepEqual(loaded.errors, []);
    const registered = loaded.extensions.at(0);
    assert.ok(registered !== undefined);
    assert.equal(registered.tools.size, 0);
    assert.equal(registered.commands.size, 0);
    assert.equal(registered.handlers.size, 0);
    assert.equal(registered.messageRenderers.size, 0);

    // A later false reply must not undo an earlier toolHost: true signal.
    assert.deepEqual(
      queryHostCapabilities({
        events: {
          on: () => () => undefined,
          emit: (_channel, payload) => {
            if (typeof payload === "object" && payload !== null && "reply" in payload) {
              const reply: unknown = Reflect.get(payload, "reply");
              if (typeof reply === "function") {
                Reflect.apply(reply, payload, [{ toolHost: true }]);
                Reflect.apply(reply, payload, [{ toolHost: false }]);
              }
            }
          },
        },
      }),
      { toolHost: true },
    );

    // No responder leaves capabilities empty (normal Pi host behavior unchanged).
    assert.deepEqual(
      queryHostCapabilities({
        events: {
          on: () => () => undefined,
          emit: () => undefined,
        },
      }),
      {},
    );
  },
);

nodeTest(
  "dynamic session_start toolHost suppresses Overseer execution without overwriting branch enabled state",
  async (t) => {
    const agentDir = getPiAgentDir();
    const eventAgentDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-event-agent-"));
    t.after(() => fs.rmSync(eventAgentDir, { recursive: true, force: true }));
    const manager = SessionManager.inMemory(process.cwd());
    manager.appendCustomEntry("subagents-overseer", {
      version: 1,
      enabled: true,
      model: "inherit",
      judge: "auto",
      reviewer: "auto",
    });
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager: manager,
      configure: agents,
    });
    t.after(() => native.dispose());
    const { session, faux } = native;
    const model = faux.getModel();
    await session.prompt(`/overseer-judge ${model.provider}/${model.id}`);
    manager.appendMessage({
      role: "user",
      content: "Wait for review before merging.",
      timestamp: 1,
    });
    const review = () =>
      session.extensionRunner.emitToolCall({
        type: "tool_call",
        toolCallId: randomUUID(),
        toolName: "bash",
        input: { command: "gh pr merge 42" },
      });
    const ok = () => fauxAssistantMessage('{"action":"ok","findings":[]}');
    faux.setResponses([ok, ok]);
    const streamCalls = t.mock.method(native.context.modelRegistry, "streamSimple");
    await review();
    assert.equal(streamCalls.mock.callCount(), 1);
    const statusCalls: Array<[string, string | undefined]> = [];
    t.mock.method(native.context.ui, "setStatus", (key: string, text: string | undefined) => {
      statusCalls.push([key, text]);
    });
    const startEvent: SessionStartEvent = Object.assign(
      { type: "session_start" as const, reason: "startup" as const },
      { toolHost: true, agentDir: eventAgentDir },
    );
    await session.extensionRunner.emit(startEvent);

    const delegate = session.agent.state.tools.find((item) => item.name === "delegate");
    assert.ok(delegate !== undefined);
    await assert.rejects(
      delegate.execute(randomUUID(), { prompt: "do not spawn" }),
      /tool-host mode/i,
    );
    await review();
    const notices = t.mock.method(native.context.ui, "notify");
    await session.prompt("/overseer status");
    assert.match(notices.mock.calls.at(-1)?.arguments[0] ?? "", /Overseer mode: on/);
    const latestOverseerEntry = manager
      .getBranch()
      .findLast((entry) => entry.type === "custom" && entry.customType === "subagents-overseer");
    assert.ok(latestOverseerEntry?.type === "custom");
    assert.equal(
      record(latestOverseerEntry.data).enabled,
      true,
      "toolHost must never persist enabled: false to branch entries",
    );
    assert.equal(streamCalls.mock.callCount(), 1, "tool host must not run another review");
    assert.ok(statusCalls.every(([key, text]) => key !== "overseer" || text === undefined));

    // Re-enable execution in a new profile without changing the branch's reviewer.
    const settings = {
      ...session.settingsManager.getSettings(),
      subagents: { overseer: { shadowJudge: `${model.provider}/${model.id}` } },
    };
    session.settingsManager.applyOverrides(settings);
    await session.extensionRunner.emit(Object.assign({}, startEvent, { toolHost: false }));
    faux.setResponses([ok, ok]);
    await review();
    const profile: unknown = Reflect.get(native.context, "agentDir");
    const shadow = path.join(
      typeof profile === "string" ? profile : eventAgentDir,
      "overseer-shadow",
      "comparisons.jsonl",
    );
    await t.waitFor(() => assert.match(fs.readFileSync(shadow, "utf8"), /parent-shell/));
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  },
);

nodeTest(
  "dynamic session_start toolHost cancels continuation preflight before retiring the owner",
  async (t) => {
    const agentDir = getPiAgentDir();
    const manager = SessionManager.inMemory(process.cwd());
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    fs.mkdirSync(base, { recursive: true });
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager: manager,
      configure: agents,
    });
    t.after(() => native.dispose());
    const attachmentFile = path.join(base, "attachment.json");
    assert.equal(record(JSON.parse(fs.readFileSync(attachmentFile, "utf8"))).attached, true);
    const launch = { ...usageLaunch(path.join(base, "child.jsonl")), owner };
    fs.writeFileSync(launch.sessionFile, "");
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    enqueue(base, launch, { action: "run" });
    const runs = native.session.agent.state.tools.find((tool) => tool.name === "agent_runs");
    assert.ok(runs);
    const started = Promise.withResolvers<AbortSignal>();
    const journal = new PassThrough();
    const createReadStream = fs.createReadStream;
    const preflight = t.mock.method(
      fs,
      "createReadStream",
      (file: fs.PathLike, options: { signal: AbortSignal }) => {
        if (file !== launch.sessionFile) {
          return createReadStream(file, options);
        }
        started.resolve(options.signal);
        return journal;
      },
    );
    syncBuiltinESMExports();
    const continuing = runs.execute(randomUUID(), {
      action: "continue",
      id: launch.id,
      prompt: launch.prompt,
    });

    const toolHostStart: SessionStartEvent = Object.assign(
      { type: "session_start" as const, reason: "new" as const },
      { toolHost: true },
    );
    try {
      const signal = await started.promise;
      await native.session.extensionRunner.emit(toolHostStart);
      assert.equal(signal.aborted, true);
      journal.end();
      await assert.rejects(continuing, /abort/i);
    } finally {
      preflight.mock.restore();
      syncBuiltinESMExports();
      journal.destroy();
    }
    assert.equal(record(JSON.parse(fs.readFileSync(attachmentFile, "utf8"))).attached, false);
    assert.equal(fs.existsSync(path.join(conversation(base, launch), "actor.lock")), false);
    await native.session.extensionRunner.emit({ type: "session_start", reason: "new" });
    await runs.execute(randomUUID(), { action: "list" });
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  },
);

nodeTest(
  "dynamic session_start toolHost disables Intercom broker enrollment, inbound delivery, and tool calls then resets",
  async (t) => {
    const runtimeDir = isolatedRuntimeDir(t, "pi-ic-toolhost-");
    withEnv(t, { PI_INTERCOM_RUNTIME_DIR: runtimeDir });
    const stopBroker = await startFixtureBroker(runtimeDir);
    const cleanup: {
      observer?: IntercomClient;
      native?: Awaited<ReturnType<typeof createNativeSessionFixture>>;
    } = {};
    t.after(async () => {
      try {
        await cleanup.observer?.disconnect();
        if (cleanup.native !== undefined) {
          await cleanup.native.session.extensionRunner.emit({
            type: "session_shutdown",
            reason: "quit",
          });
          await cleanup.native.dispose();
        }
      } finally {
        await stopBroker();
      }
    });

    const agentDir = getPiAgentDir();
    const manager = SessionManager.inMemory(process.cwd());
    const peerId = nativePeerId(manager.getSessionId());
    const fixture = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager: manager,
      configure(pi) {
        intercom(pi);
      },
    });
    cleanup.native = fixture;
    const probe = new IntercomClient();
    probe.on("error", () => {
      // Errors during teardown are handled by explicit disconnect before broker stop.
    });
    cleanup.observer = probe;
    await probe.connect({ name: "probe", cwd: process.cwd(), model: "probe" }, "probe-1");

    const emitStart = (extra: object = {}) => {
      const event: SessionStartEvent = Object.assign(
        { type: "session_start" as const, reason: "startup" as const },
        extra,
      );
      return fixture.session.extensionRunner.emit(event);
    };

    // First enter tool-host mode: broker must not see this session and intercom tool must fail.
    await emitStart({ toolHost: true });
    const tool = fixture.session.agent.state.tools.find((item) => item.name === "intercom");
    assert.ok(tool !== undefined);
    const blocked = await tool.execute(randomUUID(), { action: "list" });
    assert.equal(blocked.isError, true);
    assert.match(JSON.stringify(blocked.content), /tool-host mode/i);
    const log = t.mock.method(console, "log");
    await fixture.session.prompt("/peers");
    assert.equal(log.mock.callCount(), 0);
    assert.equal(
      (await probe.listSessions()).some((row) => row.id === peerId),
      false,
    );

    // Next normal session_start resets toolHost and allows broker enrollment + tool usage.
    await emitStart();
    await t.waitFor(async () => {
      const rows = await probe.listSessions();
      assert.equal(
        rows.some((row) => row.id === peerId),
        true,
      );
    });
    const listed = await tool.execute(randomUUID(), { action: "list" });
    assert.equal(listed.isError, false);

    // Switching back to toolHost: true disconnects the session from the broker again.
    await emitStart({ toolHost: true });
    await t.waitFor(async () => {
      const rows = await probe.listSessions();
      assert.equal(
        rows.some((row) => row.id === peerId),
        false,
      );
    });
    const blockedAgain = await tool.execute(randomUUID(), { action: "list" });
    assert.equal(blockedAgain.isError, true);
  },
);

nodeTest(
  "Observer.show resolves hideThinking from ctx.agentDir rather than PI_CODING_AGENT_DIR",
  async (t) => {
    const envDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-obs-env-"));
    const ctxDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-obs-ctx-"));
    t.after(() => {
      fs.rmSync(envDir, { recursive: true, force: true });
      fs.rmSync(ctxDir, { recursive: true, force: true });
    });
    withEnv(t, { PI_CODING_AGENT_DIR: envDir });
    fs.writeFileSync(
      path.join(envDir, "settings.json"),
      JSON.stringify({ hideThinkingBlock: false }),
    );
    fs.writeFileSync(
      path.join(ctxDir, "settings.json"),
      JSON.stringify({ hideThinkingBlock: true }),
    );
    const manager = SessionManager.inMemory(process.cwd());
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: envDir,
      sessionManager: manager,
    });
    t.after(() => native.dispose());
    const captured: Array<string | undefined> = [];
    const createSettings = SettingsManager.create.bind(SettingsManager);
    t.mock.method(SettingsManager, "create", (cwd: string, agentDir?: string) => {
      captured.push(agentDir);
      return createSettings(cwd, agentDir);
    });
    const hostTui = new tui.TuiAltScreen(new tui.ProcessTerminal(), false);
    const keys = new tui.KeybindingsManager({
      ...tui.TUI_KEYBINDINGS,
      "app.session.togglePath": { defaultKeys: "ctrl+p" },
      "app.tools.expand": { defaultKeys: "ctrl+o" },
      "app.thinking.toggle": { defaultKeys: "ctrl+t" },
    });
    const reached = new Error("screen created");
    const tuiContext = {
      ...native.context,
      mode: "tui" as const,
      agentDir: ctxDir,
      ui: {
        ...native.context.ui,
        setWidget: () => undefined,
        notify: () => undefined,
        custom: (factory: Parameters<typeof native.context.ui.custom>[0]) => {
          const component: unknown = Reflect.apply(factory, undefined, [
            hostTui,
            native.context.ui.theme,
            keys,
            () => undefined,
          ]);
          if (typeof component === "object" && component !== null && "dispose" in component) {
            const dispose: unknown = Reflect.get(component, "dispose");
            if (typeof dispose === "function") {
              Reflect.apply(dispose, component, []);
            }
          }
          return Promise.reject(reached);
        },
      },
    };
    const screenModule = await import("../../src/agent/observe-screen.ts");
    initTheme("dark", false);
    const observer = new Observer(
      tuiContext,
      ownerDirectory(ctxDir, manager.getSessionId()),
      () => undefined,
      () => Promise.resolve(screenModule),
    );
    t.after(() => observer.dispose());
    await assert.rejects(() => observer.show("", tuiContext), reached);
    assert.deepEqual(captured, [path.resolve(ctxDir)]);
  },
);

nodeTest(
  "continue publishes one successor before enqueue and refuses recovery into a missing cwd",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-succ-recover-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const sessionFile = path.join(base, "child.jsonl");
    fs.writeFileSync(sessionFile, "");
    const launch = { ...usageLaunch(sessionFile), cwd: path.join(base, "worktree") };
    fs.mkdirSync(launch.cwd);
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    write(path.join(runDirectory(base, launch.id), "result.json"), {
      owner: launch.owner,
      id: launch.id,
      status: "completed",
      endedAt: Date.now(),
    });

    const ownerCtx = {
      base,
      owner: launch.owner,
      shutdown: new AbortController().signal,
      activeOverseer: () => null,
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    const resume = (prompt: string) =>
      executeOwnerRuns(ownerCtx, { action: "continue", id: launch.id, prompt });
    const dir = conversation(base, launch);
    const commands = path.join(dir, "commands");
    // Fail at command publication, leaving exactly the state a crash between writes would.
    fs.writeFileSync(commands, "");
    await assert.rejects(resume("follow up"), /EEXIST|ENOTDIR/);
    fs.rmSync(commands);
    const next = latest(base, launch);
    assert.equal(next.predecessor, launch.id);
    assert.equal(next.prompt, "follow up");
    assert.equal(hasQueuedRun(base, next), false);
    const beforeDirs = fs.readdirSync(base).toSorted();
    assert.equal(successor(base, launch, "loser"), undefined);
    assert.deepEqual(fs.readdirSync(base).toSorted(), beforeDirs);
    await assert.rejects(resume("wrong prompt"), /no matching queued Run command/);
    const lock = new OwnershipLock(dir);
    try {
      await assert.rejects(resume(next.prompt), /ownership is changing/);
      assert.equal(fs.existsSync(commands), false);
    } finally {
      lock.close();
    }
    fs.rmdirSync(launch.cwd);
    await assert.rejects(
      resume(next.prompt),
      /Saved child working directory does not exist:.*cannot switch cwd; delegate fresh work/,
    );
    assert.equal(hasQueuedRun(base, next), false);
    assert.equal(fs.existsSync(commands), false);
    fs.mkdirSync(launch.cwd);
    const nextDir = conversation(base, next);
    // Fail before spawn after command publication so the test proves recovery without a runner.
    const runnerLog = path.join(nextDir, "runner.log");
    fs.mkdirSync(runnerLog);
    try {
      await assert.rejects(resume(next.prompt), /EISDIR|directory/u);
      assert.equal(hasQueuedRun(base, next), true);
      assert.deepEqual(
        fs.readdirSync(commands).filter((name) => name.endsWith(".json")),
        [`${next.id}.json`],
      );
      assert.equal(fs.existsSync(path.join(nextDir, "actor.lock", "process.json")), false);
    } finally {
      fs.rmdirSync(runnerLog);
    }
  },
);

nodeTest("remote-cli handles exact sends and pinned last reads", async (t) => {
  const runtimeDir = isolatedRuntimeDir(t, "pi-rcli-exact-");
  withEnv(t, { PI_INTERCOM_RUNTIME_DIR: runtimeDir });
  const socketPath = getBrokerSocketPath();
  const received: Array<Record<string, unknown>> = [];
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => {
      sockets.delete(socket);
    });
    socket.on(
      "data",
      createMessageReader(
        (frame) => {
          if (typeof frame !== "object" || frame === null) {
            return;
          }
          const msg = record(frame);
          received.push(msg);
          if (msg.type === "register") {
            writeMessage(socket, {
              type: "registered",
              brokerVersion: "1",
              sessionId: "relay-1",
              lastMessages: true,
            });
          } else if (msg.type === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg.requestId,
              sessions: [{ id: "peer-1", name: "Alpha", cwd: "/repo", model: "fixture" }],
            });
          } else if (msg.type === "last_request") {
            writeMessage(socket, {
              type: "last_response",
              requestId: msg.requestId,
              result: {
                session: { id: "peer-1", cwd: "/repo", model: "fixture" },
                entryId: "entry",
                offset: 1,
                totalLength: 3,
                text: "ok",
              },
            });
          } else if (msg.type === "send") {
            const message = record(msg.message);
            writeMessage(socket, {
              type: "delivered",
              messageId: message.id,
            });
          }
        },
        (error) => {
          socket.destroy(error);
        },
      ),
    );
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
  });

  async function invoke(request: object) {
    const child = spawn(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
      cwd: process.cwd(),
      env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    const closed = new Promise<number | null>((resolve) => {
      child.once("close", (status) => {
        resolve(status);
      });
    });
    child.stdin.end(
      JSON.stringify({
        version: 1,
        ...request,
        origin: "desk",
        device: "mac",
        to: "peer-1",
      }),
    );
    const code = await closed;
    assert.equal(code, 0, stderr + stdout);
    return record(JSON.parse(stdout));
  }
  const query = { entryId: "entry", offset: 1, limit: 2 };
  const reply = await invoke({ command: "last", query });
  assert.equal(record(reply.result).text, "ok");
  assert.deepEqual(received.find((frame) => frame.type === "last_request")?.query, query);
  assert.equal(
    received.some((frame) => frame.type === "send"),
    false,
  );
  await invoke({
    command: "send-exact",
    from: { id: "caller-1", name: "caller", cwd: "/src" },
    message: { messageId: randomUUID(), text: "exact only" },
  });
  const sendFrame = received.find((frame) => frame.type === "send");
  assert.ok(sendFrame !== undefined);
  assert.equal(sendFrame.toId, "peer-1");
  assert.equal(sendFrame.to, undefined);
});

nodeTest(
  "ObservationChannel compares identity.token so actor replacement reconnects",
  async (t) => {
    const runtimeDir = isolatedRuntimeDir(t, "pi-obs-tok-");
    withEnv(t, { PI_INTERCOM_RUNTIME_DIR: runtimeDir });
    const channel = new ObservationChannel(() => undefined);
    const closeServers: Array<() => Promise<void>> = [];
    t.after(async () => {
      channel.clear();
      for (const close of closeServers) {
        await close();
      }
    });
    const serve = async (token: string) => {
      const sockets = new Set<net.Socket>();
      const server = net.createServer((socket) => {
        sockets.add(socket);
        socket.once("close", () => {
          sockets.delete(socket);
        });
        socket.on(
          "data",
          createMessageReader(
            () => {
              writeFrame(
                socket,
                JSON.stringify({
                  t: "snapshot",
                  v: 1,
                  generation: token,
                  rootId: "root-1",
                  sessionId: "sess-1",
                  seq: 0,
                  leafId: null,
                  activity: { phase: token, tools: [] },
                }),
              );
            },
            (error) => {
              socket.destroy(error);
            },
          ),
        );
      });
      const socketPath = agentObservationSocketPath(token);
      fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      server.listen(socketPath);
      await once(server, "listening");
      fs.chmodSync(socketPath, 0o600);
      closeServers.push(async () => {
        for (const socket of sockets) {
          socket.destroy();
        }
        await new Promise<void>((resolve) => {
          server.close(() => {
            resolve();
          });
        });
      });
    };
    await serve("token-one");
    await serve("token-two");
    channel.connect({ token: "token-one", rootId: "root-1", sessionId: "sess-1" });
    await t.waitFor(() => {
      assert.equal(
        channel.isActive({ rootId: "root-1", sessionId: "sess-1", token: "token-one" }),
        true,
      );
    });
    assert.equal(
      channel.isActive({ rootId: "root-1", sessionId: "sess-1", token: "token-two" }),
      false,
    );
    channel.connect({ token: "token-two", rootId: "root-1", sessionId: "sess-1" });
    await t.waitFor(() => {
      assert.equal(
        channel.isActive({ rootId: "root-1", sessionId: "sess-1", token: "token-two" }),
        true,
      );
      assert.equal(channel.current?.activity, "token-two");
    });
  },
);

nodeTest(
  "recordJudgeCheckpoint caps persisted judge-checkpoints.json at 200 most recent entries",
  (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-judge-cap-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const runId = "run-cap";
    fs.mkdirSync(runDirectory(base, runId), { recursive: true });
    for (let i = 0; i < 215; i++) {
      recordJudgeCheckpoint(base, runId, {
        at: i,
        judge: "sentinel",
        outcome: "unavailable",
        error: `err-${i}`,
      });
    }
    const saved = readJudgeCheckpoints(base, runId);
    assert.equal(saved.length, 200);
    assert.equal(saved[0]?.at, 15);
    assert.equal(saved[199]?.at, 214);
  },
);
