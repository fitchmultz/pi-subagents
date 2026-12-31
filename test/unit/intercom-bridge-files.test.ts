import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { loadConfig } from "../../src/pi-intercom/bridge-config.ts";
import { readBridgeFile, writeBridgeFile } from "../../src/pi-intercom/bridge-files.ts";
import {
  privateDatabase,
  privateFile,
  stateDirectory,
} from "../../src/pi-intercom/bridge-storage.ts";
import { syncFsFault } from "../support/intercom-bridge-fs-fault.ts";
import { makePrivateDir } from "../support/intercom-bridge-improvements.ts";

for (const kind of ["bridge input", "private storage", "SQLite sidecar"] as const) {
  nodeTest(`${kind} rejects FIFOs without blocking`, (t) => {
    const dir = makePrivateDir(t, "pib-fifo-");
    const path = join(dir, "db.sqlite");
    if (kind === "SQLite sidecar") {
      privateDatabase(dir, "db.sqlite").db.close();
    }
    execFileSync("mkfifo", ["-m", "0600", kind === "SQLite sidecar" ? `${path}-wal` : path]);
    if (kind === "bridge input") {
      assert.throws(() => readBridgeFile(path, false, 1024), /bounded regular file/);
    } else {
      assert.throws(
        () => (kind === "private storage" ? privateFile(path) : privateDatabase(dir, "db.sqlite")),
        /owned regular files/,
      );
    }
  });
}

nodeTest("bridge input accepts the exact byte limit and rejects hardlinked private files", (t) => {
  const dir = makePrivateDir(t, "pib-files-");
  const path = join(dir, "payload");
  const data = Buffer.alloc(70_000, 0x61);
  writeBridgeFile(path, data, 0o600);
  assert.deepEqual(readBridgeFile(path, true, data.byteLength), data);
  assert.throws(() => readBridgeFile(path, true, data.byteLength - 1), /bounded regular file/);
  linkSync(path, join(dir, "alias"));
  assert.throws(() => readBridgeFile(path, true, data.byteLength), /one link/);
  assert.deepEqual(readBridgeFile(path, false, data.byteLength), data);
  assert.deepEqual(readdirSync(dir).sort(), ["alias", "payload"]);
});

nodeTest(
  "failed bridge-file publication cleans up and reports the original rename failure",
  (t) => {
    const dir = makePrivateDir(t, "pib-file-write-");
    assert.throws(() => writeBridgeFile(dir, "data", 0o600));
    assert.deepEqual(readdirSync(dir), []);

    const target = join(dir, "target");
    const primary = new Error("fixture rename failure");
    using _fault = syncFsFault(
      t.mock.method(fs, "renameSync", () => {
        throw primary;
      }),
      t.mock.method(fs, "rmSync", () => {
        throw new Error("fixture cleanup failure");
      }),
    );
    assert.throws(
      () => writeBridgeFile(target, "data", 0o600),
      (error) => error === primary,
    );
    assert.equal(existsSync(target), false);
  },
);

nodeTest(
  "SQLite state resolves symlinked ancestors but rejects relative paths and protected sidecars",
  (t) => {
    const root = makePrivateDir(t, "pib-db-path-");
    const dir = join(root, "state");
    mkdirSync(dir, { mode: 0o700 });
    symlinkSync(root, join(root, "alias"));
    const viaAlias = join(root, "alias/state");
    assert.throws(
      () => stateDirectory("relative/nonexistent"),
      /must be an absolute owned directory/,
    );
    assert.equal(stateDirectory(viaAlias), realpathSync(dir));
    const { db } = privateDatabase(viaAlias, "state.sqlite");
    db.close();
    assert.equal(existsSync(join(dir, "state.sqlite")), true);

    const unrelated = join(root, "unrelated");
    writeFileSync(unrelated, "keep", { mode: 0o600 });
    const journal = join(dir, "state.sqlite-journal");
    symlinkSync(unrelated, journal);
    assert.throws(() => privateDatabase(dir, "state.sqlite"), { code: "ELOOP" });
    assert.equal(readFileSync(unrelated, "utf8"), "keep");
  },
);

for (const existing of [false, true]) {
  nodeTest(
    `bad SQLite sidecar ${existing ? "preserves an existing database" : "removes a newly created database"}`,
    (t) => {
      const dir = makePrivateDir(t, "pib-db-sidecar-");
      const path = join(dir, "state.sqlite");
      if (existing) {
        using db = privateDatabase(dir, "state.sqlite").db;
        db.exec("CREATE TABLE sentinel(value TEXT); INSERT INTO sentinel VALUES ('keep');");
      }
      writeFileSync(`${path}-wal`, "keep sidecar", { mode: 0o600 });
      chmodSync(`${path}-wal`, 0o644);
      assert.throws(() => privateDatabase(dir, "state.sqlite"), /mode 0600/);
      assert.equal(existsSync(path), existing);
      assert.equal(readFileSync(`${path}-wal`, "utf8"), "keep sidecar");
      if (existing) {
        fs.unlinkSync(`${path}-wal`);
        using db = privateDatabase(dir, "state.sqlite").db;
        assert.equal(db.prepare("SELECT value FROM sentinel").get()?.["value"], "keep");
      }
    },
  );
}

nodeTest("failed SQLite open never unlinks a replacement database", (t) => {
  const dir = makePrivateDir(t, "pib-db-replacement-");
  const path = join(dir, "state.sqlite");
  const sidecar = `${path}-wal`;
  const replacement = join(dir, "replacement");
  writeFileSync(sidecar, "", { mode: 0o600 });
  chmodSync(sidecar, 0o644);
  writeFileSync(replacement, "replacement", { mode: 0o600 });
  const open = fs.openSync;
  using _fault = syncFsFault(
    t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
      if (args[0] === sidecar) {
        renameSync(replacement, path);
      }
      return open(...args);
    }),
  );
  assert.throws(() => privateDatabase(dir, "state.sqlite"), /mode 0600/);
  assert.equal(readFileSync(path, "utf8"), "replacement");
});

nodeTest("SQLite creation enforces private permissions despite restrictive umask", (t) => {
  const dir = makePrivateDir(t, "pib-db-mode-");
  const previous = process.umask(0o277);
  try {
    const { db, created } = privateDatabase(dir, "state.sqlite");
    using database = db;
    database.exec("CREATE TABLE usable(value TEXT)");
    assert.equal(created, true);
    assert.equal(statSync(join(dir, "state.sqlite")).mode & 0o777, 0o600);
  } finally {
    process.umask(previous);
  }
});

nodeTest("failed SQLite permissions close the creation descriptor and remove the file", (t) => {
  const dir = makePrivateDir(t, "pib-db-chmod-");
  const primary = new Error("fixture chmod failure");
  const chmod = t.mock.method(fs, "fchmodSync", () => {
    throw primary;
  });
  using _fault = syncFsFault(chmod);
  assert.throws(
    () => privateDatabase(dir, "state.sqlite"),
    (error) => error === primary,
  );
  const descriptor = chmod.mock.calls[0]?.arguments[0];
  assert.ok(descriptor !== undefined);
  assert.throws(() => fs.fstatSync(descriptor), { code: "EBADF" });
  assert.deepEqual(readdirSync(dir), []);
});

nodeTest("bridge config rejects a wake key containing invalid UTF-8", (t) => {
  const dir = makePrivateDir(t, "pib-config-utf8-");
  const envFile = join(dir, "wake.env");
  writeFileSync(
    envFile,
    Buffer.concat([
      Buffer.from("GROK_WAKE_WEBHOOK_URL=https://example.com/hook\nGROK_WAKE_WEBHOOK_KEY="),
      Buffer.from([0xff, 0xfe]),
    ]),
    { mode: 0o600 },
  );
  const config = join(dir, "config.json");
  writeBridgeFile(
    config,
    JSON.stringify({
      port: 0,
      ca: join(dir, "ca.pem"),
      cert: join(dir, "cert.pem"),
      key: join(dir, "key.pem"),
      stateDir: dir,
      clients: [{ fingerprint256: "AA".repeat(32), name: "bot", cwd: dir, wake: { envFile } }],
    }),
    0o600,
  );
  assert.throws(() => loadConfig(config), { code: "ERR_ENCODING_INVALID_ENCODED_DATA" });
});
