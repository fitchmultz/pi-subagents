import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, chmodSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { Type } from "typebox";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import {
  getBrokerSocketPath,
  prepareBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, array, record, text } from "../support/assertions.ts";
import {
  createNativeIntercomReplay,
  gate,
  property,
  at,
  executeIntercom,
  provenance,
  holdRegistration,
  failureOf,
} from "../support/native-intercom-replay.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fauxToolCall, fixtureClient, makeSession } = fixture;

nodeTest(
  "native guarded admission rejects withdrawn input without cancelling admitted work",
  async (t) => {
    const toolGate = gate(t);
    let toolStarted = false;
    const actualNamespace = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const actualSocket = getBrokerSocketPath();
    const proxyNamespace = path.join(actualNamespace, "p");
    const sockets: net.Socket[] = [];
    const held: Array<{ socket: net.Socket; frame: unknown }> = [];
    const heldReads: Array<{ socket: net.Socket; frame: unknown }> = [];
    let hold = false;
    let holdReads = false;
    let cleanupReceiver: Awaited<ReturnType<typeof makeSession>> | undefined;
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
    t.after(async () => {
      if (cleanupReceiver !== undefined) {
        await cleanupReceiver.dispose();
        await cleanupReceiver.sender.disconnect();
      }
      for (const socket of sockets) {
        socket.destroy();
      }
      if (proxy.listening) {
        await new Promise<void>((resolve) => {
          proxy.close(() => resolve());
        });
      }
      rmSync(proxyNamespace, { recursive: true, force: true });
    });
    let receiver: Awaited<ReturnType<typeof makeSession>>;
    process.env["PI_INTERCOM_RUNTIME_DIR"] = proxyNamespace;
    try {
      const socketPath = prepareBrokerSocketPath();
      await new Promise<void>((resolve) => {
        proxy.listen(socketPath, resolve);
      });
      chmodSync(socketPath, 0o600);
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
      cleanupReceiver = receiver;
      const connected = await executeIntercom(receiver, { action: "list" });
      assert.notEqual(connected.isError, true, JSON.stringify(connected));
      await registeredSession(receiver.sender, receiver.session.sessionManager.getSessionId());
    } finally {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = actualNamespace;
    }
    const query = () => receiver.contextRequest("pi-intercom:context-query", { version: 1 });
    const original = query();
    assert.equal(original["rootSessionId"], receiver.session.sessionManager.getSessionId());
    assert.equal(original["guardedDelivery"], 1);
    const consent = (revision: string | null, target = query()) =>
      receiver.contextRequest("pi-intercom:application-guard", { version: 1, target, revision });
    const snapshot = consent("consent-1");
    assert.equal(snapshot["applicationGuard"], "consent-1");
    await waitFor(
      async () =>
        (await receiver.sender.listSessions()).some(
          (info) => info.id === snapshot["peerId"] && info.applicationGuard === "consent-1",
        ),
      "consent advertised",
    );
    const guard = {
      rootSessionId: text(snapshot["rootSessionId"]),
      peerId: text(snapshot["peerId"]),
      incarnation: text(snapshot["incarnation"]),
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
    assert.equal(consent(null)["applicationGuard"], undefined);
    assert.equal(consent("consent-2")["applicationGuard"], "consent-2");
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
    assert.equal(consent(null)["applicationGuard"], undefined);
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
    const received = record(provenance(receiver, "fresh-guard")["receipt"]);
    assert.equal(received["version"], 1);
    assert.equal(received["rootSessionId"], guard.rootSessionId);
    assert.equal(received["messageId"], "fresh-guard");
    assert.equal(record(received["sender"])["peerId"], receiver.sender.sessionId);
    assert.equal(
      received["textSha256"],
      "d3ab0909aef5d0126534b0b8aa180f8de20568930bdd76d5d46aa77b570d93c8",
    );
    assert.deepEqual(received["guard"], { ...guard, applicationGuard: "consent-2" });
    assert.deepEqual(received["replyHint"], {
      tool: "publish_reply",
      commandId,
      commandFingerprint,
    });
    assert.equal(received["nativeHandoff"], true);
    assert.equal(received["placementEntryId"], receiver.visible("fresh-guard")[0]?.id);
    assert.equal(received["discarded"], false);
    assert.equal(received["text"], undefined);
    assert.equal(received["bodyText"], undefined);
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
    const relayedReceipt = record(record(await relayed)["receipt"]);
    assert.equal(relayedReceipt["messageId"], "fresh-guard");
    assert.equal(
      relayedReceipt["textSha256"],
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
    await waitFor(() => query()["connected"] === true, "reloaded context registration");
    const reloaded = query();
    assert.equal(reloaded["rootSessionId"], original["rootSessionId"]);
    assert.notEqual(reloaded["incarnation"], original["incarnation"]);
    assert.equal(consent("stale-consent", snapshot)["error"], "context_changed");
    assert.equal(
      (
        await receiver.sender.send(text(reloaded["peerId"]), {
          messageId: "stale-after-reload",
          text: "not rerouted",
          guard,
        })
      ).accepted,
      false,
    );
    await receiver.runtime.newSession();
    await waitFor(() => query()["connected"] === true, "new native session registration");
    assert.notEqual(query()["rootSessionId"], reloaded["rootSessionId"]);
    assert.notEqual(query()["incarnation"], reloaded["incarnation"]);
    assert.equal(consent("stale-root", reloaded)["error"], "context_changed");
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
  },
);

nodeTest(
  "native steady receipts do not rescan old history and still survive tree navigation",
  async (t) => {
    const receiver = await makeSession(t, "incremental-receipts");
    const requests: string[][] = [];
    receiver.faux.setResponses(
      Array.from({ length: 14 }, () => (context) => {
        requests.push(
          Array.from(
            JSON.stringify(context.messages).matchAll(
              /message:(new-\d+|after-branch|dedup-barrier)\b/gu,
            ),
            (match) => text(match[1]),
          ),
        );
        return fauxAssistantMessage("Handled");
      }),
    );
    const manager = receiver.session.sessionManager;
    const rootSessionId = manager.getSessionId();
    const lookup = async (messageId: string) => {
      const peer = await registeredSession(fixtureClient, rootSessionId);
      const result = await fixtureClient.receipt(peer.id, { rootSessionId, messageId });
      return record(record(result)["receipt"]);
    };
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
    // Observe only extension reads while preserving one manager identity across events.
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
    const runner = receiver.session.extensionRunner;
    const createContext = runner.createContext.bind(runner);
    const observe = (context: ReturnType<typeof createContext>) => {
      t.mock.getter(context, "sessionManager", () => observedManager);
      return context;
    };
    observe(receiver.context());
    t.mock.method(runner, "createContext", () => observe(createContext()));
    for (let index = 0; index < 12; index++) {
      const id = `new-${index}`;
      // Observe each native receipt before admitting the next message.
      await receiver.send(id);
      // Receipt indexing is checked after each ordered send.
      await waitFor(
        () =>
          receiver.events.some(
            (event) => event["type"] === "sdk.message_end" && event["id"] === id,
          ) && receiver.session.isIdle,
        "native receipt",
      );
      assert.deepEqual(requests.at(-1), receiver.sends, "one placement per ID in provider context");
    }
    assert.equal(receiver.faux.state.callCount, 12);
    t.diagnostic(
      `1,024 historical receipts; 12 deliveries; full history reads: ${fullReads}; old entry lookups: ${oldLookups}; total lookups: ${lookups}.`,
    );
    assert.equal(fullReads, 0, "steady inbound reconciliation must not load the old entry list");
    assert.ok(oldLookups <= 1, "the receipt cursor must stop at the already visited boundary");
    const originalReceipt = await lookup("new-0");
    assert.equal(fullReads, 1, "the probe observes a root-wide receipt query");
    t.mock.restoreAll();
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    const originalPlacementId = receiver.visible("new-0")[0]?.id;
    assertDefined(originalPlacementId);
    assert.equal(originalReceipt["rootSessionId"], rootSessionId);
    assert.equal(originalReceipt["placementEntryId"], originalPlacementId);

    assertDefined(branchPoint);
    await receiver.session.navigateTree(branchPoint, { summarize: false });
    assert.ok(!manager.getBranch().some((entry) => entry.id === originalPlacementId));
    assert.deepEqual(await lookup("new-0"), originalReceipt);
    assert.equal(
      receiver.faux.state.callCount,
      12,
      "original-root receipt reads survive branch navigation",
    );
    await receiver.send("after-branch");
    await waitFor(
      () => receiver.visible("after-branch").length === 1 && receiver.session.isIdle,
      "branched receipt",
    );
    assert.deepEqual(requests.at(-1), ["after-branch"]);
    const branchedReceipt = await lookup("after-branch");
    assert.equal(branchedReceipt["placementEntryId"], receiver.visible("after-branch")[0]?.id);
    await receiver.session.reload();
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(await lookup("new-0"), originalReceipt);
    assert.deepEqual(await lookup("after-branch"), branchedReceipt);
    for (const id of receiver.sends) {
      assert.equal(receiver.visible(id).length, 1, id);
    }
    // Retrying an admitted ID must not duplicate its native receipt, including after reload.
    await receiver.send("after-branch", { text: "message:after-branch duplicate payload" });
    await receiver.send("dedup-barrier");
    await waitFor(
      () => receiver.visible("dedup-barrier").length === 1 && receiver.session.isIdle,
      "later receive processed",
    );
    assert.deepEqual(requests.at(-1), ["after-branch", "dedup-barrier"]);
    assert.equal(receiver.visible("after-branch").length, 1);
    assert.deepEqual(await lookup("after-branch"), branchedReceipt);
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
      const receipt = record(record(result)["receipt"]);
      assert.equal(receipt["rootSessionId"], rootSessionId);
      assert.equal(receipt["messageId"], "only");
      assert.equal(record(receipt["sender"])["peerId"], originalSender);
      assert.equal(receipt["placementEntryId"], receiver.visible("only")[0]?.id);
      assert.equal(receipt["nativeHandoff"], true);
      assert.equal(receipt["queued"], false);
      assert.equal(receipt["discarded"], false);
      assert.equal(receipt["text"], undefined);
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
  const idleOnly = {
    // Older Pi rejects busy prompts by default; newer Pi otherwise steers them.
    rejectWhenBusy: true,
    preflightResult: (disposition: unknown) => {
      preflight.push(disposition);
    },
  };
  const rejected = assert.rejects(
    receiver.session.prompt(losingInput, idleOnly),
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
        .filter(
          (event) => event["type"] === "extension.message_end" && event["role"] === "assistant",
        )
        .map((event) => event["stopReason"]),
      ["stop"],
    );
    assert.match(await receiver.status(), /Pending inbound messages: 0/);
    assert.deepEqual(receiver.errors, []);
    t.diagnostic(
      "Real losing input rejects once; the original custom signal, busy state and idle wait survive; one visible custom receipt, one clean provider call and one true settlement.",
    );
  } finally {
    inputRelease.resolve();
    responseRelease.resolve();
    await Promise.allSettled([rejected, receiver.session.agent.waitForIdle()]);
  }
});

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
    assert.equal(tooLarge.details["accepted"], false);
    assert.equal(tooLarge.details["delivered"], false);
    assert.equal(tooLarge.details["deliveryUnknown"], false);
    assert.doesNotMatch(JSON.stringify(tooLarge.details["nextActions"]), /may still arrive/);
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
    assert.equal(details["deliveryUnknown"], true);
    assert.equal(details["messageId"], question["id"]);
    assert.equal(Object.hasOwn(details, "accepted"), false);
    assert.equal(Object.hasOwn(details, "delivered"), false);
    assert.match(JSON.stringify(details["nextActions"]), /before retrying/);

    release();
    const nextReceived = once(sender.sender, "message");
    const next = await executeIntercom(sender, {
      action: "send",
      to: "sender-lost-send-ack",
      message: "Send after the late acknowledgement",
    });
    const nextMessage = record(array(await nextReceived)[1]);
    assert.equal(at(nextMessage, "content", "text"), "Send after the late acknowledgement");
    assert.equal(record(next.details)["messageId"], nextMessage["id"]);
    assert.notEqual(nextMessage["id"], question["id"]);
    assert.equal(record(next.details)["accepted"], true);
    assert.deepEqual(sender.errors, []);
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
          context["connected"] === true &&
          context["guardedDelivery"] === 1 &&
          typeof context["peerId"] === "string"
        );
      }, "reconnect receiver's guarded context");
      const before = receiver.contextRequest("pi-intercom:context-query", { version: 1 });
      const consent = receiver.contextRequest("pi-intercom:application-guard", {
        version: 1,
        target: before,
        revision: "reconnect-consent",
      });
      assert.equal(consent["applicationGuard"], "reconnect-consent");
      const attempts = () => (existsSync(attemptFile) ? readFileSync(attemptFile).length : 0);
      // Observing failed real launcher processes proves a retry happened; no owner timer injection.
      const disconnected = once(receiver.sender, "disconnected");
      const exited = once(fixture.broker, "exit");
      fixture.broker.kill("SIGTERM");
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
        await fixture.restartBroker("returned broker process");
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
          after["incarnation"],
          before["incarnation"],
          "transport reconnect preserves the native context",
        );
        assert.equal(after["peerId"], before["peerId"]);
        receiver.faux.setResponses([fauxAssistantMessage("Post-reconnect handled")]);
        const receipt = await receiver.sender.send(text(before["peerId"]), {
          messageId: "after-reconnect",
          text: "Real post-reconnect input",
          guard: {
            peerId: text(before["peerId"]),
            rootSessionId: text(before["rootSessionId"]),
            incarnation: text(before["incarnation"]),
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
        if (fixture.broker.exitCode !== null || fixture.broker.signalCode !== null) {
          await fixture.restartBroker("broker restored after failure");
        }
        if (!fixtureClient.isConnected()) {
          await fixtureClient.connect({ name: "fixture-host", cwd: root, model: "fixture" });
        }
      }
    },
  );
}
