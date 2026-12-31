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
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { waitFor, waitForValue } from "../support/native-readiness.ts";
import { assertDefined, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  entry,
  pidPath,
  preloadFlags,
  isolatedAgent,
  startBroker,
} from "../support/pi-intercom-broker.ts";

function encodedFrame(...messages: readonly unknown[]): Buffer {
  return Buffer.concat(
    messages.map((message) => {
      const payload = Buffer.from(JSON.stringify(message), "utf8");
      const frame = Buffer.allocUnsafe(4 + payload.length);
      frame.writeUInt32BE(payload.length, 0);
      payload.copy(frame, 4);
      return frame;
    }),
  );
}

async function rawSender(t: TestContext) {
  const socket = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    socket.destroy();
  });
  const frames: Record<string, unknown>[] = [];
  socket.on("error", (error) => assert.fail(error.message));
  socket.on(
    "data",
    createMessageReader(
      (frame) => frames.push(record(frame)),
      (error) => socket.destroy(error),
    ),
  );
  const write = (frame: unknown) => writeMessage(socket, frame);
  const frame = (match: (row: Record<string, unknown>) => boolean) =>
    waitForValue(() => Promise.resolve(frames.find(match)));
  await once(socket, "connect");
  const id = "ack-root";
  write({
    type: "register",
    requestedId: id,
    session: { cwd: ".", model: "m" },
    parking: true,
    wakeResults: 1,
  });
  assert.equal((await frame((row) => row["type"] === "registered"))["sessionId"], id);
  const send = (address: { to: string } | { toId: string }, messageId: string) => {
    write({
      type: "send",
      ...address,
      message: { id: messageId, timestamp: 0, content: { text: "" } },
    });
    return frame((row) => row["messageId"] === messageId);
  };
  return { id, write, frame, send };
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

async function receiptRecipient(t: TestContext) {
  const recipient = new IntercomClient();
  deferCleanup(t, () => recipient.disconnect());
  await recipient.connect(
    {
      cwd: ".",
      model: "m",
      rootSessionId: receiptRoot,
      incarnation: receiptGuard.incarnation,
      applicationGuard: receiptGuard.applicationGuard,
      guardedDelivery: 1,
    },
    receiptPeer,
  );
  return recipient;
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
  const worker = new IntercomClient();
  deferCleanup(t, () => worker.disconnect());
  await worker.connect({ cwd: ".", model: "m", name: alias }, workerId);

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
  const child = new IntercomClient();
  deferCleanup(t, () => child.disconnect());
  const childId = "p".repeat(80);
  const alias = "parked-alias";
  const registration = {
    cwd: ".",
    model: "m",
    name: alias,
    rootSessionId: sender.id,
    parentSessionId: sender.id,
  };
  await child.connect(registration, childId);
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
  const sender = new IntercomClient();
  const a = new IntercomClient();
  const b = new IntercomClient();
  const session = { cwd: ".", model: "fixture" };
  deferCleanup(t, async () => {
    await Promise.all([sender.disconnect(), a.disconnect(), b.disconnect()]);
  });
  await Promise.all([sender.connect(session), a.connect(session), b.connect(session)]);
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
  const first = once(a, "session_left");
  const second = once(b, "session_left");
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
  "disconnect joins an acquiring socket and repeated close leaves no registered peer",
  { timeout: 15000 },
  async (t) => {
    isolatedAgent(t);
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {
        // Closing acquisition may reset the peer before registration.
      });
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            const message = record(value);
            if (message["type"] === "register") {
              writeMessage(socket, { type: "registered", sessionId: "closing-client" });
            } else if (message["type"] === "unregister") {
              socket.end();
            }
          },
          () => socket.destroy(),
        ),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    const client = new IntercomClient();
    client.on("error", () => {
      // This case deliberately closes acquisition before registration.
    });
    deferCleanup(t, async () => {
      await client.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    const acquired = once(server, "connection");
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
    const sockets = new Set<net.Socket>();
    const presence: number[] = [];
    const leadPaths: unknown[] = [];
    let connections = 0;
    let slowList = true;
    let holdList = false;
    let activePeer: net.Socket | undefined;
    const server = net.createServer((socket) => {
      activePeer = socket;
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => undefined);
      connections += 1;
      const current = connections;
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            const message = record(value);
            if (message["type"] === "register") {
              if (current === 1) {
                socket.write(
                  encodedFrame(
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
          },
          (error) => socket.destroy(error),
        ),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    const client = new IntercomClient({ sendTimeoutMs: 75, listTimeoutMs: 1600 });
    client.on("error", () => undefined);
    client.on("reconnect", () => client.updatePresence({ status: "must not reach old broker" }));
    deferCleanup(t, async () => {
      await client.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    await client.connect({ cwd: "/coalesced", model: "fixture" });
    assert.equal(connections, 2);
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
    const sender = new IntercomClient({ sendTimeoutMs: 12000 });
    sender.on("error", () => undefined);
    deferCleanup(t, () => sender.disconnect());
    await sender.connect({ name: "flush-sender", cwd: "/send", model: "fixture" });
    const frames: Array<Record<string, unknown>> = [];
    const raw = net.connect(prepareBrokerSocketPath());
    raw.on("error", () => undefined);
    deferCleanup(t, () => {
      raw.destroy();
    });
    raw.on(
      "data",
      createMessageReader(
        (msg) => frames.push(record(msg)),
        () => undefined,
      ),
    );
    await once(raw, "connect");
    writeMessage(raw, {
      type: "register",
      requestedId: "flush-receiver",
      session: { name: "flush-receiver", cwd: "/recv", model: "fixture" },
    });
    await waitFor(
      () => frames.some((frame) => frame["type"] === "registered"),
      "receiver registration",
    );
    raw.pause();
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
    raw.resume();
    await waitFor(
      () => frames.filter((frame) => frame["type"] === "message").length === texts.length,
      "queued message delivery",
    );
    assert.deepEqual(
      frames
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
    const sockets = new Set<net.Socket>();
    const first = Promise.withResolvers<() => void>();
    const lineage = { rootSessionId: "shared-root", parentSessionId: "shared-root" };
    const reader = { ...lineage, id: "fixture-reader", name: "reader", cwd: ".", model: "fixture" };
    const peer = { ...reader, id: "fixture-peer", name: "peer", status: "thinking" };
    let connections = 0;
    let lists = 0;
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("error", () => undefined);
      socket.on("close", () => sockets.delete(socket));
      const legacy = ++connections === 2;
      socket.on(
        "data",
        createMessageReader(
          (value) => {
            const message = record(value);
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
                  socket.write(
                    encodedFrame({ ...reply, sessions: [] }, { type: "siblings_changed" }),
                  );
                });
              } else {
                const row = { ...peer, workingOn: `revision ${lists}` };
                writeMessage(socket, { ...reply, sessions: legacy ? [reader, row] : [row] });
              }
            } else if (message["type"] === "unregister") {
              socket.end();
            }
          },
          (error) => socket.destroy(error),
        ),
      );
    });
    await new Promise<void>((resolve) => {
      server.listen(prepareBrokerSocketPath(), resolve);
    });
    const client = new IntercomClient();
    client.on("error", () => undefined);
    deferCleanup(t, async () => {
      await client.disconnect();
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    });
    await client.connect(reader, reader.id);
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
      const raw = net.connect(prepareBrokerSocketPath());
      deferCleanup(t, () => {
        raw.destroy();
      });
      const received: Record<string, unknown>[] = [];
      frames.set(negotiated, received);
      raw.on(
        "data",
        createMessageReader(
          (value) => received.push(record(value)),
          (error) => raw.destroy(error),
        ),
      );
      await once(raw, "connect");
      writeMessage(raw, {
        type: "register",
        requestedId: negotiated ? "new-reader" : "old-reader",
        session: reader,
        ...(negotiated ? { siblingChanges: 1 } : {}),
      });
      await waitFor(() => received[0]?.["type"] === "registered", "observer registration");
      assert.equal(received[0]?.["siblingChanges"], negotiated ? 1 : undefined);
      return async (requestId: string, siblings = true) => {
        writeMessage(raw, {
          type: "list",
          requestId,
          stream: true,
          ...(siblings ? { siblings, ...(negotiated ? { siblingChanges: 1 } : {}) } : {}),
        });
        await waitFor(
          () =>
            received.some((frame) => frame["requestId"] === requestId && frame["more"] !== true),
          "observer list barrier",
        );
        return received.find((frame) => frame["requestId"] === requestId)?.["sessions"];
      };
    };
    const old = await observe(false);
    const current = await observe(true);
    assert.deepEqual(await current("initial"), []);
    await old("initial");
    const peer = new IntercomClient();
    deferCleanup(t, () => peer.disconnect());
    await peer.connect({ ...reader, name: "busy-peer", status: "thinking" }, "busy-peer");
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
  const active = new IntercomClient();
  deferCleanup(t, () => active.disconnect());
  await active.connect({ cwd: "/steady", model: "fixture" });
  const silent = net.connect(prepareBrokerSocketPath());
  deferCleanup(t, () => {
    silent.destroy();
  });
  await once(silent, "close", { signal: AbortSignal.timeout(1000) });
  assert.equal((await active.listSessions())[0]?.id, active.sessionId);
});
