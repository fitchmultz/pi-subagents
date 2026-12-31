import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import net from "node:net";
import { test } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";

await test("Roam delivery receipts belong to the staging socket and preserve same-ID retry order", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const context = { cwd: "/fixture", model: "fixture" };
  const rawPeer = async (requestedId: string, placementReceipts: boolean) => {
    const socket = net.connect(prepareBrokerSocketPath());
    deferCleanup(t, () => {
      socket.destroy();
    });
    await once(socket, "connect");
    const events = new EventEmitter();
    socket.on(
      "data",
      createMessageReader(
        (frame) => events.emit("frame", frame),
        (error) => {
          socket.destroy(error);
        },
      ),
    );
    const next = async () =>
      record(
        (
          await once(events, "frame", {
            signal: AbortSignal.timeout(3000),
          })
        )[0],
      );
    const send = (frame: object) => {
      writeMessage(socket, frame);
    };
    const registration = next();
    send({
      type: "register",
      session: context,
      requestedId,
      ...(placementReceipts && { placementReceipts: 1 }),
    });
    assert.equal((await registration)["sessionId"], requestedId);
    return { socket, next, send };
  };
  const sender = new IntercomClient();
  deferCleanup(t, () => sender.disconnect());
  await sender.connect(context, "assignment-owner");
  const receiver = await rawPeer("roam-worker", true);
  const intruder = await rawPeer("other-worker", false);
  const address = { to: "roam-worker", exact: true } as const;
  const options = { messageId: "original-assignment", text: "original assignment" };
  const abort = new AbortController();
  const firstOffer = receiver.next();
  const first = sender.send(address, options, abort.signal);
  let firstSettled = false;
  void first.then(
    () => {
      firstSettled = true;
    },
    () => {
      firstSettled = true;
    },
  );
  const oldToken = text((await firstOffer)["placementToken"]);
  const stage = (placementToken: string) => ({
    type: "message_staged",
    placementToken,
    staged: true,
  });
  const barrier = intruder.next();
  intruder.send(stage(oldToken));
  intruder.send({ type: "list", requestId: "after-unrelated-receipt" });
  assert.equal((await barrier)["requestId"], "after-unrelated-receipt");
  await sender.listSessions();
  assert.equal(firstSettled, false, "no delivery receipt before the selected receiver commits");

  abort.abort(new Error("sender stopped waiting"));
  await assert.rejects(
    first,
    (error) => error instanceof SendError && error.outcome.kind === "unconfirmed",
  );
  const secondOffer = receiver.next();
  const retry = sender.send(address, options);
  let retrySettled = false;
  void retry.then(
    () => {
      retrySettled = true;
    },
    () => {
      retrySettled = true;
    },
  );
  const newToken = text((await secondOffer)["placementToken"]);
  assert.notEqual(newToken, oldToken);
  const staleBarrier = receiver.next();
  receiver.send(stage(oldToken));
  receiver.send({ type: "list", requestId: "after-stale-receipt" });
  assert.equal((await staleBarrier)["requestId"], "after-stale-receipt");
  await sender.listSessions();
  assert.equal(retrySettled, false, "the stale receipt must not settle the retry");
  receiver.send(stage(newToken));
  assert.deepEqual(await retry, { id: options.messageId, accepted: true, delivered: true });

  const oldSender = await rawPeer("legacy-sender", false);
  const packet = {
    type: "send",
    toId: address.to,
    message: { id: "legacy-assignment", timestamp: Date.now(), content: { text: "legacy" } },
  };
  const oldOffer = receiver.next();
  oldSender.send(packet);
  const oldPlacement = text((await oldOffer)["placementToken"]);
  const oldBarrier = receiver.next();
  receiver.send({ ...stage(oldPlacement), staged: false });
  receiver.send({ type: "list", requestId: "after-unconfirmed-placement" });
  assert.equal((await oldBarrier)["requestId"], "after-unconfirmed-placement");
  const oldList = oldSender.next();
  oldSender.send({ type: "list", requestId: "legacy-concurrent-read" });
  assert.equal((await oldList)["requestId"], "legacy-concurrent-read");

  // Legacy clients only reissue the same ID after abandoning the previous wait.
  const abandoned = oldSender.next();
  const oldRetry = receiver.next();
  oldSender.send(packet);
  assert.equal((await abandoned)["messageId"], packet.message.id);
  const oldRetriedToken = text((await oldRetry)["placementToken"]);
  const oldReceipt = oldSender.next();
  receiver.send(stage(oldRetriedToken));
  assert.equal((await oldReceipt)["type"], "delivered");

  const large = {
    ...packet,
    message: { ...packet.message, id: "x".repeat(MAX_FRAME_SIZE_BYTES / 2) },
  };
  const largeOffer = receiver.next();
  oldSender.send(large);
  const largeToken = text((await largeOffer)["placementToken"]);
  const overBudget = oldSender.next();
  const noForward = receiver.next();
  oldSender.send(packet);
  assert.equal((await overBudget)["type"], "delivery_failed");
  receiver.send({ type: "list", requestId: "after-refused-offer" });
  assert.equal((await noForward)["requestId"], "after-refused-offer");
  const largeReceipt = oldSender.next();
  receiver.send(stage(largeToken));
  assert.equal((await largeReceipt)["type"], "delivered");
  const afterRelease = receiver.next();
  oldSender.send(packet);
  const afterReleaseReceipt = oldSender.next();
  receiver.send(stage(text((await afterRelease)["placementToken"])));
  assert.equal((await afterReleaseReceipt)["type"], "delivered");

  const interruptedOffer = receiver.next();
  const interrupted = sender.send(address, { ...options, messageId: "interrupted" });
  await interruptedOffer;
  receiver.socket.destroy();
  await assert.rejects(
    interrupted,
    (error) => error instanceof SendError && error.outcome.kind === "unconfirmed",
  );

  const legacy = new IntercomClient();
  deferCleanup(t, () => legacy.disconnect());
  await legacy.connect(context, "legacy-worker");
  const legacyMessage = once(legacy, "message");
  assert.deepEqual(await sender.send({ to: "legacy-worker", exact: true }, options), {
    id: options.messageId,
    accepted: true,
    delivered: true,
  });
  assert.equal(record((await legacyMessage)[1])["id"], options.messageId);
});
