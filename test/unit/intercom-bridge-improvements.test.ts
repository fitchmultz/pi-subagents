import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { Handshakes } from "../../src/pi-intercom/bridge-admission.ts";
import { AUDIT_GENERATION_BYTES, AuditFile } from "../../src/pi-intercom/bridge-audit.ts";
import { loadConfig } from "../../src/pi-intercom/bridge-config.ts";
import { readBridgeFile, writeBridgeFile } from "../../src/pi-intercom/bridge-files.ts";
import { body as readHttpBody, reply as replyHttp } from "../../src/pi-intercom/bridge-http.ts";
import { Mailbox, MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { PersistentPresence } from "../../src/pi-intercom/bridge-presence.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { privateDatabase, stateDirectory } from "../../src/pi-intercom/bridge-storage.ts";
import { WakeOwner } from "../../src/pi-intercom/bridge-wake-owner.ts";
import { WakeState } from "../../src/pi-intercom/bridge-wake-state.ts";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { record } from "../support/assertions.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../..");

function isolatedRuntime(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join("/tmp", prefix));
  chmodSync(dir, 0o700);
  const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PI_INTERCOM_RUNTIME_DIR = dir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.PI_INTERCOM_RUNTIME_DIR;
    } else {
      process.env.PI_INTERCOM_RUNTIME_DIR = previous;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makePrivateDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  t.after(() => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Directory may already be removed.
    }
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function sampleFrom(): SessionInfo {
  return { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
}

nodeDescribe("Lane F bridge, mailbox, storage, and remote improvements", () => {
  // IMP-054
  nodeIt("WakeState.close skips idle settle, is idempotent, and guards ROLLBACK", (t) => {
    const stateDir = makePrivateDir(t, "pib-imp054-close-");
    const state = new WakeState(stateDir);
    const quotaPath = join(stateDir, "wake-quota.sqlite");

    // Idle close skips settlement writes even if the ledger file became temporarily unreadable.
    chmodSync(quotaPath, 0o644);
    try {
      state.close();
      state.close();
    } finally {
      chmodSync(quotaPath, 0o600);
    }

    // Active reservation still settles on close, and second close is a no-op.
    const active = new WakeState(stateDir);
    const reservation = active.reserve("bucket-a");
    assert.equal(reservation.kind, "reserved");
    active.close();
    active.close();
    using db = new DatabaseSync(quotaPath, { readOnly: true });
    const rows = db.prepare("SELECT settledAt FROM wake_attempts").all();
    assert.equal(rows.length, 1);
    assert.ok(typeof rows[0]?.settledAt === "number");
  });

  nodeIt("WakeState.transaction guards ROLLBACK when SQLite already rolled back", (t) => {
    const stateDir = makePrivateDir(t, "pib-imp054-rb-");
    const state = new WakeState(stateDir);
    try {
      using raw = new DatabaseSync(join(stateDir, "wake-quota.sqlite"));
      raw.exec(`CREATE TRIGGER abort_rollback BEFORE INSERT ON wake_attempts
        BEGIN SELECT RAISE(ROLLBACK, 'forced rollback'); END`);
      assert.throws(() => state.reserve("bucket-rb"), /forced rollback/);
    } finally {
      state.close();
    }
  });

  nodeIt("WakeOwner removes its lock file when BEGIN EXCLUSIVE fails", (t) => {
    const stateDir = makePrivateDir(t, "pib-imp054-owner-");
    const execMock = t.mock.method(DatabaseSync.prototype, "exec");
    execMock.mock.mockImplementationOnce(() => {
      throw new Error("lock failed");
    }, 1);
    assert.throws(() => new WakeOwner(stateDir), /lock failed/);
    assert.deepEqual(
      readdirSync(stateDir).filter((name) => name.endsWith(".lock")),
      [],
      "failed WakeOwner construction must not leak a .lock file",
    );
  });

  // IMP-055
  nodeIt(
    "Session.send classifies SendError not-sent as 503 broker_unavailable and preserves connected sessions on packet failure",
    async (t) => {
      isolatedRuntime(t, "pi-imp055-");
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
              if (msg.type === "register") {
                writeMessage(socket, {
                  type: "registered",
                  brokerVersion: "1",
                  sessionId: msg.requestedId,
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
      sendMock.mock.mockImplementationOnce(() =>
        Promise.reject(
          new SendError({ kind: "not-sent", messageId: "m-pkt" }, new Error("Invalid format")),
        ),
      );
      await assert.rejects(
        () => s1.send("peer-1", "hi", context(), { messageId: "m-pkt" }),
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
          assert.equal(error.details.deliveryUnknown, false);
          return true;
        },
      );
      assert.equal(s1.closing, true, "disconnected session closes on not-sent error");
      isConnMock.mock.restore();

      // 3. Unconfirmed SendError: 504 send_unconfirmed, deliveryUnknown: true, session closes.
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
      assert.equal(s2.closing, true);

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
    },
  );

  // IMP-056
  nodeIt(
    "AuditFile preserves PATH.1 when rotation fails on 0400/0500 dir, preserves concurrent writers on partial write, and rejects FIFOs",
    (t) => {
      const dir = makePrivateDir(t, "pib-imp056-audit-");
      const auditPath = join(dir, "audit.jsonl");
      const prevPath = `${auditPath}.1`;
      writeFileSync(prevPath, "previous-generation-sentinel\n", { mode: 0o600 });
      const audit = new AuditFile(auditPath);

      // Fill close to rotation threshold, then remove write/search perms so rename fails
      // with EACCES — must preserve PATH.1 and fall back to appending to the open descriptor.
      const bigLine = `${"x".repeat(1024 * 1024 - 1)}\n`;
      for (let i = 0; i < 8; i++) {
        assert.equal(audit.write(bigLine), true);
      }
      for (const mode of [0o500, 0o400]) {
        chmodSync(dir, mode);
        try {
          assert.equal(audit.write(`trigger-rotate-mode-${mode.toString(8)}-🚀\n`), true);
        } finally {
          chmodSync(dir, 0o700);
        }
      }
      assert.equal(
        readFileSync(prevPath, "utf8"),
        "previous-generation-sentinel\n",
        "failed rotation must not clobber PATH.1",
      );
      assert.ok(readFileSync(auditPath).byteLength > AUDIT_GENERATION_BYTES);

      // Two concurrent AuditFile writers sharing a path: partial writeSync + ENOSPC on writerA
      // must NOT truncate writerB's appended record, and writerA's next record starts on its own valid JSONL line.
      const sharedPath = join(dir, "shared-partial.jsonl");
      const writerA = new AuditFile(sharedPath);
      const writerB = new AuditFile(sharedPath);
      assert.equal(writerA.write('{"event":"first"}\n'), true);
      const originalWriteSync = fs.writeSync;
      let writerACalls = 0;
      let writerBFired = false;
      const writeMock = t.mock.method(
        fs,
        "writeSync",
        (fd: number, data: NodeJS.ArrayBufferView, offset?: number, length?: number): number => {
          if (fd > 2 && !writerBFired) {
            writerACalls++;
            if (writerACalls === 1) {
              return originalWriteSync(fd, data, offset ?? 0, Math.min(6, length ?? 6));
            }
            if (writerACalls === 2) {
              // Concurrent writer B appends a complete record before writer A hits ENOSPC.
              writerBFired = true;
              assert.equal(writerB.write('{"event":"concurrent-b"}\n'), true);
              throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
            }
          }
          return originalWriteSync(fd, data, offset, length);
        },
      );
      syncBuiltinESMExports();
      try {
        assert.equal(writerA.write('{"event":"partial-fail"}\n'), false);
      } finally {
        writeMock.mock.restore();
        syncBuiltinESMExports();
      }
      assert.equal(writerA.write('{"event":"after-partial"}\n'), true);
      const rawContent = readFileSync(sharedPath, "utf8");
      assert.ok(
        rawContent.includes('{"event":"concurrent-b"}\n'),
        "partial write failure on writerA must never truncate concurrent writerB's record",
      );
      const parsedLines = rawContent
        .split("\n")
        .filter((line) => line.length > 0)
        .flatMap((line) => {
          try {
            return [record(JSON.parse(line))];
          } catch {
            return [];
          }
        });
      assert.deepEqual(
        parsedLines.filter((entry) => entry.event === "first" || entry.event === "after-partial"),
        [{ event: "first" }, { event: "after-partial" }],
        "next event after partial write must be valid standalone JSONL",
      );

      // Non-blocking FIFO guard (never hangs).
      const fifoPath = join(dir, "audit.fifo");
      execFileSync("mkfifo", ["-m", "0600", fifoPath]);
      assert.throws(() => new AuditFile(fifoPath));
    },
  );

  nodeIt(
    "bridge-protocol log counts partial write ENOSPC as lost and emits valid standalone JSONL",
    (t) => {
      const dir = makePrivateDir(t, "pib-imp056-partial-lost-");
      const auditPath = join(dir, "partial-lost.jsonl");
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { auditTo, log } from "./src/pi-intercom/bridge-protocol.ts";

        const path = ${JSON.stringify(auditPath)};
        auditTo(path);
        log("before");
        const origWrite = fs.writeSync;
        let calls = 0;
        fs.writeSync = function (fd, data, offset, length) {
          if (fd > 2) {
            calls++;
            if (calls === 1) {
              return origWrite(fd, data, offset ?? 0, Math.min(8, length ?? 8));
            }
            if (calls === 2) {
              throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
            }
          }
          return origWrite(fd, data, offset, length);
        };
        syncBuiltinESMExports();
        log("fails-mid-write");
        fs.writeSync = origWrite;
        syncBuiltinESMExports();
        log("recovered");
        const rawLines = fs.readFileSync(path, "utf8").split("\\n").filter(Boolean);
        const parsed = [];
        for (const line of rawLines) {
          try {
            parsed.push(JSON.parse(line));
          } catch {
            // Partial fragment line from the failed mid-write event.
          }
        }
        assert.deepEqual(
          parsed.map((entry) => entry.event),
          ["before", "recovered", "log_overflow"],
        );
        const overflow = parsed.find((entry) => entry.event === "log_overflow");
        assert.equal(overflow.lostEvents, 1);
        console.log("ok");
      `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");
    },
  );

  nodeIt("bridge-protocol log retains lostEvents when log_overflow write fails", (t) => {
    const dir = makePrivateDir(t, "pib-imp056-overflow-");
    const auditPath = join(dir, "audit.jsonl");
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        import { readFileSync } from "node:fs";
        import { AuditFile } from "./src/pi-intercom/bridge-audit.ts";
        import { auditTo, log } from "./src/pi-intercom/bridge-protocol.ts";

        const path = ${JSON.stringify(auditPath)};
        auditTo(path);
        const origWrite = AuditFile.prototype.write;
        let step = 0;
        AuditFile.prototype.write = function (line) {
          step++;
          // Fail first 3 events (lost=3), allow 4th event, fail 5th (log_overflow), then succeed.
          if (step <= 3 || step === 5) return false;
          return origWrite.call(this, line);
        };
        log("e1");
        log("e2");
        log("e3");
        log("e4"); // succeeds, overflow fails -> lost stays 3!
        log("e5"); // succeeds, overflow succeeds -> reports lostEvents: 3!
        const lines = readFileSync(path, "utf8").trim().split("\\n").map(l => JSON.parse(l));
        const overflow = lines.find(l => l.event === "log_overflow");
        assert.ok(overflow !== undefined, "expected log_overflow entry");
        assert.equal(overflow.lostEvents, 3);
        console.log("ok");
      `,
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.equal(out.trim(), "ok");
  });

  // IMP-057
  nodeIt(
    "readBridgeFile guards FIFOs and bounds reads; writeBridgeFile cleans up only on failure",
    (t) => {
      const dir = makePrivateDir(t, "pib-imp057-files-");
      const fifoPath = join(dir, "pipe.fifo");
      execFileSync("mkfifo", ["-m", "0600", fifoPath]);
      assert.throws(() => readBridgeFile(fifoPath, false, 1024), /bounded regular file/);

      // Multi-chunk (>64 KiB) read at exact limit succeeds.
      const bigPath = join(dir, "big.bin");
      const bigData = Buffer.alloc(70_000, 0x61);
      writeBridgeFile(bigPath, bigData, 0o600);
      assert.deepEqual(readBridgeFile(bigPath, true, 70_000), bigData);
      assert.throws(() => readBridgeFile(bigPath, true, 69_999), /bounded regular file/);
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        [],
      );

      // Failed rename (target is a directory) cleans up temporary file.
      const dirTarget = join(dir, "dir-target");
      mkdirSync(dirTarget);
      assert.throws(() => writeBridgeFile(dirTarget, "data", 0o600));
      assert.deepEqual(
        readdirSync(dir).filter((name) => name.endsWith(".tmp")),
        [],
        "failed writeBridgeFile must remove its temporary file",
      );
    },
  );

  // IMP-058 & IMP-059 & IMP-060
  nodeIt(
    "persistent Mailbox.ack uses conditional tombstones, scopes wake_rejection cleanup, and rolls back atomically",
    (t) => {
      const stateDir = makePrivateDir(t, "pib-imp058-ack-");
      const fp = "AB".repeat(32);
      const mailbox = new Mailbox(stateDir, fp, true);
      t.after(() => mailbox.close());
      const from = sampleFrom();
      for (const id of ["m1", "m2", "m3"]) {
        assert.equal(
          mailbox.add({ from, message: { id, timestamp: Date.now(), content: { text: id } } }),
          "stored",
        );
        assert.equal(mailbox.rejectUnclassified(id), false);
      }
      // Ack m2, missing, m1, duplicate m2 -> order preserved, deduped, m3 rejection kept!
      assert.deepEqual(mailbox.ack(["m2", "missing", "m1", "m2"]), { acked: ["m2", "m1"] });
      assert.equal(
        mailbox.add({
          from,
          message: { id: "m1", timestamp: Date.now(), content: { text: "replay" } },
        }),
        "duplicate",
        "replay tombstone must remain",
      );
      const dbPath = join(stateDir, `${fp}.sqlite`);
      using db = new DatabaseSync(dbPath);
      const tombstones = db
        .prepare(
          "SELECT id, acked, notified, envelope, bytes FROM mailbox WHERE id IN ('m1','m2') ORDER BY id",
        )
        .all()
        .map((row) => Object.assign({}, row));
      assert.deepEqual(tombstones, [
        { id: "m1", acked: 1, notified: 1, envelope: null, bytes: 0 },
        { id: "m2", acked: 1, notified: 1, envelope: null, bytes: 0 },
      ]);
      const remainingRejections = db
        .prepare("SELECT id, attempts FROM wake_rejections")
        .all()
        .map((row) => Object.assign({}, row));
      assert.deepEqual(
        remainingRejections,
        [{ id: "m3", attempts: 1 }],
        "only acked IDs may be deleted from wake_rejections",
      );

      // Atomic rollback on UPDATE OF acked trigger.
      assert.equal(
        mailbox.add({
          from,
          message: { id: "m4", timestamp: Date.now(), content: { text: "m4" } },
        }),
        "stored",
      );
      db.exec(`CREATE TRIGGER fail_ack BEFORE UPDATE OF acked ON mailbox
        WHEN OLD.id='m4' BEGIN SELECT RAISE(ABORT, 'ack blocked'); END`);
      assert.throws(() => mailbox.ack(["m3", "m4"]), /storage operation failed/);
      assert.deepEqual(
        mailbox.page(0, 10).messages.map((m) => m.message.id),
        ["m3", "m4"],
        "rolled-back ACK must keep m3 and m4 pending",
      );
      assert.deepEqual(
        db
          .prepare("SELECT id, attempts FROM wake_rejections")
          .all()
          .map((row) => Object.assign({}, row)),
        [{ id: "m3", attempts: 1 }],
      );

      // Malformed stored envelope must fail with mailbox_storage_failed and roll back the entire ACK group.
      db.exec("DROP TRIGGER fail_ack");
      db.exec("UPDATE mailbox SET envelope='not-valid-json' WHERE id='m4'");
      assert.throws(
        () => mailbox.ack(["m3", "m4"]),
        (error: unknown) => error instanceof Fault && error.code === "mailbox_storage_failed",
      );
      const stillUnacked = db
        .prepare(
          "SELECT id, acked, envelope IS NOT NULL AS hasEnvelope FROM mailbox WHERE id IN ('m3','m4') ORDER BY id",
        )
        .all()
        .map((row) => Object.assign({}, row));
      assert.deepEqual(
        stillUnacked,
        [
          { id: "m3", acked: 0, hasEnvelope: 1 },
          { id: "m4", acked: 0, hasEnvelope: 1 },
        ],
        "malformed envelope in ACK group must roll back m3 and leave both unacked",
      );
      assert.deepEqual(
        db
          .prepare("SELECT id, attempts FROM wake_rejections")
          .all()
          .map((row) => Object.assign({}, row)),
        [{ id: "m3", attempts: 1 }],
      );
    },
  );

  nodeIt(
    "MailboxPool normalizes fingerprints, NOT EXISTS uses wake_rejections PK, and Mailbox.transaction guards ROLLBACK",
    (t) => {
      const stateDir = makePrivateDir(t, "pib-imp059-");
      const pool = new MailboxPool(stateDir);
      const lowerColon = Array<string>(32).fill("ab").join(":");
      const upperPlain = "AB".repeat(32);
      const leaseA = pool.acquire(lowerColon, true);
      const leaseB = pool.acquire(upperPlain, true);
      assert.equal(
        leaseA.mailbox,
        leaseB.mailbox,
        "colon/lowercase and plain uppercase fingerprints must share one Mailbox instance",
      );

      // Park one message via 5 unclassified rejections, keep another pending.
      const from = sampleFrom();
      assert.equal(
        leaseA.mailbox.add({
          from,
          message: { id: "parked", timestamp: Date.now(), content: { text: "p" } },
        }),
        "stored",
      );
      assert.equal(
        leaseA.mailbox.add({
          from,
          message: { id: "live", timestamp: Date.now(), content: { text: "l" } },
        }),
        "stored",
      );
      for (let i = 0; i < 4; i++) {
        assert.equal(leaseA.mailbox.rejectUnclassified("parked"), false);
      }
      assert.equal(leaseA.mailbox.rejectUnclassified("parked"), true);
      assert.deepEqual(
        leaseA.mailbox.pendingNotifications().messages.map((m) => m.message.id),
        ["live"],
      );

      const dbPath = join(stateDir, `${upperPlain}.sqlite`);
      using db = new DatabaseSync(dbPath);
      const plan = db
        .prepare(
          "EXPLAIN QUERY PLAN SELECT sequence,bytes,receivedAt,acked,notified,envelope FROM mailbox WHERE notified=0 AND NOT EXISTS (SELECT 1 FROM wake_rejections r WHERE r.id = mailbox.id AND r.attempts>=5) AND sequence>0 ORDER BY sequence LIMIT 10",
        )
        .all()
        .map((r) => String(r.detail))
        .join("\n");
      assert.match(plan, /SEARCH r USING INDEX sqlite_autoindex_wake_rejections_1/);

      // Auto-rollback trigger must not throw "cannot rollback - no transaction is active".
      db.exec(`CREATE TRIGGER rb_ack BEFORE UPDATE OF acked ON mailbox
        WHEN OLD.id='live' BEGIN SELECT RAISE(ROLLBACK, 'auto rolled back'); END`);
      assert.throws(() => leaseA.mailbox.ack(["live"]), /Mailbox storage operation failed/);
      db.exec("DROP TRIGGER rb_ack");

      assert.equal(leaseA.release(), 0);
      assert.equal(leaseB.mailbox.page(0, 10).messages.length, 2);
      assert.equal(leaseB.release(), 0);
    },
  );

  nodeIt(
    "volatile Mailbox.readPage avoids JSON round-tripping and volatile ack preserves order",
    (t) => {
      const mailbox = new Mailbox(undefined, "AA".repeat(32), false);
      t.after(() => mailbox.close());
      const from = sampleFrom();
      for (const id of ["v1", "v2", "v3"]) {
        assert.equal(
          mailbox.add({ from, message: { id, timestamp: 1000, content: { text: `msg-${id}` } } }),
          "stored",
        );
      }
      const stringifyMock = t.mock.method(JSON, "stringify");
      const parseMock = t.mock.method(JSON, "parse");
      const page1 = mailbox.page(0, 2);
      assert.equal(
        stringifyMock.mock.callCount(),
        0,
        "volatile readPage must not call JSON.stringify",
      );
      assert.equal(parseMock.mock.callCount(), 0, "volatile readPage must not call JSON.parse");
      assert.deepEqual(
        page1.messages.map((e) => e.message.id),
        ["v1", "v2"],
      );
      assert.equal(page1.hasMore, true);
      const page2 = mailbox.page(Number(page1.nextCursor), 2);
      assert.deepEqual(
        page2.messages.map((e) => e.message.id),
        ["v3"],
      );
      assert.equal(page2.hasMore, false);
      assert.deepEqual(mailbox.ack(["v3", "missing", "v1", "v3"]), { acked: ["v3", "v1"] });
      assert.deepEqual(
        mailbox.page(0, 10).messages.map((e) => e.message.id),
        ["v2"],
      );
    },
  );

  // IMP-061
  nodeIt(
    "bridge-http computes exact UTF-8 byte Content-Length and concatenates multi-chunk bodies",
    async (t) => {
      let receivedBody: unknown;
      let dataEvents = 0;
      const server = createHttpServer((req: IncomingMessage, res: ServerResponse) => {
        req.on("data", () => {
          dataEvents++;
        });
        void readHttpBody(req, new AbortController().signal).then(
          (parsed) => {
            receivedBody = parsed;
            replyHttp(res, "req-utf8", 200, { ok: true, greeting: "café 🚀" });
          },
          () => {
            res.statusCode = 500;
            res.end();
          },
        );
      });
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(
        () =>
          new Promise<void>((resolveClose) => {
            server.close(() => {
              resolveClose();
            });
          }),
      );
      const addr = server.address();
      assert.ok(addr !== null && typeof addr !== "string");

      // Stream multiple HTTP chunks without Content-Length, splitting a 4-byte UTF-8 emoji across chunks.
      const encoded = Buffer.from(JSON.stringify({ text: "héllo 🌍" }), "utf8");
      const splitA = Math.floor(encoded.byteLength / 3);
      const splitB = encoded.byteLength - 4;
      const response = await new Promise<{
        readonly status: number | undefined;
        readonly contentLength: string | undefined;
        readonly body: Buffer;
      }>((resolveResponse, rejectResponse) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port: addr.port,
            method: "POST",
            path: "/",
            headers: { "Content-Type": "application/json; charset=utf-8" },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolveResponse({
                status: res.statusCode,
                contentLength: res.headers["content-length"],
                body: Buffer.concat(chunks),
              });
            });
            res.on("error", rejectResponse);
          },
        );
        req.on("error", rejectResponse);
        void (async () => {
          req.write(encoded.subarray(0, splitA));
          await delay(15);
          req.write(encoded.subarray(splitA, splitB));
          await delay(15);
          req.end(encoded.subarray(splitB));
        })().catch(rejectResponse);
      });
      assert.ok(dataEvents >= 2, `expected multiple HTTP data chunks, got ${dataEvents}`);
      assert.equal(response.status, 200);
      assert.equal(Number(response.contentLength), response.body.byteLength);
      assert.deepEqual(JSON.parse(response.body.toString("utf8")), {
        ok: true,
        greeting: "café 🚀",
        requestId: "req-utf8",
      });
      assert.deepEqual(receivedBody, { text: "héllo 🌍" });
    },
  );

  nodeIt("bridge-config and bridge-presence reject invalid UTF-8 fatally", (t) => {
    const dir = makePrivateDir(t, "pib-imp061-utf8-");
    const envFile = join(dir, "wake.env");
    writeFileSync(
      envFile,
      Buffer.concat([
        Buffer.from("GROK_WAKE_WEBHOOK_URL=https://example.com/hook\nGROK_WAKE_WEBHOOK_KEY="),
        Buffer.from([0xff, 0xfe]),
        Buffer.from("\n"),
      ]),
      { mode: 0o600 },
    );
    const cfgPath = join(dir, "config.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        port: 0,
        ca: join(dir, "ca.pem"),
        cert: join(dir, "cert.pem"),
        key: join(dir, "key.pem"),
        stateDir: dir,
        clients: [
          {
            fingerprint256: "AA".repeat(32),
            name: "bot",
            cwd: dir,
            wake: { envFile },
          },
        ],
      }),
      { mode: 0o600 },
    );
    assert.throws(() => loadConfig(cfgPath), TypeError);

    const fp = "BB".repeat(32);
    const proofPath = join(dir, `presence-${fp}.json`);
    writeFileSync(
      proofPath,
      Buffer.concat([
        Buffer.from(`{"fingerprint":"${fp}","expires":${Date.now() + 60_000},"name":"`),
        Buffer.from([0xff, 0xfe]),
        Buffer.from('"}'),
      ]),
      { mode: 0o600 },
    );
    const restored: string[] = [];
    const presence = new PersistentPresence({
      stateDir: dir,
      clients: () => new Map([[fp, { fingerprint256: fp, name: "bot", cwd: dir }]]),
      connect: () => Promise.resolve(),
      restored: (identity) => restored.push(identity.name),
    });
    t.after(() => presence.stop());
    assert.deepEqual(restored, [], "invalid UTF-8 presence proof must be ignored");
  });

  nodeIt(
    "bridge-storage checks isAbsolute before lstatSync and validates sidecar files without TOCTOU",
    (t) => {
      assert.throws(
        () => stateDirectory("relative/nonexistent/path"),
        /stateDir must be an absolute owned directory/,
      );
      const dir = makePrivateDir(t, "pib-imp061-storage-");
      const { db } = privateDatabase(dir, "ok.sqlite");
      db.close();

      // Symlinked -journal still fails closed.
      symlinkSync("/etc/hosts", join(dir, "ok.sqlite-journal"));
      assert.throws(() => privateDatabase(dir, "ok.sqlite"));
      rmSync(join(dir, "ok.sqlite-journal"));

      // World-readable -wal still fails closed.
      writeFileSync(join(dir, "ok.sqlite-wal"), "", { mode: 0o644 });
      assert.throws(() => privateDatabase(dir, "ok.sqlite"), /mode 0600/);
    },
  );

  nodeIt(
    "Handshakes.clear generation guard prevents stale socket close from evicting replacement",
    (t) => {
      const handshakes = new Handshakes();
      const logs: string[] = [];
      const originalWrite = process.stdout.write.bind(process.stdout);
      const stdoutMock = t.mock.method(
        process.stdout,
        "write",
        (chunk: string | Uint8Array): boolean => {
          const text = typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
          if (text.startsWith('{"timestamp":')) {
            logs.push(text);
            return true;
          }
          return originalWrite(chunk);
        },
      );
      try {
        const fakeSocket = (bytesRead: number): TLSSocket => {
          const socket = new TLSSocket(new PassThrough());
          Object.defineProperties(socket, {
            remoteAddress: { value: "127.0.0.1", configurable: true },
            remotePort: { value: 54321, configurable: true },
            bytesRead: { value: bytesRead, configurable: true },
          });
          t.after(() => socket.destroy());
          return socket;
        };

        const oldSocket = fakeSocket(128);
        handshakes.opened(oldSocket);
        handshakes.clear();
        const newSocket = fakeSocket(64);
        handshakes.opened(newSocket);

        // Deferred close from pre-clear socket must not log or evict newSocket.
        oldSocket.emit("close");
        assert.equal(logs.length, 0);

        // Replacement socket is still tracked, so failed() records its rejection.
        handshakes.failed(
          Object.assign(new Error("tls fail"), { code: "ERR_TLS_TEST" }),
          newSocket,
        );
        assert.equal(logs.length, 1);
        assert.match(logs[0] ?? "", /"reason":"ERR_TLS_TEST"/);
      } finally {
        stdoutMock.mock.restore();
      }
    },
  );

  // IMP-062
  nodeIt(
    "RemoteDevices.send fails fast with SendError not-sent when sender.sessionId is null",
    async () => {
      const devices = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
      let listCalls = 0;
      const sender = {
        sessionId: null,
        listSessions: () => {
          listCalls++;
          return Promise.resolve([]);
        },
      };
      const target = devices.address("peer@far");
      assert.ok(target !== undefined && target.kind === "remote");
      await assert.rejects(
        () => devices.send(sender, target, { options: { text: "hello", messageId: "m-null" } }),
        (error: unknown) => {
          assert.ok(error instanceof SendError);
          assert.deepEqual(error.outcome, { kind: "not-sent", messageId: "m-null" });
          return true;
        },
      );
      assert.equal(listCalls, 0, "must not call listSessions when sessionId is null");
    },
  );

  nodeIt("remote-cli answer preserves RecoveryError.code on ambiguous last target", async (t) => {
    const runtimeDir = isolatedRuntime(t, "pi-imp062-rcli-");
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
            if (msg.type === "register") {
              writeMessage(socket, {
                type: "registered",
                brokerVersion: "1",
                sessionId: "relay-last",
                lastMessages: true,
              });
            } else if (msg.type === "list") {
              writeMessage(socket, {
                type: "sessions",
                requestId: msg.requestId,
                sessions: [
                  { id: "peer-1", name: "Dup", cwd: "/a", model: "fixture" },
                  { id: "peer-2", name: "Dup", cwd: "/b", model: "fixture" },
                ],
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

    const child = spawn(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
      cwd: REPO_ROOT,
      env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stdin.end(
      JSON.stringify({
        version: 1,
        command: "last",
        origin: "home",
        to: "Dup",
        query: { limit: 100 },
      }),
    );
    const closed: readonly unknown[] = await once(child, "close");
    assert.equal(closed[0], 1);
    const reply = record(JSON.parse(stdout));
    assert.equal(reply.code, "ambiguous_target");
    assert.match(String(reply.error), /matches multiple sessions/i);
  });
});
