import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { EventEmitter, on, once } from "node:events";
import net from "node:net";
import { join } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import {
  getBrokerRuntimeDir,
  prepareBrokerSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";

async function endpoint(t: TestContext, path: string) {
  const accepted = Promise.withResolvers<net.Socket>();
  const incoming = new EventEmitter();
  const frames = on(incoming, "frame", { signal: t.signal, close: ["close"] });
  const server = net.createServer((socket) => {
    deferCleanup(t, async () => {
      if (!socket.closed) {
        const closed = once(socket, "close");
        socket.destroy();
        await closed;
      }
    });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => incoming.emit("close"));
    socket.on(
      "data",
      createMessageReader(
        (frame) => incoming.emit("frame", frame),
        (error) => socket.destroy(error),
      ),
    );
    accepted.resolve(socket);
  });
  deferCleanup(t, () => server[Symbol.asyncDispose]());
  server.listen(path);
  await once(server, "listening");
  return {
    socket: accepted.promise,
    async receive(type: string) {
      const next = await frames.next();
      assert.equal(next.done, false, `closed before receiving ${type}`);
      const event: unknown[] = next.value;
      const message = record(event[0]);
      assert.equal(message["type"], type);
      return message;
    },
  };
}

const registered = {
  type: "registered",
  sessionId: "assigned",
  brokerVersion: "1.0.0",
  guardedDelivery: 1,
  lastMessages: true,
  lastCancel: 1,
  parking: true,
};
const ticket = "candidate-ticket";
const generation = "new-generation";
const target = { to: "receiver", exact: true } as const;
const guard = {
  rootSessionId: "root",
  peerId: "receiver",
  incarnation: "run",
  applicationGuard: "application",
};

async function setup(t: TestContext) {
  const incumbent = await endpoint(t, prepareBrokerSocketPath());
  const socketPath = join(getBrokerRuntimeDir(), "c1234");
  const candidate = await endpoint(t, socketPath);
  const client = new IntercomClient({ sendTimeoutMs: 1000 }, () => 4);
  deferCleanup(t, () => client.disconnect());
  const readers = on(client, "last_request", { signal: t.signal });
  const readRequest = async () => {
    const next = await readers.next();
    assert.equal(next.done, false);
    const event: unknown[] = next.value;
    return text(record(event[0])["requestId"]);
  };
  const cwd = getBrokerRuntimeDir();
  const connecting = client.connect({ cwd, model: "fixture", rootSessionId: "root" });
  const registration = await incumbent.receive("register");
  assert.equal(registration["standby"], 1);
  const old = await incumbent.socket;
  writeMessage(old, { ...registered, hookWindow: 4 });
  await connecting;
  writeMessage(old, {
    type: "standby_offer",
    socketPath,
    ticket,
    generation,
    sessionId: "assigned",
    timeoutMs: 10_000,
  });
  assert.deepEqual(await candidate.receive("standby_attach"), {
    type: "standby_attach",
    ticket,
    generation,
    registration,
  });
  return { incumbent, candidate, client, old, next: await candidate.socket, readRequest };
}

nodeTest(
  "native warm handoff drains old receipts and dispatches only unwritten work on promotion",
  { timeout: 5000 },
  async (t) => {
    const { incumbent, candidate, client, old, next, readRequest } = await setup(t);
    const disconnects: string[] = [];
    client.on("reconnect", () => disconnects.push("reconnect"));
    client.on("disconnected", () => disconnects.push("disconnected"));
    const oversizedName = { name: "x".repeat(MAX_FRAME_SIZE_BYTES) };
    assert.throws(() => client.updatePresence(oversizedName), /Intercom message too large/);

    const admitted = client.send(target, { text: "before", messageId: "old-send", guard });
    assert.equal((await incumbent.receive("send"))["toId"], "receiver");
    const uncertain = client.send(target, {
      text: "unconfirmed",
      messageId: "uncertain-send",
      guard,
    });
    const oldUncertainty = assert.rejects(
      uncertain,
      (error: unknown) => error instanceof SendError && error.outcome.kind === "unconfirmed",
    );
    assert.equal(record((await incumbent.receive("send"))["message"])["id"], "uncertain-send");

    // These arrive in order on the incumbent before stand-by readiness on the other stream.
    writeMessage(old, { type: "standby_fence", ticket });
    writeMessage(old, {
      type: "last_request",
      requestId: "reader-id",
      from: { id: "reader", cwd: getBrokerRuntimeDir(), model: "fixture" },
      query: {},
    });
    const oldRequest = await readRequest();
    assert.equal(client.isConnected(), true);
    client.respondLast(oldRequest, { error: "old answer" });
    assert.equal((await incumbent.receive("last_response"))["requestId"], "reader-id");

    const send = client.send(target, { text: "after", messageId: "new-send", guard });
    const cancel = new AbortController();
    const cancelled = client.send(
      target,
      { text: "cancel", messageId: "cancelled-send", guard },
      cancel.signal,
    );
    cancel.abort(new Error("cancel only this send"));
    await assert.rejects(
      cancelled,
      (error: unknown) =>
        error instanceof SendError &&
        error.outcome.kind === "not-sent" &&
        /cancel only/.test(error.message),
    );
    await assert.rejects(client.listSessions(undefined, { timeoutMs: 10 }), {
      code: "list_timeout",
    });
    const discovery = client.discoverSessions();
    const parked = client.park();
    client.updatePresence({ workingOn: "first", gitBranch: "branch" });
    client.updatePresence({ workingOn: "latest", gitBranch: undefined });
    assert.throws(() => client.updatePresence(oversizedName), /Intercom message too large/);
    client.releaseMessageSlots(1);
    client.releaseMessageSlots(1);

    writeMessage(next, { type: "standby_ready", ticket, generation });
    assert.deepEqual(await incumbent.receive("standby_fenced"), { type: "standby_fenced", ticket });
    writeMessage(old, { type: "delivered", messageId: "old-send" });
    const wakeCutoff = once(client, "wakes_interrupted");
    writeMessage(old, { type: "standby_commit", ticket });
    const oldClosed = once(old, "close");
    old.end();
    assert.deepEqual(await candidate.receive("standby_cutover"), {
      type: "standby_cutover",
      ticket,
    });
    await oldClosed;
    await wakeCutoff;
    assert.equal((await admitted).delivered, true);
    await oldUncertainty;
    assert.equal(client.isConnected(), true);

    writeMessage(next, {
      ...registered,
      brokerVersion: "1.1.0",
      hookWindow: 2,
      standby: { ticket, generation },
    });
    writeMessage(next, {
      type: "last_request",
      requestId: "reader-id",
      from: { id: "reader", cwd: getBrokerRuntimeDir(), model: "fixture" },
      query: {},
    });
    assert.deepEqual(await candidate.receive("presence"), { type: "presence", messageSlots: 2 });
    assert.deepEqual(await candidate.receive("presence"), {
      type: "presence",
      workingOn: "latest",
      gitBranch: "branch",
    });
    const frame = await candidate.receive("send");
    assert.equal(frame["toId"], "receiver");
    assert.equal(record(frame["message"])["id"], "new-send");
    assert.deepEqual(record(frame["message"])["guard"], guard);
    const list = await candidate.receive("list");
    assert.equal(list["recovery"], 1);
    const recovery = { until: Date.now() + 1000, reconnecting: 1 };
    writeMessage(next, {
      type: "sessions",
      requestId: list["requestId"],
      sessions: [],
      more: false,
      recovery,
    });
    assert.deepEqual(await discovery, { sessions: [], recovery });
    await candidate.receive("park");
    writeMessage(next, { type: "parked" });
    writeMessage(next, { type: "delivered", messageId: "new-send" });
    const newRequest = await readRequest();
    client.respondLast(oldRequest, { error: "late old answer" });
    client.respondLast(newRequest, { error: "new answer" });
    assert.deepEqual(await candidate.receive("last_response"), {
      type: "last_response",
      requestId: "reader-id",
      result: { error: "new answer" },
    });
    assert.equal(await parked, true);
    assert.equal((await send).delivered, true);
    assert.equal(client.sessionId, "assigned");
    assert.equal(client.brokerVersion, "1.1.0");
    assert.deepEqual(disconnects, []);
  },
);

nodeTest(
  "native standby loss while fenced waits for explicit incumbent rollback",
  { timeout: 5000 },
  async (t) => {
    const { incumbent, client, old, next, readRequest } = await setup(t);
    writeMessage(next, { type: "standby_ready", ticket, generation });
    writeMessage(old, { type: "standby_fence", ticket });
    await incumbent.receive("standby_fenced");

    const sent = client.send(target, {
      text: "after rollback",
      messageId: "rolled-back-send",
      guard,
    });
    next.end();
    await once(next, "close");
    // The client has observed candidate EOF, but old application writes remain fenced.
    writeMessage(old, {
      type: "last_request",
      requestId: "rollback-reader",
      from: { id: "reader", cwd: getBrokerRuntimeDir(), model: "fixture" },
      query: {},
    });
    client.respondLast(await readRequest(), { error: "still incumbent" });
    assert.equal((await incumbent.receive("last_response"))["requestId"], "rollback-reader");
    writeMessage(old, { type: "standby_abort", ticket });
    const frame = await incumbent.receive("send");
    assert.equal(record(frame["message"])["id"], "rolled-back-send");
    writeMessage(old, { type: "delivered", messageId: "rolled-back-send" });
    assert.equal((await sent).delivered, true);
    assert.equal(client.brokerVersion, "1.0.0");
  },
);

nodeTest(
  "native standby loss before commitment fails over as soon as the incumbent commits",
  { timeout: 5000 },
  async (t) => {
    const { incumbent, client, old, next, readRequest } = await setup(t);
    const notifications: string[] = [];
    client.on("reconnect", () => notifications.push("reconnect"));
    client.on("disconnected", () => notifications.push("disconnected"));
    writeMessage(next, { type: "standby_ready", ticket, generation });
    writeMessage(old, { type: "standby_fence", ticket });
    await incumbent.receive("standby_fenced");

    const candidateClosed = once(next, "close", { signal: t.signal });
    next.end();
    await candidateClosed;
    writeMessage(old, {
      type: "last_request",
      requestId: "still-fenced",
      from: { id: "reader", cwd: getBrokerRuntimeDir(), model: "fixture" },
      query: {},
    });
    client.respondLast(await readRequest(), { error: "the old broker still owns this request" });
    assert.equal((await incumbent.receive("last_response"))["requestId"], "still-fenced");
    assert.equal(client.isConnected(), true);
    assert.deepEqual(notifications, []);

    const unwritten = assert.rejects(
      client.send(target, { text: "never admitted", messageId: "held-send", guard }),
      (error: unknown) =>
        error instanceof SendError &&
        error.outcome.kind === "not-sent" &&
        error.message === "Not connected",
    );
    const disconnected = once(client, "disconnected", { signal: t.signal });
    const oldClosed = once(old, "close", { signal: t.signal });
    let connectedAtCommit = true;
    client.once("wakes_interrupted", () => {
      connectedAtCommit = client.isConnected();
    });
    writeMessage(old, { type: "standby_commit", ticket });
    await unwritten;
    const event: unknown[] = await disconnected;
    assert.equal(event[1], true);
    await oldClosed;
    assert.equal(connectedAtCommit, false);
    assert.equal(client.isConnected(), false);
    assert.deepEqual(notifications, ["reconnect", "disconnected"]);
  },
);

nodeTest(
  "native warm handoff never releases queued writes to a different promoted identity",
  { timeout: 5000 },
  async (t) => {
    const { incumbent, candidate, client, old, next } = await setup(t);
    writeMessage(next, { type: "standby_ready", ticket, generation });
    writeMessage(old, { type: "standby_fence", ticket });
    await incumbent.receive("standby_fenced");

    const rejected = assert.rejects(
      client.send(target, { text: "unwritten", messageId: "must-not-send", guard }),
      (error: unknown) => error instanceof SendError && error.outcome.kind === "not-sent",
    );
    const reconnect = once(client, "reconnect");
    const disconnected = once(client, "disconnected");
    const oldClosed = once(old, "close");
    writeMessage(old, { type: "standby_commit", ticket });
    await candidate.receive("standby_cutover");
    writeMessage(next, {
      ...registered,
      sessionId: "someone-else",
      standby: { ticket, generation },
    });
    await reconnect;
    const lost: unknown[] = await disconnected;
    assert.equal(lost[1], true, "client uses the normal planned reconnect path");
    await rejected;
    await oldClosed;
    assert.equal(client.isConnected(), false);
    assert.equal(client.sessionId, null);
  },
);
