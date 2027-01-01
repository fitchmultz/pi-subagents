import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { Observer } from "../../src/agent/observe.ts";
import { write } from "../../src/agent/storage.ts";
import { readResult } from "../../src/agent/usage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { readBootId } from "../../src/shared/linux-process.ts";
import { spawnFixtureActor, usageLaunch } from "../support/agent-launch.ts";
import { isolateObservationSockets } from "../support/agent-observe-model.ts";
import { record } from "../support/assertions.ts";
import { flushImmediates } from "../support/completion-delivery.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function syncBuiltinMock(t: TestContext, mock: { readonly restore: () => void }): void {
  syncBuiltinESMExports();
  t.after(() => {
    mock.restore();
    syncBuiltinESMExports();
  });
}

function createTempDir(t: TestContext, prefix: string): string {
  const base = fs.mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  return base;
}

function writeRun(
  base: string,
  owner: string,
  id: string,
  overrides: Partial<Launch> = {},
): { readonly dir: string; readonly launch: Launch } {
  const dir = path.join(base, id);
  const launch: Launch = {
    ...usageLaunch(path.join(dir, "child.jsonl")),
    id,
    rootId: id,
    owner,
    ...overrides,
  };
  write(path.join(dir, "launch.json"), launch);
  return { dir, launch };
}

function createWatches(t: TestContext, onWake: () => void = () => undefined): CompletionWatches {
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), onWake);
  t.after(() => watches.close());
  return watches;
}

const emptyReceipts = (where: "file" | "memory" = "file") => ({
  where,
  completions: () => new Map<string, string>(),
});

const hintWait = { interval: 10, timeout: 5000 };

nodeTest(
  "an idle owner scan re-enrolls a replaced directory and receives the next native completion hint",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = createTempDir(t, "watches-idle-owner-");
    const base = path.join(root, "owner");
    const owner = "idle-owner";
    fs.mkdirSync(base);
    let wakes = 0;
    const watches = createWatches(t, () => {
      wakes += 1;
    });
    const scan = (verifyPending: boolean) => {
      const result = watches.scan(emptyReceipts(), base, owner, undefined, false, verifyPending);
      const state = watches.update(base, result.paths);
      return { ...result, state };
    };
    assert.equal(scan(true).state, "rescan");
    assert.equal(scan(false).state, "hints");

    fs.renameSync(base, path.join(root, "retired"));
    fs.mkdirSync(base);
    assert.equal(scan(true).state, "hints", "the explicit scan enrolls the replacement");

    const beforeMarker = wakes;
    fs.writeFileSync(path.join(base, "watch-ready"), "");
    await t.waitFor(
      () => assert.ok(wakes > beforeMarker, "the replacement generates a membership hint"),
      hintWait,
    );
    assert.equal(scan(false).state, "hints", "a same-inode entry change keeps the watch");
    const before = wakes;
    const id = "next";
    const { dir } = writeRun(base, owner, id);
    write(path.join(dir, "result.json"), { id, owner, status: "completed", endedAt: 1 });
    await t.waitFor(() => assert.ok(wakes > before, "the new run woke the idle owner"), hintWait);
    assert.deepEqual(
      scan(false).notices.map((notice) => notice.id),
      [id],
    );
  },
);

nodeTest(
  "an outside journal hint stays scoped when its directory disappears and re-arms",
  async (t) => {
    const root = createTempDir(t, "watches-owner-loss-");
    const base = path.join(root, "owner");
    const journalDir = path.join(root, "owner-journal");
    const journal = path.join(journalDir, "child.jsonl");
    const owner = "owner";
    fs.mkdirSync(journalDir);
    fs.writeFileSync(journal, "");
    let wakes = 0;
    const watches = createWatches(t, () => {
      wakes += 1;
    });
    const scan = () => {
      const result = watches.scan(emptyReceipts(), base, owner, undefined, false, false);
      const inputs = new Map(result.paths);
      const pending = inputs.get("first");
      if (pending !== undefined) {
        inputs.set("first", new Set([...pending, journal]));
      }
      const state = watches.update(base, inputs);
      return { ...result, state };
    };
    assert.equal(scan().state, "poll", "the owner directory does not yet exist");
    const { dir } = writeRun(base, owner, "first");
    writeRun(base, owner, "other");
    assert.equal(scan().state, "rescan", "enrolling the new owner reconciles its inputs");
    assert.equal(scan().state, "hints");
    const beforeJournal = wakes;
    fs.appendFileSync(journal, "first edit\n");
    await t.waitFor(() => assert.ok(wakes > beforeJournal), hintWait);
    assert.deepEqual(scan().invalidated, new Set(["first"]));

    const beforeLoss = wakes;
    fs.rmSync(journalDir, { recursive: true });
    await t.waitFor(
      () => assert.ok(wakes > beforeLoss, "directory loss wakes the owner"),
      hintWait,
    );
    assert.equal(watches.recover(), true);
    const lost = scan();
    assert.equal(lost.state, "poll");
    assert.deepEqual(lost.invalidated, new Set(["first"]), "the lost watch stays scoped");

    fs.mkdirSync(journalDir);
    fs.writeFileSync(journal, "replacement\n");
    assert.equal(watches.recover(), true, "recovery enrolls the new directory identity");
    assert.equal(scan().state, "hints");
    const beforeReplacement = wakes;
    fs.appendFileSync(journal, "second edit\n");
    await t.waitFor(() => assert.ok(wakes > beforeReplacement), hintWait);
    assert.deepEqual(scan().invalidated, new Set(["first"]));

    fs.rmSync(journalDir, { recursive: true });
    assert.equal(watches.recover(), true);
    assert.equal(scan().state, "poll");
    write(path.join(dir, "result.json"), { id: "first", owner, status: "completed", endedAt: 1 });
    assert.deepEqual(scan().notices, [], "the journal fallback does not read an untouched run");
    assert.equal(
      watches.recover(),
      true,
      "recovery also catches indexed hints that have not arrived",
    );
    const polled = scan();
    assert.deepEqual(polled.invalidated, new Set(["first"]));
    assert.deepEqual(
      polled.notices.map(({ id }) => id),
      ["first"],
    );

    assert.deepEqual(polled.awaitedRunIds, new Set(["other"]));
  },
);

nodeTest(
  "dropping a watch target reconciles only a retained input changed before rebinding",
  (t) => {
    const base = createTempDir(t, "watches-retarget-");
    const owner = "owner";
    const { dir } = writeRun(base, owner, "first");
    writeRun(base, owner, "other");
    const watches = createWatches(t);
    const scan = () => watches.scan(emptyReceipts(), base, owner, undefined, false, false);
    const observerPaths = (...names: readonly string[]) =>
      new Map([["first", new Set(names.map((name) => path.join(dir, name)))]]);
    const waiting = observerPaths("waiting.json");
    const initial = scan();
    assert.equal(
      watches.update(base, initial.paths, observerPaths("waiting.json", "telemetry.json")),
      "rescan",
    );
    const { paths } = scan();
    assert.equal(
      watches.update(base, paths, waiting),
      "hints",
      "target removal alone needs no scan",
    );

    // Publish before retargeting and keep the scan in this stack, before the old watcher can hint.
    write(path.join(dir, "result.json"), { id: "first", owner, status: "completed", endedAt: 1 });
    assert.equal(watches.update(base, paths), "rescan");
    const result = scan();
    assert.deepEqual(result.invalidated, new Set(["first"]));
    assert.deepEqual(
      result.notices.map(({ id }) => id),
      ["first"],
    );
  },
);

nodeTest(
  "completion scans cache active launch payloads and skip settled historical runs unless invalidated",
  (t) => {
    const owner = "owner-scan-perf";
    const base = createTempDir(t, "scan-perf-");
    const settledIds: string[] = [];
    for (let index = 0; index < 40; index++) {
      const id = `settled-${String(index).padStart(3, "0")}`;
      settledIds.push(id);
      const { dir } = writeRun(base, owner, id, { prompt: "historical" });
      write(path.join(dir, "result.json"), {
        id,
        owner,
        status: "completed",
        endedAt: 1000 + index,
      });
    }
    const { dir: activeDir } = writeRun(base, owner, "active-large", {
      prompt: "x".repeat(250_000),
    });
    const activeLaunchPath = path.join(activeDir, "launch.json");
    const receipts = {
      where: "file" as const,
      completions: () => new Map(settledIds.map((id) => [id, `receipt-${id}`])),
    };
    const watches = createWatches(t);

    // Initial scan populates settled run and active launch caches.
    const first = watches.scan(receipts, base, owner);
    assert.equal(first.outcome.kind, "complete");
    assert.equal(first.outcome.unfinished.length, 1);

    const opens = t.mock.method(fs, "openSync");
    const stats = t.mock.method(fs, "statSync");
    const lstats = t.mock.method(fs, "lstatSync");
    syncBuiltinMock(t, opens.mock);
    syncBuiltinMock(t, stats.mock);
    syncBuiltinMock(t, lstats.mock);

    // Incremental scan skips settled stats and large active launch reads.
    const second = watches.scan(receipts, base, owner);
    assert.equal(second.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === activeLaunchPath).length,
      0,
      "unchanged active launch.json must not be re-read",
    );
    const settledPrefix = `${base}${path.sep}settled-`;
    assert.equal(
      stats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix)).length,
      0,
      "settled historical runs must not be re-stat'd on incremental scans",
    );
    assert.equal(
      lstats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix))
        .length,
      0,
      "settled historical runs must not be lstat'd via list(base)",
    );

    // Direct notifications() still caches the large active launch.json and skips list(base) lstatSync.
    opens.mock.resetCalls();
    lstats.mock.resetCalls();
    const direct = notifications(receipts, base, owner);
    assert.equal(direct.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === activeLaunchPath).length,
      0,
      "direct notifications() must reuse cached active launch.json",
    );
    assert.equal(
      lstats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix))
        .length,
      0,
      "notifications() must not call list(base) lstatSync on every run",
    );

    // Invalidating one settled run reloads its replaced result without re-statting siblings.
    const targetId = "settled-005";
    const peerId = "settled-020";
    const siblingPrefix = path.join(base, "settled-004");
    write(path.join(base, targetId, "result.json"), {
      id: targetId,
      owner,
      status: "completed",
      endedAt: 40_000,
    });
    const partialReceipts = {
      where: "file" as const,
      completions: () =>
        new Map(
          settledIds
            .filter((id) => id !== targetId && id !== peerId)
            .map((id) => [id, `receipt-${id}`]),
        ),
    };
    stats.mock.resetCalls();
    assert.deepEqual(
      watches.scan(partialReceipts, base, owner).notices.map((notice) => notice.id),
      [targetId, peerId],
      "cached settled run keeps prior endedAt ordering until invalidated",
    );
    assert.equal(
      stats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(siblingPrefix)).length,
      0,
    );

    watches.invalidate(targetId);
    stats.mock.resetCalls();
    assert.deepEqual(
      watches.scan(partialReceipts, base, owner).notices.map((notice) => notice.id),
      [peerId, targetId],
      "invalidating a settled run reloads its replaced result.json",
    );
    assert.equal(
      stats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(siblingPrefix)).length,
      0,
      "invalidating one settled run does not re-stat unrelated settled runs",
    );

    const { dir: additional } = writeRun(base, owner, "new-run");
    write(path.join(additional, "result.json"), {
      id: "new-run",
      owner,
      status: "completed",
      endedAt: 50_000,
    });
    stats.mock.resetCalls();
    watches.invalidate("new-run");
    const added = watches.scan(receipts, base, owner, undefined, false, false);
    assert.deepEqual(
      added.notices.map(({ id }) => id),
      ["new-run"],
    );
    assert.equal(
      stats.mock.calls.filter(({ arguments: [file] }) => String(file).startsWith(settledPrefix))
        .length,
      0,
      "enrolling another run does not re-stat historical launches or results",
    );
    assert.deepEqual(added.observerMembershipIds, new Set(["new-run"]));

    // An unhinted addition doesn't explain away a same-name directory replacement.
    const replaced = path.join(base, targetId);
    fs.rmSync(replaced, { recursive: true });
    writeRun(base, owner, targetId);
    writeRun(base, owner, "unhinted-run");
    assert.ok(
      watches.scan(receipts, base, owner).awaitedRunIds.has(targetId),
      "an ambiguous owner change revalidates the replaced run even with a cached completion",
    );
  },
);

nodeTest("recovery probes follow an unfinished run through pending accounting", async (t) => {
  const sessionManager = SessionManager.inMemory();
  const base = createTempDir(t, "watches-");
  const { dir, launch } = writeRun(base, sessionManager.getSessionId(), "run", {
    name: "reader",
    readOnly: true,
  });
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base, sessionManager });
  t.after(native.dispose);
  const coordinator = new CompletionCoordinator(
    native.pi,
    new BackgroundReporter(() => undefined),
    () => Promise.reject(new Error("observer unused")),
  );
  t.after(() => coordinator.close());
  t.mock.method(native.pi, "sendMessage", () => undefined);
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  coordinator.start({
    base,
    agentDir: base,
    host: undefined,
    owner: launch.owner,
    context: { ...native.context, mode: "print" },
  });
  const checks = t.mock.method(CompletionWatches.prototype, "checkRemoteActors");
  coordinator.scan();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 1, "the result is still missing");
  const result = { id: launch.id, owner: launch.owner, status: "completed", endedAt: Date.now() };
  const file = path.join(dir, "result.json");
  write(file, { ...result, accountingPending: { terminalCandidate: "e2", baseline: [] } });
  coordinator.scan();
  coordinator.consumed();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 2, "the native accounting journal is still missing");
  write(file, result);
  coordinator.scan();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 2, "only the late-note watch remains");
});

nodeTest(
  "observer hydration and sibling telemetry cannot starve dropped stall hints",
  async (t) => {
    const root = createTempDir(t, "watches-hydrating-");
    isolateObservationSockets(t, root);
    const base = path.join(root, "runs");
    const native = await createNativeSessionFixture({ cwd: root, agentDir: root });
    t.after(native.dispose);
    const owner = native.session.sessionManager.getSessionId();
    const context = { ...native.context, mode: "tui" as const };
    for (let index = 0; index < 102; index += 1) {
      const id = `saved-${index}`;
      const { dir } = writeRun(base, owner, id);
      write(path.join(dir, "result.json"), { id, owner, status: "completed", endedAt: 1 });
    }
    const actor = await spawnFixtureActor(t);
    for (const id of ["live-a", "live-b"]) {
      const { dir } = writeRun(base, owner, id);
      actor.claim(dir, id);
      write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: Date.now() });
    }
    const counts: unknown[] = [];
    native.pi.events.on("pi-subagents:children-count", (count) => {
      counts.push(count);
    });
    t.mock.method(native.pi, "sendMessage", () => undefined);
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
    let hydrated = false;
    const coordinator = new CompletionCoordinator(
      native.pi,
      new BackgroundReporter(() => undefined),
      async () => (binding, changed) =>
        new Observer(binding.context, binding.base, () => {
          changed();
          hydrated = true;
        }),
    );
    t.after(() => coordinator.close());
    coordinator.start({ base, agentDir: root, host: undefined, owner, context });
    coordinator.scan();
    // The first observer batch is independent of the remote actors' liveness check.
    await t.waitFor(() => assert.deepEqual(counts[0], { activeCount: 2 }), hintWait);
    assert.ok(await coordinator.getObserver());
    await t.waitFor(() => assert.ok(hydrated, "the first observer batch has published"), hintWait);
    const stall = path.join(base, "live-a", "model-stalled");
    const telemetry = path.join(base, "live-b", "telemetry.json");
    // Run recovery in the same stack as each publication, before I/O can deliver a hint.
    fs.writeFileSync(stall, "");
    write(telemetry, { turns: 2, compactions: 0, costUsd: 0.01 });
    assert.deepEqual(counts.at(-1), { activeCount: 2 });
    t.mock.timers.tick(5000);
    assert.deepEqual(counts.at(-1), { activeCount: 2, stalledCount: 1 });
    await flushImmediates();

    fs.unlinkSync(stall);
    write(telemetry, { turns: 3, compactions: 0, costUsd: 0.02 });
    assert.deepEqual(counts.at(-1), { activeCount: 2, stalledCount: 1 });
    t.mock.timers.tick(5000);
    assert.deepEqual(counts.at(-1), { activeCount: 2 });
  },
);

nodeTest(
  "an interrupted local death retains its timestamp and is no longer probed once cached",
  (t) => {
    const owner = "owner-interrupted-cache";
    const base = createTempDir(t, "scan-interrupted-cache-");
    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(exited.pid > 0);
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const id = "interrupted-dead";
    const { dir } = writeRun(base, owner, id, { createdAt: 2, prompt: "interrupted" });
    write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: now });
    write(path.join(dir, "actor.lock", "process.json"), {
      pid: exited.pid,
      token: "dead",
      identity: "unverified",
    });
    const laterId = "later-completed";
    const { dir: laterDir } = writeRun(base, owner, laterId, { createdAt: 1 });
    write(path.join(laterDir, "result.json"), {
      id: laterId,
      owner,
      status: "completed",
      endedAt: 1_030_000,
    });
    const receipts = emptyReceipts();
    const watches = createWatches(t);
    const first = watches.scan(receipts, base, owner);
    assert.equal(first.outcome.kind, "complete");
    assert.equal(first.retainedActors.size, 1, "the local death is retained for the first scan");
    assert.deepEqual(
      first.notices.map((notice) => notice.id),
      [id, laterId],
    );

    now += 60_000;
    const second = watches.scan(receipts, base, owner);
    assert.equal(second.outcome.kind, "complete");
    assert.equal(second.retainedActors.size, 0, "the cached interruption retires the death probe");
    assert.deepEqual(
      second.notices.map((notice) => notice.id),
      [id, laterId],
      "retaining the original death timestamp keeps it ordered before later runs",
    );
  },
);

nodeTest(
  "the completion scan reports admitted previous-boot Android runs before probing reused PIDs",
  (t) => {
    const owner = "owner-android-reboot";
    const base = createTempDir(t, "watches-android-");
    const currentBoot = readBootId() ?? "11111111-2222-4333-8444-555555555555";
    const previousClock = {
      boot: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      namespace: "time:[42]",
      at: "1000",
    };
    for (const { id, pid, identity, clock } of [
      { id: "run", pid: 501, identity: "unverified", clock: previousClock },
      {
        id: "with-birth",
        pid: 502,
        identity: "Mon Jan 01 00:00:00 2024 502",
        clock: previousClock,
      },
      {
        id: "same-boot",
        pid: 503,
        identity: "unverified",
        clock: { ...previousClock, boot: currentBoot },
      },
    ]) {
      const { dir } = writeRun(base, owner, id);
      write(path.join(dir, "actor.lock", "process.json"), { pid, identity, clock, token: id });
      write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: 1 });
    }

    t.mock.property(process, "platform", "android");
    const readFile = fs.readFileSync;
    const readFileMock = t.mock.method(
      fs,
      "readFileSync",
      (...args: Parameters<typeof fs.readFileSync>) =>
        args[0] === "/proc/sys/kernel/random/boot_id" ? `${currentBoot}\n` : readFile(...args),
    );
    syncBuiltinMock(t, readFileMock.mock);
    const pidProbe = t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
    });
    const scan = createWatches(t).scan(emptyReceipts("memory"), base, owner);

    assert.deepEqual(
      pidProbe.mock.calls.map(({ arguments: args }) => args),
      [[503, 0]],
    );
    assert.deepEqual(scan.awaitedRunIds, new Set(["same-boot"]));
    assert.equal(scan.remoteActors.length, 0);
    assert.deepEqual(
      new Map(scan.notices.map(({ id, message }) => [id, record(message.details)["status"]])),
      new Map([
        ["run", "interrupted"],
        ["with-birth", "interrupted"],
      ]),
    );
  },
);

nodeTest(
  "notifications watches specific command and admission files once their directories exist",
  (t) => {
    const owner = "owner-watch-dirs";
    const base = createTempDir(t, "notifications-watch-");
    const { dir: rootDir } = writeRun(base, owner, "root");
    write(path.join(rootDir, "result.json"), {
      id: "root",
      owner,
      status: "completed",
      endedAt: 100,
    });
    write(path.join(rootDir, "successor.json"), { id: "cont" });
    write(path.join(rootDir, "actor.lock", "process.json"), {
      pid: process.pid,
      identity: "unverified",
      token: "tok-watch",
    });
    writeRun(base, owner, "cont", {
      rootId: "root",
      predecessor: "root",
      sessionFile: path.join(rootDir, "child.jsonl"),
    });
    const receipts = {
      where: "file" as const,
      completions: () => new Map([["root", "r-root"]]),
    };

    const commandsDir = path.join(rootDir, "commands");
    const admissionsDir = path.join(rootDir, "admissions");
    const before = notifications(receipts, base, owner).paths.get("cont");
    assert.ok(before);
    assert.equal(before.has(commandsDir), true);
    assert.equal(before.has(path.join(commandsDir, "cont.json")), false);
    assert.equal(before.has(admissionsDir), true);
    assert.equal(before.has(path.join(admissionsDir, "cont.json")), false);

    fs.mkdirSync(commandsDir, { recursive: true });
    fs.mkdirSync(admissionsDir, { recursive: true });
    const after = notifications(receipts, base, owner).paths.get("cont");
    assert.ok(after);
    assert.equal(after.has(commandsDir), true);
    assert.equal(after.has(path.join(commandsDir, "cont.json")), true);
    assert.equal(after.has(admissionsDir), true);
    assert.equal(after.has(path.join(admissionsDir, "cont.json")), true);
  },
);

nodeTest(
  "CompletionWatches preserves numeric exit timestamps and immediately re-checks newly added remote actors",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const owner = "owner-watches-imp015";
    const base = createTempDir(t, "watches-imp015-");
    const identity = { pid: process.pid, identity: "Mon Jan 01 00:00:00 2024 1" };
    const addRemoteRun = (id: string, token: string, createdAt: number) => {
      const { dir } = writeRun(base, owner, id, { createdAt });
      write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: 1 });
      write(path.join(dir, "actor.lock", "process.json"), { ...identity, token });
    };
    // Reverse createdAt and id order so only preserved endedAt (1_000_000 < 2_000_000) keeps z-first ahead.
    addRemoteRun("z-first", "tok-1", 2);

    const callbacks: Array<(...args: readonly unknown[]) => void> = [];
    const execMock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      const cb = args.at(-1);
      if (typeof cb !== "function") {
        throw new Error("Expected execFile callback");
      }
      callbacks.push((...cbArgs) => {
        Reflect.apply(cb, undefined, cbArgs);
      });
      return new childProcess.ChildProcess();
    });
    syncBuiltinMock(t, execMock.mock);

    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    let wakes = 0;
    const watches = createWatches(t, () => {
      wakes += 1;
    });
    const receipts = emptyReceipts();

    // First scan launches async observeAlive for z-first.
    watches.scan(receipts, base, owner);
    assert.equal(callbacks.length, 1);

    // While z-first's check is in flight, a-second appears and updates remoteActors.
    addRemoteRun("a-second", "tok-2", 1);
    watches.scan(receipts, base, owner);
    assert.equal(callbacks.length, 1, "in-flight guard holds until first batch settles");

    // Settle first batch reporting zombie (exited) at now=1_000_000 -> must immediately launch batch 2.
    callbacks[0]?.(null, `${identity.pid} Z Mon Jan 01 00:00:00 2024\n`);
    await flushImmediates(1);
    assert.equal(callbacks.length, 2, "newly added unobserved remote actor re-checked immediately");
    assert.equal(wakes, 1);

    // Settle second batch (still zombie for same PID) at later timestamp: z-first's exit time must stay 1_000_000.
    now = 2_000_000;
    callbacks[1]?.(null, `${identity.pid} Z Mon Jan 01 00:00:00 2024\n`);
    await flushImmediates(1);
    assert.equal(wakes, 2, "only a-second wakes; z-first's numeric exit timestamp is preserved");

    const settled = watches.scan(receipts, base, owner);
    assert.equal(settled.outcome.kind, "complete");
    assert.deepEqual(
      settled.notices.map((notice) => notice.id),
      ["z-first", "a-second"],
      "preserved numeric exit timestamps keep chronological delivery order",
    );
  },
);

nodeTest(
  "notifications opens a pending-accounting result.json only once per scan via readResult canonical reuse",
  (t) => {
    const base = createTempDir(t, "watches-pending-");
    const { dir, launch } = writeRun(base, "owner-pending-once", "run", {
      name: "reader",
      readOnly: true,
    });
    const resultFile = path.join(dir, "result.json");
    write(resultFile, {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: 500,
      accountingPending: { terminalCandidate: "e1", baseline: [] },
    });
    const opens = t.mock.method(fs, "openSync");
    syncBuiltinMock(t, opens.mock);
    const scan = notifications(emptyReceipts(), base, launch.owner);
    assert.equal(scan.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === resultFile).length,
      1,
      "pending-accounting result.json must be opened once per scan, not twice",
    );

    // Direct readResult with pre-read canonical also preserves pending result when journal is absent.
    const preRead = readResult(base, launch);
    assert.ok(preRead?.accountingPending !== undefined);
    opens.mock.resetCalls();
    const reused = readResult(base, launch, preRead);
    assert.equal(reused?.id, launch.id);
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === resultFile).length,
      0,
      "pre-read canonical skips re-opening result.json",
    );
  },
);
