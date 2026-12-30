import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import {
  contentText,
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import type { BackgroundWork } from "../../src/agent/background-work.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import {
  attachmentSchema,
  commandSchema,
  type Launch,
  type Result,
} from "../../src/agent/contracts.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { prepareLaunch, type LaunchContext } from "../../src/agent/launch.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  conversation,
  list,
  ownerDirectory,
  read,
  runDirectory,
  write,
} from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { text, textAt } from "../support/assertions.ts";
import { until } from "../support/observation-child.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function isBackgroundWork(value: unknown): value is BackgroundWork {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string" &&
    "description" in value &&
    typeof value.description === "string" &&
    "cancel" in value &&
    typeof value.cancel === "function"
  );
}

// Drives the extension through the same events the native fork emits for a managed worker:
// session_start with ctx.managedHost, then session_shutdown with a disposition.
async function worker(
  t: TestContext,
  sessionId: string,
  managedHost?: { owner: { pid: number }; ready: Promise<boolean> },
) {
  const loader = new DefaultResourceLoader({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    settingsManager: SettingsManager.inMemory(),
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    extensionFactories: [agents],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.at(0);
  assert.ok(extension !== undefined);
  const { handlers } = extension;
  const sessionFile = path.join(getPiAgentDir(), `${sessionId}.jsonl`);
  const ctx = {
    mode: "print",
    managedHost,
    isIdle: () => true,
    hasPendingMessages: () => false,
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getHeader: () => null,
      getBranch: () => [],
      getLeafId: () => null,
    },
  };
  const emit = async (name: string, event: object) => {
    return Promise.all(
      (handlers.get(name) ?? []).map((handler) => handler({ type: name, ...event }, ctx)),
    );
  };
  let open = false;
  // A failed assertion must not leave the scanner timer or a pending attachment behind.
  t.after(async () => {
    if (open) {
      await emit("session_shutdown", { reason: "quit", disposition: "release" });
    }
  });
  return {
    sessionFile,
    start: (previousSessionFile?: string, reason: "new" | "resume" | "fork" = "new") => {
      open = true;
      return emit("session_start", {
        reason: previousSessionFile !== undefined ? reason : "startup",
        previousSessionFile,
      });
    },
    shutdown: (disposition?: string) => {
      open = false;
      return emit("session_shutdown", { reason: "quit", disposition });
    },
    switchShutdown: (reason: "new" | "resume" | "fork", targetSessionFile?: string) => {
      open = false;
      return emit("session_shutdown", { reason, targetSessionFile });
    },
    backgroundWork: async (): Promise<BackgroundWork[]> => {
      const results = await emit("background_work", {});
      const items: BackgroundWork[] = [];
      for (const result of results) {
        if (
          typeof result === "object" &&
          result !== null &&
          "work" in result &&
          Array.isArray(result.work)
        ) {
          for (const entry of result.work) {
            if (isBackgroundWork(entry)) {
              items.push(entry);
            }
          }
        }
      }
      return items;
    },
  };
}
const attachment = (sessionId: string) =>
  read(
    path.join(getPiAgentDir(), "sessions", "agent-runs", sessionId, "attachment.json"),
    attachmentSchema,
  );
function writeLaunch(base: string, owner: string, id: string, name?: string): Launch {
  const dir = runDirectory(base, id);
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    sdk: process.cwd(),
    entry: path.join(process.cwd(), "src/agent/index.ts"),
    sessionFile: path.join(dir, "child.jsonl"),
    sessionId: `child-${id}`,
    prompt: "test run",
    context: "fresh",
    provider: "test",
    model: "test-model",
    thinking: "off",
    trusted: true,
    ...(name !== undefined ? { name } : {}),
    createdAt: Date.now(),
  };
  write(path.join(dir, "launch.json"), launch);
  return launch;
}
function writeSettledResult(base: string, launch: Launch): void {
  const result: Result = {
    id: launch.id,
    owner: launch.owner,
    status: "completed",
    endedAt: launch.createdAt + 10,
  };
  write(path.join(runDirectory(base, launch.id), "result.json"), result);
}

nodeTest("first-turn agent tools join managed readiness and attachment publication", async (t) => {
  const ready = Promise.withResolvers<boolean>();
  const fixture = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    configure: agents,
    bindExtensions: false,
  });
  const context = {
    ...fixture.context,
    managedHost: { owner: { pid: process.pid }, ready: ready.promise },
    tools: [],
    executeTool: () => Promise.reject(new Error("Unexpected nested tool call")),
    runInBackground: () => {
      throw new Error("Unexpected background tool call");
    },
  };
  const extension = fixture.extensions[0];
  assert.ok(extension);
  const owner = context.sessionManager.getSessionId();
  t.after(async () => {
    ready.resolve(false);
    for (const handler of extension.handlers.get("session_shutdown") ?? []) {
      await handler({ type: "session_shutdown", reason: "quit" }, context);
    }
    await fixture.dispose();
  });
  for (const handler of extension.handlers.get("session_start") ?? []) {
    await handler({ type: "session_start", reason: "startup" }, context);
  }
  assert.equal(attachment(owner), undefined);
  const runs = extension.tools.get("agent_runs")?.definition;
  const delegate = extension.tools.get("delegate")?.definition;
  assert.ok(runs && delegate);
  const controller = new AbortController();
  const stopping = runs.execute(
    "stop",
    { action: "stop", id: "held" },
    controller.signal,
    undefined,
    context,
  );
  writeLaunch(ownerDirectory(getPiAgentDir(), owner), owner, "held");
  controller.abort();
  const inventory = runs.execute("list", { action: "list" }, undefined, undefined, context);
  const launch = assert.rejects(
    delegate.execute(
      "delegate",
      { prompt: "do not start" },
      AbortSignal.abort(),
      undefined,
      context,
    ),
    /Delegation cancelled before launch/,
  );
  ready.resolve(true);
  const result = await inventory;
  assert.equal(result.isError, undefined);
  assert.equal(attachment(owner)?.attached, true);
  await launch;
  await assert.rejects(stopping, { name: "AbortError" });
});

nodeTest("native delegate and agent_runs tool calls explain how to recover", async (t) => {
  const cwd = process.cwd();
  const agentDir = getPiAgentDir();
  const sessionManager = SessionManager.create(cwd, agentDir);
  const owner = sessionManager.getSessionId();
  const base = ownerDirectory(agentDir, owner);
  const id = "12345678-1234-4234-8234-123456789abc";
  const shortId = "1234567";
  const settled = writeLaunch(base, owner, id);
  fs.writeFileSync(settled.sessionFile, "", { flag: "wx" });
  writeSettledResult(base, settled);

  const core = createFauxCore({
    api: "anthropic-messages",
    provider: "delegate-recovery",
    models: [{ id: "active-model", reasoning: true }],
  });
  const [model] = core.models;
  core.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("delegate", { prompt: "child", model: "null", thinking: "null" }),
        fauxToolCall("delegate", { prompt: "child", thinking: "NULL" }),
        fauxToolCall("delegate", { prompt: "child", model: "NULL" }),
        fauxToolCall("delegate", { prompt: "child", model: "delegate-recovery/missing" }),
        fauxToolCall("agent_runs", { action: "continue", id: shortId, prompt: "resume" }),
        fauxToolCall("agent_runs", { action: "continue", id }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("Done"),
  ]);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      extensionFactories: [
        agents,
        (pi) => {
          pi.registerProvider(
            createProvider({
              id: core.provider,
              auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } },
              models: core.models,
              api: { stream: core.stream, streamSimple: core.streamSimple },
            }),
          );
          pi.on("tool_call", (event) => {
            if (event.toolName === "delegate" && event.input["model"] === undefined) {
              assert.deepEqual(event.input, { prompt: "child" });
              return { block: true, reason: "Recovered arguments reached the tool hook." };
            }
            return;
          });
        },
      ],
    },
  });
  const { session } = await createAgentSessionFromServices({ services, sessionManager, model });
  t.after(async () => {
    await session.abort();
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    await Promise.try(session.dispose.bind(session));
  });
  await session.bindExtensions({ mode: "print" });
  await session.prompt("Try the recovery cases", { expandPromptTemplates: false });
  const results = session.messages.filter((message) => message.role === "toolResult");
  assert.deepEqual(
    results.map((result) => result.isError),
    Array.from({ length: 6 }, () => true),
  );
  const messages = results.map((result) => textAt(result.content));
  assert.equal(messages[0], "Recovered arguments reached the tool hook.");
  assert.match(messages[1] ?? "", /Validation failed for tool "delegate".*\n.*thinking/);
  assert.equal(messages[2], "model must be an exact provider/model ID.");
  assert.match(
    messages[3] ?? "",
    /Model delegate-recovery\/missing is unavailable; no fallback was used\./,
  );
  assert.match(messages[3] ?? "", /Omit model to inherit the session default/);
  assert.match(messages[3] ?? "", /Available models: delegate-recovery\/active-model/);
  const missingMessage = messages[4] ?? "";
  assert.match(missingMessage, /Missing saved launch/);
  assert.ok(missingMessage.includes(shortId));
  assert.match(missingMessage, /agent_runs list.*full run UUID.*unique prefix.*8 hex digits/);
  assert.equal(messages[5], "continue requires the entire new prompt.");
  assert.deepEqual(list(base), [id]);
});

nodeTest(
  "unavailable delegation model hints prefer the requested provider and stay bounded",
  async () => {
    const cwd = process.cwd();
    const agentDir = getPiAgentDir();
    const same = createFauxCore({
      api: "anthropic-messages",
      provider: "chosen",
      models: Array.from({ length: 9 }, (_, index) => ({ id: `model-${index}` })),
    }).models;
    const other = createFauxCore({
      api: "anthropic-messages",
      provider: "other",
      models: [{ id: "model-other" }],
    }).models;
    const models = [...other, ...same];
    const modelRegistry = {
      find: (provider: string, id: string) =>
        models.find((model) => model.provider === provider && model.id === id),
      getAll: () => models,
    };
    const run = (model: string, getAvailable: LaunchContext["modelRegistry"]["getAvailable"]) =>
      prepareLaunch({
        input: { prompt: "child", model },
        context: {
          cwd,
          isProjectTrusted: () => true,
          model: undefined,
          modelRegistry: {
            ...modelRegistry,
            isUsingOAuth: () => false,
            getAvailable,
          },
          sessionManager: SessionManager.inMemory(cwd),
        },
        base: ownerDirectory(agentDir, "unused"),
        owner: "unused",
        agentDir,
        thinking: "off",
        executionCwd: cwd,
      });
    await assert.rejects(
      run("chosen/missing", () => models),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Available models: chosen\/model-0, chosen\/model-1/);
        assert.doesNotMatch(error.message, /other\/model-other|chosen\/model-8/);
        return true;
      },
    );
    await assert.rejects(
      run("unknown/missing", () => other),
      /Available models: other\/model-other/,
    );
    await assert.rejects(
      run("chosen/missing", () => []),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /Omit model to inherit the session default/);
        assert.doesNotMatch(error.message, /Available models:/);
        return true;
      },
    );
  },
);

nodeTest(
  "official Pi without a managed host defers fresh session_start and attaches existing subagent state",
  async (t) => {
    const fresh = await worker(t, "official-fresh");
    await fresh.start();
    assert.equal(
      fs.existsSync(ownerDirectory(getPiAgentDir(), "official-fresh")),
      false,
      "fresh session without subagents must not create base dir or attachment.json at session_start",
    );
    await fresh.shutdown();

    fs.mkdirSync(ownerDirectory(getPiAgentDir(), "official"), { recursive: true, mode: 0o700 });
    const official = await worker(t, "official");
    await official.start();
    assert.equal(attachment("official")?.pid, process.pid);
    assert.equal(typeof attachment("official")?.lifetime, "string");
    await official.shutdown();
    assert.equal(attachment("official")?.attached, false);
  },
);

nodeTest(
  "a failed completion start releases the coordinator and its inventory subscription",
  async (t) => {
    const sessionId = "completion-start-failed";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    fs.mkdirSync(base, { recursive: true });
    const host = await worker(t, sessionId);
    const close = t.mock.method(CompletionCoordinator.prototype, "close");
    const invalidate = t.mock.method(CompletionWatches.prototype, "invalidate");
    const failure = new Error("completion poll could not start");
    t.mock.method(CompletionSchedule.prototype, "pollIn", () => {
      notifyInventory(base, "test-run");
      throw failure;
    });

    await assert.rejects(host.start(), (error: unknown) => error === failure);
    assert.equal(invalidate.mock.callCount(), 1, "start must have installed the subscription");
    notifyInventory(base, "test-run");
    assert.equal(invalidate.mock.callCount(), 1, "failed start must remove the subscription");
    assert.equal(close.mock.callCount(), 1);
    await host.shutdown();
    assert.equal(close.mock.callCount(), 1, "shutdown must not see the failed coordinator");
  },
);

for (const timing of ["before", "during"] as const) {
  nodeTest(
    `shutdown ${timing} re-attachment closes the previous coordinator only once`,
    async (t) => {
      const sessionId = `completion-shutdown-${timing}-reattach`;
      const base = ownerDirectory(getPiAgentDir(), sessionId);
      fs.mkdirSync(base, { recursive: true });
      const host = await worker(t, sessionId);
      await host.start();
      const close = t.mock.method(CompletionCoordinator.prototype, "close");
      const entered = Promise.withResolvers<undefined>();
      const mkdir = fs.promises.mkdir;
      const mkdirCalls = t.mock.method(
        fs.promises,
        "mkdir",
        (...args: Parameters<typeof mkdir>) => {
          if (args[0] === base) {
            entered.resolve(undefined);
          }
          return mkdir(...args);
        },
      );

      const reattach = host.start(host.sessionFile, "resume");
      if (timing === "during") {
        await Promise.race([entered.promise, reattach]);
      }
      await Promise.all([reattach, host.shutdown()]);
      assert.ok(mkdirCalls.mock.calls.some((call) => call.arguments[0] === base));
      assert.equal(close.mock.callCount(), 1);
    },
  );
}

nodeTest(
  "a managed worker attaches its launcher only after readiness is accepted, and hands children off",
  async (t) => {
    fs.mkdirSync(ownerDirectory(getPiAgentDir(), "handoff"), { recursive: true, mode: 0o700 });
    const ready = Promise.withResolvers<boolean>();
    const owner = { pid: process.ppid };
    const first = await worker(t, "handoff", { owner, ready: ready.promise });
    await first.start();
    assert.equal(
      attachment("handoff"),
      undefined,
      "session_start never adopts children before readiness",
    );
    ready.resolve(true);
    // Attachment is asynchronous filesystem publication after readiness; observe it.
    await until(() => attachment("handoff") !== undefined, "attachment after readiness", 5_000);
    assert.deepEqual(
      { pid: attachment("handoff")?.pid, attached: attachment("handoff")?.attached },
      { pid: owner.pid, attached: true },
    );
    assert.equal(attachment("handoff")?.lifetime, undefined, "no worker-owned pipe lifetime");
    const generation = attachment("handoff")?.generation;
    await first.shutdown("handoff");
    assert.equal(
      attachment("handoff")?.attached,
      true,
      "a committed restart leaves children attached",
    );

    // The replacement retires before readiness: provisional keeps them for a rollback worker.
    const provisional = await worker(t, "handoff", { owner, ready: Promise.resolve(false) });
    await provisional.start();
    await provisional.shutdown("provisional");
    assert.deepEqual(
      { attached: attachment("handoff")?.attached, generation: attachment("handoff")?.generation },
      { attached: true, generation },
    );

    const rollback = await worker(t, "handoff", { owner, ready: Promise.resolve(true) });
    await rollback.start();
    await until(
      () => attachment("handoff")?.generation !== generation,
      "the rollback worker publishes a new attachment after readiness",
      5_000,
    );
    const adopted = attachment("handoff");
    assert.ok(adopted?.attached === true);
    assert.equal(adopted.pid, owner.pid);
    assert.equal(adopted.lifetime, undefined);
    await rollback.shutdown("handoff");

    // Another unready replacement whose user quits releases the launcher-owned children.
    const quitting = await worker(t, "handoff", { owner, ready: Promise.resolve(false) });
    await quitting.start();
    await quitting.shutdown("release");
    assert.deepEqual(
      { attached: attachment("handoff")?.attached, generation: attachment("handoff")?.generation },
      { attached: false, generation: adopted.generation },
    );
  },
);

nodeTest(
  "background_work reports running and undelivered subagent runs with host-accurate survivesRestart and stop cancellation",
  async (t) => {
    const sessionId = "bg-work-unmanaged";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const host = await worker(t, sessionId);
    fs.mkdirSync(path.dirname(host.sessionFile), { recursive: true });
    fs.writeFileSync(
      host.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    await host.start();

    // Live child actor (disposable subprocess so stop verification stays real).
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    t.after(() => {
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        sleeper.kill("SIGKILL");
      }
    });
    assert.ok(sleeper.pid !== undefined);
    const running = writeLaunch(base, sessionId, "run-live", "worker-a");
    const actorDir = path.join(conversation(base, running), "actor.lock");
    write(path.join(actorDir, "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-live",
    });

    // Interrupted run (no actor claim, no result): must never stall hosts.
    writeLaunch(base, sessionId, "run-dead", "dead-worker");

    // Settled run without a recorded completion receipt: must remain listed until published.
    const settled = writeLaunch(base, sessionId, "run-settled", "worker-b");
    writeSettledResult(base, settled);

    const beforeReceipt = await host.backgroundWork();
    assert.deepEqual(
      beforeReceipt.map(({ id, description, survivesRestart }) => ({
        id,
        description,
        survivesRestart,
      })),
      [
        { id: "run-live", description: "Subagent worker-a (run-live)", survivesRestart: false },
        {
          id: "run-settled",
          description: "Subagent worker-b (run-settled)",
          survivesRestart: false,
        },
      ],
    );

    // Recording the completion receipt removes the settled run while keeping the live run.
    fs.appendFileSync(
      host.sessionFile,
      `${JSON.stringify({
        type: "custom_message",
        id: "entry-settled-1",
        customType: "agent-completion",
        details: { owner: sessionId, id: "run-settled", completed: true },
      })}\n`,
    );
    const afterReceipt = await host.backgroundWork();
    assert.deepEqual(
      afterReceipt.map(({ id, survivesRestart }) => ({ id, survivesRestart })),
      [{ id: "run-live", survivesRestart: false }],
    );

    // Cancelling the live item enqueues a real stop command and stops the disposable actor.
    const liveItem = afterReceipt[0];
    assert.ok(liveItem !== undefined);
    write(path.join(conversation(base, running), "admissions", `${running.id}.json`), {
      id: running.id,
      runId: running.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    await liveItem.cancel();
    const commandFiles = fs.readdirSync(path.join(conversation(base, running), "commands"));
    assert.equal(commandFiles.length, 1);
    await until(
      () => sleeper.exitCode !== null || sleeper.signalCode !== null,
      "disposable actor exits after cancel",
      5_000,
    );
    assert.deepEqual(
      (await host.backgroundWork()).map((item) => item.id),
      [running.id],
      "the interruption remains pending until its own native receipt",
    );
    const { notices } = notifications(
      { sessionManager: SessionManager.open(host.sessionFile) },
      base,
      sessionId,
    );
    assert.equal(notices.length, 1);
    assert.match(
      text(notices[0]?.message.content),
      /^Child run run-live: interrupted\..*agent_runs inspect id=run-live/u,
    );
    fs.appendFileSync(
      host.sessionFile,
      `${JSON.stringify({
        type: "custom_message",
        id: "entry-interrupted",
        customType: "agent-completion",
        details: { owner: sessionId, id: running.id, completed: true, status: "interrupted" },
      })}\n`,
    );
    assert.deepEqual(await host.backgroundWork(), []);
    await host.shutdown();
  },
);

nodeTest(
  "background_work lets a restarting launcher cancel before readiness, but refuses a foreign live launcher",
  async (t) => {
    const sessionId = "bg-work-managed";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const ready = Promise.withResolvers<boolean>();
    const owner = { pid: process.ppid };
    const first = await worker(t, sessionId, { owner, ready: Promise.resolve(true) });
    fs.mkdirSync(path.dirname(first.sessionFile), { recursive: true });
    fs.writeFileSync(
      first.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    t.after(() => {
      if (sleeper.exitCode === null && sleeper.signalCode === null) {
        sleeper.kill("SIGKILL");
      }
    });
    assert.ok(sleeper.pid !== undefined);
    const running = writeLaunch(base, sessionId, "run-managed");
    write(path.join(conversation(base, running), "actor.lock", "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-managed",
    });

    await first.start();
    await until(() => attachment(sessionId)?.attached === true, "first main attachment", 5_000);
    const original = attachment(sessionId);
    assert.equal(original?.pid, owner.pid);
    const foreign = await worker(t, sessionId, {
      owner: { pid: process.pid },
      ready: Promise.withResolvers<boolean>().promise,
    });
    await foreign.start();
    const [foreignItem] = await foreign.backgroundWork();
    assert.ok(foreignItem !== undefined);
    await assert.rejects(foreignItem.cancel(), /Another live main is attached to this session/);
    const commands = path.join(conversation(base, running), "commands");
    assert.equal(fs.existsSync(commands), false, "foreign worker must not queue a stop");
    assert.deepEqual(
      (await first.backgroundWork()).map(({ id }) => id),
      [running.id],
    );
    assert.deepEqual(attachment(sessionId), original);
    await foreign.shutdown("handoff");
    await first.shutdown("handoff");

    const managed = await worker(t, sessionId, { owner, ready: ready.promise });
    await managed.start(first.sessionFile, "resume");
    assert.deepEqual(attachment(sessionId), original, "replacement has not yet attached");
    const inherited = await managed.backgroundWork();
    assert.deepEqual(
      inherited.map(({ id, description, survivesRestart }) => ({
        id,
        description,
        survivesRestart,
      })),
      [{ id: "run-managed", description: "Subagent run-managed", survivesRestart: true }],
    );

    const [inheritedItem] = inherited;
    assert.ok(inheritedItem !== undefined);
    await inheritedItem.cancel();
    const [stopFile, ...otherCommands] = fs.readdirSync(commands);
    assert.ok(stopFile !== undefined);
    assert.deepEqual(otherCommands, []);
    const command = read(path.join(commands, stopFile), commandSchema);
    assert.equal(command?.action, "stop");
    assert.equal(command.actorToken, "tok-managed");
    await until(
      () => sleeper.exitCode !== null || sleeper.signalCode !== null,
      "inherited actor exits before readiness",
      5_000,
    );

    ready.resolve(true);
    await until(
      () => attachment(sessionId)?.generation !== original.generation,
      "replacement attachment",
      5_000,
    );
    assert.equal(attachment(sessionId)?.attached, true);
    assert.deepEqual(await managed.backgroundWork(), []);

    await managed.shutdown("handoff");
  },
);

nodeTest(
  "background_work cancel() returns a rejected promise rather than throwing synchronously when stop refuses an unverified shell",
  async (t) => {
    const sessionId = "bg-work-unverified-cancel";
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    const host = await worker(t, sessionId);
    fs.writeFileSync(
      host.sessionFile,
      `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
    );
    await host.start();

    const unverified = writeLaunch(base, sessionId, "run-unverified");
    const directory = conversation(base, unverified);
    const claim = {
      pid: process.pid,
      identity: "unverified",
      token: "tok-unverified",
    };
    write(path.join(directory, "actor.lock", "process.json"), claim);
    write(path.join(directory, "shells", claim.token, "shell.json"), claim);

    const items = await host.backgroundWork();
    assert.equal(items.length, 1);
    const item = items[0];
    assert.ok(item !== undefined);
    // Must not throw synchronously out of a caller's .map(item => item.cancel()).
    let returned: Promise<void> | undefined;
    assert.doesNotThrow(() => {
      returned = item.cancel();
    });
    assert.ok(returned instanceof Promise);
    await assert.rejects(returned, /Cannot verify actor process identity/);
    await host.shutdown();
  },
);

async function startSdkRuntime(
  t: TestContext,
  storage: "file-backed" | "in-memory",
  faux = fauxProvider(),
) {
  const cwd = process.cwd();
  const agentDir = getPiAgentDir();
  const sessionManager =
    storage === "in-memory" ? SessionManager.inMemory(cwd) : SessionManager.create(cwd, agentDir);
  fs.mkdirSync(ownerDirectory(agentDir, sessionManager.getSessionId()), {
    recursive: true,
    mode: 0o700,
  });
  const runtime = await createAgentSessionRuntime(
    async (options) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        settingsManager: SettingsManager.inMemory(),
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [agents, (pi) => pi.registerProvider(faux.provider)],
        },
      });
      return {
        ...(await createAgentSessionFromServices({ ...options, services, model: faux.getModel() })),
        services,
        diagnostics: [],
      };
    },
    {
      cwd,
      agentDir,
      sessionManager,
    },
  );
  runtime.setRebindSession((session) => session.bindExtensions({ mode: "print" }));
  await runtime.session.bindExtensions({ mode: "print" });
  t.after(() => runtime.dispose());
  return runtime;
}

nodeTest(
  "resuming a main wakes once for children finished before and after the session switch",
  async (t) => {
    const faux = fauxProvider();
    const runtime = await startSdkRuntime(t, "file-backed", faux);
    const { session } = runtime;
    const owner = session.sessionManager.getSessionId();
    const base = ownerDirectory(getPiAgentDir(), owner);
    const first = writeLaunch(base, owner, "first");
    const second = writeLaunch(base, owner, "second");
    const away = writeLaunch(base, owner, "third");
    const publish = (run: Launch) => {
      fs.writeFileSync(path.join(runDirectory(base, run.id), "output.txt"), `Report: ${run.id}`);
      writeSettledResult(base, run);
    };
    const received: string[][] = [];
    faux.setResponses([
      fauxAssistantMessage("Ready."),
      async (_, options) => {
        assert.ok(options?.signal !== undefined);
        publish(first);
        publish(second);
        await once(options.signal, "abort");
        return fauxAssistantMessage("Aborted.");
      },
      ({ messages }) => {
        received.push(messages.flatMap((m) => contentText(m.content).match(/Report: \w+/g) ?? []));
        return fauxAssistantMessage("Received.");
      },
    ]);
    await session.prompt("Start the main.");
    const file = session.sessionFile;
    assert.ok(file !== undefined);
    session.agent.steeringMode = "all";
    const busy = session.prompt("Work while the children finish.");
    const queued = () =>
      session.agent
        .peekQueuedMessages()
        .filter((m) => m.role === "custom" && m.customType === "agent-completion");
    await until(() => queued().length === 2, "two queued completions", 5_000);
    await Promise.all([session.abort(), busy]);
    assert.equal(queued().length, 2, "Escape leaves both notices queued");
    await runtime.newSession();
    publish(away);
    await runtime.switchSession(file);
    await until(() => received.length > 0, "recovered backlog wakes the main", 5_000);
    await runtime.session.waitForIdle();
    assert.deepEqual(received, [["Report: first", "Report: second", "Report: third"]]);
    assert.equal(faux.state.callCount, 3, "one resumed request");
    const receipts = runtime.session.sessionManager
      .getEntries()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.equal(receipts.length, 3);
  },
);

function spawnSdkChild(t: TestContext, owner: string) {
  const base = ownerDirectory(getPiAgentDir(), owner);
  const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
  });
  t.after(() => {
    if (sleeper.exitCode === null && sleeper.signalCode === null) {
      sleeper.kill("SIGKILL");
    }
  });
  const pid = sleeper.pid;
  assert.ok(pid !== undefined);
  const launch = writeLaunch(base, owner, "sdk-detached");
  write(path.join(conversation(base, launch), "actor.lock", "process.json"), {
    ...ownIdentity(pid),
    token: "sdk-detached",
  });
  return { sleeper, pid };
}

for (const storage of ["file-backed", "in-memory"] as const) {
  nodeTest(`disposing a ${storage} SDK runtime stops only its own detached children`, async (t) => {
    const switching = await startSdkRuntime(t, storage);
    const other = await startSdkRuntime(t, storage);
    const owner = switching.session.sessionManager.getSessionId();
    const { sleeper } = spawnSdkChild(t, owner);
    await switching.newSession();
    assert.equal(attachment(owner)?.retainsChildren, true);
    await switching.newSession();
    await other.dispose();
    assert.equal(attachment(owner)?.retainsChildren, true);
    assert.equal(sleeper.signalCode, null, "the child survives /new and unrelated disposal");
    await switching.dispose();
    assert.equal(attachment(owner)?.retainsChildren, undefined);
    await until(() => sleeper.signalCode !== null, "detached child receives a signal", 5_000);
    assert.equal(sleeper.signalCode, "SIGTERM");
  });
}

nodeTest("overlapping in-memory SDK switches do not cross-claim detached children", async (t) => {
  const first = await startSdkRuntime(t, "in-memory");
  const second = await startSdkRuntime(t, "in-memory");
  const firstOwner = first.session.sessionManager.getSessionId();
  const secondOwner = second.session.sessionManager.getSessionId();
  const { sleeper, pid } = spawnSdkChild(t, secondOwner);
  const firstAtRebind = Promise.withResolvers<undefined>();
  const bindFirst = Promise.withResolvers<undefined>();
  first.setRebindSession(async (session) => {
    firstAtRebind.resolve(undefined);
    await bindFirst.promise;
    await session.bindExtensions({ mode: "print" });
  });
  const firstSwitch = first.newSession();
  try {
    await Promise.race([firstAtRebind.promise, firstSwitch]);
    second.setRebindSession(async (session) => {
      // Both shutdowns have finished; bind the first replacement before the second.
      assert.equal(attachment(firstOwner)?.retainsChildren, true);
      assert.equal(attachment(secondOwner)?.retainsChildren, true);
      bindFirst.resolve(undefined);
      await firstSwitch;
      await session.bindExtensions({ mode: "print" });
    });
    assert.deepEqual(await second.newSession(), { cancelled: false });
  } finally {
    bindFirst.resolve(undefined);
    await firstSwitch;
  }

  await first.dispose();
  assert.equal(
    attachment(secondOwner)?.retainsChildren,
    true,
    "disposing the first runtime leaves the second runtime's detached attachment intact",
  );
  assert.equal(sleeper.signalCode, null);
  assert.doesNotThrow(() => process.kill(pid, 0));
});

for (const busy of ["locked-retained", "current-session"] as const) {
  nodeTest(
    `busy ownership for ${busy} does not skip other releases or discard the retry`,
    async (t) => {
      for (const id of ["locked-retained", "other-retained", "current-session"]) {
        fs.mkdirSync(ownerDirectory(getPiAgentDir(), id), { recursive: true, mode: 0o700 });
      }
      const first = await worker(t, "locked-retained");
      const second = await worker(t, "other-retained");
      const final = await worker(t, "current-session");
      await first.start();
      await first.switchShutdown("new", second.sessionFile);
      await second.start(first.sessionFile);
      await second.switchShutdown("new", final.sessionFile);
      await final.start(second.sessionFile);
      const lock = new OwnershipLock(ownerDirectory(getPiAgentDir(), busy));
      try {
        await assert.rejects(final.shutdown(), (error: unknown) => {
          if (busy === "locked-retained") {
            assert.ok(error instanceof AggregateError);
            assert.equal(error.errors.length, 1);
            assert.match(String(error.errors[0]), /ownership is changing/);
          } else {
            assert.match(String(error), /ownership is changing/);
          }
          return true;
        });
        assert.equal(
          attachment("locked-retained")?.retainsChildren,
          busy === "locked-retained" ? true : undefined,
        );
        assert.equal(attachment("other-retained")?.retainsChildren, undefined);
        assert.equal(attachment("current-session")?.attached, busy === "current-session");
      } finally {
        lock.close();
      }
      await final.shutdown();
      assert.equal(attachment("locked-retained")?.retainsChildren, undefined);
      assert.equal(attachment("current-session")?.attached, false);
    },
  );
}

for (const reason of ["new", "resume", "fork"] as const) {
  nodeTest(
    `session_shutdown (${reason}) detaches ownership without killing running child actors, allows foreign-main resume, and stops un-adopted children on host quit`,
    async (t) => {
      const sessionId = `retain-on-${reason}`;
      const base = ownerDirectory(getPiAgentDir(), sessionId);
      fs.mkdirSync(base, { recursive: true, mode: 0o700 });
      const original = await worker(t, sessionId);
      await original.start();
      fs.writeFileSync(
        original.sessionFile,
        `${JSON.stringify({ type: "session", version: 3, id: sessionId, timestamp: "2026-01-01T00:00:00.000Z", cwd: process.cwd() })}\n`,
      );
      const sleeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
      });
      t.after(() => {
        if (sleeper.exitCode === null && sleeper.signalCode === null) {
          sleeper.kill("SIGKILL");
        }
      });
      assert.ok(sleeper.pid !== undefined);
      const running = writeLaunch(base, sessionId, `run-${reason}`);
      write(path.join(conversation(base, running), "actor.lock", "process.json"), {
        ...ownIdentity(sleeper.pid),
        token: `tok-${reason}`,
      });

      await original.switchShutdown(reason);

      assert.equal(sleeper.exitCode, null, `child actor must survive /${reason}`);
      assert.equal(sleeper.signalCode, null, `child actor must not be signaled on /${reason}`);
      const detached = attachment(sessionId);
      assert.equal(detached?.attached, false, "switched-away session is no longer live-attached");

      // Another process (such as a second terminal running /resume) can attach without conflict.
      const foreignOwner = { pid: process.ppid };
      const adopter = await worker(t, sessionId, {
        owner: foreignOwner,
        ready: Promise.resolve(true),
      });
      await adopter.start();
      await until(
        () => attachment(sessionId)?.pid === foreignOwner.pid,
        "foreign main adopts",
        5_000,
      );
      assert.equal(attachment(sessionId)?.attached, true);
      await adopter.switchShutdown("new");

      // Re-attach as the local process, switch to a new session, then quit: un-adopted retained children stop cleanly.
      const localResumed = await worker(t, sessionId);
      await localResumed.start();
      const nextSession = await worker(t, `${sessionId}-next`);
      await localResumed.switchShutdown(reason, nextSession.sessionFile);
      assert.equal(sleeper.exitCode, null);

      // An unready foreign worker quitting never owned this retained generation.
      const unready = await worker(t, sessionId, {
        owner: foreignOwner,
        ready: Promise.resolve(false),
      });
      await unready.start();
      await unready.shutdown("release");

      await nextSession.start(localResumed.sessionFile, reason);
      await nextSession.shutdown();

      await until(
        () => sleeper.exitCode !== null || sleeper.signalCode !== null,
        "retained child actor stops when the host finally quits",
        5_000,
      );
      assert.equal(attachment(sessionId)?.attached, false);
    },
  );
}
