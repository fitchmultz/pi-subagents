import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import intercom from "../../src/pi-intercom/index.ts";
import { isInboundCheckpoint } from "../../src/pi-intercom/inbound-record.ts";
import { InboundDeliveryOwner } from "../../src/pi-intercom/inbound-delivery.ts";
import { InboundJournal } from "../../src/pi-intercom/inbound-journal.ts";
import { IntercomInbound } from "../../src/pi-intercom/inbound.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { readLastMessage } from "../../src/pi-intercom/last-message.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { sliceUtf16Page } from "../../src/shared/utf16-page.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

nodeTest("UTF-16 pages never split surrogate pairs and report returned offsets", () => {
  const text = "a😀b";
  assert.deepEqual(sliceUtf16Page(text, 1, 1), { text: "😀", offset: 1, endOffset: 3 });
  assert.deepEqual(sliceUtf16Page(text, 2, 1), { text: "😀", offset: 1, endOffset: 3 });
  assert.deepEqual(sliceUtf16Page(text, 0, 2), { text: "a", offset: 0, endOffset: 1 });
  assert.deepEqual(sliceUtf16Page(text, 3, 5), { text: "b", offset: 3, endOffset: 4 });
});

nodeTest("inbound checkpoints accept explicit queue ownership only for native stage", () => {
  const checkpoint = (stage: string, queueOwned?: unknown) => ({
    sessionId: "session",
    messageId: "message",
    stage,
    queueOwned,
  });
  assert.equal(isInboundCheckpoint(checkpoint("native", true)), true);
  assert.equal(isInboundCheckpoint(checkpoint("native", false)), true);
  assert.equal(isInboundCheckpoint(checkpoint("native")), true);
  assert.equal(isInboundCheckpoint(checkpoint("native", "true")), false);
  assert.equal(isInboundCheckpoint(checkpoint("queued", false)), false);
  assert.equal(isInboundCheckpoint(checkpoint("discarded", false)), false);
});

nodeTest(
  "inbound restore filters non-delivery entries and drain cancels replay before reconciliation",
  { timeout: 3500 },
  async (t) => {
    const manager = SessionManager.inMemory();
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager: manager,
    });
    t.after(native.dispose);
    const sessionId = manager.getSessionId();
    const lifecycle = {
      generation: 1,
      currentSessionId: sessionId,
      live: () => native.context,
      deliveryMode: () => "queue" as const,
    };
    const journal = new InboundJournal(native.pi, lifecycle);
    for (let i = 0; i < 8192; i++) {
      manager.appendCustomEntry("unrelated-extension", { i });
    }
    const append = (id: string) => {
      manager.appendCustomEntry("intercom_delivery", {
        sessionId,
        entry: {
          from: { id: "peer", cwd: "/tmp", model: "test" },
          message: { id, timestamp: 1, content: { text: id } },
          stage: "queued",
          receivedAt: 1,
        },
      });
    };
    append("first");
    const steps = Array.from(journal.restore(native.context, 1));
    assert.equal(
      steps.filter((step) => step === undefined).length,
      1,
      "only the checkpoint is delivery work",
    );
    assert.equal(journal.hasQueued, true);
    for (let i = 0; i < 128; i++) {
      append(`pending-${i}`);
    }
    const delivery = new InboundDeliveryOwner(native.pi, lifecycle, journal, {
      syncStatus: () => undefined,
      reporter: new BackgroundReporter(() => null),
    });
    t.after(() => delivery.reset());
    const reached = Promise.withResolvers<undefined>();
    const getEntry = manager.getEntry.bind(manager);
    const processed = t.mock.method(manager, "getEntry", (...args: Parameters<typeof getEntry>) => {
      reached.resolve(undefined);
      return getEntry(...args);
    });
    const reconcile = t.mock.method(journal, "reconcileConsumed");
    const starting = delivery.start(native.context, "startup", 1);
    await reached.promise;
    const beforeDrain = processed.mock.callCount();
    assert.ok(beforeDrain < 129, "shutdown must overlap a real restoration batch");
    await delivery.drain();
    await starting;
    assert.equal(
      processed.mock.callCount(),
      beforeDrain,
      "drain prevents processing the unread tail",
    );
    assert.equal(reconcile.mock.callCount(), 0);
    Array.from(journal.restore(native.context, 1));
    assert.equal(journal.size, 129, "a fresh restore still finds every durable checkpoint");
  },
);

nodeTest(
  "InboundJournal tracks live native ownership and explicit queue-ownership across reload",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
    });
    t.after(native.dispose);
    const sessionId = sessionManager.getSessionId();
    const lifecycle = { generation: 1, currentSessionId: sessionId, live: () => native.context };
    const journal = new InboundJournal(native.pi, lifecycle);
    const from = { id: "peer", cwd: "/tmp", model: "test", rootSessionId: "parent" };
    const entry = (id: string) => ({
      from,
      message: { id, timestamp: 1, content: { text: id } },
      bodyText: id,
      stage: "native" as const,
      receivedAt: 1,
    });
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      entry: entry("trigger"),
    });
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      entry: entry("steer"),
    });
    Array.from(journal.restore(native.context, 1));
    assert.equal(journal.pendingKind("trigger"), "handoff");
    assert.equal(journal.pendingKind("steer"), "handoff");
    journal.markNative("steer");
    assert.equal(journal.pendingKind("steer"), "queue-owned");
    journal.prepareReload(native.context);
    assert.equal(journal.pendingKind("trigger"), "queued");
    assert.equal(journal.pendingKind("steer"), "queue-owned");
    journal.reset();
    Array.from(journal.restore(native.context, 1));
    assert.equal(journal.pendingKind("trigger"), "queued");
    assert.equal(journal.pendingKind("steer"), "handoff");
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("trigger"), "queued");
    assert.equal(journal.pendingKind("steer"), "queue-owned");
    journal.clearNative();
    assert.equal(journal.pendingKind("steer"), "handoff");
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      messageId: "steer",
      stage: "queued",
    });
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("steer"), "queued");
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      messageId: "steer",
      stage: "native",
      queueOwned: true,
    });
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("steer"), "queue-owned");
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      messageId: "steer",
      stage: "native",
      queueOwned: false,
    });
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("steer"), "handoff");
    sessionManager.appendCustomEntry("intercom_delivery", {
      sessionId,
      messageId: "steer",
      stage: "native",
      queueOwned: true,
    });
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("steer"), "queue-owned");
    journal.clearNative();
    journal.prepareReload({ isIdle: () => false });
    t.mock.method(native.context, "hasPendingMessages", () => true);
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind("steer"), "handoff");
  },
);

nodeTest("InboundJournal promotes legacy native records on reload", async (t) => {
  const sessionManager = SessionManager.inMemory();
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    sessionManager,
  });
  t.after(native.dispose);
  const sessionId = sessionManager.getSessionId();
  const lifecycle = { generation: 1, currentSessionId: sessionId, live: () => native.context };
  const journal = new InboundJournal(native.pi, lifecycle);
  const from = { id: "peer", cwd: "/tmp", model: "test", rootSessionId: "parent" };
  const entry = (id: string) => ({
    from,
    message: { id, timestamp: 1, content: { text: id } },
    bodyText: id,
    stage: "native" as const,
    receivedAt: 1,
  });
  const seed = (id: string) => {
    sessionManager.appendCustomEntry("intercom_delivery", { sessionId, entry: entry(id) });
  };
  seed("legacy-entry");
  seed("legacy-checkpoint");
  sessionManager.appendCustomEntry("intercom_delivery", {
    sessionId,
    messageId: "legacy-checkpoint",
    stage: "native",
  });
  for (const id of ["legacy-entry", "legacy-checkpoint"]) {
    journal.reset();
    Array.from(journal.restore(native.context, 1, true));
    assert.equal(journal.pendingKind(id), "queue-owned");
  }
});

nodeTest(
  "failed journal appends and cancelled restores leave committed inbound state intact",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
    });
    t.after(native.dispose);
    const sessionId = sessionManager.getSessionId();
    const journal = new InboundJournal(native.pi, {
      currentSessionId: sessionId,
      live: () => native.context,
    });
    const entry = (id: string) => ({
      from: { id: "peer", cwd: "/tmp", model: "fixture" },
      message: { id, timestamp: 1, content: { text: id } },
    });
    journal.remember(entry("committed"), "queued");
    const append = t.mock.method(native.pi, "appendEntry", () => {
      throw new Error("disk full");
    });
    assert.throws(() => journal.remember(entry("new"), "queued"), /disk full/u);
    assert.throws(() => journal.remember(entry("committed"), "native"), /disk full/u);
    assert.equal(journal.pendingKind("new"), undefined);
    assert.equal(journal.pendingKind("committed"), "queued");
    append.mock.restore();

    for (const id of ["restore-first", "restore-second"]) {
      sessionManager.appendCustomEntry("intercom_delivery", {
        sessionId,
        entry: { ...entry(id), stage: "queued", receivedAt: 1 },
      });
    }
    const abort = new AbortController();
    const restore = journal.restore(native.context, 1, false, abort.signal);
    restore.next(); // Before the first durable entry.
    restore.next(); // After reading the first durable entry.
    restore.next(); // After reading restore-first; restore-second has not been read.
    assert.equal(journal.pendingKind("restore-first"), undefined);
    abort.abort();
    assert.equal(restore.next().done, true);
    assert.deepEqual(
      journal.entries().map(({ message }) => message.id),
      ["committed"],
    );
    Array.from(journal.restore(native.context, 1));
    assert.deepEqual(
      journal.entries().map(({ message }) => message.id),
      ["committed", "restore-first", "restore-second"],
    );
  },
);

nodeTest("failed native delivery retries the handoff on the fallback schedule", async (t) => {
  const sessionManager = SessionManager.inMemory();
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    sessionManager,
  });
  t.after(native.dispose);
  const lifecycle = {
    generation: 1,
    currentSessionId: sessionManager.getSessionId(),
    live: () => native.context,
    deliveryMode: () => "trigger" as const,
  };
  const journal = new InboundJournal(native.pi, lifecycle);
  const delivery = new InboundDeliveryOwner(native.pi, lifecycle, journal, {
    reporter: new BackgroundReporter(() => null),
    syncStatus: () => undefined,
  });
  t.after(() => delivery.reset());
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const send = t.mock.method(native.pi, "sendMessage", () => {
    throw new Error("native input queue unavailable");
  });
  const entry = {
    from: { id: "peer", cwd: "/tmp", model: "fixture" },
    message: { id: "retry", timestamp: 1, content: { text: "retry" } },
  };
  journal.remember(entry, "queued");
  await assert.rejects(async () => delivery.flush(), /native input queue unavailable/u);
  assert.equal(journal.pendingKind("retry"), "handoff");
  t.mock.timers.tick(199);
  assert.equal(send.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await yieldToLoop();
  assert.equal(send.mock.callCount(), 2);
  t.mock.timers.tick(499);
  assert.equal(send.mock.callCount(), 2);
  t.mock.timers.tick(1);
  await yieldToLoop();
  assert.equal(send.mock.callCount(), 3);
});

nodeTest("Intercom replays one durable body per checkpoint and visible message", async (t) => {
  const sessionManager = SessionManager.inMemory();
  const native = await createNativeSessionFixture({
    cwd: process.cwd(),
    agentDir: getPiAgentDir(),
    sessionManager,
  });
  t.after(native.dispose);
  const lifecycle = {
    generation: 1,
    currentSessionId: sessionManager.getSessionId(),
    live: () => native.context,
    accepts: () => true,
    markActivity: () => undefined,
    deliveryMode: () => "steer" as const,
  };
  const journal = new InboundJournal(native.pi, lifecycle);
  const hooks = { syncStatus: () => undefined, reporter: new BackgroundReporter(lifecycle.live) };
  const delivery = new InboundDeliveryOwner(native.pi, lifecycle, journal, hooks);
  const inbound = new IntercomInbound(lifecycle, { delivery, journal, connection: hooks });
  const from = { id: "peer", cwd: "/tmp", model: "test", rootSessionId: "parent" };
  const text = "Continue 🐝\n\n---\n📎 not an attachment";
  await inbound.receive(native.context, from, {
    id: "new",
    timestamp: 1,
    guard: { rootSessionId: "child", peerId: "child", incarnation: "one", applicationGuard: "ok" },
    replyHint: { tool: "publish_reply", commandId: "12345678-0000-4000-8000-000000000000" },
    content: { text, attachments: [{ type: "snippet", name: "note", content: "attached text" }] },
  });
  const [checkpoint, visible] = sessionManager
    .getEntries()
    .filter(
      (entry) =>
        (entry.type === "custom" || entry.type === "custom_message") &&
        entry.customType.startsWith("intercom_"),
    );
  assert.ok(checkpoint?.type === "custom" && visible?.type === "custom_message");
  for (const entry of [checkpoint, visible]) {
    assert.equal(JSON.stringify(entry).split("Continue 🐝").length, 2);
    assert.equal(JSON.stringify(entry).split("attached text").length, 2);
  }
  assert.ok(typeof visible.content === "string");
  assert.match(visible.content, /To publish a correlated reply, use publish_reply/);
  sessionManager.appendCustomMessageEntry("intercom_message", "old header\n\nold", true, {
    from,
    message: { id: "old", timestamp: 2, content: { text: "old" } },
    bodyText: "old",
  });
  journal.reset();
  Array.from(journal.restore(native.context, 1));
  assert.equal(journal.size, 0);
  assert.equal(
    journal.owns({ from, message: { id: "new", timestamp: 1, content: { text } } }),
    false,
  );
});

nodeTest(
  "Intercom releases restoration ownership after a failed or cancelled journal scan",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
    });
    t.after(native.dispose);
    const lifecycle = new IntercomLifecycle(native.pi, loadConfig());
    const generation = lifecycle.start(native.context);
    const journal = new InboundJournal(native.pi, lifecycle);
    const delivery = new InboundDeliveryOwner(native.pi, lifecycle, journal, {
      reporter: new BackgroundReporter(() => lifecycle.live()),
      syncStatus: () => undefined,
    });
    const reads = t.mock.method(sessionManager, "getEntries", () => {
      throw new Error("journal read failed");
    });
    await assert.rejects(
      delivery.start(native.context, "reload", generation),
      /journal read failed/u,
    );
    const previous = delivery.restoring;
    assert.equal(previous, undefined);
    reads.mock.restore();

    const restoring = delivery.start(native.context, "reload", generation);
    assert.ok(delivery.restoring);
    await delivery.drain();
    await restoring;
    assert.equal(delivery.restoring, undefined);
  },
);

nodeTest("native Intercom last skips invisible replies and preserves the latest failure", () => {
  const manager = SessionManager.inMemory();
  const session = { id: "peer", cwd: process.cwd(), model: "faux" };
  const text = "  Earlier answer\n";
  const entryId = manager.appendMessage(fauxAssistantMessage(text));
  const earlier = { session, entryId, text, offset: 0, totalLength: text.length };
  for (const blank of ["", " \t\n", "\u200b", "\u200d\ufeff", "\x1b[32m\x1b[0m"]) {
    manager.appendMessage(fauxAssistantMessage(blank));
    assert.deepEqual(readLastMessage(manager, session, {}), earlier);
  }
  manager.appendMessage(fauxAssistantMessage("", { stopReason: "length" }));
  const failure = manager.appendMessage(
    fauxAssistantMessage("", { stopReason: "error", errorMessage: "provider failed" }),
  );
  assert.deepEqual(readLastMessage(manager, session, {}), {
    ...earlier,
    latestTurnError: { entryId: failure, error: "provider failed" },
  });
  const branch = manager.getBranch();
  assert.deepEqual(readLastMessage({ getBranch: () => branch }, session, {}), {
    ...earlier,
    latestTurnError: { entryId: failure, error: "provider failed" },
  });
  assert.equal(branch.at(-1)?.id, failure);
});

nodeTest(
  "native Intercom last pages pinned invisible assistant text at its original offsets",
  () => {
    const manager = SessionManager.inMemory();
    const session = { id: "peer", cwd: process.cwd(), model: "faux" };
    manager.appendMessage(fauxAssistantMessage("earlier answer"));
    const entryId = manager.appendMessage(fauxAssistantMessage("\u200c\u200c\n"));
    assert.deepEqual(readLastMessage(manager, session, { entryId, offset: 1, limit: 1 }), {
      session,
      entryId,
      text: "\u200c",
      offset: 1,
      totalLength: 3,
      nextOffset: 2,
    });
  },
);

nodeTest("Intercom last reads only the active suffix and defers screenshot data", (t) => {
  const manager = SessionManager.inMemory();
  const session = { id: "peer", cwd: process.cwd(), model: "faux" };
  manager.appendMessage(fauxAssistantMessage("older response"));
  const latest = manager.appendMessage(fauxAssistantMessage("current response"));
  const image = manager.appendMessage({
    role: "toolResult",
    toolCallId: "call-1",
    toolName: "read",
    isError: false,
    timestamp: 3,
    content: [{ type: "image", mimeType: "image/png", data: "QUJD" }],
  });
  const getEntry = t.mock.method(manager, "getEntry");
  const branch = t.mock.method(manager, "getBranch");
  assert.deepEqual(readLastMessage(manager, session, {}), {
    session,
    entryId: latest,
    text: "current response",
    offset: 0,
    totalLength: 16,
  });
  assert.equal(branch.mock.callCount(), 0);
  assert.deepEqual(
    getEntry.mock.calls.map((call) => call.arguments),
    [
      [image, { images: "defer" }],
      [latest, { images: "defer" }],
    ],
  );
});

nodeTest(
  "Intercom startup defers images when reading turn status and restoring inbound history",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
      configure: intercom,
      bindExtensions: false,
    });
    t.after(async () => {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });
    const entries = t.mock.method(sessionManager, "getEntries");
    const branch = t.mock.method(sessionManager, "getBranch");
    await native.session.bindExtensions({ mode: "print" });

    assert.deepEqual(
      entries.mock.calls.map(({ arguments: args }) => args),
      [[{ images: "defer" }]],
    );
    assert.deepEqual(
      branch.mock.calls.map(({ arguments: args }) => args),
      [[undefined, { images: "defer" }]],
    );
  },
);

nodeTest(
  "Intercom suffix reconciliation skips getEntry image hydration across toolResult screenshots",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", timestamp: 1, content: "start" });
    let journal!: InboundJournal;
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
      configure: (pi) => {
        journal = new InboundJournal(
          pi,
          new IntercomLifecycle(
            pi,
            loadConfig(() => undefined),
          ),
        );
      },
      bindExtensions: true,
    });
    t.after(native.dispose);
    const ctx = native.context;
    journal.reconcileConsumed(ctx);
    journal.remember(
      {
        from: { id: "peer-id", name: "peer", cwd: process.cwd(), model: "faux" },
        message: {
          id: "msg-1",
          content: { text: "ping" },
          timestamp: 2,
        },
      },
      "queued",
    );
    sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      isError: false,
      timestamp: 3,
      content: [{ type: "image", mimeType: "image/png", data: "QUJD".repeat(1024) }],
    });
    sessionManager.appendCustomMessageEntry("intercom_message", "ping", false, {
      message: { id: "msg-1" },
    });
    const getEntry = t.mock.method(sessionManager, "getEntry");
    journal.reconcileConsumed(ctx);
    assert.equal(getEntry.mock.callCount(), 0);
    assert.equal(journal.size, 0);
  },
);

nodeTest(
  "Intercom reconciliation avoids scanning branch or entries when the leaf is unchanged",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendMessage({ role: "user", timestamp: 1, content: "start" });
    let journal!: InboundJournal;
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
      configure: (pi) => {
        journal = new InboundJournal(
          pi,
          new IntercomLifecycle(
            pi,
            loadConfig(() => undefined),
          ),
        );
      },
      bindExtensions: true,
    });
    t.after(native.dispose);
    const ctx = native.context;
    journal.reconcileConsumed(ctx);
    journal.remember(
      {
        from: { id: "peer-id", name: "peer", cwd: process.cwd(), model: "faux" },
        message: {
          id: "msg-unchanged-leaf",
          content: { text: "ping" },
          timestamp: 2,
        },
      },
      "queued",
    );
    const getBranch = t.mock.method(sessionManager, "getBranch");
    const getEntries = t.mock.method(sessionManager, "getEntries");
    const getEntry = t.mock.method(sessionManager, "getEntry");
    journal.reconcileConsumed(ctx);
    assert.equal(getBranch.mock.callCount(), 0);
    assert.equal(getEntries.mock.callCount(), 0);
    assert.equal(getEntry.mock.callCount(), 0);
    assert.equal(journal.size, 1);
  },
);

nodeTest("BackgroundReporter does not invoke context() during TUI shutdown reports", () => {
  let contextCalls = 0;
  const reporter = new BackgroundReporter(() => {
    contextCalls += 1;
    return null;
  });
  reporter.shutdown();
  assert.equal(contextCalls, 1);
  reporter.report("owner-shutdown", "shutdown diagnostic");
  assert.equal(contextCalls, 1);
});
