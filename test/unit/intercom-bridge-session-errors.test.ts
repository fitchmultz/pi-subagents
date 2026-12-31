import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { test as nodeIt } from "node:test";
import { Mailbox, MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { record } from "../support/assertions.ts";
import {
  isolatedRuntime,
  makePrivateDir,
  sampleFrom,
} from "../support/intercom-bridge-improvements.ts";

nodeIt("bridge send distinguishes not-sent, unconfirmed, and cancelled requests", async (t) => {
  isolatedRuntime(t, "pib-send-");
  const socketPath = getBrokerSocketPath();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on(
      "data",
      createMessageReader(
        (frame) => {
          const msg = record(frame);
          if (msg["type"] === "register") {
            writeMessage(socket, {
              type: "registered",
              brokerVersion: "1",
              sessionId: msg["requestedId"],
            });
          }
        },
        () => socket.destroy(),
      ),
    );
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    for (const s of sockets) {
      s.destroy();
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  });

  const makeSession = () =>
    new Session(
      {
        allowed: () => true,
        lost: () => undefined,
        retired: () => undefined,
        losses: () => 0,
      },
      { fingerprint256: "AA".repeat(32), name: "bot", cwd: "/tmp" },
      Date.now() + 3_600_000,
    );
  const context = (signal = new AbortController().signal) => ({
    signal,
    requestId: "req-1",
    onEmptyInboxTimeout: () => undefined,
    onPeer: () => undefined,
  });

  // 1. Packet validation failure (not-sent while connected): 503, deliveryUnknown: false, session stays open.
  const s1 = makeSession();
  t.after(async () => {
    s1.close(new Fault(503, "shutdown", "done"));
    await s1.settled();
  });
  await s1.connect();
  const sendMock = t.mock.method(IntercomClient.prototype, "send");
  await assert.rejects(
    () => s1.send("peer-1\n", "hi", context(), { messageId: "m-pkt" }),
    (error: unknown) => {
      assert.ok(error instanceof Fault);
      assert.equal(error.status, 503);
      assert.equal(error.code, "broker_unavailable");
      assert.deepEqual(error.details, {
        id: "m-pkt",
        deliveryUnknown: false,
        accepted: false,
        delivered: false,
      });
      return true;
    },
  );
  assert.equal(s1.closing, false, "connected session stays open on packet-validation error");

  // 2. Disconnected not-sent: 503, deliveryUnknown: false, session closes.
  const isConnMock = t.mock.method(IntercomClient.prototype, "isConnected", () => false);
  sendMock.mock.mockImplementationOnce(() =>
    Promise.reject(
      new SendError({ kind: "not-sent", messageId: "m-disc" }, new Error("Not connected")),
    ),
  );
  await assert.rejects(
    () => s1.send("peer-1", "hi", context(), { messageId: "m-disc" }),
    (error: unknown) => {
      assert.ok(error instanceof Fault);
      assert.equal(error.status, 503);
      assert.equal(error.code, "broker_unavailable");
      assert.equal(error.details["deliveryUnknown"], false);
      return true;
    },
  );
  assert.equal(s1.closing, true, "disconnected session closes on not-sent error");
  isConnMock.mock.restore();

  // 3. An acknowledgement timeout is unconfirmed but does not close the session.
  const s2 = makeSession();
  t.after(async () => {
    s2.close(new Fault(503, "shutdown", "done"));
    await s2.settled();
  });
  await s2.connect();
  sendMock.mock.mockImplementationOnce(() =>
    Promise.reject(
      new SendError({ kind: "unconfirmed", messageId: "m-unc" }, new Error("Send timeout")),
    ),
  );
  await assert.rejects(
    () => s2.send("peer-1", "hi", context(), { messageId: "m-unc" }),
    (error: unknown) => {
      assert.ok(error instanceof Fault);
      assert.equal(error.status, 504);
      assert.equal(error.code, "send_unconfirmed");
      assert.deepEqual(error.details, { id: "m-unc", deliveryUnknown: true });
      return true;
    },
  );
  assert.equal(s2.closing, false);

  // 4. Aborted signal rethrows abort error.
  const s3 = makeSession();
  t.after(async () => {
    s3.close(new Fault(503, "shutdown", "done"));
    await s3.settled();
  });
  await s3.connect();
  const abortController = new AbortController();
  const abortReason = new Error("caller aborted");
  sendMock.mock.mockImplementationOnce(() => {
    abortController.abort(abortReason);
    return Promise.reject(new Error("aborted"));
  });
  await assert.rejects(
    () => s3.send("peer-1", "hi", context(abortController.signal), { messageId: "m-ab" }),
    (error: unknown) => error === abortReason,
  );
});

nodeIt(
  "failed bridge disconnect releases mailbox leases and reports discarded mail without retiring the identity",
  async (t) => {
    const stateDir = makePrivateDir(t, "pib-retire-");
    const fp = "B".repeat(64);
    const pool = new MailboxPool(stateDir);
    let releaseCount = 0;
    let lostCount = 0;
    let retiredCalls = 0;

    const disconnectMock = t.mock.method(IntercomClient.prototype, "disconnect", () =>
      Promise.reject(new Error("disconnect-boom")),
    );
    try {
      // Persistent pooled mailbox: releaseInbox drops MailboxPool refcount even on disconnect failure.
      const session = new Session(
        {
          stateDir,
          acquireMailbox: (mailboxFp, notifications) => {
            const lease = pool.acquire(mailboxFp, notifications);
            return {
              mailbox: lease.mailbox,
              release: () => {
                releaseCount++;
                return lease.release();
              },
            };
          },
          allowed: () => true,
          lost: (_fp, count = 1) => {
            lostCount += count;
          },
          retired: () => {
            retiredCalls++;
          },
          losses: () => lostCount,
        },
        { fingerprint256: fp, name: "bot", cwd: stateDir },
        Date.now() + 60_000,
      );
      session.close(new Fault(503, "shutdown", "Shutdown."));
      const outcome = await session.settled();
      assert.deepEqual(outcome, { kind: "failed" });
      assert.equal(retiredCalls, 0, "failed retirement must stay fail-closed");
      assert.equal(releaseCount, 1, "inbox lease must be released despite disconnect failure");

      // Volatile mailbox: discarded unread count is reported via owner.lost() despite disconnect failure.
      let volatileLost = 0;
      const inbox = new Mailbox(undefined, "C".repeat(64));
      const volatileSession = new Session(
        {
          allowed: () => true,
          acquireMailbox: () => ({ mailbox: inbox, release: () => inbox.close() }),
          lost: (_fp, count = 1) => {
            volatileLost += count;
          },
          retired: () => {
            retiredCalls++;
          },
          losses: () => volatileLost,
        },
        { fingerprint256: "C".repeat(64), name: "volatile-bot", cwd: stateDir },
        Date.now() + 60_000,
      );
      assert.equal(
        inbox.add({
          from: sampleFrom(),
          message: { id: "m-lost-1", timestamp: Date.now(), content: { text: "hi" } },
        }),
        "stored",
      );
      volatileSession.close(new Fault(503, "shutdown", "Shutdown."));
      assert.deepEqual(await volatileSession.settled(), { kind: "failed" });
      assert.equal(volatileLost, 1, "discarded inbox count must be reported via owner.lost");
      assert.equal(retiredCalls, 0);
    } finally {
      disconnectMock.mock.restore();
    }
  },
);
