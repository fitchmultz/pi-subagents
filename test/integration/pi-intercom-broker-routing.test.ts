import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { array, assertDefined, json, record, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import type { LastMessageQuery, Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { runNode, isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";

nodeTest("overlapping remote sends keep one sender and deliver independently", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const receiver = async (id: string) => {
    const client = new IntercomClient();
    deferCleanup(t, () => client.disconnect());
    const inbox: { from: SessionInfo; message: Message }[] = [];
    client.on("message", (from: SessionInfo, message: Message) => inbox.push({ from, message }));
    await client.connect({ cwd: "/receiver", model: "fixture" }, id);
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
  const send = (to: string, messageId: string, body: string) => {
    const task = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
      env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtime },
    });
    task.child.stdin?.end(
      JSON.stringify({
        version: 1,
        command: "send",
        origin: "desk",
        device: "laptop",
        from: { id: "pi-coord-11112222", name: "coordinator", cwd: "/source" },
        nativeSender: true,
        to,
        message: { messageId, text: body },
      }),
    );
    return task;
  };

  // Withhold only the first registration ACK. Its broker ID is already occupied;
  // the other commands must finish before this one can even look up its target.
  const first = send("peer-alpha", "held", "first for alpha");
  const connection: unknown[] = await Promise.race([
    once(proxy, "connection"),
    first.then(({ stdout }) => assert.fail(stdout)),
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
  assert.deepEqual(json((await first).stdout)["receipt"], delivered("held"));
  const receipts = later.map((reply) => {
    if (reply.status === "rejected") {
      assert.fail(text(record(reply.reason)["stdout"]));
    }
    return json(reply.value.stdout)["receipt"];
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
  "an older broker keeps its socket across unsupported reads and a full hook window",
  async (t) => {
    isolatedAgent(t);
    let connection: net.Socket | undefined;
    const requests: unknown[] = [];
    const server = net.createServer((peer) => {
      connection = peer;
      peer.on("error", () => undefined);
      peer.on(
        "data",
        createMessageReader(
          (input) => {
            const frame = record(input);
            requests.push(frame["type"]);
            if (frame["type"] === "register") {
              writeMessage(peer, { type: "registered", sessionId: "reader", lastMessages: true });
            } else if (frame["type"] === "last_request") {
              // The legacy parser requires `to`; sending `toId` closes this connection.
              if (typeof frame["to"] !== "string") {
                throw new Error("Invalid last message request");
              }
              if (frame["to"] === "hold-timeout") {
                return;
              }
              writeMessage(peer, {
                type: "last_response",
                requestId: frame["requestId"],
                result: { error: "Session not found" },
              });
            } else if (frame["type"] === "last_cancel") {
              throw new Error("Unknown client message type: last_cancel");
            }
          },
          (error) => peer.destroy(error),
        ),
      );
    });
    let available = 1;
    const client = new IntercomClient({ listTimeoutMs: 80 }, () => available);
    client.on("error", () => undefined);
    deferCleanup(t, async () => {
      await client.disconnect();
      connection?.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    server.listen(prepareBrokerSocketPath());
    await once(server, "listening");
    await client.connect({ cwd: "/client", model: "fixture" });
    await assert.rejects(
      client.last({ to: "peer", exact: true }),
      /does not support exact-ID last/,
    );
    assert.deepEqual(await client.last("peer"), { error: "Session not found" });
    assert.ok(connection);
    const received = once(client, "message");
    available = 0;
    writeMessage(connection, {
      type: "message",
      from: { id: "peer", cwd: "/peer", model: "fixture" },
      message: { id: "held", timestamp: 1, content: { text: "pending" } },
    });
    await received;
    await assert.rejects(client.send("peer", { text: "do not write", messageId: "blocked" }), {
      message: /Local hook queue is full/,
      outcome: { kind: "not-sent", messageId: "blocked" },
    });
    await assert.rejects(client.listSessions(), /Local hook queue is full/);
    await assert.rejects(client.last("peer"), /Local hook queue is full/);
    available = 1;
    client.releaseMessageSlots(1);
    assert.deepEqual(await client.last("peer"), { error: "Session not found" });
    await assert.rejects(client.last("hold-timeout"), { message: "Last-message read timed out" });
    assert.deepEqual(await client.last("peer"), { error: "Session not found" });
    assert.deepEqual(requests, [
      "register",
      "last_request",
      "last_request",
      "last_request",
      "last_request",
    ]);
    assert.equal(client.isConnected(), true);
  },
);

for (const outcome of ["complete", "broker-error", "identity", "disconnect", "timeout"] as const) {
  nodeTest(`session list responses stay private through ${outcome}`, async (t) => {
    isolatedAgent(t);
    let socket: net.Socket | undefined;
    let requestId: unknown;
    const identity = {
      ...record(json('{"__proto__":{"pendingAsks":99},"snapshotExtension":{"retained":true}}')),
      id: "stream-peer",
      cwd: "/synthetic",
      model: "synthetic",
    };
    const server = net.createServer((peer) => {
      socket = peer;
      peer.on("error", () => {
        // The malformed-response cases intentionally close this peer.
      });
      peer.on(
        "data",
        createMessageReader(
          (value) => {
            const input = record(value);
            if (input["type"] === "register") {
              writeMessage(peer, {
                type: "registered",
                sessionId: "client-session",
              });
            } else if (input["type"] === "list") {
              requestId = input["requestId"];
              writeMessage(peer, {
                type: "message",
                from: identity,
                message: {
                  id: "barrier",
                  timestamp: 1,
                  content: { text: "processed prior frames" },
                },
              });
            } else if (input["type"] === "unregister") {
              peer.end();
            }
          },
          (error) => {
            peer.destroy(error);
          },
        ),
      );
    });
    const serverPath = prepareBrokerSocketPath();
    await new Promise<void>((resolve) => {
      server.listen(serverPath, resolve);
    });
    const client = new IntercomClient(outcome === "timeout" ? { listTimeoutMs: 500 } : {});
    const errors: Error[] = [];
    client.on("error", (error: Error) => {
      errors.push(error);
    });
    deferCleanup(t, async () => {
      await client.disconnect();
      socket?.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    await client.connect({ cwd: "/client", model: "synthetic" });
    if (outcome === "complete") {
      await assert.rejects(client.last("old-peer"), /does not support last-message reads/);
      await assert.rejects(
        client.send("old-peer", {
          messageId: "guarded-on-old-broker",
          text: "must not be sent without negotiation",
          guard: {
            peerId: "old-peer",
            rootSessionId: "old-root",
            incarnation: "old-context",
            applicationGuard: "consent-1",
          },
        }),
        /does not support guarded delivery/,
      );
    }
    const barrier = once(client, "message");
    let settled = false;
    const result = client.listSessions();
    const settlement = result.then(
      () => {
        settled = true;
        return;
      },
      () => {
        settled = true;
        return;
      },
    );
    await barrier;
    assert.equal(settled, false, "actual following-message delivery proves list awaits its reply");
    assertDefined(socket);
    if (outcome === "timeout") {
      await assert.rejects(result, { code: "list_timeout" });
      await settlement;
      const expiredId = requestId;
      const nextBarrier = once(client, "message");
      let nextSettled = false;
      const next = client.listSessions().then((rows) => {
        nextSettled = true;
        return rows;
      });
      await nextBarrier;
      assert.notEqual(requestId, expiredId);
      const lateBarrier = once(client, "message");
      writeMessage(socket, {
        type: "sessions",
        requestId: expiredId,
        sessions: [{ ...identity, name: "expired snapshot" }],
      });
      writeMessage(socket, {
        type: "message",
        from: identity,
        message: { id: "after-expiry", timestamp: 2, content: { text: "late frame processed" } },
      });
      await lateBarrier;
      assert.equal(nextSettled, false, "an expired response cannot complete a later request");
      writeMessage(socket, {
        type: "sessions",
        requestId,
        sessions: [{ ...identity, status: "busy" }],
      });
      assert.deepEqual(await next, [{ ...identity, status: "busy" }]);
      assert.deepEqual(errors, []);
      return;
    }
    if (outcome === "disconnect") {
      socket.destroy();
    } else if (outcome === "broker-error") {
      writeMessage(socket, {
        type: "sessions",
        requestId,
        sessions: [],
        error: "snapshot rejected",
      });
    } else {
      const rows: unknown[] = [{ ...identity, status: "busy" }];
      if (outcome === "identity") {
        rows.push({ id: identity.id, cwd: "" });
      }
      writeMessage(socket, { type: "sessions", requestId, sessions: rows });
    }
    if (outcome === "complete") {
      const sessions = await result;
      const [session] = sessions;
      assert.ok(session !== undefined, "expected one session row");
      assert.equal(Object.getPrototypeOf(session), Object.prototype);
      assert.equal(Object.hasOwn(session, "__proto__"), true);
      assert.deepEqual(Object.getOwnPropertyDescriptor(session, "__proto__")?.value, {
        pendingAsks: 99,
      });
      assert.equal("pendingAsks" in session, false);
      assert.deepEqual(sessions, [{ ...identity, status: "busy" }]);
      assert.deepEqual(errors, []);
    } else {
      await assert.rejects(
        result,
        outcome === "broker-error" ? /snapshot rejected/ : /disconnected|protocol error/i,
      );
      assert.equal(errors.length, outcome === "broker-error" || outcome === "disconnect" ? 0 : 1);
    }
    await settlement;
    assert.equal(settled, true);
  });
}

nodeTest(
  "last-message relay uses live listTimeoutMs and shared timeout wording",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([requester.disconnect(), owner.disconnect()]);
    });
    requester.on("error", () => undefined);
    owner.on("error", () => undefined);
    await requester.connect({ name: "timeout-reader", cwd: "/reader", model: "fixture" });
    await owner.connect({ name: "timeout-owner", cwd: "/owner", model: "fixture" });
    assertDefined(owner.sessionId);
    owner.on("last_request", () => undefined);
    const configDir = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
    mkdirSync(configDir, { recursive: true });
    const configPath = path.join(configDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ listTimeoutMs: 500 }));
    const started = Date.now();
    assert.deepEqual(await requester.last(owner.sessionId), {
      error: "Last-message read timed out",
    });
    assert.ok(Date.now() - started < 3000, "broker relay honored the live list timeout");
    writeFileSync(configPath, JSON.stringify({ listTimeoutMs: 5000 }));
    const brief = new IntercomClient({ listTimeoutMs: 100 });
    brief.on("error", () => undefined);
    deferCleanup(t, () => brief.disconnect());
    await brief.connect({ name: "brief-reader", cwd: "/brief", model: "fixture" });
    await assert.rejects(brief.last(owner.sessionId), {
      message: "Last-message read timed out",
    });
  },
);

nodeTest(
  "local last and receipt read timeouts cancel at the broker and release global slots",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const configDir = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(path.join(configDir, "config.json"), JSON.stringify({ listTimeoutMs: 5000 }));

    const reader = new IntercomClient({ listTimeoutMs: 5000 });
    const filler = new IntercomClient({ listTimeoutMs: 5000 });
    const unrelated = new IntercomClient({ listTimeoutMs: 5000 });
    reader.on("error", () => undefined);
    filler.on("error", () => undefined);
    unrelated.on("error", () => undefined);
    deferCleanup(t, async () => {
      await Promise.all([reader.disconnect(), filler.disconnect(), unrelated.disconnect()]);
    });

    interface ObservedRead {
      readonly requestId: string;
      readonly query:
        | LastMessageQuery
        | { readonly rootSessionId: string; readonly messageId: string };
    }
    const arrived = new Map<string, ObservedRead>();
    const waiters = new Map<string, PromiseWithResolvers<ObservedRead>>();
    const readKey = (query: ObservedRead["query"]): string =>
      "messageId" in query ? query.messageId : text(query.entryId);
    reader.on("last_request", (request: ObservedRead) => {
      const key = readKey(request.query);
      arrived.set(key, request);
      waiters.get(key)?.resolve(request);
    });
    const atReader = (key: string): Promise<ObservedRead> => {
      const existing = arrived.get(key);
      if (existing !== undefined) {
        return Promise.resolve(existing);
      }
      let waiter = waiters.get(key);
      if (waiter === undefined) {
        waiter = Promise.withResolvers<ObservedRead>();
        waiters.set(key, waiter);
      }
      return waiter.promise;
    };

    const readerIdentity = {
      name: "slot-reader",
      cwd: "/reader",
      model: "fixture",
      rootSessionId: "root-slot-reader",
    };
    await reader.connect(readerIdentity, "slot-reader");
    assertDefined(reader.sessionId);
    const readerSession = { ...readerIdentity, id: reader.sessionId };
    const replyLast = (request: ObservedRead): void => {
      const entryId = "entryId" in request.query ? text(request.query.entryId) : "unexpected";
      reader.respondLast(request.requestId, {
        session: readerSession,
        entryId,
        offset: 0,
        text: "ok",
        totalLength: 2,
      });
    };

    await filler.connect({ name: "slot-filler", cwd: "/filler", model: "fixture" });
    await unrelated.connect({ name: "slot-unrelated", cwd: "/other", model: "fixture" });
    const short = await connectIntercom({
      spawn: false,
      session: { name: "short-sdk", cwd: "/sdk", model: "non-model" },
      listTimeoutMs: 120,
    });
    deferCleanup(t, () => short.disconnect());

    const timedOutLast = short.last(
      { to: reader.sessionId, exact: true },
      { entryId: "stale-last" },
    );
    const staleLast = await atReader("stale-last");
    await assert.rejects(timedOutLast, { message: "Last-message read timed out" });

    const timedOutReceipt = short.receipt(reader.sessionId, {
      rootSessionId: readerIdentity.rootSessionId,
      messageId: "stale-receipt",
    });
    const staleReceipt = await atReader("stale-receipt");
    await assert.rejects(timedOutReceipt, { message: "Last-message read timed out" });

    // Barrier on the requester socket confirms the broker processed both cancellations.
    await short.listSessions();

    // Fill 127 active slots; slot 128 must still be available to an unrelated peer.
    const heldKeys = Array.from({ length: 127 }, (_, index) => `held-${index}`);
    const heldReads = heldKeys.map((entryId) =>
      filler.last({ to: reader.sessionId ?? "", exact: true }, { entryId }),
    );
    const heldRequests = await Promise.all(heldKeys.map((key) => atReader(key)));

    const probe = unrelated.last({ to: reader.sessionId, exact: true }, { entryId: "slot-128" });
    const probeRequest = await atReader("slot-128");

    // All 128 slots are now genuinely occupied by live reads; a 129th must be refused.
    assert.deepEqual(
      await unrelated.last({ to: reader.sessionId, exact: true }, { entryId: "slot-129" }),
      { error: "Too many pending last-message reads; retry after they settle." },
    );
    assert.equal(arrived.has("slot-129"), false);

    // Late replies to cancelled timed-out reads are ignored without affecting live reads.
    replyLast(staleLast);
    reader.respondLast(staleReceipt.requestId, { error: "receipt_not_found" });
    replyLast(probeRequest);
    for (const request of heldRequests) {
      replyLast(request);
    }

    assert.equal(record(await probe)["entryId"], "slot-128");
    const settled = await Promise.all(heldReads);
    assert.deepEqual(
      settled.map((result) => record(result)["entryId"]),
      heldKeys,
    );
  },
);

nodeTest(
  "last-message relay accepts UTF-16 surrogate-snapped page offsets",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([requester.disconnect(), owner.disconnect()]);
    });
    requester.on("error", () => undefined);
    owner.on("error", () => undefined);
    await requester.connect({ name: "snap-reader", cwd: "/reader", model: "fixture" });
    const identity = { name: "snap-owner", cwd: "/owner", model: "fixture" };
    await owner.connect(identity);
    assertDefined(owner.sessionId);
    const session = { ...identity, id: owner.sessionId };
    const responses = new Map<string, unknown>([
      ["0:2", { session, entryId: "emoji", offset: 0, text: "A", totalLength: 4, nextOffset: 1 }],
      ["1:1", { session, entryId: "emoji", offset: 1, text: "😀", totalLength: 4, nextOffset: 3 }],
      ["2:2", { session, entryId: "emoji", offset: 1, text: "😀", totalLength: 4, nextOffset: 3 }],
    ]);
    owner.on("last_request", (request: { requestId: string; query: LastMessageQuery }) => {
      const key = `${String(request.query.offset ?? 0)}:${String(request.query.limit ?? 16384)}`;
      owner.respondLast(request.requestId, responses.get(key) ?? { error: "unexpected query" });
    });
    for (const [offset, limit, expected] of [
      [0, 2, responses.get("0:2")],
      [1, 1, responses.get("1:1")],
      [2, 2, responses.get("2:2")],
    ] as const) {
      assert.deepEqual(await requester.last(owner.sessionId, { offset, limit }), expected);
    }
  },
);

nodeTest(
  "last-message frames correlate concurrent pages without using direct-message delivery",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = new IntercomClient();
    const owner = new IntercomClient();
    const other = new IntercomClient();
    for (const client of [requester, owner, other]) {
      client.on("error", (error: Error) => assert.fail(error.message));
      client.on("message", () => assert.fail("A last read must not use the model delivery path"));
    }
    try {
      await requester.connect({ name: "reader", cwd: "/reader", model: "fixture" });
      const identity = { name: "owner", cwd: "/owner", model: "fixture", status: "thinking" };
      await owner.connect(identity);
      await other.connect({ name: "other", cwd: "/other", model: "fixture" });
      assertDefined(owner.sessionId);
      const session = { ...identity, id: owner.sessionId };
      const requests: Array<{ requestId: string; from: SessionInfo; query: LastMessageQuery }> = [];
      const forwarded = new EventEmitter();
      const bothForwarded = once(forwarded, "ready");
      owner.on("last_request", (request: (typeof requests)[number]) => {
        requests.push(request);
        if (requests.length === 2) {
          forwarded.emit("ready");
        }
      });
      const pending = [
        requester.last(owner.sessionId, { limit: 4 }),
        requester.last(owner.sessionId, { entryId: "entry-a", offset: 4, limit: 4 }),
      ];
      await bothForwarded;
      const [firstForward, secondForward] = requests;
      assert.ok(
        firstForward !== undefined && secondForward !== undefined,
        "expected two forwarded reads",
      );
      // An observed response on the forger's socket proves the broker processed its earlier forgery.
      other.respondLast(secondForward.requestId, { error: "forged response" });
      await other.listSessions();
      owner.respondLast(secondForward.requestId, {
        session,
        entryId: "entry-a",
        text: "tail",
        offset: 4,
        totalLength: 8,
      });
      owner.respondLast(firstForward.requestId, {
        session,
        entryId: "entry-a",
        text: "head",
        offset: 0,
        totalLength: 8,
        nextOffset: 4,
      });
      const [head, tail] = await Promise.all(pending);
      assert.deepEqual(head, {
        session,
        entryId: "entry-a",
        text: "head",
        offset: 0,
        totalLength: 8,
        nextOffset: 4,
      });
      assert.deepEqual(tail, {
        session,
        entryId: "entry-a",
        text: "tail",
        offset: 4,
        totalLength: 8,
      });
      assert.equal(requests.length, 2);
      assert.equal(firstForward.from.id, requester.sessionId);
      assert.notEqual(firstForward.requestId, secondForward.requestId);
      assert.deepEqual(await requester.last("missing"), { error: "Session not found" });
      assert.deepEqual(await requester.last(other.sessionId ?? ""), {
        error: "Recipient has no last-message reader.",
      });
      await assert.rejects(
        requester.last(owner.sessionId, { limit: 16385 }),
        /Invalid last-message query/,
      );

      owner.removeAllListeners("last_request");
      const escapedPage = "\0".repeat(16384);
      owner.on("last_request", (request: (typeof requests)[number]) => {
        owner.respondLast(request.requestId, {
          session,
          entryId: "escaped",
          text: escapedPage,
          offset: 0,
          totalLength: 16384,
        });
      });
      assert.deepEqual(await requester.last(owner.sessionId), {
        session,
        entryId: "escaped",
        text: escapedPage,
        offset: 0,
        totalLength: 16384,
      });

      owner.removeAllListeners("last_request");
      owner.on("last_request", (request: (typeof requests)[number]) => {
        owner.respondLast(request.requestId, {
          session,
          entryId: "wrong-entry",
          text: "tail",
          offset: 4,
          totalLength: 8,
        });
      });
      assert.deepEqual(await requester.last(owner.sessionId, { entryId: "entry-a", offset: 4 }), {
        error: "Recipient returned an invalid last-message page",
      });
      owner.removeAllListeners("last_request");
      const dispatched = once(owner, "last_request");
      const disconnected = requester.last(owner.sessionId);
      await dispatched;
      await owner.disconnect();
      assert.deepEqual(await disconnected, { error: "Peer disconnected during last-message read" });
    } finally {
      await Promise.all([requester.disconnect(), owner.disconnect(), other.disconnect()]);
    }
  },
);

nodeTest(
  "guarded broker sends bind one exact main context while ordinary names remain usable",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (incarnation?: string, rootSessionId = "original-root") => {
      const client = new IntercomClient();
      clients.push(client);
      client.on("error", (error: Error) => assert.fail(error.message));
      await client.connect(
        {
          name: rootSessionId === "original-root" ? "ordinary-name" : rootSessionId,
          cwd: "/fixture",
          model: "fixture",
          rootSessionId,
          ...(incarnation !== undefined
            ? ({ incarnation, guardedDelivery: 1, applicationGuard: "consent-1" } as const)
            : {}),
        },
        nativePeerId(rootSessionId),
      );
      return client;
    };
    try {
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
        (await sender.send(peerId.slice(0, 8), { ...options, messageId: "guarded-prefix" }))
          .accepted,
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
      assert.equal(
        replacementMessages.length,
        2,
        "no stale guarded command reached the replacement",
      );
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
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "collaboration lineage restricts discovery and all delivery paths at the broker",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (
      native: string,
      rootSessionId?: string,
      parentSessionId?: string,
      name = native,
    ) => {
      const client = new IntercomClient();
      client.on("error", () => {
        /* Invalid registrations below close their own sockets. */
      });
      clients.push(client);
      await client.connect(
        { name, cwd: `/projects/${native}`, model: "fixture", rootSessionId, parentSessionId },
        nativePeerId(native),
      );
      return client;
    };
    try {
      const main = await connect("main-a", "main-a");
      const child = await connect("child-a", "main-a", "main-a");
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
      assert.deepEqual(await candidates("pi-"), [
        main.sessionId,
        child.sessionId,
        sibling.sessionId,
      ]);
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
      const raw = net.connect(prepareBrokerSocketPath());
      raw.on("error", (error: Error) => assert.fail(error.message));
      try {
        await once(raw, "connect");
        const events = new EventEmitter();
        raw.on(
          "data",
          createMessageReader(
            (value) => {
              events.emit("frame", value);
            },
            (error) => {
              raw.destroy(error);
            },
          ),
        );
        const registered = once(events, "frame");
        writeMessage(raw, {
          type: "register",
          session: {
            cwd: "/raw",
            model: "fixture",
            rootSessionId: "main-a",
            parentSessionId: "main-a",
          },
        });
        const registration = record((await registered)[0]);
        const malformed = { type: "send", to: "x", message: { id: "" } };
        malformed.message.id = "x".repeat(
          MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(malformed)),
        );
        const refused = once(events, "frame");
        writeMessage(raw, malformed);
        assert.deepEqual(record((await refused)[0]), {
          type: "delivery_failed",
          messageId: "unknown",
          reason: "Invalid message format",
        });
        assert.deepEqual(await main.last(text(registration["sessionId"])), {
          error: "Recipient does not support last-message reads; reload its extension.",
        });
        writeMessage(raw, { type: "presence", rootSessionId: "main-b", parentSessionId: "main-b" });
        const listed = once(events, "frame");
        writeMessage(raw, { type: "list", requestId: "pinned-lineage" });
        const snapshot = record((await listed)[0]);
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
        raw.destroy();
        await rawLeft;
      } finally {
        raw.destroy();
      }
      await assert.rejects(
        connect("nested", "child-a", "child-a"),
        /disconnected|protocol|closed/i,
      );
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
      const left: string[] = [];
      child.on("session_left", (id: string) => {
        left.push(id);
      });
      await otherChild.disconnect();
      await child.listSessions();
      assert.deepEqual(left, [], "hidden disconnects must not expose foreign child IDs");
      const parentLeft = once(child, "session_left");
      await main.disconnect();
      await parentLeft;
      assert.deepEqual(await ids(child), new Set([child.sessionId, sibling.sessionId]));
      await sibling.listSessions();
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "a parked child keeps its identity and admitted input until one genuine wake",
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const clients: IntercomClient[] = [];
    const connect = async (native: string, root = "main-p", client = new IntercomClient()) => {
      client.on("error", (error: Error) => assert.fail(error.message));
      clients.push(client);
      const parent = native === root ? undefined : root;
      await client.connect(
        {
          name: native,
          cwd: `/p/${native}`,
          model: "fixture",
          rootSessionId: root,
          parentSessionId: parent,
        },
        nativePeerId(native),
      );
      return client;
    };
    try {
      const main = await connect("main-p");
      const child = await connect("child-p");
      const sender = await connect("sibling-p");
      const childId = text(child.sessionId);
      const childPrefix = childId.slice(0, 8);
      for (const client of [main, sender]) {
        client.on("session_left", (id: string) =>
          assert.notEqual(id, childId, "parking is no departure"),
        );
      }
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
      const raw = net.connect(prepareBrokerSocketPath());
      raw.on("error", () => undefined);
      deferCleanup(t, () => {
        raw.destroy();
      });
      await once(raw, "connect");
      raw.resume();
      const rejected = once(raw, "close");
      const replacement = {
        type: "register",
        requestedId: childId,
        session: { cwd: "", model: "fixture", rootSessionId: "main-p", parentSessionId: "main-p" },
      };
      replacement.session.cwd = "x".repeat(
        MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(replacement)),
      );
      writeMessage(raw, replacement);
      await rejected;
      assert.ok((await child.listSessions()).some((row) => row.id === childId));
      const latest = await sender.send(
        { to: childId, exact: true },
        {
          text: "latest while parked",
        },
      );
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
      assert.deepEqual(
        await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }),
        {
          error: "publication_unavailable",
        },
      );
      await main.listSessions();
      assert.deepEqual(wakes, [childId], "a receipt read never wakes the parked child");
      // Without its main, the exited child's reads are refused at once, never sent to its closed
      // transport to time out.
      const mainId = text(main.sessionId);
      const left = once(sender, "session_left");
      await main.disconnect();
      assert.deepEqual(await left, [mainId]);
      assert.deepEqual(
        await sender.receipt(childId, { rootSessionId: "main-p", messageId: "m-1" }),
        {
          error: "publication_unavailable",
        },
      );
      assert.deepEqual(await sender.last(childId), {
        error: "Parked session history is unavailable.",
      });
      // No live session remains, yet the broker still owes the admitted input.
      await sender.disconnect();
      await delay(6000); // Past the broker's five-second idle shutdown check.
      assert.equal(broker.exitCode, null, "owed parked input keeps the broker alive");
      const returned = new IntercomClient();
      const owed = once(returned, "wake");
      await connect("main-p", "main-p", returned);
      assert.deepEqual(await owed, [childId], "a returning main is woken for the owed input");
      const restored = new IntercomClient();
      clients.push(restored);
      const received: string[] = [];
      const flushed = new Promise<void>((resolve) => {
        restored.on("message", (_from: SessionInfo, message: Message) => {
          received.push(message.content.text);
          if (received.length === 1) {
            resolve();
          }
        });
      });
      await restored.connect(
        {
          name: "child-p",
          cwd: "/p/child-p",
          model: "fixture",
          rootSessionId: "main-p",
          parentSessionId: "main-p",
        },
        nativePeerId("child-p"),
      );
      assert.equal(restored.sessionId, childId);
      await flushed;
      assert.deepEqual(received, ["work"]);
      const row = (await returned.listSessions()).find((info) => info.id === childId);
      assert.equal(row?.id, childId);
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "parked wake failures reach waiting senders without losing input or trusting other peers",
  { timeout: 30000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const clients: IntercomClient[] = [];
    deferCleanup(t, async () => {
      await Promise.all(clients.map((client) => client.disconnect()));
    });
    const main = new IntercomClient();
    const child = new IntercomClient();
    const sender = new IntercomClient();
    const other = new IntercomClient();
    const legacy = new IntercomClient();
    const attacker = new IntercomClient();
    clients.push(main, child, sender, other, legacy, attacker);
    for (const client of clients) {
      client.on("error", (error: Error) => assert.fail(error.message));
    }
    const wakes: Array<[string, string]> = [];
    const failures: Array<[string, string, string]> = [];
    main.on("wake_request", (peer: string, request: string) => {
      wakes.push([peer, request]);
    });
    sender.on("wake_failed", (peer: string, id: string, reason: string) => {
      failures.push([peer, id, reason]);
    });
    other.on("wake_failed", () => {
      // Opt in to the broker's failure notices.
    });
    attacker.on("wake_request", () => {
      // Negotiate wake responses so the broker can reject a forged outcome.
    });
    const connect = (client: IntercomClient, name: string, parent = "wake-owner") =>
      client.connect(
        {
          name,
          cwd: `/p/${name}`,
          model: "fixture",
          rootSessionId: "wake-owner",
          ...(name === "wake-owner" ? {} : { parentSessionId: parent }),
        },
        nativePeerId(name),
      );
    await connect(main, "wake-owner");
    await connect(child, "wake-child");
    await connect(sender, "wake-sender");
    await connect(other, "wake-other");
    await connect(legacy, "wake-legacy");
    await connect(attacker, "wake-attacker");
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

    attacker.respondWake(text(request), { status: "failed", reason: "forged failure" });
    await attacker.listSessions();
    await sender.listSessions();
    assert.deepEqual(failures, [], "another peer cannot report the owner's wake outcome");

    const firstFailure = once(sender, "wake_failed");
    const retry = once(main, "wake_request");
    main.respondWake(text(request), { status: "failed", reason: "saved directory unavailable" });
    assert.deepEqual(await firstFailure, [childId, first.id, "saved directory unavailable"]);
    const retryRequest = array(await retry);
    assert.equal(retryRequest[0], childId);
    const retryId = text(retryRequest[1]);
    const otherFailure = once(other, "wake_failed");
    main.respondWake(text(retryId), { status: "failed", reason: "saved directory unavailable" });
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

    const restored = new IntercomClient();
    clients.push(restored);
    restored.on("error", (error: Error) => assert.fail(error.message));
    const received: string[] = [];
    const flushed = new Promise<void>((resolve) => {
      restored.on("message", (_from: SessionInfo, message: Message) => {
        received.push(message.content.text);
        if (received.length === 4) {
          resolve();
        }
      });
    });
    const registration = once(main, "wake_registered");
    await connect(restored, "wake-child");
    assert.deepEqual(await registration, [fourthId]);
    await flushed;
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
    const sender = new IntercomClient();
    const child = new IntercomClient();
    deferCleanup(t, async () => {
      await Promise.all([sender.disconnect(), child.disconnect()]);
    });
    const wakes: Array<[string, string]> = [];
    sender.on("wake_request", (recipient: string, requestId: string) => {
      wakes.push([recipient, requestId]);
    });
    await sender.connect({ cwd: "/sender", model: "fixture", rootSessionId: "root" });
    const registration = {
      cwd: "/child",
      model: "fixture",
      rootSessionId: "root",
      parentSessionId: "root",
    };
    await child.connect(registration, "retained-child");
    const target = text(child.sessionId);
    const received: string[] = [];
    child.on("message", (_from: SessionInfo, message: Message) => received.push(message.id));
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
