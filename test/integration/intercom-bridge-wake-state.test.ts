import "../support/isolated-home.ts";
import { test as nodeTest } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { Duplex } from "node:stream";
import { useFakeTimers } from "sinon";
import { WakeState } from "../../src/pi-intercom/bridge-wake-state.ts";
import { start, stop, type BridgeProcess } from "../support/intercom-bridge.ts";

// SQLite owns admission accounting; HTTPS/broker lifecycle is covered in wake-budget/delivery.
nodeTest("the wake budget survives reopening and clock rollback", async () => {
  const root = mkdtempSync("/tmp/pib-clock-");
  const now = 1800000000000;
  const clock = useFakeTimers({ now, toFake: ["Date"] });
  let state: WakeState | undefined;
  try {
    state = new WakeState(root);
    for (let index = 0; index < 20; index++) {
      const reservation = state.reserve(`url-${index}`);
      assert.ok(reservation.kind === "reserved");
      await reservation.post(() => Promise.resolve());
    }
    state.close();
    clock.setSystemTime(now - 1000);
    state = new WakeState(root);
    assert.deepEqual(state.reserve("rotated-url"), { kind: "deferred", until: now });
    clock.setSystemTime(now + 3599999);
    assert.deepEqual(state.reserve("rotated-url"), { kind: "deferred", until: now + 3600000 });
    clock.setSystemTime(now + 3600000);
    assert.equal(state.reserve("rotated-url").kind, "reserved");
  } finally {
    state?.close();
    clock.restore();
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest("existing empty or unreadable quota ledger is never initialized as zero usage", () => {
  const root = mkdtempSync("/tmp/pib-ledger-");
  chmodSync(root, 0o700);
  const path = join(root, "wake-quota.sqlite");
  try {
    writeFileSync(path, "", { mode: 0o600 });
    assert.throws(() => new WakeState(root), /wake_meta/);
    chmodSync(path, 0o644);
    assert.throws(() => new WakeState(root), /mode 0600/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

nodeTest(
  "live shared listeners never age out open attempts; SIGKILL recovery retains one full hour",
  async () => {
    const root = mkdtempSync("/tmp/pib-owner-");
    const now = 1800000000000;
    const clock = useFakeTimers({ now, toFake: ["Date"] });
    let state: WakeState | undefined;
    const children: BridgeProcess[] = [];
    try {
      for (let index = 0; index < 20; index++) {
        const child = start(
          "test/fixtures/intercom-wake-window.ts",
          ["hold", root, String(now)],
          process.env,
        );
        children.push(child);
        await child.wait(/owner_holding/);
      }
      state = new WakeState(root);
      clock.setSystemTime(now + 3600000);
      assert.deepEqual(
        state.reserve("other-listener"),
        { kind: "deferred", until: now + 3630000 },
        "live owner has no expiry",
      );
      for (const child of children) {
        const exited = once(child.child, "close");
        child.child.kill("SIGKILL");
        await exited;
      }
      assert.deepEqual(
        state.reserve("other-listener"),
        { kind: "deferred", until: now + 7200000 },
        "abandoned attempts count from observed owner exit, not reservation",
      );
      const recovered = new DatabaseSync(join(root, "wake-quota.sqlite"), { readOnly: true });
      try {
        assert.deepEqual(
          recovered
            .prepare("SELECT settledAt FROM wake_attempts ORDER BY sequence")
            .all()
            .map((row) => row["settledAt"]),
          Array<number>(20).fill(now + 3600000),
          "every exited helper settles from this recovery observation",
        );
      } finally {
        recovered.close();
      }
      state.close();
      clock.setSystemTime(now + 7199999);
      state = new WakeState(root);
      assert.deepEqual(state.reserve("new-listener"), { kind: "deferred", until: now + 7200000 });
      clock.setSystemTime(now + 7200000);
      assert.equal(state.reserve("new-listener").kind, "reserved");
    } finally {
      await Promise.all(children.map((child) => stop(child.child)));
      state?.close();
      clock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "failed completion writes remain open and retry durably before a subsequent reservation",
  async () => {
    const root = mkdtempSync("/tmp/pib-settle-");
    const now = 1800000000000;
    const clock = useFakeTimers({ now, toFake: ["Date"] });
    const state = new WakeState(root);
    const path = join(root, "wake-quota.sqlite");
    try {
      const reservation = state.reserve("first");
      assert.ok(reservation.kind === "reserved");
      clock.setSystemTime(now + 500);
      chmodSync(path, 0o644);
      await assert.rejects(
        reservation.post(() => Promise.resolve()),
        /mode 0600/,
      );
      assert.throws(() => state.reserve("second"), /mode 0600/);
      chmodSync(path, 0o600);
      clock.setSystemTime(now + 3600000);
      assert.equal(state.reserve("second").kind, "reserved");
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        const rows = db.prepare("SELECT settledAt FROM wake_attempts ORDER BY sequence").all();
        assert.equal(rows.length, 2, "failed completion cannot drop the original slot");
        const [retriedRow, openRow] = rows;
        assert.ok(retriedRow !== undefined && openRow !== undefined, "expected two attempt rows");
        assert.equal(retriedRow["settledAt"], now + 3600000, "retry uses the later durable bound");
        assert.equal(
          openRow["settledAt"],
          null,
          "new attempt is still open before transport settles",
        );
      } finally {
        db.close();
      }
    } finally {
      chmodSync(path, 0o600);
      state.close();
      clock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "shared recovery cannot reap a listener between owner-file creation and native lock acquisition",
  async (t) => {
    const root = mkdtempSync("/tmp/pib-owner-publish-");
    const observer = new WakeState(root);
    const originalFiles = readdirSync(root);
    const child = start(
      "test/fixtures/intercom-wake-window.ts",
      ["publish", root],
      process.env,
      true,
    );
    try {
      const gate = child.child.stdio[3];
      assert.ok(gate instanceof Duplex);
      await child.wait(/owner_before_lock/);
      const created = readdirSync(root).filter((name) => !originalFiles.includes(name));
      assert.equal(created.length, 1, "the new listener has published exactly one owner file");
      let failure: unknown;
      try {
        observer.reserve("existing-listener");
      } catch (error) {
        failure = error;
      }
      const [createdFile] = created;
      assert.ok(createdFile !== undefined, "expected one created owner file");
      const retained = readdirSync(root).includes(createdFile);
      t.diagnostic(
        JSON.stringify({ ownerRetained: retained, peerAdmitted: !(failure instanceof Error) }),
      );
      gate.end(Buffer.from([1]));
      await child.wait(/owner_admitted/);
      assert.ok(retained, "a concurrent listener must not reap the initializing owner");
      assert.ok(failure instanceof Error, "the ledger lock fails closed during owner publication");
      assert.equal(
        Reflect.get(failure, "errcode"),
        5,
        "actual SQLite BUSY, not a missing owner file or fabricated admission",
      );
    } finally {
      await stop(child.child);
      observer.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "failed owner-publication COMMIT closes its OS lock and removes only its unpublished owner",
  async () => {
    const root = mkdtempSync("/tmp/pib-owner-commit-");
    const observer = new WakeState(root);
    const originalOwners = readdirSync(root).filter((name) => name.endsWith(".lock"));
    const child = start(
      "test/fixtures/intercom-wake-window.ts",
      ["publish", root],
      process.env,
      true,
    );
    const reader = new DatabaseSync(join(root, "wake-quota.sqlite"), { readOnly: true });
    try {
      const gate = child.child.stdio[3];
      assert.ok(gate instanceof Duplex);
      await child.wait(/owner_before_lock/);
      reader.exec("BEGIN");
      reader.prepare("SELECT count(*) FROM wake_attempts").get();
      const exited = once(child.child, "close");
      gate.end(Buffer.from([1]));
      await exited;
      assert.equal(child.child.exitCode, 1, "the real blocked FULL COMMIT fails startup closed");
      assert.match(child.output(), /database is locked/);
      assert.ok(!child.output().includes("owner_admitted"));
      assert.deepEqual(
        readdirSync(root).filter((name) => name.endsWith(".lock")),
        originalOwners,
        "a failed COMMIT cannot leave a live orphan owner lock or remove the other listener",
      );
      reader.exec("COMMIT");
      assert.equal(
        observer.reserve("existing-listener").kind,
        "reserved",
        "retained listener still works",
      );
    } finally {
      await stop(child.child);
      reader.close();
      observer.close();
      rmSync(root, { recursive: true, force: true });
    }
  },
);
