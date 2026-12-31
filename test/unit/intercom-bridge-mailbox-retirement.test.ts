import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { testDirectory } from "../support/regression-directory.ts";

nodeIt("wake retires only the decoded non-actionable prefix, even before corrupt mail", (t) => {
  const stateDir = testDirectory(t, "ps-wake-prefix-");
  fs.chmodSync(stateDir, 0o700);
  const lease = new MailboxPool(stateDir).acquire("AA".repeat(32), true);
  t.after(() => {
    lease.release();
  });
  const { mailbox } = lease;
  const from = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
  for (let i = 0; i < 38; i++) {
    const message = {
      id: `msg-${i}`,
      from: from.id,
      to: "remote-peer",
      timestamp: Date.now(),
      content: { text: i === 34 ? "act" : "note" },
    };
    assert.equal(mailbox.add({ from, message }), "stored");
  }
  const file = fs.readdirSync(stateDir).find((name) => name.endsWith(".sqlite"));
  assert.ok(file !== undefined);
  using db = new DatabaseSync(path.join(stateDir, file));
  db.exec("UPDATE mailbox SET envelope='not JSON' WHERE id='msg-36'");
  assert.equal(
    mailbox.nextNotification((row) => row.message.content.text === "act")?.message.id,
    "msg-34",
  );
  assert.throws(() => mailbox.nextNotification(() => false), /storage operation failed/);
  assert.deepEqual(
    db
      .prepare("SELECT id FROM mailbox WHERE notified=0 ORDER BY sequence")
      .all()
      .map((row) => row["id"]),
    ["msg-36", "msg-37"],
  );
  assert.equal(mailbox.page(0, 36).messages.length, 36, "retiring wake intent does not ACK mail");
});

nodeIt("wake retirement preserves progress and recovers from transient failures", (t) => {
  const stateDir = testDirectory(t, "ps-wake-write-");
  fs.chmodSync(stateDir, 0o700);
  const lease = new MailboxPool(stateDir).acquire("AA".repeat(32), true);
  t.after(() => lease.release());
  const { mailbox } = lease;
  const from = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
  for (const id of ["first", "blocked", "last"]) {
    const message = { id, timestamp: Date.now(), content: { text: "note" } };
    assert.equal(mailbox.add({ from, message }), "stored");
  }
  const file = fs.readdirSync(stateDir).find((name) => name.endsWith(".sqlite"));
  assert.ok(file !== undefined);
  using db = new DatabaseSync(path.join(stateDir, file));
  db.exec(`CREATE TRIGGER fail_retirement BEFORE UPDATE OF notified ON mailbox
    WHEN OLD.id='blocked' BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
  assert.throws(() => mailbox.nextNotification(() => false), /storage operation failed/);
  assert.deepEqual(
    mailbox.pendingNotifications().messages.map((row) => row.message.id),
    ["blocked", "last"],
  );
  db.exec("DROP TRIGGER fail_retirement");
  t.mock.method(mailbox, "retireNotification").mock.mockImplementationOnce(() => {
    throw new Error("transient write failure");
  });
  assert.equal(mailbox.nextNotification((row) => row.message.id === "last")?.message.id, "last");
  assert.deepEqual(
    mailbox.pendingNotifications().messages.map((row) => row.message.id),
    ["last"],
  );
  assert.equal(mailbox.page(0, 3).messages.length, 3);
});

nodeIt("MailboxPool shares one SQLite Mailbox per fingerprint and ref-counts close", (t) => {
  const stateDir = testDirectory(t, "ps-mailbox-pool-");
  fs.chmodSync(stateDir, 0o700);
  const pool = new MailboxPool(stateDir);
  const fp = "AA".repeat(32);

  const first = pool.acquire(fp, true);
  const second = pool.acquire(fp, true);
  assert.equal(first.mailbox, second.mailbox, "same fingerprint shares one Mailbox instance");

  const from: SessionInfo = { id: "pi-sender", name: "sender", cwd: "/tmp", model: "test" };
  const message = {
    id: "msg-shared-1",
    from: from.id,
    to: "remote-peer",
    timestamp: Date.now(),
    content: { text: "hello shared mailbox" },
  };
  assert.equal(first.mailbox.add({ from, message }), "stored");

  // Closing the first consumer must leave the shared Mailbox open for the second consumer.
  assert.equal(first.release(), 0);
  assert.equal(first.release(), 0, "release is idempotent");
  assert.equal(second.mailbox.page(0, 10).messages.length, 1);
  assert.equal(second.mailbox.pendingNotifications(0, 10).messages.length, 1);

  // Closing the final consumer closes the underlying database.
  assert.equal(second.release(), 0);
  assert.throws(() => second.mailbox.page(0, 10), /Mailbox is closed/);

  // Volatile pools never share instances across consumers.
  const volatilePool = new MailboxPool(undefined);
  const volA = volatilePool.acquire(fp, false);
  const volB = volatilePool.acquire(fp, false);
  assert.notEqual(volA.mailbox, volB.mailbox);
  volA.release();
  volB.release();
});
