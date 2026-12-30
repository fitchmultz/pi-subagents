import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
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
import { basename, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { PassThrough } from "node:stream";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { TLSSocket } from "node:tls";
import { Handshakes } from "../../src/pi-intercom/bridge-admission.ts";
import { AUDIT_GENERATION_BYTES, AuditFile } from "../../src/pi-intercom/bridge-audit.ts";
import { loadConfig } from "../../src/pi-intercom/bridge-config.ts";
import { readBridgeFile, writeBridgeFile } from "../../src/pi-intercom/bridge-files.ts";
import { body as readHttpBody, reply as replyHttp } from "../../src/pi-intercom/bridge-http.ts";
import { Mailbox, MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { PersistentPresence } from "../../src/pi-intercom/bridge-presence.ts";
import { Fault, label } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import {
  privateDatabase,
  privateFile,
  stateDirectory,
} from "../../src/pi-intercom/bridge-storage.ts";
import { WakeOwner, stoppedWakeOwner } from "../../src/pi-intercom/bridge-wake-owner.ts";
import { WakeState } from "../../src/pi-intercom/bridge-wake-state.ts";
import { WakeDeliveries } from "../../src/pi-intercom/bridge-wake.ts";
import { IntercomClient, SendError } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { record, text as textValue } from "../support/assertions.ts";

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

function makeWritableTree(dir: string): void {
  try {
    chmodSync(dir, 0o700);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        makeWritableTree(join(dir, entry.name));
      }
    }
  } catch {
    // Directory may already be removed.
  }
}

function makeInstalledPackageFixture(home: string, version: string, commit: string): string {
  const pkgRoot = join(home, "consumer/node_modules/@fitchmultz/pi-subagents");
  mkdirSync(pkgRoot, { recursive: true });
  cpSync(join(REPO_ROOT, "dist"), join(pkgRoot, "dist"), { recursive: true });
  cpSync(join(REPO_ROOT, "node_modules/semver"), join(pkgRoot, "node_modules/semver"), {
    recursive: true,
  });
  writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({
      type: "module",
      name: "@fitchmultz/pi-subagents",
      version,
      dependencies: { semver: "^7" },
    }),
  );
  writeFileSync(join(pkgRoot, ".git-commit"), commit);
  return pkgRoot;
}

function makePrivateDir(t: TestContext, prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(dir, 0o700);
  t.after(() => {
    makeWritableTree(dir);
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

nodeDescribe("Batch B5 intercom-bridge improvements", () => {
  // B5-01
  nodeIt("bridge server sets connectionsCheckingInterval to 1000ms", (t) => {
    const dir = makePrivateDir(t, "pib-b501-");
    const runtimeDir = isolatedRuntime(t, "pi-b501-");
    const keys = join(dir, "keys");
    execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, "scripts/intercom-bridge-credentials.mjs"),
        "init",
        keys,
        "client",
        "--cwd",
        dir,
        "--port",
        "0",
      ],
      { cwd: REPO_ROOT, env: { ...process.env, HOME: dir } },
    );
    const configPath = join(keys, "config.json");
    const out = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
        import assert from "node:assert/strict";
        import https from "node:https";
        import { syncBuiltinESMExports } from "node:module";

        let capturedOptions;
        let capturedServer;
        const origCreateServer = https.createServer;
        https.createServer = function (options, listener) {
          capturedOptions = options;
          capturedServer = origCreateServer.call(this, options, listener);
          capturedServer.once("listening", () => {
            assert.equal(capturedOptions.connectionsCheckingInterval, 1000);
            assert.equal(capturedServer.connectionsCheckingInterval, 1000);
            process.emit("SIGTERM");
          });
          return capturedServer;
        };
        syncBuiltinESMExports();
        process.argv = [process.execPath, "--config", ${JSON.stringify(configPath)}];
        await import("./src/pi-intercom/bridge.ts");
        `,
      ],
      {
        cwd: REPO_ROOT,
        encoding: "utf8",
        env: { ...process.env, HOME: dir, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
      },
    );
    assert.match(out, /"event":"listening"/);
    assert.match(out, /"event":"shutdown","result":"closed"/);
  });

  // B5-02
  nodeIt(
    "privateFile opens with O_NONBLOCK so FIFOs at DB or sidecar paths fail immediately",
    (t) => {
      const dir = makePrivateDir(t, "pib-b502-");
      const directFifo = join(dir, "direct.fifo");
      execFileSync("mkfifo", ["-m", "0600", directFifo]);
      assert.throws(() => privateFile(directFifo), /owned regular files/);

      const { db } = privateDatabase(dir, "fifo-sidecar.sqlite");
      db.close();
      const walFifo = join(dir, "fifo-sidecar.sqlite-wal");
      execFileSync("mkfifo", ["-m", "0600", walFifo]);
      assert.throws(() => privateDatabase(dir, "fifo-sidecar.sqlite"), /owned regular files/);
    },
  );

  // B5-03
  nodeIt(
    "privateDatabase resolves canonical stateDir via stateDirectory before opening files",
    (t) => {
      const root = makePrivateDir(t, "pib-b503-");
      const realParent = join(root, "real");
      mkdirSync(realParent, { mode: 0o700 });
      const stateDir = join(realParent, "state");
      mkdirSync(stateDir, { mode: 0o700 });
      const symParent = join(root, "link");
      symlinkSync(realParent, symParent);
      const viaSymlink = join(symParent, basename(stateDir));
      const canonicalDir = realpathSync(stateDir);

      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";
        import { join } from "node:path";

        const opened = [];
        const origOpen = fs.openSync;
        fs.openSync = function (path, ...rest) {
          if (typeof path === "string" && path.endsWith("canon.sqlite")) {
            opened.push(path);
          }
          return origOpen.call(this, path, ...rest);
        };
        syncBuiltinESMExports();
        const { privateDatabase } = await import("./src/pi-intercom/bridge-storage.ts");
        const { db } = privateDatabase(${JSON.stringify(viaSymlink)}, "canon.sqlite");
        db.close();
        assert.ok(opened.length >= 1);
        for (const p of opened) {
          assert.equal(p, join(${JSON.stringify(canonicalDir)}, "canon.sqlite"));
        }
        console.log("ok");
        `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");
    },
  );

  // B5-04 & B5-11
  nodeIt(
    "privateDatabase enforces fchmodSync(0600) under restrictive umask and cleans up newly created DB only when (dev, ino) matches",
    (t) => {
      const dir = makePrivateDir(t, "pib-b504-");

      // Restrictive umask still produces a 0600 database via fchmodSync before close.
      const umaskOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import { statSync } from "node:fs";
          import { join } from "node:path";
          import { privateDatabase } from "./src/pi-intercom/bridge-storage.ts";

          process.umask(0o277);
          const { db, created } = privateDatabase(${JSON.stringify(dir)}, "umask.sqlite");
          db.close();
          assert.equal(created, true);
          assert.equal(statSync(join(${JSON.stringify(dir)}, "umask.sqlite")).mode & 0o777, 0o600);
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(umaskOut.trim(), "ok");

      // Newly created DB is unlinked when sidecar validation fails.
      writeFileSync(join(dir, "bad-new.sqlite-wal"), "", { mode: 0o644 });
      assert.throws(() => privateDatabase(dir, "bad-new.sqlite"), /mode 0600/);
      assert.equal(existsSync(join(dir, "bad-new.sqlite")), false);

      // Pre-existing DB is preserved when sidecar validation fails.
      const existing = privateDatabase(dir, "existing.sqlite");
      existing.db.close();
      writeFileSync(join(dir, "existing.sqlite-wal"), "", { mode: 0o644 });
      assert.throws(() => privateDatabase(dir, "existing.sqlite"), /mode 0600/);
      assert.equal(existsSync(join(dir, "existing.sqlite")), true);

      // If path is replaced with another inode before failure, cleanup does not unlink the replacement;
      // and if fchmodSync fails during creation, fd is closed and the newly created file is removed.
      const raceOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import fs, { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          import { join } from "node:path";

          const dir = ${JSON.stringify(dir)};
          const racePath = join(dir, "race.sqlite");
          const replacementPath = join(dir, "race-replacement.sqlite");
          writeFileSync(join(dir, "race.sqlite-wal"), "", { mode: 0o644 });
          const origOpen = fs.openSync;
          fs.openSync = function (path, flags, mode) {
            if (typeof path === "string" && path.endsWith("race.sqlite-wal")) {
              writeFileSync(replacementPath, "replacement", { mode: 0o600 });
              renameSync(replacementPath, racePath);
            }
            return origOpen.call(this, path, flags, mode);
          };
          syncBuiltinESMExports();
          const { privateDatabase } = await import("./src/pi-intercom/bridge-storage.ts");
          assert.throws(() => privateDatabase(dir, "race.sqlite"), /mode 0600/);
          assert.equal(readFileSync(racePath, "utf8"), "replacement");
          fs.openSync = origOpen;

          const origFchmod = fs.fchmodSync;
          const origClose = fs.closeSync;
          let closed = 0;
          fs.fchmodSync = function () {
            throw new Error("fchmod-boom");
          };
          fs.closeSync = function (fd) {
            closed++;
            return origClose.call(this, fd);
          };
          syncBuiltinESMExports();
          assert.throws(() => privateDatabase(dir, "chmod-fail.sqlite"), /fchmod-boom/);
          assert.equal(closed, 1);
          assert.equal(existsSync(join(dir, "chmod-fail.sqlite")), false);
          fs.fchmodSync = origFchmod;
          fs.closeSync = origClose;
          syncBuiltinESMExports();
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(raceOut.trim(), "ok");
    },
  );

  // B5-05
  nodeIt(
    "Handshakes tracks Socket instances, resolves wrapped raw sockets from TLSSocket, and avoids address:port collisions",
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
        const makeRaw = (port: number, bytesRead: number): net.Socket => {
          const raw = new net.Socket();
          Object.defineProperties(raw, {
            remoteAddress: { value: "127.0.0.1", configurable: true },
            remotePort: { value: port, configurable: true },
            bytesRead: { value: bytesRead, configurable: true },
          });
          t.after(() => raw.destroy());
          return raw;
        };

        // Wrapped TLSSocket matches raw Socket on failed() and prevents duplicate close log.
        const raw1 = makeRaw(55001, 64);
        const tls1 = new TLSSocket(raw1);
        t.after(() => tls1.destroy());
        handshakes.opened(raw1);
        handshakes.failed(Object.assign(new Error("bad cert"), { code: "ERR_TLS_CERT" }), tls1);
        raw1.emit("close");
        assert.equal(logs.length, 1);
        assert.match(logs[0] ?? "", /"remote":"127\.0\.0\.1:55001"/);
        assert.match(logs[0] ?? "", /"reason":"ERR_TLS_CERT"/);

        // Wrapped TLSSocket matches raw Socket on decided() and suppresses handshake-close log.
        const raw2 = makeRaw(55002, 128);
        const tls2 = new TLSSocket(raw2);
        t.after(() => tls2.destroy());
        handshakes.opened(raw2);
        assert.equal(handshakes.decided(tls2), "127.0.0.1:55002");
        raw2.emit("close");
        assert.equal(logs.length, 1);

        // Two distinct sockets with the same address:port do not evict each other.
        const rawA = makeRaw(55003, 32);
        const rawB = makeRaw(55003, 32);
        const tlsA = new TLSSocket(rawA);
        const tlsB = new TLSSocket(rawB);
        t.after(() => {
          tlsA.destroy();
          tlsB.destroy();
        });
        handshakes.opened(rawA);
        handshakes.opened(rawB);
        assert.equal(handshakes.decided(tlsA), "127.0.0.1:55003");
        handshakes.failed(Object.assign(new Error("second fail"), { code: "ERR_SECOND" }), tlsB);
        assert.equal(logs.length, 2);
        assert.match(logs[1] ?? "", /"reason":"ERR_SECOND"/);
      } finally {
        stdoutMock.mock.restore();
      }
    },
  );

  // B5-06 & B5-10
  nodeIt(
    "AuditFile handles restrictive umask on creation, preserves wrong-mode existing files, unlinks failed new files, and rejects protected aliases without unlinking",
    async (t) => {
      const dir = makePrivateDir(t, "pib-b506-b510-");

      // Newly created audit file under restrictive umask gets 0600 via fchmodSync.
      const umaskAudit = join(dir, "umask.jsonl");
      const umaskOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import { statSync } from "node:fs";
          import { AuditFile } from "./src/pi-intercom/bridge-audit.ts";

          process.umask(0o277);
          const audit = new AuditFile(${JSON.stringify(umaskAudit)});
          assert.equal(audit.write('{"event":"ok"}\\n'), true);
          assert.equal(statSync(${JSON.stringify(umaskAudit)}).mode & 0o777, 0o600);
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(umaskOut.trim(), "ok");

      // Pre-existing wrong-mode file fails closed without fchmodSync or unlink.
      const wrongMode = join(dir, "wrong.jsonl");
      writeFileSync(wrongMode, "keep-me\n", { mode: 0o644 });
      assert.throws(() => new AuditFile(wrongMode), /mode 0600/);
      assert.equal(statSync(wrongMode).mode & 0o777, 0o644);
      assert.equal(readFileSync(wrongMode, "utf8"), "keep-me\n");

      // Validation failure on a newly created file unlinks it and preserves the primary error.
      const failNewOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import fs, { existsSync } from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          import { join } from "node:path";

          const target = join(${JSON.stringify(dir)}, "new-fail.jsonl");
          const origFchmod = fs.fchmodSync;
          fs.fchmodSync = function () {
            throw new Error("audit-fchmod-boom");
          };
          syncBuiltinESMExports();
          const { AuditFile } = await import("./src/pi-intercom/bridge-audit.ts");
          assert.throws(() => new AuditFile(target), /audit-fchmod-boom/);
          assert.equal(existsSync(target), false);
          fs.fchmodSync = origFchmod;
          syncBuiltinESMExports();
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(failNewOut.trim(), "ok");

      // Protected path alias (direct and via symlinked ancestor dir) is rejected without unlinking.
      const protectedSecret = join(dir, "secret.key");
      writeFileSync(protectedSecret, "PRIVATE-KEY", { mode: 0o600 });
      assert.throws(() => new AuditFile(protectedSecret, [protectedSecret]), /must not alias/);
      assert.equal(readFileSync(protectedSecret, "utf8"), "PRIVATE-KEY");

      const linkDir = join(dir, "alias-dir");
      symlinkSync(dir, linkDir);
      const aliasedPath = join(linkDir, "secret.key");
      assert.throws(() => new AuditFile(aliasedPath, [protectedSecret]), /must not alias/);
      assert.equal(readFileSync(protectedSecret, "utf8"), "PRIVATE-KEY");

      // Rechecking an already-open AuditFile suspends writes on alias without modifying the file,
      // and resumes cleanly once a subsequent reload supplies safe protected paths.
      const liveAuditPath = join(dir, "live.jsonl");
      const liveAudit = new AuditFile(liveAuditPath, [protectedSecret]);
      assert.equal(liveAudit.write('{"event":"ready"}\n'), true);
      const beforeDirectAlias = readFileSync(liveAuditPath);
      assert.throws(() => liveAudit.assertNotAliased([liveAuditPath]), /must not alias/);
      assert.equal(liveAudit.suspended, true);
      assert.equal(liveAudit.write('{"event":"must-not-write"}\n'), false);
      assert.deepEqual(readFileSync(liveAuditPath), beforeDirectAlias);
      // Safe revalidation clears suspension and resumes writing to liveAuditPath.
      liveAudit.assertNotAliased([protectedSecret]);
      assert.equal(liveAudit.suspended, false);
      assert.equal(liveAudit.write('{"event":"resumed"}\n'), true);
      assert.match(readFileSync(liveAuditPath, "utf8"), /"event":"resumed"/);

      // Rotation target `${auditPath}.1` aliasing a protected file is rejected at open, reload, and rotation.
      const rotatedAuditPath = join(dir, "rot.jsonl");
      const backupProtected = `${rotatedAuditPath}.1`;
      writeFileSync(backupProtected, "PROTECTED-BACKUP", { mode: 0o600 });
      assert.throws(() => new AuditFile(rotatedAuditPath, [backupProtected]), /must not alias/);
      assert.equal(readFileSync(backupProtected, "utf8"), "PROTECTED-BACKUP");
      assert.equal(existsSync(rotatedAuditPath), false);

      // Reload check rejects a protected path matching `${liveAuditPath}.1` even before `.1` exists,
      // suspending writes so subsequent writes across the 8 MiB threshold leave both files byte-identical.
      const thresholdAuditPath = join(dir, "threshold.jsonl");
      const thresholdBackupPath = `${thresholdAuditPath}.1`;
      const thresholdAudit = new AuditFile(thresholdAuditPath, [protectedSecret]);
      assert.equal(thresholdAudit.write(`${"a".repeat(AUDIT_GENERATION_BYTES - 10)}\n`), true);
      writeFileSync(thresholdBackupPath, "PROTECTED-BACKUP-8MIB", { mode: 0o600 });
      const beforeThresholdAudit = readFileSync(thresholdAuditPath);
      const beforeThresholdBackup = readFileSync(thresholdBackupPath);
      assert.throws(() => thresholdAudit.assertNotAliased([thresholdBackupPath]), /must not alias/);
      assert.equal(thresholdAudit.suspended, true);
      assert.equal(thresholdAudit.write("crosses-8mib-rotation-threshold\n"), false);
      assert.deepEqual(readFileSync(thresholdAuditPath), beforeThresholdAudit);
      assert.deepEqual(readFileSync(thresholdBackupPath), beforeThresholdBackup);

      // Same-parent symlink alias to `${liveAuditPath}.1` is also rejected before `.1` exists.
      assert.throws(
        () => liveAudit.assertNotAliased([join(linkDir, "live.jsonl.1")]),
        /must not alias/,
      );
      assert.equal(liveAudit.suspended, true);

      // bridge-protocol.log falls back to process.stderr while AuditFile is suspended on alias.
      const protocolAuditPath = join(dir, "protocol-suspend.jsonl");
      const protocolSafePath = join(dir, "protocol-safe.key");
      writeFileSync(protocolSafePath, "SAFE", { mode: 0o600 });
      const suspendProc = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import { readFileSync } from "node:fs";
          import { auditTo, checkAuditProtectedPaths, log } from "./src/pi-intercom/bridge-protocol.ts";

          const auditPath = ${JSON.stringify(protocolAuditPath)};
          const safePath = ${JSON.stringify(protocolSafePath)};
          auditTo(auditPath, [safePath]);
          log("before_alias");
          const before = readFileSync(auditPath);
          assert.throws(() => checkAuditProtectedPaths([auditPath]), /must not alias/);
          log("allowlist_reloaded", { result: "failed_closed" });
          assert.deepEqual(readFileSync(auditPath), before);
          checkAuditProtectedPaths([safePath]);
          log("allowlist_reloaded", { result: "accepted" });
          assert.match(readFileSync(auditPath, "utf8"), /"result":"accepted"/);
          process.stdout.write("ok\\n");
          `,
        ],
        { cwd: REPO_ROOT, stdio: ["ignore", "pipe", "pipe"] },
      );
      let suspendStdout = "";
      let suspendStderr = "";
      suspendProc.stdout.setEncoding("utf8").on("data", (chunk: string) => {
        suspendStdout += chunk;
      });
      suspendProc.stderr.setEncoding("utf8").on("data", (chunk: string) => {
        suspendStderr += chunk;
      });
      const suspendExit: readonly unknown[] = await once(suspendProc, "close");
      assert.equal(suspendExit[0], 0, suspendStderr);
      assert.equal(suspendStdout.trim(), "ok");
      assert.match(suspendStderr, /"event":"allowlist_reloaded","result":"failed_closed"/);

      // Rotation refuses to overwrite a protected file placed at `${auditPath}.1`.
      const rotGuardPath = join(dir, "rot-guard.jsonl");
      const rotGuardBackup = `${rotGuardPath}.1`;
      const rotGuardSecret = join(dir, "rot-guard-secret.key");
      writeFileSync(rotGuardSecret, "KEEP-ROT-SECRET", { mode: 0o600 });
      const rotGuard = new AuditFile(rotGuardPath, [rotGuardSecret]);
      assert.equal(rotGuard.write(`${"a".repeat(AUDIT_GENERATION_BYTES - 10)}\n`), true);
      linkSync(rotGuardSecret, rotGuardBackup);
      assert.equal(rotGuard.write("trigger-rotation-past-limit\n"), true);
      assert.equal(readFileSync(rotGuardSecret, "utf8"), "KEEP-ROT-SECRET");
      assert.equal(readFileSync(rotGuardBackup, "utf8"), "KEEP-ROT-SECRET");
    },
  );

  // B5-07 & B5-09
  nodeIt(
    "readBridgeFile floors chunkSize at 4096 and enforces nlink === 1 only on private files",
    (t) => {
      const dir = makePrivateDir(t, "pib-b507-b509-");
      const emptyPath = join(dir, "empty.json");
      writeFileSync(emptyPath, "", { mode: 0o600 });

      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";

        const sizes = [];
        const origReadSync = fs.readSync;
        fs.readSync = function (fd, buffer, offset, length, position) {
          sizes.push(length);
          return origReadSync.call(this, fd, buffer, offset, length, position);
        };
        syncBuiltinESMExports();
        const { readBridgeFile } = await import("./src/pi-intercom/bridge-files.ts");
        sizes.length = 0;
        assert.deepEqual(readBridgeFile(${JSON.stringify(emptyPath)}, true, 16384), Buffer.alloc(0));
        assert.deepEqual(readBridgeFile(${JSON.stringify(emptyPath)}, true, 100), Buffer.alloc(0));
        assert.deepEqual(sizes, [4096, 101]);
        console.log("ok");
        `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");

      // Hardlinked private file fails closed; non-private CA/cert read still succeeds.
      const secret = join(dir, "key.pem");
      const hardlink = join(dir, "key-link.pem");
      writeFileSync(secret, "pem-body", { mode: 0o600 });
      linkSync(secret, hardlink);
      assert.throws(() => readBridgeFile(secret, true, 1024), /one link/);
      assert.equal(readBridgeFile(secret, false, 1024).toString("utf8"), "pem-body");
    },
  );

  // B5-08
  nodeIt(
    "bridge-protocol label rejects Unicode line and paragraph separators U+2028 and U+2029",
    () => {
      for (const separator of ["\u2028", "\u2029"]) {
        assert.throws(
          () => label(`line1${separator}line2`, "name"),
          (error: unknown) => {
            assert.ok(error instanceof Fault);
            assert.equal(error.status, 400);
            assert.equal(error.code, "invalid_input");
            return true;
          },
        );
      }
    },
  );

  // B5-12
  nodeIt(
    "writeBridgeFile preserves the primary rename error if temporary cleanup rmSync fails",
    (t) => {
      const dir = makePrivateDir(t, "pib-b512-");
      const target = join(dir, "target.json");
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs from "node:fs";
        import { syncBuiltinESMExports } from "node:module";

        const origRename = fs.renameSync;
        const origRm = fs.rmSync;
        fs.renameSync = function () {
          throw new Error("primary-rename-failure");
        };
        fs.rmSync = function () {
          throw new Error("secondary-cleanup-failure");
        };
        syncBuiltinESMExports();
        const { writeBridgeFile } = await import("./src/pi-intercom/bridge-files.ts");
        assert.throws(
          () => writeBridgeFile(${JSON.stringify(target)}, "data", 0o600),
          /primary-rename-failure/,
        );
        fs.renameSync = origRename;
        fs.rmSync = origRm;
        syncBuiltinESMExports();
        console.log("ok");
        `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");
    },
  );

  // B5-13
  nodeIt(
    "stoppedWakeOwner probes readOnly and treats vanished lock (SQLITE_CANTOPEN) as stopped without recreating it",
    (t) => {
      const stateDir = makePrivateDir(t, "pib-b513-");
      const owner = new WakeOwner(stateDir);
      const lockName = owner.name;
      t.after(() => owner.close());
      assert.equal(stoppedWakeOwner(stateDir, lockName), false);

      // Simulate a lock file unlinked between privateFile() and DatabaseSync(path, { readOnly: true }).
      const vanishName = "wake-owner-00000000-0000-4000-8000-000000000001.lock";
      const vanishPath = join(stateDir, vanishName);
      writeFileSync(vanishPath, "", { mode: 0o600 });
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import fs, { existsSync, rmSync } from "node:fs";
          import { syncBuiltinESMExports } from "node:module";

          const { stoppedWakeOwner } = await import("./src/pi-intercom/bridge-wake-owner.ts");
          const target = ${JSON.stringify(vanishPath)};
          const origClose = fs.closeSync;
          let removed = false;
          fs.closeSync = function (fd) {
            const result = origClose.call(this, fd);
            if (!removed && existsSync(target)) {
              removed = true;
              rmSync(target);
            }
            return result;
          };
          syncBuiltinESMExports();
          assert.equal(stoppedWakeOwner(${JSON.stringify(stateDir)}, ${JSON.stringify(vanishName)}), true);
          assert.equal(existsSync(target), false, "readOnly probe must not recreate a vanished lock");
          fs.closeSync = origClose;
          syncBuiltinESMExports();
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");

      // SQLITE_CANTOPEN (14) on an existing unreadable lock (chmod 000) must rethrow, not return true.
      const unreadableName = "wake-owner-00000000-0000-4000-8000-000000000002.lock";
      const unreadablePath = join(stateDir, unreadableName);
      writeFileSync(unreadablePath, "", { mode: 0o600 });
      const eaccesOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import fs, { chmodSync } from "node:fs";
          import { syncBuiltinESMExports } from "node:module";

          const { stoppedWakeOwner } = await import("./src/pi-intercom/bridge-wake-owner.ts");
          const target = ${JSON.stringify(unreadablePath)};
          const origClose = fs.closeSync;
          let lockedOut = false;
          fs.closeSync = function (fd) {
            const result = origClose.call(this, fd);
            if (!lockedOut) {
              lockedOut = true;
              chmodSync(target, 0o000);
            }
            return result;
          };
          syncBuiltinESMExports();
          try {
            assert.throws(
              () => stoppedWakeOwner(${JSON.stringify(stateDir)}, ${JSON.stringify(unreadableName)}),
              (error) => error instanceof Error && "errcode" in error && error.errcode === 14,
            );
          } finally {
            chmodSync(target, 0o600);
            fs.closeSync = origClose;
            syncBuiltinESMExports();
          }
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(eaccesOut.trim(), "ok");
    },
  );

  // B5-14 (unit: WakeDeliveries.rearm ordering)
  nodeIt(
    "WakeDeliveries.rearm calls state.rearm before incrementing generation or mutating pending flags",
    async (t) => {
      const stateDir = makePrivateDir(t, "pib-b514-");
      const deliveries = new WakeDeliveries(
        stateDir,
        () => true,
        () => {
          throw new Error("unused");
        },
      );
      t.after(() => deliveries.stop());
      const rearmMock = t.mock.method(WakeState.prototype, "rearm", () => {
        throw new Error("rearm-storage-error");
      });
      const before = record(deliveries).generation;
      try {
        assert.throws(() => deliveries.rearm(), /rearm-storage-error/);
        assert.equal(record(deliveries).generation, before);
      } finally {
        rearmMock.mock.restore();
      }
    },
  );

  // B5-15
  nodeIt(
    "activateBridge rollback restores plist without reloading when write fails or old Node path is stale",
    { skip: process.platform !== "darwin" },
    (t) => {
      const home = makePrivateDir(t, "pib-b515-");
      const runtimeDir = isolatedRuntime(t, "pi-b515-");
      const bin = join(home, "bin");
      const calls = join(home, "calls.log");
      const plist = join(home, "Library/LaunchAgents/com.fitchmultz.pi-intercom-bridge.plist");
      const releases = join(home, ".pi/intercom-bridge-releases");
      const oldPkg = join(releases, "git-old/node_modules/@fitchmultz/pi-subagents");
      const oldScript = join(oldPkg, "dist/pi-intercom/bridge.js");
      const version = textValue(
        record(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))).version,
      );
      const commit = "a".repeat(40);
      const pkgRoot = makeInstalledPackageFixture(home, version, commit);
      const activationUrl = pathToFileURL(
        join(pkgRoot, "dist/pi-intercom/bridge-activation.js"),
      ).href;
      mkdirSync(bin, { mode: 0o700 });
      mkdirSync(join(home, "Library/LaunchAgents"), { recursive: true });
      mkdirSync(join(oldPkg, "dist/pi-intercom"), { recursive: true });
      writeFileSync(
        join(oldPkg, "package.json"),
        JSON.stringify({ name: "@fitchmultz/pi-subagents", version }),
      );
      writeFileSync(oldScript, "");
      writeFileSync(join(releases, "git-old/.git-commit"), "b".repeat(40));
      symlinkSync("/usr/bin/plutil", join(bin, "plutil"));
      writeFileSync(
        join(bin, "launchctl"),
        `#!/bin/sh\nset -eu\necho "$@" >> "$CALLS"\nif [ "$1" = "bootstrap" ]; then exit 1; fi\n`,
        { mode: 0o700 },
      );

      // Case 1: stale Node path in old agent + failed new bootstrap -> restores original plist without second reload.
      const stalePlist = execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify({
          Label: "com.fitchmultz.pi-intercom-bridge",
          ProgramArguments: [
            "/nonexistent/node-stale",
            oldScript,
            "--config",
            join(home, "c.json"),
          ],
          WorkingDirectory: oldPkg,
          KeepAlive: true,
        }),
      });
      writeFileSync(plist, stalePlist, { mode: 0o600 });
      writeFileSync(calls, "");
      const staleOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import { activateBridge } from ${JSON.stringify(activationUrl)};
          const r = await activateBridge({ version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)} }, false, false, false);
          console.log(JSON.stringify(r));
          `,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            PATH: bin,
            CALLS: calls,
            PI_INTERCOM_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      const staleReceipt = record(JSON.parse(staleOut.trim()));
      assert.equal(staleReceipt.status, "failed");
      assert.doesNotMatch(String(staleReceipt.detail), /rollback failed/);
      assert.deepEqual(readFileSync(plist), stalePlist);
      const staleCalls = readFileSync(calls, "utf8").trim().split("\n");
      assert.equal(
        staleCalls.filter((line) => line.startsWith("bootout ")).length,
        1,
        "must not attempt rollback reload when old Node path is stale",
      );

      // Case 2: plist write fails before reload is attempted -> zero launchctl bootout/bootstrap calls.
      const validPlist = execFileSync("/usr/bin/plutil", ["-convert", "binary1", "-o", "-", "-"], {
        input: JSON.stringify({
          Label: "com.fitchmultz.pi-intercom-bridge",
          ProgramArguments: [process.execPath, oldScript, "--config", join(home, "c.json")],
          WorkingDirectory: oldPkg,
          KeepAlive: true,
        }),
      });
      writeFileSync(plist, validPlist, { mode: 0o600 });
      writeFileSync(calls, "");
      const writeFailOut = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import fs from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          const origOpen = fs.openSync;
          fs.openSync = function (path, ...rest) {
            if (typeof path === "string" && path.includes(".plist.")) {
              throw new Error("plist-write-denied");
            }
            return origOpen.call(this, path, ...rest);
          };
          syncBuiltinESMExports();
          const { activateBridge } = await import(${JSON.stringify(activationUrl)});
          const r = await activateBridge({ version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)} }, false, false, false);
          console.log(JSON.stringify(r));
          `,
        ],
        {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: {
            ...process.env,
            HOME: home,
            PATH: bin,
            CALLS: calls,
            PI_INTERCOM_RUNTIME_DIR: runtimeDir,
          },
        },
      );
      const writeFailReceipt = record(JSON.parse(writeFailOut.trim()));
      assert.equal(writeFailReceipt.status, "failed");
      assert.match(String(writeFailReceipt.detail), /plist-write-denied/);
      assert.equal(readFileSync(calls, "utf8").trim(), "", "no launchctl calls before reload");
    },
  );

  // B5-16
  nodeIt(
    "stageBridge fsyncs staged files and directories including .git-commit before rename and releases dir after rename",
    (t) => {
      const home = makePrivateDir(t, "pib-b516-");
      const version = textValue(
        record(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8"))).version,
      );
      const commit = "c".repeat(40);
      const pkgRoot = makeInstalledPackageFixture(home, version, commit);
      const releaseUrl = pathToFileURL(join(pkgRoot, "dist/pi-intercom/bridge-release.js")).href;
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import fs from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          import { join } from "node:path";

          const releases = join(${JSON.stringify(home)}, ".pi/intercom-bridge-releases");
          const fdPaths = new Map();
          const events = [];
          const origOpen = fs.openSync;
          const origClose = fs.closeSync;
          const origFsync = fs.fsyncSync;
          const origRename = fs.renameSync;
          fs.openSync = function (path, ...rest) {
            const fd = origOpen.call(this, path, ...rest);
            if (typeof path === "string") fdPaths.set(fd, path);
            return fd;
          };
          fs.closeSync = function (fd) {
            fdPaths.delete(fd);
            return origClose.call(this, fd);
          };
          fs.fsyncSync = function (fd) {
            events.push({ kind: "fsync", path: fdPaths.get(fd) ?? "" });
            return origFsync.call(this, fd);
          };
          fs.renameSync = function (from, to) {
            events.push({ kind: "rename", from, to });
            return origRename.call(this, from, to);
          };
          syncBuiltinESMExports();
          const { stageBridge } = await import(${JSON.stringify(releaseUrl)});
          stageBridge({ version: ${JSON.stringify(version)}, commit: ${JSON.stringify(commit)} }, process.execPath);
          const renameIndex = events.findIndex((e) => e.kind === "rename");
          assert.ok(renameIndex > 0, "expected staged fsyncs before rename");
          const beforeRename = events.slice(0, renameIndex).map((e) => e.path);
          const afterRename = events.slice(renameIndex + 1).map((e) => e.path);
          assert.ok(beforeRename.some((p) => p.endsWith("/.git-commit")), "expected .git-commit fsync before rename");
          assert.ok(beforeRename.some((p) => p.endsWith("/package.json")), "expected package.json fsync before rename");
          assert.ok(afterRename.includes(releases), "expected releases dir fsync after rename");
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, HOME: home } },
      );
      assert.equal(out.trim(), "ok");
    },
  );

  // B5-17
  nodeIt(
    "WakeState cleans up newly created DB and sidecars on init failure so retry succeeds, while preserving pre-existing DB",
    (t) => {
      const stateDir = makePrivateDir(t, "pib-b517-");
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
          import assert from "node:assert/strict";
          import { existsSync, writeFileSync } from "node:fs";
          import { join } from "node:path";
          import { DatabaseSync } from "node:sqlite";
          import { WakeState } from "./src/pi-intercom/bridge-wake-state.ts";

          const dir = ${JSON.stringify(stateDir)};
          const dbPath = join(dir, "wake-quota.sqlite");
          const origExec = DatabaseSync.prototype.exec;
          let failedOnce = false;
          DatabaseSync.prototype.exec = function (sql) {
            if (!failedOnce && typeof sql === "string" && sql.includes("CREATE TABLE wake_meta")) {
              failedOnce = true;
              writeFileSync(dbPath + "-journal", "temp-journal", { mode: 0o600 });
              throw new Error("init-schema-failed");
            }
            return origExec.call(this, sql);
          };
          assert.throws(() => new WakeState(dir), /init-schema-failed/);
          DatabaseSync.prototype.exec = origExec;
          assert.equal(existsSync(dbPath), false, "failed first-time DB must be unlinked");
          assert.equal(existsSync(dbPath + "-journal"), false, "failed first-time sidecar must be unlinked");

          // Subsequent startup now succeeds cleanly.
          const recovered = new WakeState(dir);
          recovered.close();
          assert.equal(existsSync(dbPath), true);
          console.log("ok");
          `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8" },
      );
      assert.equal(out.trim(), "ok");

      // Pre-existing 0-byte ledger must NOT be unlinked on failure.
      const existingDir = makePrivateDir(t, "pib-b517-existing-");
      const existingDb = join(existingDir, "wake-quota.sqlite");
      writeFileSync(existingDb, "", { mode: 0o600 });
      assert.throws(() => new WakeState(existingDir), /wake_meta/);
      assert.equal(existsSync(existingDb), true);
    },
  );

  // B5-18
  nodeIt(
    "pruneBridgeReleases skips concurrently removed sibling directories without ENOENT",
    (t) => {
      const home = makePrivateDir(t, "pib-b518-");
      const releases = join(home, ".pi/intercom-bridge-releases");
      mkdirSync(releases, { recursive: true, mode: 0o700 });
      const active = join(releases, "git-active");
      mkdirSync(active, { mode: 0o700 });
      for (let i = 1; i <= 4; i++) {
        mkdirSync(join(releases, `git-old-${i}`), { mode: 0o700 });
      }
      const vanished = join(releases, "git-old-2");
      const out = execFileSync(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          `
        import assert from "node:assert/strict";
        import fs, { rmSync } from "node:fs";
        import { syncBuiltinESMExports } from "node:module";

        const origReaddir = fs.readdirSync;
        let removed = false;
        fs.readdirSync = function (path, options) {
          const result = origReaddir.call(this, path, options);
          if (!removed && path === ${JSON.stringify(releases)}) {
            removed = true;
            rmSync(${JSON.stringify(vanished)}, { recursive: true, force: true });
          }
          return result;
        };
        syncBuiltinESMExports();
        const { pruneBridgeReleases } = await import("./src/pi-intercom/bridge-release.ts");
        assert.equal(pruneBridgeReleases(${JSON.stringify(active)}), 0);
        console.log("ok");
        `,
        ],
        { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, HOME: home } },
      );
      assert.equal(out.trim(), "ok");
    },
  );

  // B5-19
  nodeIt(
    "Session.retire releases inbox lease and reports lost messages even when disconnect fails, while staying fail-closed",
    async (t) => {
      const stateDir = makePrivateDir(t, "pib-b519-");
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
        const volatileSession = new Session(
          {
            allowed: () => true,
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
        const inbox = record(volatileSession).inbox;
        assert.ok(inbox instanceof Mailbox);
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
});
