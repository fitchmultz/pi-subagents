import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import * as path from "node:path";
import { it as nodeIt } from "node:test";
import { PARK, isParkRequest } from "../../src/shared/parking.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import {
  exitReceipt,
  generation,
  inspectPark,
  parkedToken,
  recordWakeFailure,
  stoppingGeneration,
} from "../../src/agent/generation.ts";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { ParkedChildren, Parking } from "../../src/agent/parking.ts";
import { shells } from "../../src/agent/process.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";
import { makeRegressionLaunch } from "../support/regression-launch.ts";

nodeIt(
  "parkedToken handles corrupt parked.json and generation/process validate tokens with safeId",
  (t) => {
    const dir = testDirectory(t, "generation-");
    fs.writeFileSync(path.join(dir, "parked.json"), "{not-json");
    assert.equal(parkedToken(dir), undefined);
    assert.throws(() => generation(dir, undefined));
    assert.throws(() => inspectPark(dir, undefined));

    assert.throws(
      () => exitReceipt(dir, { pid: 1, token: "../escape" }),
      /Invalid run\/session ID/,
    );
    assert.throws(() => stoppingGeneration(dir, "../escape"), /Invalid run\/session ID/);
    assert.throws(
      () =>
        recordWakeFailure(dir, "../escape", "boom", {
          previous: undefined,
          journalOpened: false,
        }),
      /Invalid run\/session ID/,
    );

    const base = testDirectory(t, "shells-base-");
    const launch = makeRegressionLaunch({
      id: "run-1",
      cwd: base,
      sessionFile: path.join(base, "run-1", "s.jsonl"),
    });
    assert.throws(() => shells(base, launch, "../escape"), /Invalid run\/session ID/);
  },
);

for (const failure of ["corrupt receipt", "release, disposal, and publication"] as const) {
  nodeIt(`parking records failures: ${failure}`, async (t) => {
    const base = testDirectory(t, "parking-");
    const sdk = await loadSDK(packageRoot());
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    deferCleanup(t, native.dispose);
    const runDir = runDirectory(base, "run-commit");
    fs.mkdirSync(path.join(runDir, "actor.lock"), { recursive: true, mode: 0o700 });
    const launch = makeRegressionLaunch({
      id: "run-commit",
      cwd: base,
      sessionFile: path.join(runDir, "session.jsonl"),
    });
    const corrupt = failure === "corrupt receipt";
    const parking = new Parking(base, launch, randomUUID(), {
      ...sdk,
      writeWorkingSession: () => {
        if (!corrupt) {
          throw new Error("save failed");
        }
      },
    });
    deferCleanup(
      t,
      native.pi.events.on(PARK, (request) => {
        if (isParkRequest(request)) {
          request.reply(Promise.resolve(true));
        }
      }),
    );
    const services = await sdk.createAgentSessionServices({ cwd: base, agentDir: base });
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({ services, sessionManager })),
        services,
        diagnostics: [],
      }),
      { cwd: base, agentDir: base, sessionManager: native.session.sessionManager },
    );
    deferCleanup(t, runtime.dispose.bind(runtime));
    Reflect.set(runtime.session, "acquireWorkingSession", () =>
      Promise.resolve({
        state: { leafId: runtime.session.sessionManager.getLeafId() },
        sleepReady: true,
        blockers: [],
        assertHeld: () => undefined,
        release: () => (corrupt ? Promise.resolve() : Promise.reject(new Error("release-boom"))),
      }),
    );
    Reflect.set(runtime, "setFinalization", () => undefined);
    t.mock.method(runtime, "dispose", () => {
      if (!corrupt) {
        return Promise.reject(new Error("dispose-boom"));
      }
      fs.writeFileSync(path.join(runDir, "parked.json"), "{corrupt-json");
      return Promise.resolve();
    });

    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    assert.equal(parking.eligible(runtime.session, false), false);
    now = 400_000;

    const failedReceipt = path.join(runDir, "park-failed.json");
    if (!corrupt) {
      fs.mkdirSync(failedReceipt, { mode: 0o700 });
    }
    const errors: string[] = [];
    assert.equal(
      await parking.park(runtime, {
        pi: native.pi,
        busy: false,
        quiet: () => true,
        errors,
        signal: new AbortController().signal,
        dispose: () => runtime.dispose(),
      }),
      "exit-failed",
    );
    if (corrupt) {
      const recorded: unknown = JSON.parse(fs.readFileSync(failedReceipt, "utf8"));
      assert.ok(isRecord(recorded) && Array.isArray(recorded["errors"]));
      assert.deepEqual(recorded["errors"], errors);
      assert.ok(errors.length > 0, "park-failed.json must include the parse failure");
    } else {
      assert.ok(errors.some((e) => e.includes("release-boom")));
      assert.ok(errors.some((e) => e.includes("dispose-boom")));
      assert.ok(errors.some((e) => e.includes("park-failed.json")));
    }
  });
}

nodeIt(
  "cancelled ParkedChildren.wake does not poison pending for a healthy concurrent wake",
  async () => {
    let calls = 0;
    const parked = new ParkedChildren(() => {
      calls++;
      return;
    }, new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort();
    const healthy = new AbortController();
    const first = parked.wake("peer-x", aborted.signal);
    const second = parked.wake("peer-x", healthy.signal);
    assert.deepEqual(await first, { status: "requested" });
    const outcome = await second;
    assert.equal(outcome.status, "failed");
    assert.equal(calls, 1, "healthy wake must still attempt after cancelled wake");
  },
);

nodeIt(
  "prune-dead-witnesses recovers unresolved roots via successor and skips unreadable owners",
  (t) => {
    const root = testDirectory(t, "prune-cli-");
    const badOwner = path.join(root, "0-bad-owner");
    const goodOwner = path.join(root, "1-good-owner");
    fs.mkdirSync(badOwner, { mode: 0o000 });
    t.after(() => {
      try {
        fs.chmodSync(badOwner, 0o700);
      } catch {
        // Already cleaned up.
      }
    });
    const rootId = "root-missing-launch";
    const succId = "succ-valid";
    const rootDir = path.join(goodOwner, rootId);
    const succDir = path.join(goodOwner, succId);
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(succDir, { recursive: true, mode: 0o700 });
    // Orphan working snapshot in unresolved root directory (missing root launch.json).
    const orphanToken = randomUUID();
    fs.writeFileSync(path.join(rootDir, `working-${orphanToken}.json`), "{}");
    // Valid successor pointing to rootId.
    write(
      path.join(succDir, "launch.json"),
      makeRegressionLaunch({
        id: succId,
        rootId,
        predecessor: rootId,
        owner: "1-good-owner",
        cwd: root,
        sessionFile: path.join(rootDir, "s.jsonl"),
      }),
    );

    const cli = path.resolve("dist/agent/prune-dead-witnesses.js");
    let result: childProcess.SpawnSyncReturns<string>;
    try {
      result = childProcess.spawnSync(process.execPath, [cli, "--apply", "--root", root], {
        encoding: "utf8",
      });
    } finally {
      fs.chmodSync(badOwner, 0o700);
    }
    assert.equal(result.status, 1, "unreadable owner sets exitCode=1");
    assert.match(result.stderr, /Skipped .*0-bad-owner/);
    assert.match(result.stdout, /Pruned 1 parking snapshots\./);
    assert.equal(fs.existsSync(path.join(rootDir, `working-${orphanToken}.json`)), false);
  },
);

nodeIt(
  "prune-dead-witnesses accepts Termux exclusive-publication symlink for successor launch.json",
  (t) => {
    const root = testDirectory(t, "prune-symlink-");
    const owner = "owner-termux";
    const rootId = "root-unresolved";
    const succId = "succ-symlink";
    const rootDir = path.join(root, owner, rootId);
    const succDir = path.join(root, owner, succId);
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(succDir, { recursive: true, mode: 0o700 });
    const orphanToken = randomUUID();
    fs.writeFileSync(path.join(rootDir, `working-${orphanToken}.json`), "{}");
    const dataName = `launch.json.${randomUUID()}.data`;
    const launch = makeRegressionLaunch({
      id: succId,
      rootId,
      predecessor: rootId,
      owner,
      cwd: root,
      sessionFile: path.join(rootDir, "s.jsonl"),
    });
    fs.writeFileSync(path.join(succDir, dataName), `${JSON.stringify(launch)}\n`, { mode: 0o600 });
    fs.symlinkSync(dataName, path.join(succDir, "launch.json"));

    const cli = path.resolve("dist/agent/prune-dead-witnesses.js");
    const result = childProcess.spawnSync(process.execPath, [cli, "--apply", "--root", root], {
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Pruned 1 parking snapshots\./);
    assert.equal(fs.existsSync(path.join(rootDir, `working-${orphanToken}.json`)), false);
  },
);
