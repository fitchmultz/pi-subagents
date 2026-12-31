import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test as nodeTest } from "node:test";
import { assertDefined, array, numberValue, record, records, text } from "../support/assertions.ts";
import {
  at,
  createNativeIntercomReplay,
  executeIntercom,
  failureOf,
  gate,
  inboundId,
  observedSession,
  registeredTool,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import {
  attachLastResponse,
  connectPeer,
  holdBrokerWrite,
} from "../support/native-intercom-replay-tools.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, makeSession } = fixture;
const { standInDevices } = createReplayDevices(fixture);

for (const timing of ["before lookup", "during confirmation"]) {
  nodeTest(
    `native replies never fall back to a local name if the sender leaves ${timing}`,
    async (t) => {
      const confirmSend = timing === "during confirmation";
      const receiver = await makeSession(
        t,
        `local-replies-${confirmSend ? "confirm" : "lookup"}`,
        confirmSend ? { config: { confirmSend }, hasUI: true, confirm: replaceSender } : {},
      );
      receiver.faux.setResponses([fauxAssistantMessage("Read the message")]);
      await receiver.send("local-request");
      await waitFor(() => receiver.settled() === 1, "original local message");

      const { sender } = receiver;
      const id = text(sender.sessionId);
      const redirected: unknown[] = [];
      sender.on("message", (_from, message: unknown) => redirected.push(message));
      async function replaceSender() {
        await sender.disconnect();
        await sender.connect({ name: id, cwd: root, model: "fixture" }, "replacement");
        await waitFor(
          async () => !(await sender.listSessions()).some((peer) => peer.id === id),
          "original sender left",
        );
        return true;
      }
      if (!confirmSend) {
        await replaceSender();
      }
      const result = await executeIntercom(receiver, {
        action: "send",
        to: id,
        message: "Original sender only",
      });
      assert.equal(sender.sessionId, "replacement");
      await sender.listSessions();
      assert.deepEqual(redirected, []);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "accepted"), false);
      assert.match(
        text(result.content[0]?.text),
        confirmSend ? /Session not found/ : /was not sent: connected session not found\./,
      );
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest(
  "native public tools resolve displayed targets safely through duplicate names and prefix collisions",
  async (t) => {
    const receiver = await makeSession(t, "target-resolution");
    const duplicates = await Promise.all([
      connectPeer(t, root, { name: "duplicate" }),
      connectPeer(t, root, { name: "duplicate" }),
    ]);
    const target = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "duplicate",
    );
    const peer = duplicates.find((client) => client.sessionId === target.id);
    assertDefined(peer);
    const short = target.id.slice(0, 8);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${short}`),
    );
    const firstReceived: Promise<unknown> = once(peer, "message");
    const sending = executeIntercom(receiver, {
      action: "send",
      to: short,
      message: "safe send",
    });
    const [from, input] = array(await firstReceived).map(record);
    assert.ok(from !== undefined && input !== undefined, "expected a delivered send frame");
    assert.equal(at(input, "content", "text"), "safe send");
    assert.equal(Object.hasOwn(input, "delivery"), false);
    assert.notEqual((await sending).isError, true);
    const start = receiver.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "custom" && entry.customType === "intercom_send_start");
    assert.equal(Object.hasOwn(record(at(start, "data")), "device"), false);
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short.slice(0, 7), message: "unsafe" }),
        )
      ).message,
      /too short/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: "duplicate", message: "ambiguous" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    await connectPeer(t, root, { name: short });
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short, message: "collision" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    const safe = target.id.slice(0, 9);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${safe}`),
    );
    const received = once(peer, "message");
    await executeIntercom(receiver, { action: "send", to: safe, message: "Longer safe target" });
    assert.equal(at(array(await received)[1], "content", "text"), "Longer safe target");
    assert.deepEqual(receiver.errors, []);
  },
);

for (const stage of ["resolution", "confirmation"]) {
  nodeTest(`local abort during ${stage} is not sent`, async (t) => {
    const target = `sender-cancel-${stage}`;
    const controller = new AbortController();
    const entered = gate(t);
    const releaseConfirm = gate(t);
    let dialogSignal: AbortSignal | undefined;
    const owner = await makeSession(t, `cancel-${stage}`, {
      config: { confirmSend: stage === "confirmation" },
      hasUI: true,
      confirm: async (_title, _message, options) => {
        dialogSignal = options?.signal;
        entered.resolve();
        await releaseConfirm.promise;
        return true;
      },
    });
    const frames: unknown[] = [];
    owner.sender.on("message", (_from, message: unknown) => frames.push(message));
    const heldWrite =
      stage === "resolution"
        ? holdBrokerWrite(t, (payload) => payload.includes(`"resolveTarget":"${target}"`))
        : undefined;
    const sending = registeredTool(owner.session, "intercom").execute(
      "cancel",
      { action: "send", to: target, message: "must not arrive" },
      controller.signal,
    );
    let result: Awaited<typeof sending>;
    try {
      if (heldWrite !== undefined) {
        await heldWrite.waitForHeld("resolveTarget frame at the broker socket");
      } else {
        await entered.promise;
      }
    } finally {
      controller.abort();
      releaseConfirm.resolve();
      heldWrite?.release();
      result = await sending;
    }
    await owner.sender.listSessions();
    assert.deepEqual(frames, []);
    assert.equal(
      owner.session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            (entry.customType === "intercom_sent" || entry.customType === "intercom_send_start"),
        ),
      false,
    );
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /not sent/i);
    assert.equal(at(result, "details", "deliveryUnknown"), false);
    assert.equal(at(result, "details", "accepted"), false);
    if (stage === "confirmation") {
      assert.equal(dialogSignal, controller.signal);
    }
  });
}

nodeTest("send batches confirm only distinct, resolved recipients", async (t) => {
  const prompts: string[] = [];
  const sender = await makeSession(t, "confirming-sender", {
    config: { confirmSend: true, device: "home" },
    hasUI: true,
    confirm: async (_title, message) => {
      prompts.push(message);
      return true;
    },
  });
  const worker = await makeSession(t, "confirmed-peer");
  assert.equal(
    (
      await executeIntercom(sender, {
        action: "send",
        to: ["missing-local", "confirming-sender"],
        message: "Nobody can receive this",
      })
    ).isError,
    true,
  );
  assert.deepEqual(prompts, []);
  const result = await executeIntercom(sender, {
    action: "send",
    to: ["confirmed-peer", "CONFIRMED-PEER", "confirmed-peer@HOME", "missing-local"],
    message: "Deliver once",
  });
  assert.deepEqual(prompts, ['Send to "confirmed-peer":\n\nDeliver once']);
  const outcomes = records(at(result, "details", "results"));
  assert.deepEqual(
    outcomes.map(({ to, isError }) => [to, isError]),
    [
      ["confirmed-peer", false],
      ["missing-local", true],
    ],
  );
  const id = text(at(outcomes[0], "details", "messageId"));
  await waitFor(() => worker.visible(id).length === 1, "the confirmed delivery");
});

nodeTest("native send and last use literal full IDs from the broker roster", async (t) => {
  const caller = await makeSession(t, "case-id-caller");
  const upper = await connectPeer(t, root, {}, "CasePeer-ID");
  const lower = await connectPeer(t, root, {}, "casepeer-id");
  attachLastResponse(lower, {
    id: "casepeer-id",
    cwd: root,
    entryId: "case-entry",
    text: "lower peer history",
  });
  const delivered: string[] = [];
  upper.on("message", (_from, message: unknown) => {
    delivered.push(text(at(message, "content", "text")));
  });
  const sent = await executeIntercom(caller, {
    action: "send",
    to: "CasePeer-ID",
    message: "upper peer message",
  });
  const read = await executeIntercom(caller, { action: "last", to: "casepeer-id" });
  assert.deepEqual(
    [at(sent, "details", "recipient"), read.content[0]?.text],
    ["CasePeer-ID", "lower peer history"],
  );
  for (const params of [{ action: "send", message: "ambiguous" }, { action: "last" }]) {
    const result = await executeIntercom(caller, { ...params, to: "CASEPEER-ID" });
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /matches multiple sessions/u);
  }
  await upper.listSessions();
  assert.deepEqual(delivered, ["upper peer message"]);
});

nodeTest("native sends can pin a receipt ID after another peer takes it as a name", async (t) => {
  const caller = await makeSession(t, "receipt-sender");
  const parent = caller.session.sessionManager.getSessionId();
  const registration = {
    name: "receipt-name",
    cwd: root,
    model: "fixture",
    parentSessionId: parent,
    rootSessionId: parent,
  };
  const original = await connectPeer(t, root, registration, "Receipt-Peer");
  const send = (to: string | readonly string[], message: string, exact?: true) =>
    executeIntercom(caller, { action: "send", to, message, ...(exact === true ? { exact } : {}) });
  const receipt = await send("receipt-name", "Use the name before copying the receipt.");
  assert.equal(receipt.isError, false);
  const target = text(at(receipt, "details", "recipient"));
  assert.equal(target, "Receipt-Peer");
  assert.ok(text(receipt.content[0]?.text).endsWith(`\nRecipient: ${target}`));

  const replacement = await connectPeer(t, root, { name: target }, "receipt-replacement");
  const redirected: string[] = [];
  replacement.on("message", (_from, message: unknown) =>
    redirected.push(text(at(message, "content", "text"))),
  );
  const direct = await send(target, "Send directly to the original.", true);
  assert.equal(direct.isError, false, direct.content[0]?.text);
  assert.equal(at(direct, "details", "recipient"), target);
  const liveBatch = await send([target, target.toLowerCase()], "Match full IDs by case.", true);
  assert.deepEqual(
    records(at(liveBatch, "details", "results")).map(({ to, isError }) => [to, isError]),
    [
      [target, false],
      [target.toLowerCase(), true],
    ],
  );
  assert.equal(await original.park(), true);
  await original.disconnect();
  const queued = await send(target, "Hold this for the original peer.", true);
  assert.equal(at(queued, "details", "queued"), true);
  assert.equal(at(queued, "details", "recipient"), target);
  const resumed = once(original, "message");
  await original.connect(registration, target);
  assert.equal(at((await resumed)[1], "id"), at(queued, "details", "messageId"));
  await original.disconnect();
  await waitFor(async () => {
    const peers = await caller.sender.listSessions();
    return !peers.some((peer) => peer.id === target) && peers.some((peer) => peer.name === target);
  }, "the original ID remains only as a name");

  const scalar = await send(target, "Do not send this to the replacement.", true);
  assert.equal(scalar.isError, true);
  assert.equal(at(scalar, "details", "accepted"), false);
  assert.equal(at(scalar, "details", "deliveryUnknown"), false);
  const batch = await send(
    [target, "receipt-replacement"],
    "Send to the explicitly named replacement only.",
    true,
  );
  assert.deepEqual(
    records(at(batch, "details", "results")).map(({ to, isError }) => [to, isError]),
    [
      [target, true],
      ["receipt-replacement", false],
    ],
  );
  assert.equal((await send(target, "Allow ordinary name reuse.")).isError, false);
  await waitFor(() => redirected.length >= 2, "the two intended replacement deliveries");
  assert.deepEqual(redirected, [
    "Send to the explicitly named replacement only.",
    "Allow ordinary name reuse.",
  ]);
});

nodeTest("native send resolves this device's qualified targets on the local broker", async (t) => {
  const devices = standInDevices(t);
  const config = { device: "home" };
  const main = await makeSession(t, "local-sender", { config });
  const peer = await makeSession(t, "local-peer", { config });
  peer.faux.setResponses([fauxAssistantMessage("Noted")]);
  main.faux.setResponses([fauxAssistantMessage("Inbound while outbound is pending.")]);
  const held = holdBrokerWrite(t, (payload) => payload.includes('"text":"Deploy finished."'));
  const pending = executeIntercom(main, {
    action: "send",
    to: "local-peer@HOME",
    message: "Deploy finished.",
  });
  const { sessionManager } = main.session;
  try {
    await held.waitForHeld("dispatch at the local broker socket");
    const entries = sessionManager.getEntries();
    assert.equal(
      entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
      ).length,
      1,
      "the request boundary exists before the send reaches the broker",
    );
    await main.send("during-outbound-dispatch");
    await waitFor(
      () => main.visible("during-outbound-dispatch").length === 1,
      "native inbound publication before the outbound acknowledgement",
    );
  } finally {
    held.release();
    await pending;
  }
  const sent = await pending;
  assert.match(text(sent.content[0]?.text), /^Message sent to local-peer@HOME /);
  const sentId = text(at(sent, "details", "messageId"));
  await waitFor(() => peer.visible(sentId).length === 1 && peer.session.isIdle, "the local send");
  await connectPeer(t, root, { name: "local-peer" }, "duplicate-peer");
  const peerId = (await registeredSession(peer.sender, peer.session.sessionManager.getSessionId()))
    .id;
  const journal = fixture.parseSessionEntries(
    readFileSync(text(sessionManager.getSessionFile()), "utf8"),
  );
  const boundary = journal.findIndex(
    (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
  );
  const inbound = journal.findIndex((entry) => inboundId(entry) === "during-outbound-dispatch");
  const accepted = journal.findIndex(
    (entry) => entry.type === "custom" && entry.customType === "intercom_sent",
  );
  assert.ok(boundary >= 0 && boundary < inbound && inbound < accepted);
  const requestId = text(at(journal[boundary], "data", "requestId"));
  assert.deepEqual(at(journal[accepted], "data"), {
    to: "local-peer@HOME",
    message: { text: "Deploy finished." },
    timestamp: numberValue(at(journal[accepted], "data", "timestamp")),
    messageId: sentId,
    requestId,
    recipient: peerId,
  });
  const failure = await failureOf(
    executeIntercom(main, { action: "send", to: "local-peer@HOME", message: "Ambiguous target" }),
  );
  assert.equal(failure.details["reasonCode"], "ambiguous_target");
  assert.match(failure.message, /Target "local-peer@HOME" matches multiple sessions/);
  const targets = [...failure.message.matchAll(/local-peer → ([\w-]+)@HOME/g)].map(([, target]) =>
    text(target),
  );
  assert.equal(targets.length, 2);
  assert.ok(targets.some((target) => peerId.startsWith(target)));
  assert.ok(targets.some((target) => "duplicate-peer".startsWith(target)));
  assert.deepEqual(devices.calls(), []);
});
