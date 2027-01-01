import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest } from "node:test";
import type { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { array, assertDefined, record, text } from "../support/assertions.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import { connectPeer, connectRawPeer } from "../support/pi-intercom-broker-harness.ts";

nodeTest(
  "a legacy returning main gets the registration receipt before ordered wakes",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const root = "ordered-wakes-root";
    const base = { cwd: ".", model: "fixture", rootSessionId: root };
    const lineage = { ...base, parentSessionId: root };
    const sender = await connectPeer(t, lineage);
    const a = await connectPeer(t, lineage, { requestedId: "ordered-first" });
    const b = await connectPeer(t, lineage, { requestedId: "ordered-second" });
    for (const child of [b, a]) {
      const id = text(child.sessionId);
      assert.equal(await child.park(), true);
      await child.disconnect();
      const receipt = await sender.send(
        { to: id, exact: true },
        { text: "wake after the parent returns" },
      );
      assert.equal(receipt.queued, true);
    }
    // A nonmatching direct ID must not hide the later main with the right root.
    await connectPeer(
      t,
      { ...base, rootSessionId: "different-root" },
      { requestedId: nativePeerId(root) },
    );
    const owner = await connectRawPeer(t, {
      onError: "fail",
      register: { requestedId: "returning-main", session: base, parking: true },
    });
    assert.equal(owner.registered?.["sessionId"], "returning-main");
    assert.deepEqual(await owner.nextFrame(), { type: "wake", sessionId: "ordered-first" });
    assert.deepEqual(await owner.nextFrame(), { type: "wake", sessionId: "ordered-second" });
  },
);

nodeTest(
  "a parked child keeps its identity and admitted input until one genuine wake",
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const connect = (
      native: string,
      root = "main-p",
      beforeConnect?: (client: IntercomClient) => void,
    ) =>
      connectPeer(
        t,
        {
          name: native,
          cwd: `/p/${native}`,
          model: "fixture",
          rootSessionId: root,
          ...(native === root ? {} : { parentSessionId: root }),
        },
        { requestedId: nativePeerId(native), onError: "fail", beforeConnect },
      );

    const observe = (client: IntercomClient) => {
      client.on("session_left", (id: string) =>
        assert.notEqual(id, nativePeerId("child-p"), "parking is no departure"),
      );
    };
    const main = await connect("main-p", "main-p", observe);
    const child = await connect("child-p");
    const sender = await connect("sibling-p", "main-p", observe);
    const childId = text(child.sessionId);
    const childPrefix = childId.slice(0, 8);
    const wakes: string[] = [];
    main.on("wake", (id: string) => {
      wakes.push(id);
    });
    child.updatePresence({ status: "idle" });
    await child.listSessions();
    const routed: string[] = [];
    child.on("message", (_from: SessionInfo, message: Message) => {
      routed.push(message.content.text);
    });
    assert.equal(await child.park(), true);
    // This register fits the wire but its resolved session row will not fit a list frame.
    // Reject it before evicting the still-live fenced connection.
    const raw = await connectRawPeer(t);
    raw.socket.resume();
    const rejected = once(raw.socket, "close");
    const replacement = {
      type: "register",
      requestedId: childId,
      session: { cwd: "", model: "fixture", rootSessionId: "main-p", parentSessionId: "main-p" },
    };
    replacement.session.cwd = "x".repeat(
      MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(replacement)),
    );
    raw.write(replacement);
    await rejected;
    assert.ok((await child.listSessions()).some((row) => row.id === childId));
    const latest = await sender.send({ to: childId, exact: true }, { text: "latest while parked" });
    assert.deepEqual([latest.accepted, latest.delivered, latest.queued], [true, false, true]);
    const flushedLive = once(child, "message");
    await child.park(false);
    await flushedLive;
    assert.equal(await child.park(), true);
    assert.deepEqual(routed, ["latest while parked"]);
    // Parked input passes the same final-envelope admission as resident delivery: this send
    // frame fits exactly, but the delivered envelope adds sender metadata.
    const probe = await sender.send(childId, { text: "x".repeat(MAX_FRAME_SIZE_BYTES) }).then(
      () => "",
      (error: unknown) => (error instanceof Error ? error.message : ""),
    );
    const frame = Number(/\((\d+) bytes/.exec(probe)?.[1]);
    const fits = "x".repeat(2 * MAX_FRAME_SIZE_BYTES - frame);
    const oversized = await sender.send(childId, { text: fits });
    assert.equal(oversized.accepted, false, JSON.stringify({ ...oversized, frame }));
    await child.disconnect();
    const woke = once(main, "wake");
    assert.equal((await sender.send(childPrefix, { text: "work" })).queued, true);
    await woke;
    await main.listSessions(); // Socket barrier: any second wake would precede this reply.
    assert.deepEqual(wakes, [childId], "exit alone never wakes the child before new input");
    main.on("last_request", (request: { requestId: string; parked?: SessionInfo }) => {
      assert.equal(request.parked?.id, childId);
      main.respondLast(request.requestId, {
        session: request.parked,
        entryId: "captured",
        text: "from captured history",
        offset: 0,
        totalLength: 21,
      });
    });
    assert.ok((await sender.listSessions(childId)).some((row) => row.id === childId));
    assert.equal(
      record(await sender.last({ to: childId, exact: true }))["text"],
      "from captured history",
    );
    assert.equal(record(await sender.last(childPrefix))["text"], "from captured history");
    // Only the exited child's own runtime owns its receipts: the broker refuses, never relays.
    assert.deepEqual(await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }), {
      error: "publication_unavailable",
    });
    await main.listSessions();
    assert.deepEqual(wakes, [childId], "a receipt read never wakes the parked child");
    // Without its main, the exited child's reads are refused at once, never sent to its closed
    // transport to time out.
    const mainId = text(main.sessionId);
    const left = once(sender, "session_left");
    await main.disconnect();
    assert.deepEqual(await left, [mainId]);
    assert.deepEqual(await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }), {
      error: "publication_unavailable",
    });
    assert.deepEqual(await sender.last(childId), {
      error: "Parked session history is unavailable.",
    });
    // No live session remains, yet the broker still owes the admitted input.
    await sender.disconnect();
    await delay(6000); // Past the broker's five-second idle shutdown check.
    assert.equal(broker.exitCode, null, "owed parked input keeps the broker alive");
    const owed = Promise.withResolvers<string>();
    const returned = await connect("main-p", "main-p", (client) => {
      client.once("wake", (id: string) => owed.resolve(id));
    });
    assert.equal(await owed.promise, childId, "a returning main is woken for the owed input");
    const received: string[] = [];
    const flushed = Promise.withResolvers<undefined>();
    const restored = await connect("child-p", "main-p", (client) => {
      client.on("message", (_from: SessionInfo, message: Message) => {
        received.push(message.content.text);
        if (received.length === 1) {
          flushed.resolve(undefined);
        }
      });
    });
    assert.equal(restored.sessionId, childId);
    await flushed.promise;
    assert.deepEqual(received, ["work"]);
    const row = (await returned.listSessions()).find((info) => info.id === childId);
    assert.equal(row?.id, childId);
  },
);

nodeTest(
  "parked wake failures reach waiting senders without losing input or trusting other peers",
  { timeout: 30000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const wakes: Array<[string, string]> = [];
    const failures: Array<[string, string, string]> = [];
    const connect = (name: string, beforeConnect?: (client: IntercomClient) => void) =>
      connectPeer(
        t,
        {
          name,
          cwd: `/p/${name}`,
          model: "fixture",
          rootSessionId: "wake-owner",
          ...(name === "wake-owner" ? {} : { parentSessionId: "wake-owner" }),
        },
        { requestedId: nativePeerId(name), onError: "fail", beforeConnect },
      );

    const main = await connect("wake-owner", (client) => {
      client.on("wake_request", (peer: string, request: string) => {
        wakes.push([peer, request]);
      });
    });
    const child = await connect("wake-child");
    const sender = await connect("wake-sender", (client) => {
      client.on("wake_failed", (peer: string, id: string, reason: string) => {
        failures.push([peer, id, reason]);
      });
    });
    const other = await connect("wake-other", (client) => {
      client.on("wake_failed", () => {
        // Opt in to the broker's failure notices.
      });
    });
    const legacy = await connect("wake-legacy");
    const attacker = await connect("wake-attacker", (client) => {
      client.on("wake_request", () => {
        // Negotiate wake responses so the broker can reject a forged outcome.
      });
    });
    const childId = text(child.sessionId);
    assert.equal(await child.park(), true);
    await child.disconnect();

    const firstWake = once(main, "wake_request");
    const first = await sender.send(childId, { text: "first ask" });
    assert.deepEqual([first.accepted, first.delivered, first.queued], [true, false, true]);
    assert.match(text(first.reason), /parked child/);
    const firstRequest = array(await firstWake);
    assert.equal(firstRequest[0], childId);
    const request = text(firstRequest[1]);
    const second = await other.send(childId, { text: "second ask" });
    assert.equal(second.queued, true);
    await main.listSessions();
    assert.equal(wakes.length, 1, "the second input waits behind the in-flight wake");

    attacker.respondWake(request, { status: "failed", reason: "forged failure" });
    await attacker.listSessions();
    await sender.listSessions();
    assert.deepEqual(failures, [], "another peer cannot report the owner's wake outcome");

    const firstFailure = once(sender, "wake_failed");
    const retry = once(main, "wake_request");
    main.respondWake(request, { status: "failed", reason: "saved directory unavailable" });
    assert.deepEqual(await firstFailure, [childId, first.id, "saved directory unavailable"]);
    const retryRequest = array(await retry);
    assert.equal(retryRequest[0], childId);
    const retryId = text(retryRequest[1]);
    const otherFailure = once(other, "wake_failed");
    main.respondWake(retryId, { status: "failed", reason: "saved directory unavailable" });
    assert.deepEqual(await otherFailure, [childId, second.id, "saved directory unavailable"]);
    await main.listSessions();
    assert.equal(wakes.length, 2, "a failed wake does not spin without new input");

    // Adding a listener after registration does not negotiate notices with the broker.
    const unnegotiated: unknown[] = [];
    legacy.on("wake_failed", (...notice: unknown[]) => {
      unnegotiated.push(notice);
    });
    const thirdWake = once(main, "wake_request");
    const third = await legacy.send(childId, { text: "third ask" });
    assert.deepEqual([third.accepted, third.delivered, third.queued], [true, false, true]);
    assert.match(text(third.reason), /last wake failed: saved directory unavailable/);
    assert.match(text(third.reason), /may still arrive/);
    const thirdId = text(array(await thirdWake)[1]);
    main.respondWake(thirdId, { status: "requested" });
    await main.listSessions();
    await legacy.listSessions();
    assert.deepEqual(unnegotiated, [], "a non-negotiating sender receives no unknown notice");

    const fourthWake = once(main, "wake_request");
    const fourth = await sender.send(childId, { text: "fourth message" });
    assert.equal(fourth.queued, true);
    assert.doesNotMatch(text(fourth.reason), /last wake failed/);
    const fourthId = text(array(await fourthWake)[1]);

    const received: string[] = [];
    const flushed = Promise.withResolvers<undefined>();
    const registration = once(main, "wake_registered");
    await connect("wake-child", (client) => {
      client.on("message", (_from: SessionInfo, message: Message) => {
        received.push(message.content.text);
        if (received.length === 4) {
          flushed.resolve(undefined);
        }
      });
    });
    assert.deepEqual(await registration, [fourthId]);
    await flushed.promise;
    assert.deepEqual(received, ["first ask", "second ask", "third ask", "fourth message"]);
    const prior = failures.length;
    main.respondWake(fourthId, { status: "failed", reason: "stale failure" });
    await main.listSessions();
    await sender.listSessions();
    assert.equal(failures.length, prior, "a late result cannot report failure after registration");
  },
);

nodeTest(
  "parked queues reject excess count and bytes without dropping admitted mail",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const wakes: Array<[string, string]> = [];
    const sender = await connectPeer(
      t,
      { cwd: "/sender", model: "fixture", rootSessionId: "root" },
      {
        beforeConnect: (client) => {
          client.on("wake_request", (recipient: string, requestId: string) => {
            wakes.push([recipient, requestId]);
          });
        },
      },
    );
    const registration = {
      cwd: "/child",
      model: "fixture",
      rootSessionId: "root",
      parentSessionId: "root",
    };
    const received: string[] = [];
    const child = await connectPeer(t, registration, {
      requestedId: "retained-child",
      beforeConnect: (client) => {
        client.on("message", (_from: SessionInfo, message: Message) => received.push(message.id));
      },
    });
    const target = text(child.sessionId);
    for (const [body, count] of [
      ["small", 64],
      ["x".repeat(960 * 1024), 8],
    ] as const) {
      assert.equal(await child.park(), true);
      const admitted: string[] = [];
      for (let index = 0; index < count; index++) {
        const result = await sender.send(target, { text: body });
        assert.equal(result.queued, true);
        admitted.push(result.id);
      }
      const waking = once(sender, "wake_request");
      await child.disconnect();
      const [recipient, requestId] = array(await waking);
      assert.equal(recipient, target);
      sender.respondWake(text(requestId), { status: "failed", reason: "Wake launcher failed" });
      await sender.listSessions(); // The negative result precedes the next send on this socket.

      const excess = await sender.send(target, { text: body });
      assert.equal(excess.accepted, false);
      assert.match(text(excess.reason), /queue is full/u);
      const [, retry] = wakes;
      assertDefined(retry);
      assert.equal(retry[0], target);
      assert.notEqual(retry[1], requestId);

      assert.equal((await sender.send(target, { text: body })).accepted, false);
      sender.respondWake(retry[1], { status: "requested" });
      await sender.listSessions();
      assert.equal(wakes.length, 2, "rejecting overflow does not queue another in-flight wake");
      wakes.length = 0;
      await child.connect(registration, target);
      await child.listSessions();
      assert.deepEqual(received.splice(0), admitted);
    }
  },
);
