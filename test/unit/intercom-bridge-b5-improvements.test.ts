import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { basename, join } from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { pathToFileURL } from "node:url";
import { TLSSocket } from "node:tls";
import { Handshakes } from "../../src/pi-intercom/bridge-admission.ts";
import { AUDIT_GENERATION_BYTES, AuditFile } from "../../src/pi-intercom/bridge-audit.ts";
import { readBridgeFile } from "../../src/pi-intercom/bridge-files.ts";
import { Mailbox, MailboxPool } from "../../src/pi-intercom/bridge-mailbox.ts";
import { Fault, label } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { privateDatabase, privateFile } from "../../src/pi-intercom/bridge-storage.ts";
import { WakeOwner, stoppedWakeOwner } from "../../src/pi-intercom/bridge-wake-owner.ts";
import { WakeState } from "../../src/pi-intercom/bridge-wake-state.ts";
import { WakeDeliveries } from "../../src/pi-intercom/bridge-wake.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { record, text as textValue } from "../support/assertions.ts";
import {
  REPO_ROOT,
  isolatedRuntime,
  makePrivateDir,
  sampleFrom,
} from "../support/intercom-bridge-improvements.ts";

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
      const before = record(deliveries)["generation"];
      try {
        assert.throws(() => deliveries.rearm(), /rearm-storage-error/);
        assert.equal(record(deliveries)["generation"], before);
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
        record(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")))["version"],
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
      assert.equal(staleReceipt["status"], "failed");
      assert.doesNotMatch(String(staleReceipt["detail"]), /rollback failed/);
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
      assert.equal(writeFailReceipt["status"], "failed");
      assert.match(String(writeFailReceipt["detail"]), /plist-write-denied/);
      assert.equal(readFileSync(calls, "utf8").trim(), "", "no launchctl calls before reload");
    },
  );

  // B5-16
  nodeIt(
    "stageBridge fsyncs staged files and directories including .git-commit before rename and releases dir after rename",
    (t) => {
      const home = makePrivateDir(t, "pib-b516-");
      const version = textValue(
        record(JSON.parse(readFileSync(join(REPO_ROOT, "package.json"), "utf8")))["version"],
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
        const inbox = record(volatileSession)["inbox"];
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
