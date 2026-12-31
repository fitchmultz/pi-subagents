import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test as nodeTest } from "node:test";
import { WakeOwner, stoppedWakeOwner } from "../../src/pi-intercom/bridge-wake-owner.ts";
import { WakeState } from "../../src/pi-intercom/bridge-wake-state.ts";
import { syncFsFault } from "../support/intercom-bridge-fs-fault.ts";
import { makePrivateDir } from "../support/intercom-bridge-improvements.ts";

nodeTest(
  "closing an idle wake ledger does not need write access; closing a reservation settles it once",
  (t) => {
    const dir = makePrivateDir(t, "pib-wake-close-");
    const path = join(dir, "wake-quota.sqlite");
    const idle = new WakeState(dir);
    t.after(() => idle.close());
    chmodSync(path, 0o644);
    try {
      idle.close();
      idle.close();
    } finally {
      chmodSync(path, 0o600);
    }

    const active = new WakeState(dir);
    t.after(() => active.close());
    assert.equal(active.reserve("bucket-a").kind, "reserved");
    active.close();
    active.close();
    using db = new DatabaseSync(path, { readOnly: true });
    const rows = db.prepare("SELECT settledAt FROM wake_attempts").all();
    assert.equal(rows.length, 1);
    assert.equal(typeof rows[0]?.["settledAt"], "number");
  },
);

nodeTest(
  "wake reservation preserves the original error when SQLite has already rolled back",
  (t) => {
    const dir = makePrivateDir(t, "pib-wake-rollback-");
    const state = new WakeState(dir);
    t.after(() => state.close());
    using db = new DatabaseSync(join(dir, "wake-quota.sqlite"));
    db.exec(`CREATE TRIGGER abort_rollback BEFORE INSERT ON wake_attempts
    BEGIN SELECT RAISE(ROLLBACK, 'forced rollback'); END`);
    assert.throws(() => state.reserve("bucket"), /forced rollback/);
  },
);

nodeTest("failed SQLite lock acquisition leaves no wake owner file", (t) => {
  const dir = makePrivateDir(t, "pib-wake-owner-");
  const exec = Reflect.get(DatabaseSync.prototype, "exec");
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN EXCLUSIVE") {
      throw new Error("lock failed");
    }
    exec.call(this, sql);
  });
  assert.throws(() => new WakeOwner(dir), /lock failed/);
  assert.deepEqual(readdirSync(dir), []);
});

nodeTest("a live SQLite owner is active until it releases its lock", (t) => {
  const dir = makePrivateDir(t, "pib-wake-owner-");
  const owner = new WakeOwner(dir);
  try {
    assert.equal(stoppedWakeOwner(dir, owner.name), false);
  } finally {
    owner.close();
  }
  assert.equal(stoppedWakeOwner(dir, owner.name), true);
});

for (const kind of ["vanished", "unreadable"] as const) {
  nodeTest(
    `wake owner probe handles a ${kind} lock after validation`,
    { skip: kind === "unreadable" && process.getuid?.() === 0 },
    (t) => {
      const dir = makePrivateDir(t, "pib-wake-owner-race-");
      const name = "wake-owner-00000000-0000-4000-8000-000000000001.lock";
      const path = join(dir, name);
      writeFileSync(path, "", { mode: 0o600 });
      const close = fs.closeSync;
      using _fault = syncFsFault(
        t.mock.method(
          fs,
          "closeSync",
          (fd: number) => {
            close(fd);
            if (kind === "vanished") {
              rmSync(path);
            } else {
              chmodSync(path, 0o000);
            }
          },
          { times: 1 },
        ),
      );
      if (kind === "vanished") {
        assert.equal(stoppedWakeOwner(dir, name), true);
        assert.equal(existsSync(path), false, "the probe must not recreate a vanished lock");
      } else {
        assert.throws(() => stoppedWakeOwner(dir, name), { errcode: 14 });
        assert.equal(existsSync(path), true);
      }
    },
  );
}

nodeTest("wake ledger initialization failure removes only newly created SQLite files", (t) => {
  const dir = makePrivateDir(t, "pib-wake-init-");
  const path = join(dir, "wake-quota.sqlite");
  const exec = Reflect.get(DatabaseSync.prototype, "exec");
  const failure = t.mock.method(
    DatabaseSync.prototype,
    "exec",
    function (this: DatabaseSync, sql: string) {
      if (sql.includes("CREATE TABLE wake_meta")) {
        writeFileSync(`${path}-journal`, "fixture partial journal", { mode: 0o600 });
        throw new Error("init-schema-failed");
      }
      exec.call(this, sql);
    },
  );
  assert.throws(() => new WakeState(dir), /init-schema-failed/);
  failure.mock.restore();
  assert.deepEqual(readdirSync(dir), []);

  writeFileSync(path, "", { mode: 0o600 });
  assert.throws(() => new WakeState(dir), /wake_meta/);
  assert.equal(existsSync(path), true, "an invalid pre-existing ledger belongs to the operator");
  rmSync(path);

  const recovered = new WakeState(dir);
  recovered.close();
  assert.equal(existsSync(path), true);
});
