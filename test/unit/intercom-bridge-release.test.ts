import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test as nodeIt } from "node:test";
import { pathToFileURL } from "node:url";
import { record, text as textValue } from "../support/assertions.ts";
import {
  REPO_ROOT,
  isolatedRuntime,
  makePrivateDir,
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

nodeIt(
  "activateBridge rollback restores plist without reloading when write fails or old Node path is stale",
  { skip: process.platform !== "darwin" },
  (t) => {
    const home = makePrivateDir(t, "pib-activate-");
    const runtimeDir = isolatedRuntime(t, "pib-a-");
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
        ProgramArguments: ["/nonexistent/node-stale", oldScript, "--config", join(home, "c.json")],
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
    assert.deepEqual(readFileSync(plist), validPlist);
  },
);

nodeIt(
  "stageBridge fsyncs staged files and directories including .git-commit before rename and releases dir after rename",
  (t) => {
    const home = makePrivateDir(t, "pib-stage-");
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

nodeIt("pruneBridgeReleases skips concurrently removed sibling directories without ENOENT", (t) => {
  const home = makePrivateDir(t, "pib-prune-");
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
        assert.equal(removed, true);
        assert.deepEqual(origReaddir(${JSON.stringify(releases)}).sort(), ["git-active", "git-old-1", "git-old-3", "git-old-4"]);
      console.log("ok");
      `,
    ],
    { cwd: REPO_ROOT, encoding: "utf8", env: { ...process.env, HOME: home } },
  );
  assert.equal(out.trim(), "ok");
});
