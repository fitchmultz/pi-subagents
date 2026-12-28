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
import { test as nodeTest, type TestContext } from "node:test";
import {
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
  type ExtensionAPI,
  type SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import extension from "../../src/index.ts";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Observer } from "../../src/agent/observe.ts";
import { readJudgeCheckpoints, recordJudgeCheckpoint } from "../../src/agent/overseer-evidence.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import {
  conversation,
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
      configure(pi) {
        extension(pi);
      },
    });
    t.after(() => native.dispose());
    const { session } = native;
    const statusCalls: Array<[string, string | undefined]> = [];
    t.mock.method(native.context.ui, "setStatus", (key: string, text: string | undefined) => {
      statusCalls.push([key, text]);
    });
    const streamCalls = t.mock.method(native.context.modelRegistry, "streamSimple");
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
    await session.prompt("/overseer on");
    const latestOverseerEntry = manager
      .getBranch()
      .findLast((entry) => entry.type === "custom" && entry.customType === "subagents-overseer");
    assert.ok(latestOverseerEntry?.type === "custom");
    assert.equal(
      record(latestOverseerEntry.data).enabled,
      true,
      "toolHost must never persist enabled: false to branch entries",
    );
    assert.equal(streamCalls.mock.callCount(), 0);
    assert.ok(statusCalls.every(([key, text]) => key !== "overseer" || text === undefined));
  },
);

nodeTest(
  "dynamic session_start toolHost retires a previously attached owner attachment",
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
      configure(pi) {
        extension(pi);
      },
    });
    t.after(() => native.dispose());
    const attachmentFile = path.join(base, "attachment.json");
    assert.equal(record(JSON.parse(fs.readFileSync(attachmentFile, "utf8"))).attached, true);

    const toolHostStart: SessionStartEvent = Object.assign(
      { type: "session_start" as const, reason: "new" as const },
      { toolHost: true },
    );
    await native.session.extensionRunner.emit(toolHostStart);
    assert.equal(record(JSON.parse(fs.readFileSync(attachmentFile, "utf8"))).attached, false);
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
  "successor enqueue option writes command before successor.json, cleans up on EEXIST, and retryContinuation recovers missing command",
  async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-succ-recover-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const sessionFile = path.join(base, "child.jsonl");
    fs.writeFileSync(sessionFile, "");
    const launch = usageLaunch(sessionFile);
    write(path.join(runDirectory(base, launch.id), "launch.json"), launch);
    write(path.join(runDirectory(base, launch.id), "result.json"), {
      owner: launch.owner,
      id: launch.id,
      status: "completed",
      endedAt: Date.now(),
    });

    const next = successor(base, launch, "follow up", { enqueue: true });
    assert.ok(next !== undefined);
    const commandPath = path.join(conversation(base, next), "commands", `${next.id}.json`);
    assert.equal(fs.existsSync(commandPath), true);
    assert.equal(fs.existsSync(path.join(runDirectory(base, launch.id), "successor.json")), true);

    // A competing successor hits EEXIST and must leave neither its run dir nor its command behind.
    const beforeDirs = fs.readdirSync(base).toSorted();
    const beforeCmds = fs.readdirSync(path.join(conversation(base, next), "commands")).toSorted();
    assert.equal(successor(base, launch, "loser", { enqueue: true }), undefined);
    assert.deepEqual(fs.readdirSync(base).toSorted(), beforeDirs);
    assert.deepEqual(
      fs.readdirSync(path.join(conversation(base, next), "commands")).toSorted(),
      beforeCmds,
    );

    // Remove the queued Run command and verify retryContinuation refuses wrong prompt then recovers on exact prompt.
    fs.rmSync(commandPath);
    const ownerCtx = {
      base,
      owner: launch.owner,
      shutdown: new AbortController().signal,
      activeOverseer: () => null,
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    await assert.rejects(
      executeOwnerRuns(ownerCtx, { action: "continue", id: next.id, prompt: "wrong prompt" }),
      /no matching queued Run command/,
    );
    assert.equal(fs.existsSync(commandPath), false);

    // Verify recovery reaches enqueue before spawn by blocking actor launch.
    const lock = path.join(conversation(base, next), "actor.lock");
    const spawnError = t.mock.method(fs, "mkdirSync", (target: fs.PathLike) => {
      if (target === lock) {
        throw Object.assign(new Error("stop after enqueue"), { code: "EACCES" });
      }
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(
        executeOwnerRuns(ownerCtx, { action: "continue", id: next.id, prompt: next.prompt }),
        /stop after enqueue/,
      );
    } finally {
      spawnError.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(fs.existsSync(commandPath), true);
  },
);

nodeTest("remote-cli send-exact transmits toId instead of display-name to", async (t) => {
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
            });
          } else if (msg.type === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg.requestId,
              sessions: [{ id: "peer-1", name: "Alpha", cwd: "/repo", model: "fixture" }],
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
      command: "send-exact",
      origin: "desk",
      device: "mac",
      from: { id: "caller-1", name: "caller", cwd: "/src" },
      to: "peer-1",
      message: { messageId: randomUUID(), text: "exact only" },
    }),
  );
  const code = await closed;
  assert.equal(code, 0, stderr + stdout);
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
