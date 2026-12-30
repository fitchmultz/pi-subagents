import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { waitFor } from "../support/native-readiness.ts";
import { assertDefined, array, record, text } from "../support/assertions.ts";
import {
  createNativeIntercomReplay,
  gate,
  at,
  registeredTool,
  provenance,
  observedSession,
  inboundId,
} from "../support/native-intercom-replay.ts";

const { fauxAssistantMessage, fauxToolCall, makeSession } = await createNativeIntercomReplay();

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
  const handoff = record(provenance(receiver, "steer")["receipt"]);
  assert.equal(handoff["nativeHandoff"], true);
  assert.equal(handoff["placementEntryId"], null, "native handoff is not a placement receipt");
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
            event["type"] === "sdk.message_end" &&
            typeof event["id"] === "string" &&
            event["id"].startsWith("cleared-"),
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
    const receipt = record(provenance(receiver, text(inboundId(entry)))["receipt"]);
    assert.equal(receipt["placementEntryId"], entry.id);
  }
  assert.deepEqual(receiver.errors, []);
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
          (event) => event["type"] === "extension.message_end" && event["id"] === "startup-queued",
        ).length,
        1,
        "custom input publishes one native receipt",
      );
      assert.equal(receiver.context().isIdle(), true);
      assert.equal(receiver.context().signal, undefined);
      assert.equal(receiver.context().hasPendingMessages(), false);
      assert.deepEqual(
        receiver.events
          .filter(
            (event) => event["type"] === "extension.message_end" && event["role"] === "assistant",
          )
          .map((event) => event["stopReason"]),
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
    assert.equal(receiptDetails["accepted"], true);
    // Broker acceptance is not recipient admission. Keep the first tool active
    // until public recipient status confirms this exact message's native handoff.
    await waitFor(
      async () =>
        (await parent.status()).includes(
          `[${text(receiptDetails["messageId"])}] (delivered to model queue; not yet consumed)`,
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
    assert.equal(receiptDetails["delivered"], true);
    secondGate.resolve();
    await running;
    assert.equal(parent.faux.state.callCount, 3, "no delayed progress-only turn");
    assert.deepEqual(parent.errors, []);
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
