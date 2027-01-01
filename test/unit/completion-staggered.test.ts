import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { enqueue, write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";
import { branchCompletionEntries, flushImmediates } from "../support/completion-delivery.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const recursiveOwner = process.platform === "darwin";

function watchDirectory(base: string, directory: string): string {
  return recursiveOwner ? base : directory;
}

function watchName(base: string, file: string): string {
  return recursiveOwner ? path.relative(base, file) : path.basename(file);
}

await test("real staggered result writes do not reconcile idle siblings", async (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "staggered-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.inMemory(dir);
  const owner = manager.getSessionId();
  const native = await createNativeSessionFixture({
    cwd: dir,
    agentDir: dir,
    sessionManager: manager,
  });
  t.after(native.dispose);
  const base = path.join(dir, "runs");
  const ids = Array.from({ length: 16 }, (_, index) => `run-${index}`);
  const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    detached: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(actor, "exit");
  t.after(async () => {
    actor.stdin.end();
    await exited;
  });
  await once(actor, "spawn");
  assert.ok(actor.pid !== undefined);
  const identity = ownIdentity(actor.pid);
  for (const id of ids) {
    const run = path.join(base, id);
    write(path.join(run, "launch.json"), {
      ...usageLaunch(path.join(run, "child.jsonl")),
      id,
      owner,
      rootId: id,
    });
    write(path.join(run, "actor.lock", "process.json"), { ...identity, token: id });
    write(path.join(run, "admissions", `${id}.json`), { id, action: "run", at: 1 });
  }
  const delivered: string[] = [];
  const watchdogs: unknown[] = [];
  t.mock.method(
    native.pi,
    "sendMessage",
    (
      message: Parameters<typeof native.pi.sendMessage>[0],
      options?: Parameters<typeof native.pi.sendMessage>[1],
    ) => {
      if (message.customType === "agent-watchdog") {
        watchdogs.push([record(message)["origin"], options]);
        return;
      }
      const { id } = record(message.details);
      assert.equal(typeof id, "string");
      delivered.push(String(id));
      manager.appendCustomMessageEntry(
        message.customType,
        message.content,
        message.display,
        message.details,
      );
    },
  );
  const coordinator = new CompletionCoordinator(
    native.pi,
    new BackgroundReporter(() => native.context),
    () => Promise.reject(new Error("observer unused")),
  );
  t.after(() => coordinator.close());
  const tracked = t.mock.method(fs, "watch");
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    syncBuiltinESMExports();
  });
  // Measure actual watch-driven work separately from the intentional recovery sweep.
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"], now: Date.now() });
  let idle = true;
  coordinator.start({
    base,
    agentDir: dir,
    host: undefined,
    owner,
    context: { ...native.context, mode: "print", isIdle: () => idle },
  });
  let alive = 0;
  native.pi.events.on("pi-subagents:children-count", (value) => {
    alive = Number(record(value)["activeCount"]);
  });
  coordinator.scan();
  await t.waitFor(() => assert.equal(alive, ids.length), { interval: 5 });
  await flushImmediates();
  const ownerWatch = tracked.mock.calls.find(
    ({ arguments: [directory] }) => directory === base,
  )?.result;
  assert.ok(ownerWatch);
  const ownerClose = t.mock.method(ownerWatch, "close");
  if (recursiveOwner) {
    assert.deepEqual(
      tracked.mock.calls.map(({ arguments: [directory, options] }) => [directory, options]),
      [[base, { persistent: false, recursive: true }]],
      "one native owner watch covers every active sibling",
    );
  }

  const stats = t.mock.method(fs, "statSync");
  const opens = t.mock.method(fs, "openSync");
  const lists = t.mock.method(fs, "readdirSync");
  const exists = t.mock.method(fs, "existsSync");
  syncBuiltinESMExports();
  t.after(() => {
    stats.mock.restore();
    opens.mock.restore();
    lists.mock.restore();
    exists.mock.restore();
    syncBuiltinESMExports();
  });
  for (const [index, id] of ids.entries()) {
    const idleDir = path.join(base, ids.at(-1) ?? "");
    const last = index === ids.length - 1;
    if (index === ids.length - 2) {
      idle = false;
      t.mock.timers.tick(180_000);
      assert.deepEqual(
        watchdogs,
        [
          [
            { kind: "extension", name: "subagents" },
            { triggerTurn: true, deliverAs: "steer" },
          ],
        ],
        "the due watchdog steers without waiting for the busy parent to settle",
      );
      idle = true;
    }
    stats.mock.resetCalls();
    opens.mock.resetCalls();
    lists.mock.resetCalls();
    exists.mock.resetCalls();
    write(path.join(base, id, "result.json"), { id, owner, status: "completed", endedAt: index });
    if (last) {
      idle = false;
      t.mock.timers.tick(180_000);
      assert.equal(delivered.at(-1), id, "an already saved result wins over a due watchdog");
      assert.equal(watchdogs.length, 1);
      // Advancing three minutes also runs intentional recovery sweeps, not watch-driven scans.
      lists.mock.resetCalls();
      idle = true;
      coordinator.settled();
    }
    await t.waitFor(() => assert.equal(delivered.length, index + 1), { interval: 5 });
    if (index < ids.length - 2) {
      coordinator.settled();
    }
    assert.deepEqual(delivered, ids.slice(0, index + 1));
    if (id !== ids.at(-1)) {
      const idleAccesses = [...stats.mock.calls, ...opens.mock.calls, ...exists.mock.calls]
        .map(({ arguments: [file] }) => String(file))
        .filter((file) => file === idleDir || file.startsWith(`${idleDir}${path.sep}`));
      assert.deepEqual(idleAccesses, [], "an unrelated waiting run must not touch the filesystem");
    }
    assert.equal(
      lists.mock.calls.filter(({ arguments: [file] }) => file === base).length,
      0,
      "result publication does not change owner membership",
    );
  }
  assert.equal(ownerClose.mock.callCount(), 0, "settling siblings keeps the owner watch alive");
  if (recursiveOwner) {
    assert.equal(tracked.mock.callCount(), 1, "settling siblings does not re-enroll the owner");
  }
});

await test("a native local launch notice discovers a new run despite a dropped owner watch hint", async (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "completion-local-launch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = path.join(dir, "runs");
  fs.mkdirSync(base);
  const manager = SessionManager.inMemory(dir);
  const owner = manager.getSessionId();
  const native = await createNativeSessionFixture({
    cwd: dir,
    agentDir: dir,
    sessionManager: manager,
  });
  t.after(native.dispose);
  native.faux.setResponses([fauxAssistantMessage("Received.")]);
  const tracked = t.mock.method(fs, "watch");
  const list = t.mock.method(fs, "readdirSync");
  const stat = fs.statSync;
  const baseline = stat(base, { bigint: true });
  const stats = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) =>
    args[0] === base ? baseline : stat(...args),
  );
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    list.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  });
  const coordinator = new CompletionCoordinator(
    native.pi,
    new BackgroundReporter(() => native.context),
    () => Promise.reject(new Error("observer unused")),
  );
  t.after(() => coordinator.close());
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  coordinator.start({
    base,
    agentDir: dir,
    host: undefined,
    owner,
    context: { ...native.context, mode: "print" },
  });
  coordinator.scan();
  await flushImmediates();
  const enrollment = tracked.mock.calls.find(({ arguments: [watchDir] }) => watchDir === base);
  assert.ok(enrollment);
  const ownerWatch = enrollment.result;
  assert.ok(ownerWatch);
  const [ownerListener] = ownerWatch.listeners("change");
  ownerWatch.removeAllListeners("change");

  const id = "new-run";
  const run = path.join(base, id);
  const launchFile = path.join(run, "launch.json");
  write(launchFile, { ...usageLaunch(path.join(run, "child.jsonl")), id, owner, rootId: id });
  notifyInventory(base, id);
  await flushImmediates();
  assert.ok(
    stats.mock.calls.some(({ arguments: [file] }) => file === launchFile),
    "the in-process launch notice discovers the run without a base hint or recovery sweep",
  );
  const resultWatch = tracked.mock.calls.find(
    ({ arguments: [watchDir] }) => watchDir === watchDirectory(base, run),
  )?.result;
  assert.ok(resultWatch, "discovery enrolls the run for result hints");
  if (recursiveOwner) {
    assert.equal(tracked.mock.callCount(), 1, "discovery does not replace the recursive watch");
  }

  // fs.watch can return before FSEvents starts delivering. Observe a separate
  // write on the same handle without letting a delayed launch hint rescue delivery.
  const probe = path.join(run, "watch-ready");
  const probeName = watchName(base, probe);
  let ready = false;
  const observed = (_event: string, file: string | Buffer | null) => {
    ready ||= file === probeName;
  };
  resultWatch.on("change", observed);
  try {
    await t.waitFor(
      () => {
        if (!ready) {
          fs.appendFileSync(probe, ".");
        }
        assert.ok(ready, "the run's watch observes a real probe write");
      },
      { interval: 5 },
    );
  } finally {
    resultWatch.off("change", observed);
  }

  const resultFile = path.join(run, "result.json");
  if (recursiveOwner) {
    assert.ok(ownerListener);
    const resultName = watchName(base, resultFile);
    ownerWatch.on("change", (event, file) => {
      if (file === resultName) {
        Reflect.apply(ownerListener, ownerWatch, [event, file]);
      }
    });
  }
  write(resultFile, { id, owner, status: "completed", endedAt: 1 });
  await t.waitFor(() => assert.equal(branchCompletionEntries(manager).length, 1), { interval: 5 });
  await native.session.waitForIdle();

  list.mock.resetCalls();
  stats.mock.resetCalls();
  notifyInventory(base, id);
  await flushImmediates();
  assert.ok(stats.mock.calls.some(({ arguments: [file] }) => file === launchFile));
  assert.equal(
    list.mock.calls.some(({ arguments: [listed] }) => listed === base),
    false,
  );
  assert.deepEqual(
    branchCompletionEntries(manager).map((entry) => record(entry.details)["id"]),
    [id],
  );
});

await test("coarse owner hints find new runs, and inactive directories do not keep an owner awake", (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), "completion-membership-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const owner = "membership";
  const addLaunch = (id: string) => {
    const dir = path.join(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      owner,
      rootId: id,
    });
  };
  fs.mkdirSync(path.join(base, "abandoned"));
  addLaunch("superseded");
  write(path.join(base, "superseded", "successor.json"), { id: "active" });
  addLaunch("active");

  const tracked = t.mock.method(fs, "watch");
  const stat = fs.statSync;
  const baseline = stat(base, { bigint: true });
  const stats = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) =>
    args[0] === base ? baseline : stat(...args),
  );
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  });
  let wakes = 0;
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
    wakes += 1;
  });
  t.after(() => watches.close());
  const receipts = new Map<string, string>();
  const scan = () => {
    const result = watches.scan(
      { where: "file", completions: () => receipts },
      base,
      owner,
      undefined,
      false,
      false,
    );
    watches.update(base, result.paths);
    for (const notice of result.notices) {
      receipts.set(notice.id, notice.id);
    }
    return result;
  };
  scan();
  const initial = scan();
  assert.deepEqual(initial.awaitedRunIds, new Set(["active"]));
  assert.deepEqual([...initial.paths.keys()], ["active"]);
  stats.mock.resetCalls();
  watches.invalidate("active");
  scan();
  const inactive = ["abandoned", "superseded"].map((id) => path.join(base, id) + path.sep);
  assert.equal(
    stats.mock.calls.some(({ arguments: [file] }) =>
      inactive.some((prefix) => String(file).startsWith(prefix)),
    ),
    false,
  );
  stats.mock.resetCalls();
  const boundary = watches.scan({ where: "file", completions: () => receipts }, base, owner);
  assert.deepEqual(boundary.awaitedRunIds, new Set(["active"]));
  assert.equal(
    stats.mock.calls.some(
      ({ arguments: [file] }) => file === path.join(base, "superseded", "launch.json"),
    ),
    false,
    "an authoritative scan checks dormant markers without reprocessing the historical launch",
  );
  const baseWatch = tracked.mock.calls.find(({ arguments: [dir] }) => base === dir)?.result;
  assert.ok(baseWatch);
  addLaunch("new");
  write(path.join(base, "new", "result.json"), {
    id: "new",
    owner,
    status: "completed",
    endedAt: 1,
  });
  assert.deepEqual(scan().notices, []);
  baseWatch.emit("change", "rename", "new");
  assert.deepEqual(
    scan().notices.map(({ id }) => id),
    ["new"],
  );
  write(path.join(base, "superseded", "result.json"), {
    id: "superseded",
    owner,
    status: "completed",
    endedAt: 2,
  });
  if (recursiveOwner) {
    const before = wakes;
    baseWatch.emit("change", "rename", "new/result.json");
    baseWatch.emit("change", "rename", "superseded/result.json");
    assert.equal(wakes, before, "results outside the current watch index do not wake the owner");
  }
  assert.equal(watches.recover(), true);
  assert.deepEqual(
    scan().notices.map(({ id }) => id),
    ["superseded"],
  );
});

await test("an ambiguous run hint is scoped, and the recovery probe catches a separate dropped hint", (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), "completion-hints-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const owner = "hints";
  const ids = ["first", "second", "untouched"];
  for (const id of ids) {
    const run = path.join(base, id);
    write(path.join(run, "launch.json"), {
      ...usageLaunch(path.join(run, "child.jsonl")),
      id,
      owner,
      rootId: id,
    });
  }
  const tracked = t.mock.method(fs, "watch");
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    syncBuiltinESMExports();
  });
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const receipts = new Map<string, string>();
  const telemetry = path.join(base, "untouched", "telemetry.json");
  const observerPaths = new Map([["untouched", new Set([telemetry])]]);
  const scan = () => {
    const result = watches.scan(
      { where: "file", completions: () => receipts },
      base,
      owner,
      undefined,
      false,
      false,
    );
    watches.update(base, result.paths, observerPaths);
    for (const { id } of result.notices) {
      receipts.set(id, id);
    }
    return result;
  };
  scan();
  scan();
  const observerWatch = tracked.mock.calls.find(
    ({ arguments: [dir] }) => dir === watchDirectory(base, path.dirname(telemetry)),
  )?.result;
  assert.ok(observerWatch);
  write(telemetry, { turns: 1 });
  if (recursiveOwner) {
    for (const file of [
      "../untouched/telemetry.json",
      "first/../untouched/telemetry.json",
      telemetry,
      "untouched/unindexed.tmp",
    ]) {
      observerWatch.emit("change", "change", file);
    }
    assert.deepEqual(scan().observerRunIds, new Set(), "untrusted or unindexed names are ignored");
  }
  observerWatch.emit("change", "change", watchName(base, telemetry));
  const observerRefresh = scan();
  assert.deepEqual(observerRefresh.invalidated, new Set());
  assert.deepEqual(observerRefresh.observerRunIds, new Set(["untouched"]));
  const firstDir = path.join(base, "first");
  const watcher = tracked.mock.calls.find(
    ({ arguments: [dir] }) => dir === watchDirectory(base, firstDir),
  )?.result;
  assert.ok(watcher, "an actual watch armed for the affected directory");
  write(path.join(firstDir, "result.json"), {
    id: "first",
    owner,
    status: "completed",
    endedAt: 10,
  });
  // Still in the publishing stack: native delivery has had no opportunity to run.
  watcher.emit("change", "rename", recursiveOwner ? path.relative(base, firstDir) : null);
  const first = scan();
  assert.deepEqual(first.invalidated, new Set(["first"]));
  assert.deepEqual(
    first.notices.map(({ id }) => id),
    ["first"],
  );

  write(path.join(base, "second", "result.json"), {
    id: "second",
    owner,
    status: "completed",
    endedAt: 20,
  });
  assert.deepEqual(scan().notices, [], "a clean passive scan relies on delivered hints");
  assert.equal(watches.recover(), true, "a probe detects publication before the OS hint arrives");
  const second = scan();
  assert.deepEqual(second.invalidated, new Set(["second"]));
  assert.deepEqual(
    second.notices.map(({ id }) => id),
    ["second"],
  );
  assert.deepEqual(scan().notices, []);
  write(path.join(base, "untouched", "result.json"), {
    id: "untouched",
    owner,
    status: "completed",
    endedAt: 30,
  });
  const boundary = watches.scan({ where: "file", completions: () => receipts }, base, owner);
  assert.deepEqual(
    boundary.notices.map(({ id }) => id),
    ["untouched"],
    "an authoritative boundary sees an already saved result before its watch or recovery event",
  );
});

await test("nested command and admission hints, and a root-only exit wake, reconcile the continuation", async (t) => {
  const base = fs.mkdtempSync(path.join(tmpdir(), "completion-continued-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const root = path.join(base, "root");
  const dir = path.join(base, "continued");
  const owner = "continuation-owner";
  const flags = usageLaunch(path.join(root, "child.jsonl"));
  const launch = { ...flags, id: "continued", owner, rootId: "root", predecessor: "root" };
  write(path.join(root, "launch.json"), { ...flags, id: "root", owner, rootId: "root" });
  write(path.join(root, "result.json"), { id: "root", owner, status: "completed", endedAt: 10 });
  write(path.join(root, "successor.json"), { id: launch.id });
  write(path.join(dir, "launch.json"), launch);
  fs.mkdirSync(path.join(root, "commands"));
  fs.mkdirSync(path.join(root, "admissions"));

  const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
    stdio: ["pipe", "ignore", "ignore"],
  });
  const exited = once(actor, "exit");
  t.after(async () => {
    actor.stdin.end();
    await exited;
  });
  await once(actor, "spawn");
  assert.ok(actor.pid !== undefined);
  write(path.join(root, "actor.lock", "process.json"), {
    pid: actor.pid,
    identity: "unverified",
    token: "resident",
  });

  const tracked = t.mock.method(fs, "watch");
  syncBuiltinESMExports();
  t.after(() => {
    tracked.mock.restore();
    syncBuiltinESMExports();
  });
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const scan = () => {
    const result = watches.scan(
      { where: "file", completions: () => new Map([["root", "first-report"]]) },
      base,
      owner,
      undefined,
      false,
      false,
    );
    watches.update(base, result.paths);
    return result;
  };
  scan();
  assert.deepEqual(scan().awaitedRunIds, new Set([launch.id]));
  const hint = (directory: string) => {
    const watched = path.join(root, directory);
    const watcher = tracked.mock.calls.find(
      ({ arguments: [file] }) => file === watchDirectory(base, watched),
    )?.result;
    assert.ok(watcher, `${directory} is watched before publication`);
    watcher.emit("change", "rename", watchName(base, path.join(watched, `${launch.id}.json`)));
  };

  enqueue(base, launch, { action: "run" });
  hint("commands");
  assert.deepEqual(scan().invalidated, new Set([launch.id]));
  write(path.join(root, "admissions", `${launch.id}.json`), {
    id: launch.id,
    action: "run",
    at: 1,
  });
  hint("admissions");
  assert.deepEqual(scan().invalidated, new Set([launch.id]));

  actor.stdin.end();
  await exited;
  // The spawning owner knows the root exited even if its durable exit write failed.
  watches.invalidate("root");
  const after = scan();
  assert.deepEqual(
    after.notices.map(({ id }) => id),
    [launch.id],
  );
  assert.equal(record(after.notices[0]?.message.details)["status"], "interrupted");
  assert.equal(after.awaitedRunIds.size, 0);
});
