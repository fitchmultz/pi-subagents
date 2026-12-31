import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as nodeIt } from "node:test";
import { Mailbox, MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { makePrivateDir, sampleFrom } from "../support/intercom-bridge-improvements.ts";

nodeIt(
  "durable mailbox ACK preserves replay protection and rolls back wake and payload changes together",
  (t) => {
    const stateDir = makePrivateDir(t, "pib-ack-");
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
  "fingerprint aliases share a durable mailbox that retains parked mail and survives SQLite auto-rollback",
  (t) => {
    const stateDir = makePrivateDir(t, "pib-pool-");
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
  "volatile mailbox cursors page in arrival order and ACK returns IDs in request order",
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
    const page1 = mailbox.page(0, 2);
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
