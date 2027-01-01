import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { BackgroundWait, reporting, type BackgroundWork } from "../../src/agent/background-work.ts";
import { DirectoryWatch } from "../../src/agent/wake.ts";
import { ChildWatchdog } from "../../src/agent/watchdog.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";
import { makeRegressionLaunch } from "../support/regression-launch.ts";

function syncMocks(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

nodeIt(
  "ChildWatchdog.sync prunes only IDs absent from both active and retainedIds when partial",
  async (t) => {
    const dir = testDirectory(t, "watchdog-");
    const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(native.dispose);
    const send = t.mock.method(native.pi, "sendMessage", () => undefined);
    const reporter = new BackgroundReporter(() => native.context);
    const watchdog = new ChildWatchdog(() => undefined, reporter);
    t.after(() => watchdog.close());
    const l1 = makeRegressionLaunch({ id: "r1", cwd: dir, sessionFile: path.join(dir, "1.jsonl") });
    const l2 = makeRegressionLaunch({ id: "r2", cwd: dir, sessionFile: path.join(dir, "2.jsonl") });
    const l3 = makeRegressionLaunch({ id: "r3", cwd: dir, sessionFile: path.join(dir, "3.jsonl") });

    watchdog.sync([l1, l2, l3], 1_000, false);
    // Partial sync without retainedIds preserves all deadlines (backward compatible).
    watchdog.sync([l1], 2_000, true);
    // Partial sync with retainedIds keeps r1 (active) and r2 (retained), drops r3.
    watchdog.sync([l1], 3_000, true, new Set(["r2"]));
    // Re-activating r2 keeps its original deadline (1000 + 180000), while r3 gets a fresh one.
    watchdog.sync([l1, l2, l3], 200_000, false);

    watchdog.deliver(native.pi, dir, [l1, l2, l3], 200_000);
    const details: unknown = send.mock.calls[0]?.arguments[0]?.details;
    assert.ok(isRecord(details));
    assert.equal(details["overdueCount"], 2);
  },
);

nodeIt("background wait reports a failure removing its receipt", async (t) => {
  const dir = testDirectory(t, "bgwait-");
  const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
  t.after(native.dispose);
  const file = path.join(dir, "waiting.json");
  let work: BackgroundWork[] = [
    { id: "job-1", description: "build", cancel: () => Promise.resolve() },
  ];
  Reflect.set(native.session, "isSettling", false);
  Reflect.set(native.session, "getBackgroundWork", () => {
    const current = work;
    work = [];
    return Promise.resolve(current);
  });
  assert.ok(reporting(native.session));
  const errors: unknown[] = [];
  const wait = new BackgroundWait(native.session, file, (error) => errors.push(error));
  const rmSync = fs.rmSync;
  t.mock.method(fs, "rmSync", (target: fs.PathLike, opts?: fs.RmOptions) => {
    if (String(target) === file) {
      throw new Error("simulated rmSync failure");
    }
    rmSync(target, opts);
  });
  syncMocks(t);

  await wait.settled();
  assert.equal(errors.length, 1);
  assert.match(String(errors[0]), /simulated rmSync failure/);
  assert.equal(fs.existsSync(file), true, "waiting.json was written before failed cleanup");
});

nodeIt(
  "DirectoryWatch clears polling on disappearance/replacement and retries same-identity on backoff",
  { skip: process.platform === "darwin" },
  (t) => {
    const root = testDirectory(t, "watch-");
    const watched = path.join(root, "commands");
    fs.mkdirSync(watched, { mode: 0o700 });
    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    let failWatch = true;
    const origWatch = fs.watch;
    let watchCalls = 0;
    t.mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
      watchCalls++;
      if (failWatch) {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return origWatch(...args);
    });
    syncMocks(t);

    const dw = new DirectoryWatch(
      watched,
      () => true,
      () => undefined,
    );
    t.after(() => dw.close());

    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 1);

    // Before backoff deadline, stays unwatched without calling fs.watch again.
    now = 1_500;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 1);

    // After backoff deadline, retries and re-arms once fs.watch succeeds.
    failWatch = false;
    now = 2_500;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchCalls, 2);

    // Replacing directory clears polling immediately without waiting for backoff.
    dw.close();
    failWatch = true;
    now = 3_000;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 3);
    fs.rmSync(watched, { recursive: true, force: true });
    assert.equal(dw.ensure(), "unwatched");
    fs.mkdirSync(watched, { mode: 0o700 });
    failWatch = false;
    now = 3_050;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchCalls, 4);
  },
);

nodeIt(
  "Darwin DirectoryWatch preserves pending target hints on equal and omitted targets and rebinds changed targets",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const root = testDirectory(t, "watch-darwin-");
    const watched = path.join(root, "commands");
    fs.mkdirSync(watched);
    const first = path.join(watched, "first");
    const other = path.join(watched, "other");
    const next = path.join(watched, "next");
    const hints: (string | null)[] = [];
    const waitForHint = (file: string) =>
      t.waitFor(() => assert.ok(hints.includes(file)), { interval: 10, timeout: 5000 });
    const dw = new DirectoryWatch(
      watched,
      (file) => {
        hints.push(file);
        return true;
      },
      () => undefined,
      { targets: new Set([first, other]) },
    );
    t.after(() => dw.close());

    assert.equal(dw.ensure(), "armed");
    fs.writeFileSync(first, "published");
    // Rebinding an equal set here would baseline the publish before its queued hint arrives.
    assert.equal(dw.ensure(new Set([other, first])), "changed");
    await waitForHint("first");

    hints.length = 0;
    fs.writeFileSync(other, "published");
    assert.equal(dw.ensure(), "changed");
    await waitForHint("other");

    hints.length = 0;
    assert.equal(dw.ensure(new Set([next])), "watching");
    fs.writeFileSync(next, "published");
    await waitForHint("next");

    hints.length = 0;
    fs.appendFileSync(first, " ignored");
    fs.appendFileSync(next, " edited");
    await waitForHint("next");
    assert.ok(!hints.includes("first"));

    hints.length = 0;
    fs.renameSync(watched, path.join(root, "old-commands"));
    fs.mkdirSync(watched);
    assert.equal(dw.ensure(), "armed");
    fs.writeFileSync(next, "published in replacement");
    await waitForHint("next");
  },
);

nodeIt(
  "BackgroundWait deduplicates repeated poll write failures and reports again after recovery",
  async (t) => {
    const dir = testDirectory(t, "bgwait-retry-");
    const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(native.dispose);
    const file = path.join(dir, "waiting.json");
    let polls = 0;
    const jobA: BackgroundWork = {
      id: "job-1",
      description: "build",
      cancel: () => Promise.resolve(),
    };
    const jobB: BackgroundWork = {
      id: "job-2",
      description: "test",
      cancel: () => Promise.resolve(),
    };
    Reflect.set(native.session, "isSettling", false);
    Reflect.set(native.session, "getBackgroundWork", () => {
      polls++;
      if (polls <= 3) {
        return Promise.resolve([jobA]);
      }
      if (polls === 4) {
        return Promise.resolve([jobB]);
      }
      return Promise.resolve([]);
    });
    assert.ok(reporting(native.session));
    let renameAttempts = 0;
    const origRename = fs.renameSync;
    let wroteAfterRetry = false;
    t.mock.method(fs, "renameSync", (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest) === file) {
        renameAttempts++;
        // Polls 1 & 2 fail consecutively (deduped to 1 error); poll 3 succeeds; poll 4 fails (new streak).
        if (renameAttempts <= 2) {
          throw new Error("transient-waiting-write-failure-1");
        }
        if (renameAttempts === 4) {
          throw new Error("transient-waiting-write-failure-2");
        }
      }
      origRename(src, dest);
      if (String(dest) === file) {
        wroteAfterRetry = true;
      }
    });
    syncMocks(t);

    const errors: unknown[] = [];
    const wait = new BackgroundWait(native.session, file, (error) => errors.push(error));
    await wait.settled();
    assert.equal(renameAttempts, 4, "must retry on every failing poll");
    assert.equal(wroteAfterRetry, true, "third poll must retry and succeed writing waiting.json");
    assert.equal(
      errors.length,
      2,
      "consecutive failures report once; recovery resets so a later failure reports again",
    );
    assert.match(String(errors[0]), /transient-waiting-write-failure-1/);
    assert.match(String(errors[1]), /transient-waiting-write-failure-2/);
    assert.equal(fs.existsSync(file), false, "finally cleans up waiting.json");
  },
);

nodeIt(
  "DirectoryWatch backs off exponentially across repeated async watcher error events",
  { skip: process.platform === "darwin" },
  (t) => {
    const root = testDirectory(t, "watch-async-err-");
    const watched = path.join(root, "commands");
    fs.mkdirSync(watched, { mode: 0o700 });
    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    const origWatch = fs.watch;
    const watchers: fs.FSWatcher[] = [];
    t.mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
      const watcher = origWatch(...args);
      watchers.push(watcher);
      return watcher;
    });
    syncMocks(t);

    const dw = new DirectoryWatch(
      watched,
      () => true,
      () => undefined,
    );
    t.after(() => dw.close());

    assert.equal(dw.ensure(), "armed");
    assert.equal(watchers.length, 1);
    watchers[0]?.emit("error", new Error("async-1"));

    // First retry waits 1000ms.
    now = 1_900;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchers.length, 1);
    now = 2_000;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchers.length, 2);
    watchers[1]?.emit("error", new Error("async-2"));

    // Second retry backs off to 2000ms (not reset to 1000ms).
    now = 3_500;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchers.length, 2);
    now = 4_000;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchers.length, 3);
    watchers[2]?.emit("error", new Error("async-3"));

    // Third retry backs off to 4000ms.
    now = 7_500;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchers.length, 3);
    now = 8_000;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchers.length, 4);
  },
);
