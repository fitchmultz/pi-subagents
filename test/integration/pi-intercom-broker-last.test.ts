import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import type { LastMessageQuery, SessionInfo } from "../../src/pi-intercom/types.ts";
import { assertDefined, json, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  startMockBroker,
  trackSettlement,
  type ConnectPeerOptions,
} from "../support/pi-intercom-broker-harness.ts";

nodeTest(
  "an older broker keeps its socket across unsupported reads and a full hook window",
  async (t) => {
    isolatedAgent(t);
    const requests: unknown[] = [];
    const mock = await startMockBroker(t, (peer, frame) => {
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
    });
    let available = 1;
    const client = await connectPeer(
      t,
      { cwd: "/client", model: "fixture" },
      {
        clientOptions: { listTimeoutMs: 80 },
        availableSlots: () => available,
        onError: "ignore",
      },
    );
    await assert.rejects(
      client.last({ to: "peer", exact: true }),
      /does not support exact-ID last/,
    );
    assert.deepEqual(await client.last("peer"), { error: "Session not found" });
    const connection = mock.currentSocket();
    assertDefined(connection);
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
    let requestId: unknown;
    const identity = {
      ...record(json('{"__proto__":{"pendingAsks":99},"snapshotExtension":{"retained":true}}')),
      id: "stream-peer",
      cwd: "/synthetic",
      model: "synthetic",
    };
    const mock = await startMockBroker(t, (peer, input) => {
      if (input["type"] === "register") {
        writeMessage(peer, { type: "registered", sessionId: "client-session" });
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
    });
    const errors: Readonly<Error>[] = [];
    const client = await connectPeer(
      t,
      { cwd: "/client", model: "synthetic" },
      {
        clientOptions: outcome === "timeout" ? { listTimeoutMs: 500 } : {},
        onError: (error) => {
          errors.push(error);
        },
      },
    );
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
    const result = client.listSessions();
    const settlement = trackSettlement(result);
    await barrier;
    assert.equal(
      settlement.settled(),
      false,
      "actual following-message delivery proves list awaits its reply",
    );
    const socket = mock.currentSocket();
    assertDefined(socket);
    if (outcome === "timeout") {
      await assert.rejects(result, { code: "list_timeout" });
      await settlement.done;
      const expiredId = requestId;
      const nextBarrier = once(client, "message");
      const next = client.listSessions();
      const nextSettlement = trackSettlement(next);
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
      assert.equal(
        nextSettlement.settled(),
        false,
        "an expired response cannot complete a later request",
      );
      writeMessage(socket, {
        type: "sessions",
        requestId,
        sessions: [{ ...identity, status: "busy" }],
      });
      assert.deepEqual(await next, [{ ...identity, status: "busy" }]);
      await nextSettlement.done;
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
    await settlement.done;
    assert.equal(settlement.settled(), true);
  });
}

nodeTest(
  "last-message relay uses live listTimeoutMs and shared timeout wording",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const requester = await connectPeer(
      t,
      { name: "timeout-reader", cwd: "/reader", model: "fixture" },
      { onError: "ignore" },
    );
    const owner = await connectPeer(
      t,
      { name: "timeout-owner", cwd: "/owner", model: "fixture" },
      { onError: "ignore" },
    );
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
    const brief = await connectPeer(
      t,
      { name: "brief-reader", cwd: "/brief", model: "fixture" },
      { clientOptions: { listTimeoutMs: 100 }, onError: "ignore" },
    );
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
    const reader = await connectPeer(t, readerIdentity, {
      requestedId: "slot-reader",
      clientOptions: { listTimeoutMs: 5000 },
      onError: "ignore",
      beforeConnect: (client) => {
        client.on("last_request", (request: ObservedRead) => {
          const key = readKey(request.query);
          arrived.set(key, request);
          waiters.get(key)?.resolve(request);
        });
      },
    });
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

    const filler = await connectPeer(
      t,
      { name: "slot-filler", cwd: "/filler", model: "fixture" },
      { clientOptions: { listTimeoutMs: 5000 }, onError: "ignore" },
    );
    const unrelated = await connectPeer(
      t,
      { name: "slot-unrelated", cwd: "/other", model: "fixture" },
      { clientOptions: { listTimeoutMs: 5000 }, onError: "ignore" },
    );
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
    const requester = await connectPeer(
      t,
      { name: "snap-reader", cwd: "/reader", model: "fixture" },
      { onError: "ignore" },
    );
    const identity = { name: "snap-owner", cwd: "/owner", model: "fixture" };
    const owner = await connectPeer(t, identity, { onError: "ignore" });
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
    const noMessages: ConnectPeerOptions = {
      onError: "fail",
      beforeConnect: (client) => {
        client.on("message", () => assert.fail("A last read must not use the model delivery path"));
      },
    };
    const requester = await connectPeer(
      t,
      { name: "reader", cwd: "/reader", model: "fixture" },
      noMessages,
    );
    const identity = { name: "owner", cwd: "/owner", model: "fixture", status: "thinking" };
    const owner = await connectPeer(t, identity, noMessages);
    const other = await connectPeer(
      t,
      { name: "other", cwd: "/other", model: "fixture" },
      noMessages,
    );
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
  },
);
