import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest } from "node:test";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { Parking } from "../../src/agent/parking.ts";
import { ownIdentity, pruneParkingSnapshots } from "../../src/agent/process.ts";
import { enqueue, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { fixture, parkedFixture } from "../support/agent-parking-fixture.ts";

nodeTest("pruning retires a stale parking marker with no working files", (t) => {
  const { base, launch, runDir } = fixture(t);
  const token = "stale-marker";
  write(path.join(runDir, "actor.lock", "process.json"), {
    pid: 1234,
    token,
    identity: "unverified",
  });
  write(path.join(runDir, `exit-${token}.json`), {
    pid: 1234,
    code: 0,
    signal: null,
    at: Date.now(),
  });
  const marker = path.join(runDir, "actor.lock", "parking.json");
  write(marker, {});
  assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 0);
  assert.equal(fs.existsSync(marker), false);
});

nodeTest(
  "pruning withdraws parked authority first and reopens the unchanged native journal",
  async (t) => {
    const { agentDir, base, cwd, runDir } = fixture(t);
    const sdk = await loadSDK(packageRoot());
    const manager = sdk.SessionManager.create(cwd, runDir);
    manager.appendMessage({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "p",
      model: "m",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1,
    });
    const file = manager.getSessionFile();
    assert.ok(file !== undefined, "expected a persisted child journal");
    const launch = { ...usageLaunch(file), agentDir, cwd, sessionId: manager.getSessionId() };
    const entries = manager.getEntries();
    const journal = fs.readFileSync(file);
    const { authority, state } = parkedFixture(runDir, launch, { ageMs: 60_000 });
    const remove = fs.rmSync;
    const removed: string[] = [];
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      if (target === state || target === authority) {
        if (target === state) {
          assert.equal(fs.existsSync(authority), false);
        }
        removed.push(target);
      }
      remove(target, options);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(pruneParkingSnapshots(base, launch, { apply: true, ttlMs: 30_000 }), 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(removed, [authority, state]);
    assert.deepEqual(fs.readFileSync(file), journal);
    assert.ok(fs.existsSync(path.join(runDir, "launch.json")));
    assert.ok(fs.existsSync(path.join(runDir, "result.json")));
    const reopened = new Parking(base, launch, "generation", sdk).open();

    assert.equal(reopened.getSessionFile(), file);
    assert.equal(reopened.getSessionDir(), runDir);
    assert.deepEqual(reopened.getEntries(), entries);
  },
);

nodeTest("prunes orphaned snapshots without deleting current parking authority", (t) => {
  const { base, launch, runDir } = fixture(t);
  const { authority, state } = parkedFixture(runDir, launch);
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  fs.symlinkSync(orphan, path.join(runDir, "working-link.json"));
  assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.ok(fs.lstatSync(path.join(runDir, "working-link.json")).isSymbolicLink());
  assert.ok(fs.existsSync(authority));
  assert.ok(fs.existsSync(state));
});

const dayMs = 24 * 60 * 60_000;
for (const condition of [
  "fresh",
  "unsettled",
  "malformed-result",
  "live",
  "pending",
  "parking",
  "successor",
]) {
  nodeTest(`preserves a ${condition} parked snapshot`, (t) => {
    const { base, launch, runDir } = fixture(t);
    const { authority, state, token } = parkedFixture(runDir, launch, {
      ageMs: condition === "fresh" ? dayMs / 2 : 2 * dayMs,
      settled: condition !== "unsettled",
      malformedResult: condition === "malformed-result",
    });
    if (condition === "live") {
      write(path.join(runDir, "actor.lock", "process.json"), { ...ownIdentity(), token });
    } else if (condition === "pending") {
      enqueue(base, launch, { action: "steer", prompt: "Queued guidance" });
    } else if (condition === "parking") {
      write(path.join(runDir, "actor.lock", "parking.json"), {});
    } else if (condition === "successor") {
      const id = "next";
      write(path.join(base, id, "launch.json"), { ...launch, id });
      write(path.join(runDir, "successor.json"), { id });
    }
    assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 0);
    assert.ok(fs.existsSync(authority));
    assert.ok(fs.existsSync(state));
  });
}

nodeTest("maintenance CLI reclaims a fresh oversized snapshot left by a closed actor", (t) => {
  const { base, launch, runDir } = fixture(t);
  const { authority, state, token } = parkedFixture(runDir, launch, { bytes: 2 * 1024 ** 2 + 1 });
  const marker = path.join(runDir, "actor.lock", "parking.json");
  const pid = 1;
  write(path.join(runDir, "actor.lock", "process.json"), { pid, token, identity: "unverified" });
  write(path.join(runDir, `exit-${token}.json`), { pid, code: 0, signal: null, at: Date.now() });
  write(marker, {});
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  const cli = fileURLToPath(new URL("../../dist/agent/prune-dead-witnesses.js", import.meta.url));
  const run = (mode: string) =>
    execFileSync(process.execPath, [cli, "--root", path.dirname(base), mode], {
      encoding: "utf8",
    }).trim();
  const candidates = [authority, state, marker, orphan];
  assert.match(run("--dry-run"), /Would prune 2 parking snapshots\.$/);
  assert.ok(candidates.every(fs.existsSync));
  const inaccessible = path.join(base, "disappearing-run");
  fs.mkdirSync(inaccessible);
  // Replace the directory after enumeration so probing its launch really raises ENOTDIR.
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readdirSync;
    fs.readdirSync = (dir, options) => {
      const entries = read(dir, options);
      if (dir === ${JSON.stringify(base)}) {
        fs.rmdirSync(${JSON.stringify(inaccessible)});
        fs.writeFileSync(${JSON.stringify(inaccessible)}, "");
      }
      return entries;
    };
    syncBuiltinESMExports();
  `;
  const applied = spawnSync(
    process.execPath,
    [
      `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      cli,
      "--root",
      path.dirname(base),
      "--apply",
    ],
    { encoding: "utf8" },
  );
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /Skipped .*disappearing-run: ENOTDIR/);
  assert.match(applied.stdout.trim(), /Pruned 2 parking snapshots\.$/);
  assert.ok(candidates.every((file) => !fs.existsSync(file)));
});
