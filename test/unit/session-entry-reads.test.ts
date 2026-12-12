import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { OVERSEER_ENTRY_TYPE, OverseerController } from "../../src/agent/overseer.ts";
import intercom from "../../src/pi-intercom/index.ts";
import { InboundJournal } from "../../src/pi-intercom/inbound-journal.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { readLastMessage } from "../../src/pi-intercom/last-message.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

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
        bodyText: "ping",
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
        bodyText: "ping",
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
