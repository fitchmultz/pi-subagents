import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs, {
  rmSync,
  readFileSync,
  writeFileSync,
  type PathOrFileDescriptor,
  type ReadFileSyncOptions,
} from "node:fs";
import net from "node:net";
import { once } from "node:events";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deferCleanup } from "../support/cleanup.ts";
import { test as nodeTest } from "node:test";
import { fork } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { Worker } from "node:worker_threads";
import {
  BrokerPublication,
  brokerPidRecord,
  candidatePaths,
  isBrokerPidReused,
  reapCandidates,
} from "../../src/pi-intercom/broker/pid.ts";
import {
  brokerPackageVersion,
  compareVersions,
  isBrokerVersion,
} from "../../src/pi-intercom/broker/version.ts";
import { acquireSpawnClaim } from "../../src/pi-intercom/broker/spawn-claim.ts";
import { stopUnhealthyBrokerBeforeSpawn } from "../../src/pi-intercom/broker/spawn.ts";
import { assertRecord } from "../support/assertions.ts";
import { fixtureRuntime, startIncumbent } from "../support/intercom-broker-spawn.ts";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const pidDir = fixtureRuntime();

function assertLegacyLinuxLayout(record: string): void {
  // Older Linux clients reject every extra line after the native identity and version.
  const [, savedClock = "", ...remaining] = record
    .slice(record.indexOf("\n") + 1)
    .trim()
    .split("\n");
  assert.deepEqual(remaining, []);
  assert.ok(savedClock === "" || savedClock.startsWith("version "));
}

nodeTest("broker PID records preserve the legacy Linux identity and version layout", () => {
  const manifest: unknown = JSON.parse(
    readFileSync(path.join(projectRoot, "package.json"), "utf8"),
  );
  assertRecord(manifest);
  const record = brokerPidRecord();
  assert.equal(record.split("\n")[0], String(process.pid));
  assert.equal(record.trimEnd().split("\n").at(-1), `version ${String(manifest["version"])}`);
  if (process.platform === "linux" || process.platform === "darwin") {
    assertLegacyLinuxLayout(record);
  }
  assert.doesNotMatch(record, /^build /m);
  assert.equal(isBrokerPidReused(process.pid, record), false);
});

nodeTest(
  "macOS cleanup sees a fresh live PID file, never a touch of a replacement owner's file",
  { skip: process.platform !== "darwin" },
  (t) => {
    t.mock.timers.enable({ apis: ["setInterval"] });
    fs.mkdirSync(pidDir, { recursive: true });
    const dir = fs.mkdtempSync(path.join(pidDir, "publication-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pid = path.join(dir, "broker.pid");
    const bound = path.join(dir, "candidate");
    writeFileSync(bound, "");
    const publication = new BrokerPublication(pid, path.join(dir, "broker.sock"), bound);
    publication.publish();
    const original = readFileSync(pid, "utf8");
    const published = fs.statSync(pid).mtimeMs;
    const day = 86_400_000;
    fs.utimesSync(pid, 1, published / 1000);
    t.mock.timers.tick(day);
    const refreshed = fs.statSync(pid);
    assert.ok(refreshed.atimeMs > Date.now() - day);
    // Node's futimes converts the publication timestamp to microseconds.
    assert.ok(Math.abs(refreshed.mtimeMs - published) < 0.002);
    assert.equal(readFileSync(pid, "utf8"), original);
    fs.renameSync(pid, path.join(dir, "previous"));
    writeFileSync(pid, "next owner");
    fs.utimesSync(pid, 1, 1);
    t.mock.timers.tick(day);
    assert.equal(fs.statSync(pid).atimeMs, 1000);
    assert.equal(fs.statSync(pid).mtimeMs, 1000);
    publication.remove();
    assert.equal(readFileSync(pid, "utf8"), "next owner");
  },
);

nodeTest("broker release ordering is numeric and follows semver prerelease precedence", () => {
  const ordered = [
    "1.9.11",
    "1.10.0-0",
    "1.10.0-alpha",
    "1.10.0-alpha.1",
    "1.10.0-alpha.10",
    "1.10.0-alpha.a",
    "1.10.0-rc-1",
    "1.10.0",
    "2.0.0",
  ];
  for (const [i, left] of ordered.entries()) {
    for (const [j, right] of ordered.entries()) {
      assert.equal(Math.sign(compareVersions(left, right)), Math.sign(i - j));
    }
  }
  for (const invalid of ["1.2", "1.2.03", "1.2.3-", "1.2.3-a..1", "1.2.3-01", "v1.2.3"]) {
    assert.equal(isBrokerVersion(invalid), false);
  }
});

nodeTest(
  "PID alias to a real Linux thread cannot be a broker process",
  { skip: process.platform !== "linux" },
  async () => {
    const dir = pidDir;
    fs.mkdirSync(dir, { recursive: true });
    const pidPath = path.join(dir, "broker.pid");
    const worker = new Worker(
      `
    const { parentPort } = require("node:worker_threads");
    const status = require("node:fs").readFileSync("/proc/thread-self/status", "utf8");
    parentPort.once("message", () => parentPort.close());
    parentPort.postMessage({
      tid: Number(/^Pid:\\s+(\\d+)/m.exec(status)[1]),
      tgid: Number(/^Tgid:\\s+(\\d+)/m.exec(status)[1]),
    });
  `,
      { eval: true },
    );
    try {
      const payload: readonly unknown[] = await once(worker, "message");
      const identity = payload[0];
      assertRecord(identity);
      assert.ok(typeof identity["tgid"] === "number" && typeof identity["tid"] === "number");
      assert.equal(identity["tgid"], process.pid);
      assert.notEqual(identity["tid"], process.pid);
      process.kill(identity["tid"], 0); // Native signal-0 succeeds for this non-process TID.
      const record = `${identity["tid"]}\nversion ${brokerPackageVersion()}\n`;
      writeFileSync(pidPath, record);
      await stopUnhealthyBrokerBeforeSpawn();
      assert.equal(readFileSync(pidPath, "utf8"), record);
      process.kill(identity["tid"], 0); // Guard neither signals nor removes the alias.
    } finally {
      const exited = once(worker, "exit");
      worker.postMessage("normal exit", []);
      assert.deepEqual(await exited, [0]);
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "an unreadable broker PID record cannot authorize another broker",
  {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  },
  async () => {
    fs.mkdirSync(pidDir, { recursive: true });
    const pidPath = path.join(pidDir, "broker.pid");
    writeFileSync(pidPath, String(process.pid), { mode: 0o600 });
    fs.chmodSync(pidPath, 0);
    try {
      assert.throws(() => readFileSync(pidPath), { code: "EACCES" });
      await assert.rejects(stopUnhealthyBrokerBeforeSpawn(), /refusing to spawn a second broker/);
    } finally {
      fs.chmodSync(pidPath, 0o600);
      rmSync(pidDir, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "native PID identity preserves a live process and only disproves comparable identities",
  { skip: process.platform !== "linux" },
  async (t) => {
    const dir = pidDir;
    fs.mkdirSync(dir, { recursive: true });
    const pidPath = path.join(dir, "broker.pid");
    try {
      const record = brokerPidRecord();
      const [pid, line] = record.trim().split("\n");
      assert.ok(pid !== undefined && line !== undefined, "expected a pid line and identity line");
      const [version, boot, namespace, clock, start] = line.split(" ");
      assert.ok(
        version !== undefined &&
          boot !== undefined &&
          namespace !== undefined &&
          clock !== undefined &&
          start !== undefined,
        "expected a complete identity line",
      );
      assert.equal(version, "linux-v1");
      assert.equal(boot, readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim());
      assert.equal(namespace, fs.readlinkSync("/proc/self/ns/pid"));
      assert.equal(clock, fs.readlinkSync("/proc/self/ns/time"));
      const stat = readFileSync("/proc/self/stat", "utf8");
      assert.equal(start, stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/)[19]);
      writeFileSync(pidPath, record);
      await assert.rejects(stopUnhealthyBrokerBeforeSpawn(), /refusing to spawn a second broker/);
      assert.equal(readFileSync(pidPath, "utf8"), record);
      assert.equal(isBrokerPidReused(process.pid, record), false);
      // Format/decision controls against real proc metadata, not simulated procfs.
      assert.equal(
        isBrokerPidReused(process.pid, `${pid}\nlinux-v2 ${boot} ${namespace} ${clock} ${start}\n`),
        false,
      );
      assert.equal(isBrokerPidReused(process.pid, `${pid}\nlinux-v1 broken\n`), false);
      assert.equal(
        isBrokerPidReused(
          process.pid,
          `${pid}\nlinux-v1 ${boot} pid:[0] ${clock} ${start}\nunknown\n`,
        ),
        false,
      );
      assert.equal(
        isBrokerPidReused(
          process.pid,
          record.replace(`${clock} ${start}\n`, `${clock} ${BigInt(start) + 1n}\n`),
        ),
        true,
      );
      assert.equal(
        isBrokerPidReused(
          process.pid,
          `${pid}\nlinux-v1 ${boot} ${namespace} time:[0] ${BigInt(start) + 1n}\n`,
        ),
        false,
        "different clock view cannot disprove start identity",
      );
      assert.equal(
        isBrokerPidReused(process.pid, `${pid}\nlinux-v1 ${boot} pid:[0] ${clock} ${start}\n`),
        true,
      );
      const otherBoot = `${boot[0] === "0" ? "1" : "0"}${boot.slice(1)}`;
      assert.equal(
        isBrokerPidReused(
          process.pid,
          `${pid}\nlinux-v1 ${otherBoot} ${namespace} ${clock} ${start}\n`,
        ),
        true,
      );
      const claimPath = path.join(dir, "broker.spawn.lock");
      const release = acquireSpawnClaim(claimPath);
      assert.ok(release !== undefined);
      try {
        const claim = readFileSync(claimPath, "utf8").split("\n");
        assert.equal(claim[0], pid);
        assert.ok(Number.isFinite(Number(claim[1])));
        assert.equal(claim[2], line, "startup claim publishes the verified native birth");
        assert.equal(acquireSpawnClaim(claimPath), undefined, "matching live birth stays owned");
      } finally {
        release();
      }
      writeFileSync(claimPath, `${pid}\n0\nlinux-v1 ${otherBoot} ${namespace} ${clock} ${start}\n`);
      const reclaimed = acquireSpawnClaim(claimPath);
      reclaimed?.();
      assert.ok(reclaimed !== undefined, "proven-replaced birth permits reclaim, not lock age");
      assert.equal(fs.existsSync(claimPath), false);
      t.mock.method(process, "kill", () => {
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      });
      writeFileSync(pidPath, `${pid}\nlinux-v1 ${otherBoot} ${namespace} ${clock} ${start}\n`);
      await assert.rejects(stopUnhealthyBrokerBeforeSpawn(), /refusing to spawn a second broker/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "unreadable or mismatched procfs views cannot disprove a live PID",
  { skip: process.platform !== "linux" },
  (t) => {
    // A stale-looking record still cannot override an unreadable native identity.
    const record = brokerPidRecord().replace(
      /(\d+)\n(?=version )/,
      (_match: string, ticks: string) => `${BigInt(ticks) + 1n}\n`,
    );
    const read = fs.readFileSync;
    try {
      for (const view of ["denied", "ancestor", "missing-stat"] as const) {
        const mocked = t.mock.method(
          fs,
          "readFileSync",
          (
            file: PathOrFileDescriptor,
            options?: Readonly<ReadFileSyncOptions> | BufferEncoding | null,
          ) => {
            if (String(file) === "/proc/self/status") {
              if (view === "denied") {
                throw Object.assign(new Error("not permitted"), { code: "EACCES" });
              }
              if (view === "ancestor") {
                return `NStgid:\t99999\t${process.pid}\n`;
              }
            }
            if (view === "missing-stat" && String(file).endsWith("/stat")) {
              throw Object.assign(new Error("gone"), { code: "ENOENT" });
            }
            if (typeof options === "string") {
              return read(file, options);
            }
            if (options === undefined || options === null) {
              return read(file);
            }
            return read(file, options);
          },
        );
        syncBuiltinESMExports();
        assert.equal(isBrokerPidReused(process.pid, record), false);
        assert.equal(brokerPidRecord(), `${process.pid}\nversion ${brokerPackageVersion()}\n`);
        mocked.mock.restore();
      }
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "macOS broker records use native births and publication bounds for PID and claim liveness",
  { skip: process.platform !== "darwin" },
  async () => {
    fs.mkdirSync(pidDir, { recursive: true });
    const child = fork(path.join(projectRoot, "test/fixtures/broker-birth-owner.ts"), [], {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(child, "exit");
    try {
      const payload: readonly unknown[] = await once(child, "message");
      const record = payload[0];
      assert.ok(typeof record === "string" && child.pid !== undefined);
      assert.match(record, new RegExp(`^${child.pid}\\n[A-Z][a-z]{2} `));
      assertLegacyLinuxLayout(record);
      const pidPath = path.join(pidDir, "broker.pid");
      writeFileSync(pidPath, record);
      await assert.rejects(stopUnhealthyBrokerBeforeSpawn(), /refusing to spawn a second broker/);
      assert.equal(isBrokerPidReused(child.pid, record), false, "no publication proves nothing");
      assert.equal(isBrokerPidReused(child.pid, record, Date.now() + 86400000), false);
      const claimPath = path.join(pidDir, "broker.spawn.lock");
      const identity = record.slice(record.indexOf("\n") + 1);
      writeFileSync(claimPath, `${child.pid}\n0\n${identity}`);
      assert.equal(acquireSpawnClaim(claimPath), undefined, "old embedded timestamp is not proof");
      // These stale record mtimes predate the real detached process birth. This exercises
      // the native proof boundary without pretending to force the OS to recycle a PID.
      fs.utimesSync(pidPath, 1, 1);
      fs.utimesSync(claimPath, 1, 1);
      await stopUnhealthyBrokerBeforeSpawn();
      const release = acquireSpawnClaim(claimPath);
      assert.ok(release !== undefined, "native later birth permits reclaim");
      release();
      process.kill(child.pid, 0);
      assert.equal(readFileSync(pidPath, "utf8"), record, "no process or PID record is removed");
    } finally {
      child.disconnect();
      await exited;
      rmSync(pidDir, { recursive: true, force: true });
    }
  },
);

nodeTest(
  "dead native claim owner is reclaimed and release preserves a replacement inode",
  async () => {
    fs.mkdirSync(pidDir, { recursive: true });
    const claimPath = path.join(pidDir, "broker.spawn.lock");
    const child = fork(path.join(projectRoot, "test/fixtures/broker-birth-owner.ts"), [claimPath], {
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
    const exited = once(child, "exit");
    try {
      await once(child, "message");
      assert.equal(Number.parseInt(readFileSync(claimPath, "utf8"), 10), child.pid);
      assert.equal(acquireSpawnClaim(claimPath), undefined, "published live native owner blocks");
      child.disconnect();
      await exited;
      const release = acquireSpawnClaim(claimPath);
      assert.ok(release !== undefined, "proven exited owner is reclaimable");
      fs.unlinkSync(claimPath);
      writeFileSync(claimPath, "replacement claim\n");
      release();
      assert.equal(readFileSync(claimPath, "utf8"), "replacement claim\n");
    } finally {
      if (child.connected) {
        child.disconnect();
      }
      await exited;
      rmSync(pidDir, { recursive: true, force: true });
    }
  },
);

nodeTest("spawn guard fails loud instead of killing a live unhealthy broker PID", async (t) => {
  const intercomDir = pidDir;
  fs.mkdirSync(intercomDir, { recursive: true });
  const pidPath = path.join(intercomDir, "broker.pid");
  const signals: Array<NodeJS.Signals | 0> = [];
  t.mock.method(process, "kill", (_: number, signal?: NodeJS.Signals | 0) => {
    signals.push(signal ?? "SIGTERM");
    return true;
  });

  try {
    writeFileSync(pidPath, `12345\nversion ${brokerPackageVersion()}\n`);
    await assert.rejects(
      () => stopUnhealthyBrokerBeforeSpawn(),
      /refusing to spawn a second broker/,
    );
    assert.deepEqual(signals, [0]);
  } finally {
    rmSync(intercomDir, { recursive: true, force: true });
  }
});

nodeTest("spawn guard treats EPERM as a live unhealthy broker PID and fails loud", async (t) => {
  const intercomDir = pidDir;
  fs.mkdirSync(intercomDir, { recursive: true });
  const pidPath = path.join(intercomDir, "broker.pid");
  t.mock.method(process, "kill", () => {
    throw Object.assign(new Error("alive but not owned"), { code: "EPERM" });
  });

  try {
    writeFileSync(pidPath, "12345");
    await assert.rejects(
      () => stopUnhealthyBrokerBeforeSpawn(),
      /refusing to spawn a second broker/,
    );
  } finally {
    rmSync(intercomDir, { recursive: true, force: true });
  }
});

nodeTest(
  "candidate reaping uses one PID check and survives a concurrently unlinked record",
  async (t) => {
    fs.mkdirSync(pidDir, { recursive: true });
    const dir = fs.mkdtempSync(path.join(pidDir, "reap-"));
    const incumbent = await startIncumbent();
    const candidate = candidatePaths(path.join(dir, "broker.pid"), incumbent.pid);
    const server = net.createServer();
    deferCleanup(t, async () => {
      await incumbent.dispose();
      rmSync(dir, { recursive: true, force: true });
    });
    await new Promise<void>((resolve) => {
      server.listen(candidate.socketPath, resolve);
    });
    deferCleanup(
      t,
      () =>
        new Promise<void>((resolve) => {
          server.close(() => resolve());
        }),
    );
    writeFileSync(candidate.pidTempPath, incumbent.record);
    const kill = t.mock.method(process, "kill");
    reapCandidates(dir);
    assert.equal(
      kill.mock.calls.filter(({ arguments: args }) => args[0] === incumbent.pid && args[1] === 0)
        .length,
      1,
    );
    assert.equal(readFileSync(candidate.pidTempPath, "utf8"), incumbent.record);
    assert.equal(fs.statSync(candidate.socketPath).isSocket(), true);

    const read = fs.readFileSync;
    const watchedRead = t.mock.method(
      fs,
      "readFileSync",
      (
        file: PathOrFileDescriptor,
        options?: Readonly<ReadFileSyncOptions> | BufferEncoding | null,
      ) => {
        const raw = read(
          file,
          typeof options === "string" ? { encoding: options } : (options ?? {}),
        );
        if (
          raw === incumbent.record &&
          (typeof file === "number" || file === candidate.pidTempPath)
        ) {
          fs.unlinkSync(candidate.pidTempPath);
        }
        return raw;
      },
    );
    syncBuiltinESMExports();
    try {
      reapCandidates(dir);
      assert.equal(fs.existsSync(candidate.pidTempPath), false);
      assert.equal(fs.statSync(candidate.socketPath).isSocket(), true);
    } finally {
      watchedRead.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest("PID publication rejects a replaced candidate record at commit", async (t) => {
  fs.mkdirSync(pidDir, { recursive: true });
  const dir = fs.mkdtempSync(path.join(pidDir, "commit-"));
  const incumbent = await startIncumbent();
  const pidPath = path.join(dir, "broker.pid");
  const socketPath = path.join(dir, "broker.sock");
  const bound = candidatePaths(pidPath, process.pid).socketPath;
  const candidate = candidatePaths(pidPath, incumbent.pid);
  const server = net.createServer();
  deferCleanup(t, async () => {
    await incumbent.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => {
    server.listen(candidate.socketPath, resolve);
  });
  deferCleanup(
    t,
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  writeFileSync(bound, "");
  const publication = new BrokerPublication(pidPath, socketPath, bound);
  deferCleanup(t, () => publication.remove());
  publication.publish();
  const ownRecord = readFileSync(pidPath, "utf8");
  writeFileSync(candidate.pidTempPath, incumbent.record);
  publication.switchListener(incumbent.pid, "0.0.1");
  for (const wrongOwner of [
    ownRecord.replace(/^version .*$/m, "version 0.0.1"),
    `${incumbent.pid}\nversion 0.0.1\n`,
    incumbent.record.replace(/^version .*$/m, "version 0.0.2"),
  ]) {
    writeFileSync(candidate.pidTempPath, wrongOwner);
    assert.throws(() => publication.commit(incumbent.pid, "0.0.1"), /candidate changed/);
    assert.equal(readFileSync(pidPath, "utf8"), ownRecord);
  }
  writeFileSync(candidate.pidTempPath, incumbent.record);
  publication.commit(incumbent.pid, "0.0.1");
  assert.equal(readFileSync(pidPath, "utf8"), incumbent.record);
  publication.rollback();
  assert.equal(readFileSync(pidPath, "utf8"), ownRecord);
  assert.equal(publication.isPublished(), true);
});
