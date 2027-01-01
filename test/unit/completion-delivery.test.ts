import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type {
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import { subagentBackgroundWork } from "../../src/agent/background-work.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import agents from "../../src/agent/index.ts";
import { SteeringBudget } from "../../src/agent/steering-budget.ts";
import {
  completionDelivery,
  hold,
  notifications,
  type Completion,
} from "../../src/agent/notifications.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { record } from "../support/assertions.ts";
import {
  branchCompletionEntries,
  createAttachedDeliverySession,
  createReportFixture,
  flushImmediates,
  KiB,
} from "../support/completion-delivery.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function compactEvent(willRetry: boolean): SessionCompactEvent {
  return {
    type: "session_compact",
    fromExtension: false,
    reason: willRetry ? "overflow" : "threshold",
    willRetry,
    compactionEntry: {
      type: "compaction",
      id: "compaction",
      parentId: null,
      timestamp: new Date().toISOString(),
      summary: "summary",
      firstKeptEntryId: "first",
      tokensBefore: 95_000,
    },
  };
}

async function createCoordinatorFixture(t: TestContext, steering?: SteeringBudget) {
  const fixture = createReportFixture(t);
  const { base, owner, agentDir, sessionManager } = fixture;
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir,
    sessionManager,
  });
  const { pi, context } = native;
  const reporter = new BackgroundReporter(() => context);
  const coordinator = new CompletionCoordinator(
    pi,
    reporter,
    () => Promise.reject(new Error("unused")),
    steering,
  );
  t.after(async () => {
    coordinator.close();
    await native.dispose();
  });
  const binding = { context, base, owner, agentDir, host: undefined };
  const sent: unknown[] = [];
  const appendSent = (message: Completion["message"]): void => {
    sent.push(record(message.details)["id"]);
    sessionManager.appendCustomMessageEntry(
      message.customType,
      message.content,
      true,
      message.details,
    );
  };
  return { ...fixture, pi, context, reporter, coordinator, binding, sent, appendSent };
}

nodeTest(
  "Pi automatically drains six 50 KiB reports in two turns with no new file events or manual reads",
  async (t) => {
    const { session, pi, faux, finish, sessionManager } = await createAttachedDeliverySession(t);
    const model = faux.getModel();
    session.settingsManager.applyOverrides({
      compaction: {
        enabled: true,
        reserveTokens: 64_000,
        modelOverrides: { [`${model.provider}/${model.id}`]: { reserveTokens: 40_000 } },
      },
    });
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 200_000,
      tokens: 80_000,
      percent: 40,
    }));
    const sends = t.mock.method(pi, "sendMessage");
    faux.setResponses([
      fauxAssistantMessage("First wave received."),
      fauxAssistantMessage("All received."),
    ]);
    const ids = Array.from({ length: 6 }, (_, i) => finish(`${i}`.repeat(50 * KiB)).launch.id);
    await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
    await t.waitFor(() => assert.equal(faux.state.callCount, 2));
    await session.waitForIdle();
    assert.equal(branchCompletionEntries(sessionManager).length, 6);
    assert.deepEqual(
      sends.mock.calls.map(({ arguments: [message] }) => record(message.details)["id"]),
      ids,
    );
    assert.deepEqual(
      sends.mock.calls.map(({ arguments: [, options] }) => options?.triggerTurn),
      [false, false, true, false, false, true],
    );
    for (const {
      arguments: [message],
    } of sends.mock.calls) {
      assert.equal(record(record(message.details)["page"])["truncated"], false);
    }
  },
);

nodeTest(
  "a busy parent defers the second wave through agent_end and threshold compaction until settled",
  async (t) => {
    const reached = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const { session, pi, faux, finish, inspect } = await createAttachedDeliverySession(t, {
      beforeSettle: () => {
        reached.resolve(undefined);
        return release.promise;
      },
    });
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    const sent = t.mock.method(pi, "sendMessage");
    faux.setResponses([fauxAssistantMessage("First."), fauxAssistantMessage("Second.")]);
    finish("a".repeat(24 * KiB));
    const id = finish("b".repeat(24 * KiB)).launch.id;
    try {
      await session.extensionRunner.emit({ type: "agent_settled", aborted: false });
      await reached.promise;
      assert.equal(session.isIdle, false);
      await inspect(id);
      assert.equal(sent.mock.callCount(), 1, "agent_end did not release the next wave");
      await session.extensionRunner.emit(compactEvent(false));
      await inspect(id);
      assert.equal(sent.mock.callCount(), 1, "busy compaction did not release the next wave");
    } finally {
      release.resolve(undefined);
    }
    await t.waitFor(() => assert.equal(faux.state.callCount, 2));
    await session.waitForIdle();
    assert.equal(sent.mock.callCount(), 2);
    assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details)["id"], id);
  },
);

nodeTest(
  "staggered scans share a ledger through overflow retry until tree, idle compact or settled",
  async (t) => {
    const { session, pi, finish, inspect, sessionManager } = await createAttachedDeliverySession(t);
    t.mock.method(session, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    const sent = t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
      sessionManager.appendCustomMessageEntry(
        message.customType,
        message.content,
        true,
        message.details,
      );
    });
    const emit = session.extensionRunner.emit.bind(session.extensionRunner);
    const events: Parameters<typeof emit>[0][] = [
      { type: "session_tree", newLeafId: null, oldLeafId: null },
      compactEvent(false),
      { type: "agent_settled", aborted: false },
    ];
    const publish = () => finish("x".repeat(24 * KiB)).launch.id;
    await inspect(publish());
    assert.equal(sent.mock.callCount(), 1);
    for (const [index, event] of events.entries()) {
      const id = publish();
      await inspect(id);
      assert.equal(sent.mock.callCount(), index + 1);
      if (index === 0) {
        await emit(compactEvent(true));
        await inspect(id);
        assert.equal(sent.mock.callCount(), 1, "retrying compaction kept the existing debit");
      }
      await emit(event);
      await t.waitFor(() => assert.equal(sent.mock.callCount(), index + 2));
      assert.equal(record(sent.mock.calls.at(-1)?.arguments[0].details)["id"], id);
    }
  },
);

nodeTest(
  "manual compaction delivers deferred completions after a later async session_compact handler finishes",
  async (t) => {
    const reachedCompact = Promise.withResolvers<undefined>();
    const releaseCompact = Promise.withResolvers<undefined>();
    let deferredId = "";
    const { session, pi, faux } = await createAttachedDeliverySession(t, {
      settings: { compaction: { enabled: true, keepRecentTokens: 1, reserveTokens: 1 } },
      configure(ext, { finish }) {
        agents(ext);
        ext.on("session_before_compact", () => {
          deferredId = finish("Completed during manual compaction.").launch.id;
        });
        ext.on("session_compact", async () => {
          reachedCompact.resolve(undefined);
          await releaseCompact.promise;
        });
      },
    });
    t.after(() => {
      releaseCompact.resolve(undefined);
    });
    faux.setResponses([
      fauxAssistantMessage("First reply with enough text to compact cleanly."),
      fauxAssistantMessage("Second reply with enough text to keep recent."),
      fauxAssistantMessage("Compaction summary."),
      fauxAssistantMessage("Received deferred completion."),
    ]);
    await session.prompt("Seed first turn of conversation history.");
    await session.prompt("Seed second turn of conversation history.");
    const sent = t.mock.method(pi, "sendMessage");
    const compacting = session.compact();
    try {
      await reachedCompact.promise;
      assert.equal(session.isIdle, false, "compaction stays busy while later handlers await");
      // Let the coordinator's initial setImmediate flush run while compaction is still busy.
      await flushImmediates();
      assert.equal(sent.mock.callCount(), 0, "deferred completion waits until compaction is idle");
    } finally {
      releaseCompact.resolve(undefined);
    }
    await compacting;
    await t.waitFor(() => {
      assert.ok(
        sent.mock.calls.some(
          ({ arguments: [message] }) => record(message.details)["id"] === deferredId,
        ),
      );
    });
    await session.waitForIdle();
  },
);

nodeTest("overflow retries defer and cancelled compaction preserves the wave debit", async (t) => {
  const { pi, context, coordinator, binding, sent, appendSent, finish } =
    await createCoordinatorFixture(t);
  t.mock.method(pi, "getSettings");
  const usage = t.mock.method(context, "getContextUsage", () => ({
    contextWindow: 100_000,
    tokens: 100_000,
    percent: 100,
  }));
  t.mock.method(pi, "sendMessage", appendSent);
  const first = finish("first").launch.id;
  coordinator.start(binding);
  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, [], "active compaction defers delivery");
  coordinator.endDeferredPhase(compactEvent(true), context);
  coordinator.scan();
  assert.deepEqual(sent, [], "overflow retry keeps delivery deferred");
  coordinator.settled();
  assert.deepEqual(sent, [first]);

  const second = finish("second").launch.id;
  const busy = t.mock.method(context, "isIdle", () => false);
  coordinator.beginDeferredPhase();
  const cancelled: SessionCompactFailedEvent = {
    type: "session_compact_failed",
    reason: "threshold",
    aborted: true,
    willRetry: false,
    fromExtension: false,
  };
  coordinator.endDeferredPhase(cancelled, context);
  const readsBeforeTurnEnd = usage.mock.callCount();
  coordinator.endCompactionIfComplete("turn_end");
  assert.equal(usage.mock.callCount(), readsBeforeTurnEnd + 1, "turn_end rechecks the wave budget");
  assert.deepEqual(sent, [first], "continued work cannot spend the progress floor twice");
  busy.mock.restore();

  coordinator.beginDeferredPhase();
  coordinator.scan();
  assert.deepEqual(sent, [first]);
  coordinator.endDeferredPhase(compactEvent(false), context);
  await flushImmediates();
  assert.deepEqual(sent, [first, second]);

  const third = finish("third").launch.id;
  coordinator.beginDeferredPhase();
  coordinator.scan();
  coordinator.endDeferredPhase(compactEvent(false), context);
  coordinator.beginDeferredPhase();
  await flushImmediates();
  assert.deepEqual(sent, [first, second]);
  coordinator.settled();
  assert.deepEqual(sent, [first, second, third]);
});

nodeTest("a failed cut rechecks saved pending results before ongoing steering", async (t) => {
  const { pi, context, coordinator, binding, sent, appendSent, finish } =
    await createCoordinatorFixture(t);
  t.mock.method(context, "isIdle", () => false);
  t.mock.method(pi, "sendMessage", appendSent);
  const completed = finish("ready during failed compaction");
  const result = path.join(path.dirname(completed.file), "result.json");
  const saved = fs.readFileSync(result);
  fs.rmSync(result);
  coordinator.start(binding);
  coordinator.beginDeferredPhase();
  coordinator.scan();
  coordinator.endDeferredPhase(
    {
      type: "session_compact_failed",
      reason: "threshold",
      aborted: true,
      willRetry: false,
      fromExtension: false,
    },
    context,
  );
  fs.writeFileSync(result, saved);
  coordinator.endCompactionIfComplete("turn_end");
  assert.deepEqual(sent, [completed.launch.id]);
});

nodeTest("tree deferral recovers after abort or cancelled navigation", async (t) => {
  const { pi, context, coordinator, binding, sent, appendSent, finish } =
    await createCoordinatorFixture(t);
  t.mock.method(pi, "getSettings");
  t.mock.method(context, "getContextUsage", () => ({
    contextWindow: 100_000,
    tokens: 0,
    percent: 0,
  }));
  const idle = t.mock.method(context, "isIdle", () => false);
  t.mock.method(pi, "sendMessage", appendSent);
  coordinator.start(binding);
  const controller = new AbortController();
  coordinator.beginDeferredPhase("tree", controller.signal);
  const first = finish("first").launch.id;
  coordinator.scan();
  assert.deepEqual(sent, []);
  controller.abort();
  await t.waitFor(() => assert.deepEqual(sent, [first]));

  const second = finish("second").launch.id;
  coordinator.beginDeferredPhase("tree");
  coordinator.scan();
  assert.deepEqual(sent, [first]);
  idle.mock.mockImplementation(() => true);
  await t.waitFor(() => assert.deepEqual(sent, [first, second]));
});

nodeTest(
  "failed dispatch is retriable without a debit and closing clears the previous attachment ledger",
  async (t) => {
    const { pi, context, reporter, coordinator, binding, sent, appendSent, finish } =
      await createCoordinatorFixture(t);
    const failure = t.mock.method(reporter, "report", () => undefined);
    const settings = t.mock.method(pi, "getSettings");
    const usage = t.mock.method(context, "getContextUsage", () => ({
      contextWindow: 100_000,
      tokens: 95_000,
      percent: 95,
    }));
    let reject = true;
    t.mock.method(pi, "sendMessage", (message: Completion["message"]) => {
      if (reject) {
        reject = false;
        throw new Error("dispatch failed");
      }
      appendSent(message);
    });
    coordinator.start(binding);
    coordinator.scan();
    assert.equal(usage.mock.callCount(), 0, "an empty scan must not project the session journal");
    assert.equal(settings.mock.callCount(), 0, "an empty scan must not read settings");
    finish("a".repeat(24 * KiB));
    coordinator.scan();
    assert.equal(failure.mock.callCount(), 1);
    coordinator.scan();
    assert.deepEqual(sent, ["report-1"]);
    finish("b".repeat(24 * KiB));
    coordinator.scan();
    assert.deepEqual(sent, ["report-1"]);
    coordinator.close();
    coordinator.start(binding);
    coordinator.scan();
    assert.deepEqual(sent, ["report-1", "report-2"]);
  },
);

nodeTest(
  "completion receipts without an entry id still suppress redelivery and quit releases holds",
  async (t) => {
    const { base, owner, agentDir, finish, sessionManager } = createReportFixture(t);
    const { launch } = finish("done");
    hold(owner, launch.id);
    const source = {
      where: "file" as const,
      completions: () => new Map<string, string | undefined>([[launch.id, undefined]]),
    };
    const reconciled = notifications(source, base, owner);
    assert.deepEqual(reconciled.notices, []);
    assert.equal(completionDelivery(owner, launch.id, undefined).kind, "deliverable");
    const journal = path.join(base, "parent.jsonl");
    const receipt = {
      type: "custom_message",
      customType: "agent-completion",
      details: { owner, id: launch.id, completed: true },
    };
    fs.writeFileSync(
      journal,
      `${JSON.stringify(sessionManager.getHeader())}\n${JSON.stringify(receipt)}\n`,
    );
    const file = t.mock.method(sessionManager, "getSessionFile", () => journal);
    const pending = await subagentBackgroundWork({
      base,
      owner,
      sessionManager,
      survivesRestart: false,
      stop: () => assert.fail("Background work must not stop the child."),
    });
    file.mock.restore();
    assert.deepEqual(pending, []);

    // Failed async sendMessage during quit must not leak permanent holds for the owner.
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      configure: agents,
    });
    t.after(() => native.dispose());
    hold(owner, "leaked-on-quit");
    assert.equal(completionDelivery(owner, "leaked-on-quit", undefined).kind, "held");
    await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    assert.equal(completionDelivery(owner, "leaked-on-quit", undefined).kind, "deliverable");
  },
);

nodeTest("a superseded runtime cannot release its replacement's completion holds", async (t) => {
  const { owner, sessionManager, agentDir } = createReportFixture(t);
  const attach = async () => {
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager,
      configure: agents,
    });
    t.after(() => native.dispose());
    return native;
  };
  const old = await attach();
  const replaced = await attach();
  const current = await attach();
  const id = "in-flight";
  hold(owner, id);
  old.faux.setResponses([fauxAssistantMessage("Done")]);
  await old.session.prompt("Finish the turn.");
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await old.session.extensionRunner.emit({ type: "session_shutdown", reason: "new" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await replaced.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "held");
  await current.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  assert.equal(completionDelivery(owner, id, undefined).kind, "deliverable");
});

nodeTest(
  "beforeRequest gate uses no timers, blocks startAgent/endInput, defers unknown budgets, and ignores stale callbacks",
  async (t) => {
    const steering = new SteeringBudget();
    const { pi, context, coordinator, binding, sent, appendSent, finish, sessionManager } =
      await createCoordinatorFixture(t, steering);
    t.mock.method(pi, "sendMessage", appendSent);
    const controller = new AbortController();
    let idle = false;
    t.mock.method(context, "isIdle", () => idle);
    Object.defineProperty(context, "signal", {
      configurable: true,
      get: () => controller.signal,
    });
    const first = finish("first").launch.id;
    sessionManager.appendCompaction("Checkpoint.", "first", 90_000);
    steering.startRun(controller.signal);
    coordinator.start(binding);

    const gates: ((admission: {
      readonly pendingMessages: readonly [];
      readonly remainingTokens: number | undefined;
    }) => void)[] = [];
    const gatedEvent = () => ({
      ...compactEvent(false),
      beforeRequest: (handler: (typeof gates)[number]) => {
        gates.push(handler);
      },
    });

    // Gate 1: superseded by a second compaction before firing.
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    coordinator.startAgent({ type: "agent_start" }, context);
    coordinator.endInput(context, { role: "user", content: "hi", timestamp: 0 });
    await flushImmediates();
    assert.deepEqual(sent, [], "startAgent, endInput, and idle timers do not steal the slot");

    // Gate 2: unknown remainingTokens stays deferred until turn_end/settled.
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    gates[0]?.({ pendingMessages: [], remainingTokens: 10_000 });
    assert.deepEqual(sent, [], "superseded gate callback is ignored");
    gates[1]?.({ pendingMessages: [], remainingTokens: undefined });
    assert.deepEqual(sent, [], "native unknown remainingTokens stays deferred");
    coordinator.startAssistant();
    await flushImmediates();
    assert.deepEqual(sent, [], "startAssistant does not prematurely release unknown-budget cut");

    // Gate 3: real numeric remainingTokens admits synchronously; repeat call is ignored.
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    gates[2]?.({ pendingMessages: [], remainingTokens: 10_000 });
    assert.deepEqual(sent, [first]);

    // Gate 4: a provider request starting without invoking the gate clears stale deferral.
    const second = finish("second").launch.id;
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    coordinator.startAssistant();
    await flushImmediates();
    assert.deepEqual(sent, [first, second]);
    gates[3]?.({ pendingMessages: [], remainingTokens: 10_000 });

    // Gate 5: idle recovery clears stale deferral (e.g. failed pre-prompt run).
    const third = finish("third").launch.id;
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    idle = true;
    coordinator.scan();
    assert.deepEqual(sent, [first, second, third]);
    gates[4]?.({ pendingMessages: [], remainingTokens: 10_000 });

    // Gate 6: close() invalidates any uninvoked callback.
    finish("fourth");
    idle = false;
    coordinator.beginDeferredPhase();
    coordinator.endDeferredPhase(gatedEvent(), context);
    coordinator.close();
    gates[5]?.({ pendingMessages: [], remainingTokens: 10_000 });
    assert.deepEqual(sent, [first, second, third]);
  },
);
