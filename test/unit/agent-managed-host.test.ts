import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { test as nodeTest } from "node:test";
import {
  createFauxCore,
  createProvider,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import agents from "../../src/agent/index.ts";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { prepareLaunch, type LaunchContext } from "../../src/agent/launch.ts";
import { list, ownerDirectory } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { textAt } from "../support/assertions.ts";
import { until } from "../support/observation-child.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  attachment,
  worker,
  writeLaunch,
  writeSettledResult,
} from "../support/managed-host-fixture.ts";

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
    await host.shutdown();
  },
);

for (const timing of ["before", "during"] as const) {
  nodeTest(`shutdown ${timing} re-attachment leaves the session detached`, async (t) => {
    const sessionId = `completion-shutdown-${timing}-reattach`;
    const base = ownerDirectory(getPiAgentDir(), sessionId);
    fs.mkdirSync(base, { recursive: true });
    const host = await worker(t, sessionId);
    await host.start();
    assert.equal(attachment(sessionId)?.attached, true);
    const entered = Promise.withResolvers<undefined>();
    const mkdir = fs.promises.mkdir;
    t.mock.method(fs.promises, "mkdir", (...args: Parameters<typeof mkdir>) => {
      if (args[0] === base) {
        entered.resolve(undefined);
      }
      return mkdir(...args);
    });

    const reattach = host.start(host.sessionFile, "resume");
    if (timing === "during") {
      await Promise.race([
        entered.promise,
        reattach.then(() => assert.fail("reattachment never reached mkdir")),
      ]);
    }
    await Promise.all([reattach, host.shutdown()]);
    assert.equal(attachment(sessionId)?.attached, false);
  });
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
