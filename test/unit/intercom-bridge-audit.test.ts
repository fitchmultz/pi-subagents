import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { AUDIT_GENERATION_BYTES, AuditFile } from "../../src/pi-intercom/bridge-audit.ts";
import { syncFsFault } from "../support/intercom-bridge-fs-fault.ts";
import { REPO_ROOT, makePrivateDir } from "../support/intercom-bridge-improvements.ts";

nodeTest(
  "audit creation keeps permissions private without changing existing unsafe targets",
  (t) => {
    const dir = makePrivateDir(t, "pib-audit-mode-");
    const path = join(dir, "audit.jsonl");
    const umask = process.umask(0o277);
    try {
      using audit = new AuditFile(path);
      assert.equal(audit.write('{"event":"ready"}\n'), true);
      assert.equal(statSync(path).mode & 0o777, 0o600);
    } finally {
      process.umask(umask);
    }
    chmodSync(path, 0o644);
    assert.throws(() => new AuditFile(path), /mode 0600/);
    assert.equal(statSync(path).mode & 0o777, 0o644);
    assert.equal(readFileSync(path, "utf8"), '{"event":"ready"}\n');
    const fifo = join(dir, "audit.fifo");
    execFileSync("mkfifo", ["-m", "0600", fifo]);
    assert.throws(() => new AuditFile(fifo));
  },
);

nodeTest("failed audit creation removes the incomplete file and keeps the original error", (t) => {
  const dir = makePrivateDir(t, "pib-audit-create-");
  const path = join(dir, "audit.jsonl");
  const failure = new Error("fixture chmod failure");
  using _fault = syncFsFault(
    t.mock.method(fs, "fchmodSync", () => {
      throw failure;
    }),
  );
  assert.throws(
    () => new AuditFile(path),
    (error) => error === failure,
  );
  assert.equal(existsSync(path), false);
});

nodeTest(
  "audit startup and reload reject protected active and backup paths, including aliased ancestors",
  (t) => {
    const dir = makePrivateDir(t, "pib-audit-alias-");
    const path = join(dir, "audit.jsonl");
    const secret = join(dir, "secret.key");
    const aliasDir = join(dir, "alias");
    symlinkSync(dir, aliasDir);
    writeFileSync(secret, "private key", { mode: 0o600 });
    for (const alias of [secret, join(aliasDir, "secret.key")]) {
      assert.throws(() => new AuditFile(alias, [secret]), /must not alias/);
      assert.equal(readFileSync(secret, "utf8"), "private key");
    }
    const existingBackup = join(dir, "with-backup.jsonl.1");
    writeFileSync(existingBackup, "protected backup", { mode: 0o600 });
    assert.throws(
      () => new AuditFile(join(dir, "with-backup.jsonl"), [existingBackup]),
      /must not alias/,
    );
    assert.equal(readFileSync(existingBackup, "utf8"), "protected backup");
    assert.equal(existsSync(join(dir, "with-backup.jsonl")), false);

    using audit = new AuditFile(path, [secret]);
    const ready = '{"event":"ready"}\n';
    assert.equal(audit.write(ready), true);
    for (const protectedPath of [path, `${path}.1`, join(aliasDir, "audit.jsonl.1")]) {
      assert.throws(() => audit.assertNotAliased([protectedPath]), /must not alias/);
      assert.equal(audit.write('{"event":"must-not-write"}\n'), false);
      assert.equal(readFileSync(path, "utf8"), ready);
      assert.equal(existsSync(`${path}.1`), false);
      audit.assertNotAliased([secret]);
    }
    assert.equal(audit.write('{"event":"resumed"}\n'), true);
    assert.equal(readFileSync(path, "utf8"), `${ready}{"event":"resumed"}\n`);
  },
);

for (const obstruction of [0o500, 0o400, "protected hardlink"] as const) {
  nodeTest(
    `audit rotation preserves its previous generation with ${typeof obstruction === "number" ? `directory mode ${obstruction.toString(8)}` : obstruction}`,
    {
      skip: typeof obstruction === "number" && process.getuid?.() === 0,
    },
    (t) => {
      const dir = makePrivateDir(t, "pib-audit-rotate-");
      const path = join(dir, "audit.jsonl");
      const backup = `${path}.1`;
      const secret = join(dir, "secret.key");
      writeFileSync(secret, "keep", { mode: 0o600 });
      using audit = new AuditFile(path, [secret]);
      assert.equal(audit.write(`${"x".repeat(AUDIT_GENERATION_BYTES - 1)}\n`), true);
      if (obstruction === "protected hardlink") {
        linkSync(secret, backup);
      } else {
        writeFileSync(backup, "keep", { mode: 0o600 });
        chmodSync(dir, obstruction);
      }
      const event = '{"event":"after-deferred-rotation"}\n';
      try {
        assert.equal(audit.write(event), true);
      } finally {
        chmodSync(dir, 0o700);
      }
      assert.equal(readFileSync(backup, "utf8"), "keep");
      assert.equal(readFileSync(secret, "utf8"), "keep");
      assert.equal(statSync(path).size, AUDIT_GENERATION_BYTES + Buffer.byteLength(event));
    },
  );
}

nodeTest(
  "partial audit writes preserve concurrent appends and resume on a standalone JSONL line",
  (t) => {
    const path = join(makePrivateDir(t, "pib-audit-partial-"), "shared.jsonl");
    using writerA = new AuditFile(path);
    using writerB = new AuditFile(path);
    assert.equal(writerA.write('{"event":"first"}\n'), true);
    const write = fs.writeSync;
    let step = 0;
    {
      using _fault = syncFsFault(
        t.mock.method(
          fs,
          "writeSync",
          (fd: number, data: NodeJS.ArrayBufferView, offset?: number, length?: number): number => {
            step++;
            if (step === 1) {
              return write(fd, data, offset, 6);
            }
            if (step === 2) {
              assert.equal(writerB.write('{"event":"concurrent"}\n'), true);
              throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
            }
            return write(fd, data, offset, length);
          },
        ),
      );
      assert.equal(writerA.write('{"event":"partial-fail"}\n'), false);
    }
    assert.equal(writerA.write('{"event":"after-partial"}\n'), true);
    const raw = readFileSync(path, "utf8");
    assert.match(raw, /\{"event":"concurrent"\}\n/u);
    assert.match(raw, /^\{"event":"first"\}$/mu);
    assert.match(raw, /^\{"event":"after-partial"\}$/mu);
  },
);

nodeTest(
  "audit loss counts survive partial data and failed overflow reports; unsafe reloads use stderr",
  (t) => {
    const dir = makePrivateDir(t, "pib-audit-log-");
    const script = `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    import { join } from "node:path";
    import { auditTo, checkAuditProtectedPaths, log } from "./src/pi-intercom/bridge-protocol.ts";

    const path = join(${JSON.stringify(dir)}, "audit.jsonl");
    auditTo(path);
    log("before");
    const write = fs.writeSync;
    let partial = false;
    let overflow = false;
    fs.writeSync = (fd, data, offset, length) => {
      if (partial) {
        partial = false;
        throw Object.assign(new Error("fixture disk full"), { code: "ENOSPC" });
      }
      const event = data.toString();
      if (event.includes('"event":"lost_data"')) {
        partial = true;
        return write(fd, data, offset, 8);
      }
      if (!overflow && event.includes('"event":"log_overflow"')) {
        overflow = true;
        throw new Error("fixture overflow write failure");
      }
      return write(fd, data, offset, length);
    };
    syncBuiltinESMExports();
    log("lost_data");
    log("first_recovery");
    log("second_recovery");
    fs.writeSync = write;
    syncBuiltinESMExports();
    const before = fs.readFileSync(path, "utf8");
    const rows = before.trim().split("\\n").flatMap((line) => {
      try { return [JSON.parse(line)]; } catch { return []; }
    });
    assert.deepEqual(rows.map((row) => row.event), ["before", "first_recovery", "second_recovery", "log_overflow"]);
    assert.equal(rows.at(-1).lostEvents, 1);
    assert.throws(() => checkAuditProtectedPaths([path]), /must not alias/);
    log("allowlist_reloaded", { result: "failed_closed" });
    assert.equal(fs.readFileSync(path, "utf8"), before);
    checkAuditProtectedPaths([]);
    log("allowlist_reloaded", { result: "accepted" });
    assert.match(fs.readFileSync(path, "utf8"), /"result":"accepted"/);
  `;
    const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.match(run.stderr, /"event":"allowlist_reloaded","result":"failed_closed"/u);
  },
);
