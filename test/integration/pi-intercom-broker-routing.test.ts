import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { array, assertDefined, record, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  connectRawPeer,
  runRemoteCli,
  type ConnectPeerOptions,
} from "../support/pi-intercom-broker-harness.ts";

nodeTest("overlapping remote sends keep one sender and deliver independently", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const receiver = async (id: string) => {
    const inbox: { from: SessionInfo; message: Message }[] = [];
    const client = await connectPeer(
      t,
      { cwd: "/receiver", model: "fixture" },
      {
        requestedId: id,
        beforeConnect: (peer) => {
          peer.on("message", (from: SessionInfo, message: Message) =>
            inbox.push({ from, message }),
          );
        },
      },
    );
    return { client, inbox };
  };
  const a = await receiver("peer-alpha");
  const b = await receiver("peer-bravo");

  const broker = prepareBrokerSocketPath();
  const runtime = mkdtempSync(path.join(path.dirname(broker), "proxy-"));
  deferCleanup(t, () => removeTempDir(runtime));
  // Each pipe forwards its own FIN. A sender can unregister while the broker
  // still has session_left frames in flight from another concurrent sender.
  const proxy = net.createServer({ allowHalfOpen: true });
  const proxySockets = new Set<net.Socket>();
  const trackSocket = (stream: net.Socket, partner: net.Socket): net.Socket => {
    proxySockets.add(stream);
    stream.on("error", () => {
      if (!partner.destroyed) {
        partner.destroy();
      }
    });
    stream.on("close", () => {
      proxySockets.delete(stream);
    });
    return stream;
  };
  const connectUpstream = (peer: net.Socket): net.Socket => {
    const target = net.connect(broker);
    trackSocket(peer, target);
    trackSocket(target, peer);
    return peer.pipe(target);
  };
  deferCleanup(t, async () => {
    for (const active of proxySockets) {
      active.destroy();
    }
    await proxy[Symbol.asyncDispose]();
  });
  proxy.listen(path.join(runtime, path.basename(broker)));
  await once(proxy, "listening");
  const send = (to: string, messageId: string, body: string) =>
    runRemoteCli(
      {
        version: 1,
        command: "send",
        origin: "desk",
        device: "laptop",
        from: { id: "pi-coord-11112222", name: "coordinator", cwd: "/source" },
        nativeSender: true,
        to,
        message: { messageId, text: body },
      },
      { runtimeDir: runtime },
    );

  // Withhold only the first registration ACK. Its broker ID is already occupied;
  // the other commands must finish before this one can even look up its target.
  const first = send("peer-alpha", "held", "first for alpha");
  const connection: unknown[] = await Promise.race([
    once(proxy, "connection"),
    first.then((reply) => assert.fail(JSON.stringify(reply))),
  ]);
  const [socket] = connection;
  assert.ok(socket instanceof net.Socket);
  const upstream = connectUpstream(socket);
  await once(upstream, "readable");
  proxy.on("connection", (peer) => {
    connectUpstream(peer).pipe(peer);
  });
  const later = await Promise.allSettled([
    send("peer-alpha", "same", "another for alpha"),
    send("peer-bravo", "other", "only for bravo"),
    send("peer-missing", "missing", "nobody should get this"),
  ]);
  upstream.pipe(socket);
  const delivered = (id: string) => ({ id, accepted: true, delivered: true });
  assert.deepEqual((await first)["receipt"], delivered("held"));
  const receipts = later.map((reply) => {
    if (reply.status === "rejected") {
      assert.fail(text(record(reply.reason)["stdout"]));
    }
    return reply.value["receipt"];
  });
  assert.deepEqual(receipts, [
    delivered("same"),
    delivered("other"),
    { id: "missing", accepted: false, delivered: false, reason: "Session not found" },
  ]);

  await Promise.all([a.client.listSessions(), b.client.listSessions()]);
  const received = (inbox: typeof a.inbox) =>
    inbox.map(({ from, message }) => {
      assert.partialDeepStrictEqual(from, {
        id: "remote-ecdca58625b4647f621505b7818f8db3",
        originPeer: "pi-coord-11112222@desk",
        nativeSender: true,
        name: "coordinator@desk",
        cwd: "/source",
      });
      return [message.id, message.content.text];
    });
  assert.deepEqual(received(a.inbox), [
    ["same", "another for alpha"],
    ["held", "first for alpha"],
  ]);
  assert.deepEqual(received(b.inbox), [["other", "only for bravo"]]);
});

nodeTest(
  "guarded broker sends bind one exact main context while ordinary names remain usable",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const connect = (incarnation?: string, rootSessionId = "original-root") =>
      connectPeer(
        t,
        {
          name: rootSessionId === "original-root" ? "ordinary-name" : rootSessionId,
          cwd: "/fixture",
          model: "fixture",
          rootSessionId,
          ...(incarnation !== undefined
            ? ({ incarnation, guardedDelivery: 1, applicationGuard: "consent-1" } as const)
            : {}),
        },
        { requestedId: nativePeerId(rootSessionId), onError: "fail" },
      );

    const sender = await connect(undefined, "sender-root");
    const owner = await connect("context-1");
    const peerId = text(owner.sessionId);
    const guard = {
      rootSessionId: "original-root",
      peerId,
      incarnation: "context-1",
      applicationGuard: "consent-1",
    };
    const options = {
      text: "original command",
      expectsReply: false,
      delivery: "passive",
      guard,
    } as const;
    const messages: Message[] = [];
    owner.on("message", (_from: SessionInfo, message: Message) => {
      messages.push(message);
    });
    const accepted = await sender.send(peerId, { ...options, messageId: "original-command" });
    assert.equal(accepted.delivered, true);
    await owner.listSessions();
    assert.equal(messages.length, 1);
    const [command] = messages;
    assert.ok(command !== undefined, "expected one command message");
    assert.equal(command.id, "original-command");
    for (const changed of [
      { ...guard, rootSessionId: "wrong-root" },
      { ...guard, incarnation: "stale-context" },
      { ...guard, applicationGuard: "stale-consent" },
      { ...guard, peerId: "wrong-peer" },
    ]) {
      // Each response is the real broker's negative admission, not a client predicate.
      const denied = await sender.send(peerId, {
        ...options,
        guard: changed,
        messageId: JSON.stringify(changed),
      });
      assert.equal(denied.accepted, false);
    }
    assert.equal(
      (await sender.send("ordinary-name", { ...options, messageId: "guarded-name" })).accepted,
      false,
    );
    assert.equal(
      (await sender.send(peerId.slice(0, 8), { ...options, messageId: "guarded-prefix" })).accepted,
      false,
    );
    const duplicate = await connect("duplicate-context");
    assert.notEqual(duplicate.sessionId, peerId);
    assert.equal(
      (await sender.send(peerId, { ...options, messageId: "ambiguous-root" })).reason,
      "Guarded root is ambiguous",
    );
    await duplicate.disconnect();
    await owner.disconnect();
    const replacement = await connect("context-2");
    assert.equal(replacement.sessionId, peerId, "a later context can reuse a requested peer ID");
    const replacementMessages: unknown[] = [];
    replacement.on("message", (...message: unknown[]) => {
      replacementMessages.push(message);
    });
    assert.equal(
      (await sender.send(peerId, { ...options, messageId: "old-handle" })).reason,
      "Guarded target changed",
    );
    assert.equal(
      (await sender.send("ordinary-name", { text: "ordinary local send", messageId: "ordinary" }))
        .delivered,
      true,
      "ordinary convenience names still work",
    );
    await sender.disconnect();
    const ordinary = once(replacement, "message");
    const legacy = await connect(undefined, "legacy-root");
    assert.equal((await legacy.send(peerId, { text: "ordinary local send" })).delivered, true);
    await ordinary;
    await replacement.listSessions();
    assert.equal(replacementMessages.length, 2, "no stale guarded command reached the replacement");
    assert.equal(
      (
        await legacy.send(peerId, {
          ...options,
          guard: { ...guard, incarnation: "context-2" },
          messageId: "fresh-handle",
        })
      ).accepted,
      true,
    );
    assert.equal(
      (
        await replacement.send(text(legacy.sessionId), {
          ...options,
          guard: {
            rootSessionId: "legacy-root",
            peerId: text(legacy.sessionId),
            incarnation: "missing",
            applicationGuard: "consent-1",
          },
          messageId: "legacy-recipient",
        })
      ).reason,
      "Recipient does not support guarded delivery",
    );
  },
);

nodeTest(
  "collaboration lineage restricts discovery and all delivery paths at the broker",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const connect = (
      native: string,
      rootSessionId?: string,
      parentSessionId?: string,
      name = native,
      beforeConnect?: ConnectPeerOptions["beforeConnect"],
    ) =>
      connectPeer(
        t,
        {
          name,
          cwd: `/projects/${native}`,
          model: "fixture",
          ...(rootSessionId === undefined ? {} : { rootSessionId }),
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        },
        { requestedId: nativePeerId(native), onError: "ignore", beforeConnect },
      );

    const main = await connect("main-a", "main-a");
    const left: string[] = [];
    const child = await connect("child-a", "main-a", "main-a", "child-a", (client) => {
      client.on("session_left", (id: string) => {
        left.push(id);
      });
    });
    const sibling = await connect("sibling-a", "main-a", "main-a", "worker");
    const otherMain = await connect("main-b", "main-b");
    const otherChild = await connect("child-b", "main-b", "main-b", "worker");
    const legacy = await connect("legacy");
    const ids = async (client: IntercomClient) =>
      new Set((await client.listSessions()).map((session) => session.id));
    assert.deepEqual(
      await ids(main),
      new Set([
        main.sessionId,
        child.sessionId,
        sibling.sessionId,
        otherMain.sessionId,
        legacy.sessionId,
      ]),
    );
    assert.deepEqual(
      await ids(child),
      new Set([main.sessionId, child.sessionId, sibling.sessionId]),
    );
    assert.deepEqual(
      await ids(legacy),
      new Set([main.sessionId, otherMain.sessionId, legacy.sessionId]),
    );
    const candidates = async (target: string) =>
      (await child.listSessions(target)).map((peer) => peer.id);
    assert.deepEqual(await candidates("WORKER"), [sibling.sessionId]);
    const upperId = text(sibling.sessionId).toUpperCase();
    child.updatePresence({ name: upperId });
    assert.deepEqual(await candidates(upperId), [sibling.sessionId]);
    assert.equal((await child.send(upperId, { text: "ID beats a name" })).delivered, true);
    assert.equal(
      (await child.send({ to: upperId, exact: true }, { text: "exact case" })).reason,
      "Session not found",
    );
    assert.deepEqual(await candidates(text(otherMain.sessionId)), []);
    assert.deepEqual(await candidates(text(sibling.sessionId).slice(0, 16)), [sibling.sessionId]);
    child.updatePresence({ name: "worker" });
    // Recovery hints for either kind of ambiguity need all visible names and IDs.
    assert.deepEqual(await candidates("worker"), [
      main.sessionId,
      child.sessionId,
      sibling.sessionId,
    ]);
    assert.deepEqual(await candidates("pi-"), [main.sessionId, child.sessionId, sibling.sessionId]);
    child.updatePresence({ name: "child-a" });
    assert.deepEqual(await candidates("worker"), [sibling.sessionId]);
    const delivered = once(sibling, "message");
    const receipt = await child.send("worker", { text: "visible sibling only" });
    assert.equal(receipt.delivered, true, "hidden duplicate names must not create ambiguity");
    const payload = await delivered;
    assert.equal(record(payload[0])["id"], child.sessionId);
    const forbidden = await child.send(otherMain.sessionId ?? "", { text: "forbidden" });
    assert.equal(forbidden.accepted, false);
    assert.equal(forbidden.reason, "Session not found");
    assert.equal(
      (await main.send(otherChild.sessionId ?? "", { text: "foreign child" })).reason,
      "Session not found",
    );

    let lastRequests = 0;
    otherChild.on("last_request", () => {
      lastRequests += 1;
    });
    assert.deepEqual(await main.last(otherChild.sessionId ?? ""), { error: "Session not found" });
    await otherChild.listSessions(); // Real recipient socket barrier after the denied broker request.
    assert.equal(lastRequests, 0);

    // A peer cannot switch its collaboration group through a presence frame.
    assertDefined(child.sessionId);
    const raw = await connectRawPeer(t, {
      onError: "fail",
      register: {
        session: {
          cwd: "/raw",
          model: "fixture",
          rootSessionId: "main-a",
          parentSessionId: "main-a",
        },
      },
    });
    const malformed = { type: "send", to: "x", message: { id: "" } };
    malformed.message.id = "x".repeat(
      MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(malformed)),
    );
    raw.write(malformed);
    assert.deepEqual(await raw.nextFrame(), {
      type: "delivery_failed",
      messageId: "unknown",
      reason: "Invalid message format",
    });
    assert.deepEqual(await main.last(text(raw.registered?.["sessionId"])), {
      error: "Recipient does not support last-message reads; reload its extension.",
    });
    raw.write({ type: "presence", rootSessionId: "main-b", parentSessionId: "main-b" });
    raw.write({ type: "list", requestId: "pinned-lineage" });
    const snapshot = await raw.nextFrame();
    const visible = array(snapshot["sessions"]).map((session) => record(session));
    assert.equal(
      visible.some((session) => session["id"] === otherMain.sessionId),
      false,
    );
    assert.equal(
      visible.some((session) => session["id"] === main.sessionId),
      true,
    );
    const rawLeft = once(child, "session_left");
    raw.socket.destroy();
    await rawLeft;

    await assert.rejects(connect("nested", "child-a", "child-a"), /disconnected|protocol|closed/i);
    await connect("orphaned-first", "future-parent", "future-parent");
    await assert.rejects(
      connect("future-parent", "main-a", "main-a"),
      /disconnected|protocol|closed/i,
    );
    await connect("wrong-main", "different-root");
    await assert.rejects(
      connect("wrong-main-child", "wrong-main", "wrong-main"),
      /disconnected|protocol|closed/i,
    );
    await assert.rejects(
      connect("invalid", "main-a", "other-parent"),
      /disconnected|protocol|closed/i,
    );
    const previous = left.length;
    await otherChild.disconnect();
    await child.listSessions();
    assert.deepEqual(
      left.slice(previous),
      [],
      "hidden disconnects must not expose foreign child IDs",
    );
    const parentLeft = once(child, "session_left");
    await main.disconnect();
    await parentLeft;
    assert.deepEqual(await ids(child), new Set([child.sessionId, sibling.sessionId]));
    await sibling.listSessions();
  },
);

nodeTest(
  "literal and native parent references survive parking and release on last departure",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const root = "offline-native-parent";
    const native = nativePeerId(root);
    const witness = new IntercomClient();
    deferCleanup(t, () => witness.disconnect());
    const observerLeft = once(witness, "session_left");
    await witness.connect({ cwd: ".", model: "fixture", rootSessionId: root });
    const connect = (requestedId: string, parentSessionId: string) =>
      connectPeer(
        t,
        { cwd: ".", model: "fixture", rootSessionId: parentSessionId, parentSessionId },
        { requestedId, onError: "ignore" },
      );
    const observer = await connect("root-observer", root);
    const child = await connect("parked-child", root);
    const rejected = (id: string) =>
      assert.rejects(connect(id, "different-parent"), /disconnected|protocol|closed/i);
    await rejected(root);
    await rejected(native);
    assert.equal(await child.park(), true);
    await child.disconnect();
    assert.equal(
      (await observer.listSessions()).some((peer) => peer.id === "parked-child"),
      true,
    );
    await observer.disconnect();
    assert.deepEqual(await observerLeft, ["root-observer"]);
    // Disconnecting either client cannot release the parent reference held by the parked child.
    await rejected(root);
    await rejected(native);
    const resumed = await connect("parked-child", root);
    assert.equal(resumed.sessionId, "parked-child");
    const resumedLeft = once(witness, "session_left");
    await resumed.disconnect();
    assert.deepEqual(await resumedLeft, ["parked-child"]);
    const literalChild = await connect(root, "different-parent");
    const nativeChild = await connect(native, "different-parent");
    assert.equal(literalChild.sessionId, root);
    assert.equal(nativeChild.sessionId, native);
  },
);
