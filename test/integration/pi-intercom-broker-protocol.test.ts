import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test as nodeTest, type TestContext } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import { MAX_FRAME_SIZE_BYTES, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session as BridgeSession } from "../../src/pi-intercom/bridge-session.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { joinLastBroker, joinSendBroker } from "../../src/pi-intercom/remote-client.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { waitFor } from "../support/native-readiness.ts";
import { assertDefined, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { connectionFixture } from "../support/intercom-perf.ts";
import {
  entry,
  pidPath,
  preloadFlags,
  isolatedAgent,
  startBroker,
} from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  connectRawPeer,
  encodedFrames,
  startMockBroker,
} from "../support/pi-intercom-broker-harness.ts";

async function rawSender(t: TestContext) {
  const id = "ack-root";
  const peer = await connectRawPeer(t, {
    onError: "fail",
    register: {
      requestedId: id,
      session: { cwd: ".", model: "m" },
      parking: true,
      wakeResults: 1,
    },
  });
  assert.equal(peer.registered?.["sessionId"], id);
  const send = (address: { to: string } | { toId: string }, messageId: string) => {
    peer.write({
      type: "send",
      ...address,
      message: { id: messageId, timestamp: 0, content: { text: "" } },
    });
    return peer.waitForFrame((row) => row["messageId"] === messageId);
  };
  return { id, write: peer.write, frame: peer.waitForFrame, send };
}

async function observeSocket<T>(t: TestContext, connect: () => Promise<T>) {
  const mock = t.mock.method(net, "connect");
  const client = await connect().finally(() => mock.mock.restore());
  const socket = mock.mock.calls[0]?.result;
  assert.ok(socket instanceof net.Socket);
  return { client, socket };
}

const receiptRoot = "receipt-order-receiver";
const receiptPeer = nativePeerId(receiptRoot);
const receiptGuard = {
  rootSessionId: receiptRoot,
  peerId: receiptPeer,
  incarnation: "initial",
  applicationGuard: "consent",
};

function receiptRecipient(t: TestContext): Promise<IntercomClient> {
  return connectPeer(
    t,
    {
      cwd: ".",
      model: "m",
      rootSessionId: receiptRoot,
      incarnation: receiptGuard.incarnation,
      applicationGuard: receiptGuard.applicationGuard,
      guardedDelivery: 1,
    },
    { requestedId: receiptPeer },
  );
}

nodeTest(
  "delayed delivery failures cannot resolve a same-ID retry that reached the recipient",
  { timeout: 10_000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const { client: sender, socket } = await observeSocket(t, () =>
      connectIntercom({ spawn: false, session: { cwd: ".", model: "m" }, sendTimeoutMs: 140 }),
    );
    deferCleanup(t, () => {
      socket.resume();
      return sender.disconnect();
    });
    const send = (messageId: string) =>
      sender.send(receiptPeer, { text: messageId, messageId, guard: receiptGuard });
    // Keep the broker's real responses queued at the sender while its deadlines expire.
    socket.pause();
    const repeatedId = "repeat";
    const unconfirmed = (messageId: string) =>
      assert.rejects(send(messageId), (error: unknown) => {
        assert.ok(error instanceof SendError);
        assert.equal(error.message, "Send timeout");
        assert.deepEqual(error.outcome, { kind: "unconfirmed", messageId });
        return true;
      });
    await unconfirmed(repeatedId);
    await Promise.all([unconfirmed(repeatedId), unconfirmed("drain-without-pending")]);

    const recipient = await receiptRecipient(t);
    const arrivals: string[] = [];
    const delivered = Promise.withResolvers<undefined>();
    recipient.on("message", (_from: SessionInfo, message: Message) => {
      arrivals.push(message.id);
      if (message.id === repeatedId) {
        delivered.resolve(undefined);
      }
    });
    const other = send("independent");
    const retry = send(repeatedId);
    const receipts = Promise.all([other, retry]);
    await assert.rejects(send(repeatedId), /already has a pending send/u);
    await Promise.race([receipts, delivered.promise]);
    assert.deepEqual(
      arrivals,
      ["independent", repeatedId],
      "both sends reached the real recipient",
    );
    socket.resume();
    assert.deepEqual(await receipts, [
      { id: "independent", accepted: true, delivered: true },
      { id: repeatedId, accepted: true, delivered: true },
    ]);
    const drained = once(recipient, "message");
    assert.deepEqual(await send("drain-without-pending"), {
      id: "drain-without-pending",
      accepted: true,
      delivered: true,
    });
    await drained;
    assert.deepEqual(arrivals, ["independent", repeatedId, "drain-without-pending"]);
  },
);

nodeTest(
  "only handed-off aborted sends leave receipts to drain on their socket",
  { timeout: 10_000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const recipient = await receiptRecipient(t);
    const sender = new IntercomClient({ sendTimeoutMs: 1000 });
    sender.on("error", (error: Error) => assert.fail(error.message));
    const session = { cwd: ".", model: "m" };
    const { socket } = await observeSocket(t, () => sender.connect(session));
    deferCleanup(t, () => {
      socket.resume();
      return sender.disconnect();
    });
    const send = (messageId: string, signal?: AbortSignal, guard = receiptGuard) =>
      sender.send(receiptPeer, { text: messageId, messageId, guard }, signal);

    const admitAndAbort = async (messageId: string, guard = receiptGuard) => {
      socket.pause();
      const controller = new AbortController();
      const received = once(recipient, "message");
      const rejected = assert.rejects(
        send(messageId, controller.signal, guard),
        (error: unknown) => {
          assert.ok(error instanceof SendError);
          assert.equal(error.message, "fixture abort");
          assert.deepEqual(error.outcome, { kind: "unconfirmed", messageId });
          return true;
        },
      );
      await Promise.race([received, rejected]);
      assert.equal(record((await received)[1])["id"], messageId);
      controller.abort(new Error("fixture abort"));
      await rejected;
    };

    socket.pause();
    const earlier = once(recipient, "message");
    const independent = send("independent-before-abort");
    await Promise.race([earlier, independent]);
    assert.equal(record((await earlier)[1])["id"], "independent-before-abort");
    await admitAndAbort("aborted");
    const current = { ...receiptGuard, applicationGuard: "new-consent" };
    recipient.updatePresence({ applicationGuard: current.applicationGuard });
    await recipient.listSessions();
    const retry = send("aborted");
    const witness = once(recipient, "message");
    const receipts = Promise.all([independent, retry, send("witness", undefined, current)]);
    await Promise.race([witness, receipts]);
    socket.resume();
    assert.deepEqual(await receipts, [
      { id: "independent-before-abort", accepted: true, delivered: true },
      { id: "aborted", accepted: false, delivered: false, reason: "Guarded target changed" },
      { id: "witness", accepted: true, delivered: true },
    ]);

    await assert.rejects(
      send("before-write", AbortSignal.abort(new Error("already aborted")), current),
      /already aborted/u,
    );
    t.mock.method(
      socket,
      "write",
      () => {
        throw new Error("not handed off");
      },
      { times: 1 },
    );
    await assert.rejects(send("before-write", undefined, current), /not handed off/u);
    const written = once(recipient, "message");
    assert.equal((await send("before-write", undefined, current)).delivered, true);
    assert.equal(record((await written)[1])["id"], "before-write");

    await admitAndAbort("old-socket", current);
    const disconnected = once(sender, "disconnected");
    socket.destroy();
    await disconnected;
    await sender.connect(session);
    assert.equal((await send("old-socket", undefined, current)).delivered, true);
  },
);

nodeTest("Unix alias receipts identify the peer that sends the reply", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const sender = await rawSender(t);
  const workerId = "peer-actual-id";
  const alias = "worker-alias";
  const worker = await connectPeer(
    t,
    { cwd: ".", model: "m", name: alias },
    { requestedId: workerId },
  );

  assert.deepEqual(await sender.send({ toId: alias }, "missing"), {
    type: "delivery_failed",
    messageId: "missing",
    reason: "Session not found",
  });
  const mail = once(worker, "message");
  const receipt = await sender.send({ to: alias }, "alias-send");
  assert.equal(record((await mail)[1])["id"], "alias-send");
  const reply = await worker.send({ to: sender.id, exact: true }, { text: "reply" });
  assert.deepEqual(reply, { id: reply.id, accepted: true, delivered: true });
  const incoming = await sender.frame((row) => row["type"] === "message");
  assert.equal(record(incoming["from"])["id"], workerId);
  assert.deepEqual(receipt, {
    type: "delivered",
    messageId: "alias-send",
    recipient: workerId,
  });
});

nodeTest("Unix parked alias receipts stay bounded and preserve admitted mail", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const sender = await rawSender(t);
  const childId = "p".repeat(80);
  const alias = "parked-alias";
  const registration = {
    cwd: ".",
    model: "m",
    name: alias,
    rootSessionId: sender.id,
    parentSessionId: sender.id,
  };
  const child = await connectPeer(t, registration, { requestedId: childId });
  assert.equal(await child.park(), true);
  await child.disconnect();

  const first = await sender.send({ to: alias }, "queued");
  const wake = await sender.frame((row) => row["type"] === "wake");
  assert.equal(wake["sessionId"], childId);
  const prefix = "Queued for a parked child; the last wake failed: ";
  const suffix = " The message may still arrive after a later wake.";
  const compact =
    "Queued for a parked child; its last wake failed. Inspect the agent run for details.";
  const detailed = { type: "delivery_queued", messageId: "after-wake", reason: prefix + suffix };
  // The old receipt fits exactly; adding the recipient must select the bounded reason.
  const bytes = MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(detailed));
  const wakeFailure = "é".repeat(Math.floor(bytes / 2)) + "x".repeat(bytes % 2);
  sender.write({
    type: "wake_result",
    requestId: text(wake["requestId"]),
    result: { status: "failed", reason: wakeFailure },
  });
  const afterWake = await sender.send({ to: alias }, detailed.messageId);

  // An admitted mail envelope can have room for the legacy ACK but not the recipient.
  const enriched = { type: detailed.type, messageId: "", reason: compact, recipient: childId };
  const longId = "x".repeat(MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(enriched)) + 1);
  const nearLimit = await sender.send({ to: alias }, longId);
  assert.equal(nearLimit["type"], "delivery_queued");
  assert.equal(nearLimit["reason"], compact);
  assert.equal(nearLimit["recipient"], undefined);
  assert.ok(nearLimit["messageId"] === longId);

  const received: string[] = [];
  child.on("message", (_from: SessionInfo, message: Message) => received.push(message.id));
  await child.connect(registration, childId);
  await waitFor(() => received.length === 3, "admitted parked mail");
  assert.deepEqual(received.slice(0, 2), ["queued", detailed.messageId]);
  assert.ok(received[2] === longId);
  assert.deepEqual(first, {
    type: "delivery_queued",
    messageId: "queued",
    reason: "Queued for a parked child; delivery awaits its return.",
    recipient: childId,
  });
  assert.equal(afterWake["type"], detailed.type);
  assert.equal(afterWake["recipient"], childId);
  assert.ok(afterWake["reason"] === compact, "the enriched ACK uses the bounded wake reason");
});

for (const shutdown of ["SIGTERM", "listener error"]) {
  nodeTest(
    `broker shuts down cleanly after ${shutdown} with a late socket write error`,
    async (t) => {
      isolatedAgent(t);
      const broker = await startBroker(
        t,
        entry,
        preloadFlags(`
      import { Server } from 'node:net';
      const emit = Server.prototype.emit;
      Server.prototype.emit = function(event, socket, ...args) {
        if (event === 'connection') {
          socket.write = function() {
            this.destroy(Object.assign(new Error('late socket write'), { code: 'EPIPE' }));
            return false;
          };
          if (${JSON.stringify(shutdown)} === 'SIGTERM') {
            process.emit('SIGTERM');
          } else {
            this.emit('error', new Error('listener lost'));
          }
        }
        return emit.call(this, event, socket, ...args);
      };
    `),
      );
      const exit = once(broker, "exit");
      const socket = net.connect(prepareBrokerSocketPath());
      socket.on("error", () => undefined);
      deferCleanup(t, () => {
        socket.destroy();
      });
      assert.deepEqual(await exit, [0, null]);
      assert.equal(existsSync(pidPath()), false);
      assert.equal(existsSync(prepareBrokerSocketPath()), false);
    },
  );
}

nodeTest("broker sizes mail and broadcast frames once regardless of fan-out", async (t) => {
  isolatedAgent(t);
  const marker = path.join(text(process.env["HOME"]), "broker-encodings");
  await startBroker(
    t,
    entry,
    preloadFlags(`
    import { appendFileSync } from 'node:fs';
    const stringify = JSON.stringify;
    JSON.stringify = function(value, ...args) {
      if (value?.type === 'message' || value?.type === 'session_left') {
        appendFileSync(${JSON.stringify(marker)}, value.type + '\\n');
      }
      return stringify.call(this, value, ...args);
    };
  `),
  );
  const session = { cwd: ".", model: "fixture" };
  const sender = await connectPeer(t, session);
  const a = new IntercomClient();
  const b = new IntercomClient();
  for (const observer of [a, b]) {
    deferCleanup(t, () => observer.disconnect());
  }
  const first = once(a, "session_left");
  const second = once(b, "session_left");
  await Promise.all([a.connect(session), b.connect(session)]);
  const aId = text(a.sessionId);
  const senderId = text(sender.sessionId);
  let serialized = 0;
  const attachments = Object.assign([], {
    toJSON() {
      serialized++;
      return [];
    },
  });
  const mail = once(a, "message");
  assert.equal(
    (await sender.send({ to: aId, exact: true }, { text: "hello 🦄", attachments })).delivered,
    true,
  );
  assert.equal(serialized, 1);
  assert.equal(record(record((await mail)[1])["content"])["text"], "hello 🦄");
  await sender.disconnect();
  assert.deepEqual(await Promise.all([first, second]), [[senderId], [senderId]]);
  assert.equal(readFileSync(marker, "utf8"), "message\nsession_left\n");
  const last = once(b, "session_left");
  await a.disconnect();
  assert.deepEqual(await last, [aId]);
  await b.disconnect();
  assert.equal(readFileSync(marker, "utf8"), "message\nsession_left\nsession_left\n");
});

nodeTest(
  "owned clients omit departures while explicit and legacy observers still receive them",
  async (t) => {
    isolatedAgent(t);
    const cwd = text(process.env["HOME"]);
    const marker = path.join(cwd, "departure-writes");
    await startBroker(
      t,
      entry,
      preloadFlags(`
      import { appendFileSync } from 'node:fs';
      import { Socket } from 'node:net';
      const ids = new WeakMap();
      const write = Socket.prototype.write;
      Socket.prototype.write = function(chunk, ...args) {
        if (Buffer.isBuffer(chunk)) {
          const payload = chunk.toString('utf8', 4);
          if (payload.startsWith('{"type":"registered"')) {
            ids.set(this, JSON.parse(payload).sessionId);
          } else if (payload.startsWith('{"type":"session_left"')) {
            appendFileSync(${JSON.stringify(marker)}, JSON.stringify([ids.get(this), JSON.parse(payload)]) + '\\n');
          }
        }
        return write.call(this, chunk, ...args);
      };
    `),
    );
    const { connection } = await connectionFixture(t, cwd);
    const native = await connection.ensure();
    const session = { cwd, model: "fixture" };
    const node = await connectIntercom({ spawn: false, session: { ...session, name: "node" } });
    deferCleanup(t, () => node.disconnect());
    const bridge = new BridgeSession(
      { allowed: () => true, losses: () => 0, lost: () => {}, retired: () => {} },
      { name: "bridge", fingerprint256: "f".repeat(64), cwd },
      Date.now() + 30_000,
    );
    deferCleanup(t, async () => {
      bridge.close(new Fault(503, "shutdown", "Fixture closed"));
      await bridge.settled();
    });
    await bridge.connect();
    const harness = new ExternalPeer(
      "departure-fixture",
      loadConfig(() => undefined),
      {
        harness: "claude",
        wakeStatusNote: () => "fixture",
        deliverWake: () => Promise.resolve({ ok: false }),
        readLastMessage: () => assert.fail("unexpected history request"),
      },
      { cwd, title: "harness" },
    );
    deferCleanup(t, () => harness.close());
    await harness.ensureConnected();
    await using reader = await joinLastBroker({ cwd, name: "remote-reader" });
    const sender = await joinSendBroker({ cwd, name: "remote-sender" });
    assertDefined(reader);
    assertDefined(sender);
    deferCleanup(t, () => sender.disconnect());

    const legacy = await connectRawPeer(t, { register: { session }, onError: "fail" });
    const observer = new IntercomClient();
    deferCleanup(t, () => observer.disconnect());
    const notice = once(observer, "session_left", { signal: AbortSignal.timeout(3_000) });
    await observer.connect({ ...session, name: "observer" });
    const departing = await connectPeer(t, session);
    const id = text(departing.sessionId);
    const before = await native.listSessions();
    const registeredIds = new Set(before.map((peer) => peer.id));
    for (const peerId of [
      node.sessionId,
      harness.peerId,
      reader.client.sessionId,
      sender.sessionId,
    ]) {
      assert.ok(registeredIds.has(text(peerId)));
    }
    assert.ok(registeredIds.has(`remote-${"f".repeat(64)}`));
    assert.ok(registeredIds.has(id));
    await departing.disconnect();
    assert.deepEqual(await notice, [id]);
    const frame = { type: "session_left", sessionId: id };
    assert.deepEqual(await legacy.nextFrame(), frame);
    assert.equal(
      (await native.listSessions()).some((peer) => peer.id === id),
      false,
    );
    const writes = readFileSync(marker, "utf8").trim().split("\n").sort();
    assert.deepEqual(
      writes,
      [observer.sessionId, legacy.registered?.["sessionId"]]
        .map((peerId) => JSON.stringify([peerId, frame]))
        .sort(),
      JSON.stringify(before.map((peer) => [peer.id, peer.name])),
    );
  },
);

nodeTest(
  "disconnect joins an acquiring socket and repeated close leaves no registered peer",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    const mock = await startMockBroker(t, (socket, message) => {
      if (message["type"] === "register") {
        writeMessage(socket, { type: "registered", sessionId: "closing-client" });
      } else if (message["type"] === "unregister") {
        socket.end();
      }
    });
    const client = new IntercomClient();
    client.on("error", () => undefined);
    deferCleanup(t, () => client.disconnect());
    const acquired = once(mock.server, "connection");
    const connecting = client.connect({ cwd: "/closing", model: "fixture" }).then(
      () => "connected",
      () => "cancelled",
    );
    const closing = client.disconnect();
    await acquired;
    await Promise.all([closing, client.disconnect()]);
    await connecting;
    assert.equal(
      client.isConnected(),
      false,
      "late acquisition cannot register after close resolves",
    );
    assert.equal(client.sessionId, null);
    await client.disconnect();
  },
);

nodeTest(
  "registration whose deadline expires during socket acquisition sends no frames",
  async (t) => {
    isolatedAgent(t);
    const server = net.createServer();
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    deferCleanup(
      t,
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const connect = net.connect;
    t.mock.method(net, "connect", (endpoint: string) => {
      const socket = connect(endpoint);
      socket.once("connect", () => {
        now += 60_000;
      });
      return socket;
    });
    const client = new IntercomClient();
    const accepted = once(server, "connection");
    const connecting = assert.rejects(
      client.connect({ cwd: ".", model: "fixture" }),
      /Connection timeout/,
    );
    const peer: unknown = (await accepted)[0];
    assert.ok(peer instanceof net.Socket);
    deferCleanup(t, () => {
      peer.destroy();
    });
    let written = 0;
    peer.on("data", (chunk: Buffer) => {
      written += chunk.length;
    });
    await Promise.all([connecting, once(peer, "close")]);
    assert.equal(written, 0);
    assert.equal(client.isConnected(), false);
  },
);

nodeTest(
  "client connect retries a coalesced registered and reconnect registration",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    const presence: number[] = [];
    const leadPaths: unknown[] = [];
    let slowList = true;
    let holdList = false;
    const mock = await startMockBroker(t, (socket, message, current) => {
      if (message["type"] === "register") {
        if (current === 1) {
          socket.write(
            encodedFrames(
              { type: "registered", sessionId: "first-session" },
              { type: "reconnect" },
            ),
          );
        } else {
          writeMessage(socket, {
            type: "registered",
            sessionId: "second-session",
            projectLeads: 1,
            parking: true,
          });
        }
      } else if (message["type"] === "presence") {
        presence.push(current);
        if (message["leadPaths"] !== undefined) {
          leadPaths.push(message["leadPaths"]);
        }
      } else if (message["type"] === "list") {
        if (holdList) {
          holdList = false;
          return;
        }
        const reply = () =>
          writeMessage(socket, {
            type: "sessions",
            requestId: message["requestId"],
            sessions: [],
          });
        if (slowList) {
          slowList = false;
          setTimeout(reply, 650).unref();
        } else {
          reply();
        }
      } else if (message["type"] === "unregister") {
        socket.end();
      }
    });
    const client = await connectPeer(
      t,
      { cwd: "/coalesced", model: "fixture" },
      {
        clientOptions: { sendTimeoutMs: 75, listTimeoutMs: 1600 },
        onError: "ignore",
        beforeConnect: (peer) => {
          peer.on("reconnect", () => peer.updatePresence({ status: "must not reach old broker" }));
        },
      },
    );
    assert.equal(mock.connections(), 2);
    assert.equal(client.sessionId, "second-session");
    assert.equal(client.isConnected(), true);
    // The redirected transport has closed before the next registration.
    assert.deepEqual(presence, []);
    let serialized = 0;
    const hashes = ["a".repeat(64)];
    const refs = Object.assign([...hashes], {
      toJSON() {
        serialized++;
        return hashes;
      },
    });
    client.updatePresence({ leadSignals: { refs, dependencies: [] } });
    assert.deepEqual(await client.projectLeads(false), []);
    assert.deepEqual(presence, [2]);
    assert.equal(serialized, 1);
    assert.equal(await client.projectLeads(false), undefined);
    holdList = true;
    assert.equal(await client.projectLeads(true, undefined, { timeoutMs: 50 }), undefined);
    assert.deepEqual(await client.projectLeads(false), [], "a timeout leaves the roster dirty");
    assert.equal(
      await client.park(),
      false,
      "a missing acknowledgement cannot hold the park queue",
    );
    assert.doesNotThrow(() => {
      client.updatePresence({ leadPaths: ["x".repeat(MAX_FRAME_SIZE_BYTES), "README.md"] });
    });
    assert.throws(
      () => client.updatePresence({ name: "x".repeat(MAX_FRAME_SIZE_BYTES) }),
      /Intercom message too large/u,
    );
    assert.deepEqual(await client.projectLeads(true), []);
    assert.deepEqual(presence, [2, 2], "only the bounded lead update reached the broker");
    assert.deepEqual(leadPaths, [["README.md"]]);
    const signal = AbortSignal.timeout(1000);
    const changed = client.waitForProjectChange(signal);
    const activePeer = mock.currentSocket();
    assertDefined(activePeer);
    writeMessage(activePeer, { type: "reconnect" });
    await changed;
    assert.equal(signal.aborted, false, "reconnect wakes the roster before its deadline");
    await client.disconnect();
    await client.connect({ cwd: "/coalesced", model: "fixture" });
    assert.deepEqual(await client.projectLeads(false), []);
  },
);

nodeTest(
  "non-reconnect shutdown flushes queued socket writes before exiting",
  { timeout: 30000 },
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const sender = await connectPeer(
      t,
      { name: "flush-sender", cwd: "/send", model: "fixture" },
      { clientOptions: { sendTimeoutMs: 12000 }, onError: "ignore" },
    );
    const raw = await connectRawPeer(t, {
      register: {
        requestedId: "flush-receiver",
        session: { name: "flush-receiver", cwd: "/recv", model: "fixture" },
      },
    });
    raw.socket.pause();
    const size = MAX_FRAME_SIZE_BYTES - 8192;
    const texts = Array.from({ length: 3 }, (_, index) => String(index).repeat(size));
    for (const body of texts) {
      const receipt = await sender.send("flush-receiver", { text: body });
      assert.equal(receipt.delivered, true);
    }
    const exited = once(broker, "exit");
    broker.kill("SIGTERM");
    const settled = await Promise.race([
      exited.then(() => "exited"),
      delay(150).then(() => "waiting"),
    ]);
    assert.equal(settled, "waiting", "queued socket writes keep shutdown alive");
    raw.socket.resume();
    await waitFor(
      () => raw.frames.filter((frame) => frame["type"] === "message").length === texts.length,
      "queued message delivery",
    );
    assert.deepEqual(
      raw.frames
        .filter((frame) => frame["type"] === "message")
        .map((frame) => record(record(frame["message"])["content"])["text"]),
      texts,
    );
    assert.deepEqual(await exited, [0, null]);
  },
);

nodeTest(
  "a sibling invalidation following an in-flight reply is retained across frames",
  async (t) => {
    isolatedAgent(t);
    const first = Promise.withResolvers<() => void>();
    const lineage = { rootSessionId: "shared-root", parentSessionId: "shared-root" };
    const reader = { ...lineage, id: "fixture-reader", name: "reader", cwd: ".", model: "fixture" };
    const peer = { ...reader, id: "fixture-peer", name: "peer", status: "thinking" };
    let lists = 0;
    await startMockBroker(t, (socket, message, current) => {
      const legacy = current === 2;
      if (message["type"] === "register") {
        assert.equal(message["siblingChanges"], 1);
        writeMessage(socket, {
          type: "registered",
          sessionId: reader.id,
          ...(legacy ? {} : { siblingChanges: 1 }),
        });
      } else if (message["type"] === "list") {
        lists++;
        assert.equal(message["siblingChanges"], legacy ? undefined : 1);
        const reply = { type: "sessions", requestId: message["requestId"] };
        if (lists === 1) {
          first.resolve(() => {
            socket.write(encodedFrames({ ...reply, sessions: [] }, { type: "siblings_changed" }));
          });
        } else {
          const row = { ...peer, workingOn: `revision ${lists}` };
          writeMessage(socket, { ...reply, sessions: legacy ? [reader, row] : [row] });
        }
      } else if (message["type"] === "unregister") {
        socket.end();
      }
    });
    const client = await connectPeer(t, reader, { requestedId: reader.id, onError: "ignore" });
    const pending = [client.activeSiblings(), client.activeSiblings()];
    (await first.promise)();
    assert.deepEqual(await Promise.all(pending), [[], []]);
    assert.equal(lists, 1, "concurrent boundaries share a wire read");
    assert.equal((await client.activeSiblings())?.[0]?.workingOn, "revision 2");
    assert.equal((await client.activeSiblings())?.[0]?.workingOn, "revision 2");
    assert.equal(lists, 2, "the second reply remains usable without another request");
    await client.disconnect();
    assert.equal(await client.activeSiblings(), undefined);
    await client.connect(reader, reader.id);
    assert.equal((await client.activeSiblings())?.[0]?.workingOn, "revision 3");
    assert.equal((await client.activeSiblings())?.[0]?.workingOn, "revision 4");
    await client.disconnect();
    await client.connect(reader, reader.id);
    assert.deepEqual(
      (await client.activeSiblings())?.map((row) => row.workingOn),
      ["revision 5"],
    );
    assert.equal(lists, 5, "a new registration starts without a cached snapshot");
  },
);

nodeTest(
  "only negotiated sibling observers receive one dirty signal per burst, including parking",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const lineage = { rootSessionId: "shared-root", parentSessionId: "shared-root" };
    const reader = { ...lineage, cwd: ".", model: "fixture" };
    const frames = new Map<boolean, Record<string, unknown>[]>();
    const observe = async (negotiated: boolean) => {
      const raw = await connectRawPeer(t, {
        register: {
          requestedId: negotiated ? "new-reader" : "old-reader",
          session: reader,
          ...(negotiated ? { siblingChanges: 1 } : {}),
        },
      });
      frames.set(negotiated, raw.frames);
      assert.equal(raw.registered?.["siblingChanges"], negotiated ? 1 : undefined);
      return async (requestId: string, siblings = true) => {
        raw.write({
          type: "list",
          requestId,
          stream: true,
          ...(siblings ? { siblings, ...(negotiated ? { siblingChanges: 1 } : {}) } : {}),
        });
        await raw.waitForFrame(
          (frame) => frame["requestId"] === requestId && frame["more"] !== true,
        );
        return raw.frames.find((frame) => frame["requestId"] === requestId)?.["sessions"];
      };
    };
    const old = await observe(false);
    const current = await observe(true);
    assert.deepEqual(await current("initial"), []);
    await old("initial");
    const peer = await connectPeer(
      t,
      { ...reader, name: "busy-peer", status: "thinking" },
      { requestedId: "busy-peer" },
    );
    peer.updatePresence({ workingOn: "first" });
    peer.updatePresence({ workingOn: "final" });
    const listed = (await peer.listSessions()).find((row) => row.id === "busy-peer");
    assert.equal(listed?.workingOn, "final");
    assert.partialDeepStrictEqual(await current("joined"), [
      { id: "busy-peer", workingOn: "final" },
    ]);
    assert.equal(await peer.park(), true);
    assert.deepEqual(await current("parked"), []);
    await peer.park(false);
    await peer.listSessions();
    assert.partialDeepStrictEqual(await current("unparked"), [
      { id: "busy-peer", workingOn: "final" },
    ]);
    await peer.disconnect();
    await waitFor(
      () => frames.get(true)?.some((frame) => frame["type"] === "session_left") === true,
      "peer departure",
    );
    assert.deepEqual(await current("left"), []);
    await old("barrier", false);
    const notices = (negotiated: boolean) =>
      frames.get(negotiated)?.filter((frame) => frame["type"] === "siblings_changed").length;
    assert.equal(notices(true), 4, "join and claim burst, park, unpark, and departure");
    assert.equal(notices(false), 0, "old observer receives only known protocol frames");
  },
);

nodeTest(
  "active sibling watches project compact rows and pre-encode dirty notices once",
  async (t) => {
    isolatedAgent(t);
    const marker = path.join(text(process.env["HOME"]), "sibling-encodings");
    await startBroker(
      t,
      entry,
      preloadFlags(`
        import { appendFileSync } from 'node:fs';
        const stringify = JSON.stringify;
        JSON.stringify = function(value, ...args) {
          if (value?.type === 'siblings_changed') {
            appendFileSync(${JSON.stringify(marker)}, 'siblings_changed\\n');
          }
          return stringify.call(this, value, ...args);
        };
      `),
    );
    const lineage = {
      cwd: "/workspace/demo-repo",
      model: "claude-sonnet-4-6",
      rootSessionId: "compact-root",
      parentSessionId: "compact-root",
      projectId: "a".repeat(64),
      repoKey: "b".repeat(64),
      gitRepo: "github.com/example/demo",
      gitBranch: "feature/compact",
    };
    const [observerA, observerB] = await Promise.all([
      connectPeer(t, { ...lineage, name: "observer-a", status: "thinking" }),
      connectPeer(t, { ...lineage, name: "observer-b", status: "thinking" }),
    ]);
    assert.equal((await observerA.activeSiblings())?.length, 1);
    assert.equal((await observerB.activeSiblings())?.length, 1);

    const peer = await connectPeer(
      t,
      {
        ...lineage,
        name: "worker-one",
        status: "thinking",
        workingOn: "initial claim",
      },
      { requestedId: "worker-one" },
    );
    peer.updatePresence({ activeSubagents: 3, lastTurnError: "transient warning" });
    await peer.listSessions();

    // Drain the invalidation on the observer’s socket before reading its cached sibling list.
    const fullFromList = (await observerA.listSessions()).find((row) => row.id === "worker-one");
    const compactRows = await observerA.activeSiblings();
    const compactPeer = compactRows?.find((row) => row.id === "worker-one");
    assert.deepEqual(compactPeer, {
      id: "worker-one",
      name: "worker-one",
      workingOn: "initial claim",
      cwd: "/workspace/demo-repo",
      model: "claude-sonnet-4-6",
    });

    const fullFromSiblings = (await observerA.listSiblings()).find(
      (row) => row.id === "worker-one",
    );
    assert.ok(fullFromList);
    assert.ok(fullFromSiblings);
    assert.equal(fullFromList.projectId, "a".repeat(64));
    assert.equal(fullFromList.gitBranch, "feature/compact");
    assert.equal(fullFromList.workingOn, "initial claim");
    assert.equal(fullFromSiblings.projectId, "a".repeat(64));
    assert.equal(fullFromSiblings.rootSessionId, "compact-root");

    peer.updatePresence({ workingOn: null, name: "worker-renamed" });
    await peer.listSessions();
    await observerA.listSessions();
    const updatedPeer = (await observerA.activeSiblings())?.find((row) => row.id === "worker-one");
    assert.deepEqual(updatedPeer, {
      id: "worker-one",
      name: "worker-renamed",
      cwd: "/workspace/demo-repo",
      model: "claude-sonnet-4-6",
    });

    await observerB.activeSiblings();
    assert.equal(
      readFileSync(marker, "utf8"),
      "siblings_changed\n",
      "siblings_changed frame is encoded once at module load, not per watcher",
    );
  },
);

nodeTest("a silent unregistered socket expires without affecting registered peers", async (t) => {
  isolatedAgent(t);
  await startBroker(
    t,
    entry,
    preloadFlags(`import {Socket} from 'node:net';
      const timeout = Socket.prototype.setTimeout;
      Socket.prototype.setTimeout = function(ms, listener) {
        return timeout.call(this, ms === 5000 ? 50 : ms, listener);
      };`),
  );
  const active = await connectPeer(t, { cwd: "/steady", model: "fixture" });
  const silent = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    silent.destroy();
  });
  await once(silent, "close", { signal: AbortSignal.timeout(1000) });
  assert.equal((await active.listSessions())[0]?.id, active.sessionId);
});
