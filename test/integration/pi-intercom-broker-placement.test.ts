import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test as nodeTest } from "node:test";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { record, text } from "../support/assertions.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  connectRawPeer,
  trackSettlement,
} from "../support/pi-intercom-broker-harness.ts";

nodeTest(
  "Roam delivery receipts belong to the staging socket and preserve same-ID retry order",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const context = { cwd: "/fixture", model: "fixture" };
    const rawPeer = async (requestedId: string, placementReceipts: boolean) => {
      const peer = await connectRawPeer(t, {
        register: {
          session: context,
          requestedId,
          ...(placementReceipts ? { placementReceipts: 1 } : {}),
        },
      });
      assert.equal(peer.registered?.["sessionId"], requestedId);
      return peer;
    };
    const sender = await connectPeer(t, context, { requestedId: "assignment-owner" });
    const receiver = await rawPeer("roam-worker", true);
    const intruder = await rawPeer("other-worker", false);
    const address = { to: "roam-worker", exact: true } as const;
    const options = { messageId: "original-assignment", text: "original assignment" };
    const abort = new AbortController();
    const firstOffer = receiver.nextFrame();
    const first = sender.send(address, options, abort.signal);
    const firstState = trackSettlement(first);
    const oldToken = text((await firstOffer)["placementToken"]);
    const stage = (placementToken: string) => ({
      type: "message_staged",
      placementToken,
      staged: true,
    });
    const barrier = intruder.nextFrame();
    intruder.write(stage(oldToken));
    intruder.write({ type: "list", requestId: "after-unrelated-receipt" });
    assert.equal((await barrier)["requestId"], "after-unrelated-receipt");
    await sender.listSessions();
    assert.equal(
      firstState.settled(),
      false,
      "no delivery receipt before the selected receiver commits",
    );

    abort.abort(new Error("sender stopped waiting"));
    await assert.rejects(
      first,
      (error) => error instanceof SendError && error.outcome.kind === "unconfirmed",
    );
    await firstState.done;
    const secondOffer = receiver.nextFrame();
    const retry = sender.send(address, options);
    const retryState = trackSettlement(retry);
    const newToken = text((await secondOffer)["placementToken"]);
    assert.notEqual(newToken, oldToken);
    const staleBarrier = receiver.nextFrame();
    receiver.write(stage(oldToken));
    receiver.write({ type: "list", requestId: "after-stale-receipt" });
    assert.equal((await staleBarrier)["requestId"], "after-stale-receipt");
    await sender.listSessions();
    assert.equal(retryState.settled(), false, "the stale receipt must not settle the retry");
    receiver.write(stage(newToken));
    assert.deepEqual(await retry, { id: options.messageId, accepted: true, delivered: true });
    await retryState.done;

    const oldSender = await rawPeer("legacy-sender", false);
    const packet = {
      type: "send",
      toId: address.to,
      message: { id: "legacy-assignment", timestamp: Date.now(), content: { text: "legacy" } },
    };
    const oldOffer = receiver.nextFrame();
    oldSender.write(packet);
    const oldPlacement = text((await oldOffer)["placementToken"]);
    const oldBarrier = receiver.nextFrame();
    receiver.write({ ...stage(oldPlacement), staged: false });
    receiver.write({ type: "list", requestId: "after-unconfirmed-placement" });
    assert.equal((await oldBarrier)["requestId"], "after-unconfirmed-placement");
    const oldList = oldSender.nextFrame();
    oldSender.write({ type: "list", requestId: "legacy-concurrent-read" });
    assert.equal((await oldList)["requestId"], "legacy-concurrent-read");

    // Legacy clients only reissue the same ID after abandoning the previous wait.
    const abandoned = oldSender.nextFrame();
    const oldRetry = receiver.nextFrame();
    oldSender.write(packet);
    assert.equal((await abandoned)["messageId"], packet.message.id);
    const oldRetriedToken = text((await oldRetry)["placementToken"]);
    const oldReceipt = oldSender.nextFrame();
    receiver.write(stage(oldRetriedToken));
    assert.equal((await oldReceipt)["type"], "delivered");

    const large = {
      ...packet,
      message: { ...packet.message, id: "x".repeat(MAX_FRAME_SIZE_BYTES / 2) },
    };
    const largeOffer = receiver.nextFrame();
    oldSender.write(large);
    const largeToken = text((await largeOffer)["placementToken"]);
    const overBudget = oldSender.nextFrame();
    const noForward = receiver.nextFrame();
    oldSender.write(packet);
    assert.equal((await overBudget)["type"], "delivery_failed");
    receiver.write({ type: "list", requestId: "after-refused-offer" });
    assert.equal((await noForward)["requestId"], "after-refused-offer");
    const largeReceipt = oldSender.nextFrame();
    receiver.write(stage(largeToken));
    assert.equal((await largeReceipt)["type"], "delivered");
    const afterRelease = receiver.nextFrame();
    oldSender.write(packet);
    const afterReleaseReceipt = oldSender.nextFrame();
    receiver.write(stage(text((await afterRelease)["placementToken"])));
    assert.equal((await afterReleaseReceipt)["type"], "delivered");

    const interruptedOffer = receiver.nextFrame();
    const interrupted = sender.send(address, { ...options, messageId: "interrupted" });
    await interruptedOffer;
    receiver.socket.destroy();
    await assert.rejects(
      interrupted,
      (error) => error instanceof SendError && error.outcome.kind === "unconfirmed",
    );

    const legacy = await connectPeer(t, context, { requestedId: "legacy-worker" });
    const legacyMessage = once(legacy, "message");
    assert.deepEqual(await sender.send({ to: "legacy-worker", exact: true }, options), {
      id: options.messageId,
      accepted: true,
      delivered: true,
    });
    assert.equal(record((await legacyMessage)[1])["id"], options.messageId);
  },
);
