import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { OVERSEER_ENTRY_TYPE, OverseerController } from "../../src/agent/overseer.ts";
import { checkpointGuidance } from "../../src/agent/overseer-guidance.ts";
import { OVERSEER_CORRECTION } from "../../src/agent/overseer-pause.ts";
import { prepareParentEvidence } from "../../src/agent/overseer-parent-evidence.ts";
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
import { usageLaunch } from "../support/agent-launch.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

nodeTest("checkpoint guidance matches admitted IDs and exact new or legacy text once", () => {
  const manager = SessionManager.inMemory();
  const prompt = "Keep the existing choice.\nChange only the title.";
  const labeled = `Parent agent checkpoint correction:\n${prompt}`;
  const append = (commandId: string, content: string) =>
    manager.appendCustomMessageEntry(OVERSEER_CORRECTION, content, true, { commandId });
  manager.appendMessage({ role: "user", content: labeled, timestamp: 1 });
  append("unknown", labeled);
  append("changed", `${labeled} `);
  append("current", labeled);
  append("current", labeled);
  append("legacy", prompt);
  assert.deepEqual(
    checkpointGuidance(manager, usageLaunch("fixture"), {
      baseline: new Set(),
      admittedCorrections: new Map([
        ["changed", { prompt, checkpoint: 1 }],
        ["current", { prompt, checkpoint: 2 }],
        ["legacy", { prompt, checkpoint: 3 }],
      ]),
    }),
    [labeled, `Checkpoint #2 correction: ${prompt}`, `Checkpoint #3 correction: ${prompt}`],
  );
});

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
  assert.match(prepareParentEvidence(sessionManager)().peers[0] ?? "", /attached text/);
  sessionManager.appendCustomMessageEntry("intercom_message", "old header\n\nold", true, {
    from,
    message: { id: "old", timestamp: 2, content: { text: "old" } },
    bodyText: "old",
  });
  assert.deepEqual(
    checkpointGuidance(sessionManager, usageLaunch("fixture"), {
      baseline: new Set(),
      admittedCorrections: new Map(),
    }),
    [text, "old"],
  );
  journal.reset();
  Array.from(journal.restore(native.context, 1));
  assert.equal(journal.size, 0);
  assert.equal(
    journal.owns({ from, message: { id: "new", timestamp: 1, content: { text } } }),
    false,
  );
});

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
  "overseer startup restores its branch settings without materializing images",
  async (t) => {
    const sessionManager = SessionManager.inMemory();
    sessionManager.appendCustomEntry(OVERSEER_ENTRY_TYPE, {
      enabled: true,
      model: "inherit",
      judge: "off",
    });
    let controller: OverseerController | undefined;
    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir: getPiAgentDir(),
      sessionManager,
      configure: (pi) => {
        controller = new OverseerController(pi);
        controller.register();
      },
      bindExtensions: false,
    });
    t.after(native.dispose);
    const branch = t.mock.method(sessionManager, "getBranch");
    await native.session.bindExtensions({ mode: "print" });

    assert.deepEqual(controller?.current, {
      enabled: true,
      model: "inherit",
      judge: "off",
      structuralCheckpoints: false,
    });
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
