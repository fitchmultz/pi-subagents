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
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { enqueue, write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { spawnFixtureActor, usageLaunch } from "../support/agent-launch.ts";
import { record } from "../support/assertions.ts";
import { branchCompletionEntries, flushImmediates } from "../support/completion-delivery.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const hintWait = { interval: 10, timeout: 5000 };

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
  const actor = await spawnFixtureActor(t);
  for (const id of ids) {
    const run = path.join(base, id);
    write(path.join(run, "launch.json"), {
      ...usageLaunch(path.join(run, "child.jsonl")),
      id,
      owner,
      rootId: id,
    });
    actor.claim(run, id);
    write(path.join(run, "admissions", `${id}.json`), { id, action: "run", at: 1 });
  }
  const delivered: string[] = [];
  t.mock.method(
    native.pi,
    "sendMessage",
    (message: Parameters<typeof native.pi.sendMessage>[0]) => {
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
  t.mock.timers.enable({ apis: ["setInterval"] });
  const polls = t.mock.method(CompletionSchedule.prototype, "pollIn");
  coordinator.start({
    base,
    agentDir: dir,
    host: undefined,
    owner,
    context: { ...native.context, mode: "print" },
  });
  polls.mock.resetCalls(); // Ignore the initial poll that the explicit scan cancels.
  let alive = 0;
  native.pi.events.on("pi-subagents:children-count", (value) => {
    alive = Number(record(value)["activeCount"]);
  });
  coordinator.scan();
  await t.waitFor(() => assert.equal(alive, ids.length), hintWait);
  await flushImmediates();
  const ownerWatch = tracked.mock.calls.find(
    ({ arguments: [directory] }) => directory === base,
  )?.result;
  const ownerClose = ownerWatch === undefined ? undefined : t.mock.method(ownerWatch, "close");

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
    stats.mock.resetCalls();
    opens.mock.resetCalls();
    lists.mock.resetCalls();
    exists.mock.resetCalls();
    write(path.join(base, id, "result.json"), { id, owner, status: "completed", endedAt: index });
    await t.waitFor(() => assert.equal(delivered.length, index + 1), hintWait);
    if (index < ids.length - 1) {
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
  assert.equal(polls.mock.callCount(), 0, "watch delivery does not schedule fallback polling");
  if (process.platform === "darwin") {
    const directories = new Set([base, ...ids.map((id) => path.join(base, id))]);
    assert.deepEqual(
      tracked.mock.calls
        .map(({ arguments: [file] }) => String(file))
        .filter((file) => directories.has(file)),
      [],
      "Darwin result and membership hints never use directory fs.watch",
    );
  } else {
    assert.equal(ownerClose?.mock.callCount(), 0, "settling siblings keeps the owner watch alive");
    assert.equal(
      tracked.mock.calls.filter(({ arguments: [file] }) => file === base).length,
      1,
      "settling siblings does not re-enroll the owner",
    );
  }
});

await test("a native local launch notice discovers a new directory without an owner hint", async (t) => {
  const dir = fs.mkdtempSync(path.join(tmpdir(), "completion-local-launch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const base = path.join(dir, "runs");
  const id = "new-run";
  const run = path.join(base, id);
  const launchFile = path.join(run, "launch.json");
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
  const list = t.mock.method(fs, "readdirSync");
  const stat = fs.statSync;
  const ownerStamp = stat(base, { bigint: true });
  const stats = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) =>
    args[0] === base && args[1]?.bigint === true ? ownerStamp : stat(...args),
  );
  syncBuiltinESMExports();
  t.after(() => {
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
  coordinator.start({
    base,
    agentDir: dir,
    host: undefined,
    owner,
    context: { ...native.context, mode: "print" },
  });
  coordinator.scan();
  await flushImmediates();
  // Run the coordinator's real immediate in the publishing stack so neither
  // the OS nor the recovery sweep has a chance to report the new directory.
  t.mock.timers.enable({ apis: ["setImmediate"] });
  stats.mock.resetCalls();
  write(launchFile, { ...usageLaunch(path.join(run, "child.jsonl")), id, owner, rootId: id });
  const readLaunch = () => stats.mock.calls.some(({ arguments: [file] }) => file === launchFile);
  t.mock.timers.tick(0);
  assert.equal(readLaunch(), false);
  notifyInventory(base, id);
  t.mock.timers.tick(0);
  assert.ok(readLaunch(), "the in-process launch notice discovers the run without an owner hint");
  t.mock.timers.reset();
  write(path.join(run, "result.json"), { id, owner, status: "completed", endedAt: 1 });
  await t.waitFor(() => assert.equal(branchCompletionEntries(manager).length, 1), hintWait);
  await native.session.waitForIdle();

  list.mock.resetCalls();
  stats.mock.resetCalls();
  notifyInventory(base, id);
  await flushImmediates();
  assert.ok(readLaunch());
  assert.equal(
    list.mock.calls.some(({ arguments: [listed] }) => listed === base),
    false,
  );
  assert.deepEqual(
    branchCompletionEntries(manager).map((entry) => record(entry.details)["id"]),
    [id],
  );
});

await test("owner hints find new runs without reconciling inactive branches", async (t) => {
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

  const stats = t.mock.method(fs, "statSync");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    stats.mock.restore();
    opens.mock.restore();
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
  const beforeNewRun = wakes;
  addLaunch("new");
  write(path.join(base, "new", "result.json"), {
    id: "new",
    owner,
    status: "completed",
    endedAt: 1,
  });
  await t.waitFor(
    () => assert.ok(wakes > beforeNewRun, "new membership wakes the owner"),
    hintWait,
  );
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
  // Use a real indexed publication as the positive control for the passive scan.
  const beforeActive = wakes;
  write(path.join(base, "active", "result.json"), {
    id: "active",
    owner,
    status: "completed",
    endedAt: 3,
  });
  await t.waitFor(() => assert.ok(wakes > beforeActive), hintWait);
  assert.deepEqual(
    scan().notices.map(({ id }) => id),
    ["active"],
    "a result outside the current watch index is left to recovery",
  );
  assert.equal(watches.recover(), true);
  assert.deepEqual(
    scan().notices.map(({ id }) => id),
    ["superseded"],
  );

  const assertHistoricalFilesUntouched = () => {
    const settled = new Set(["new", "active", "superseded"]);
    const accesses = [...stats.mock.calls, ...opens.mock.calls]
      .map(({ arguments: [file] }) => path.relative(base, String(file)))
      .filter((file) => {
        const [id, name] = file.split(path.sep);
        return (
          id !== undefined && settled.has(id) && (name === "launch.json" || name === "result.json")
        );
      });
    assert.deepEqual(
      accesses,
      [],
      "an already reconciled membership hint leaves settled branches untouched",
    );
  };
  const beforeLateOwnerHint = wakes;
  addLaunch("local");
  watches.invalidate("local");
  stats.mock.resetCalls();
  opens.mock.resetCalls();
  assert.ok(scan().awaitedRunIds.has("local"), "the local notice discovers the newly named run");
  assertHistoricalFilesUntouched();
  await t.waitFor(() => assert.ok(wakes > beforeLateOwnerHint), hintWait);
  stats.mock.resetCalls();
  opens.mock.resetCalls();
  assert.ok(scan().awaitedRunIds.has("local"));
  assertHistoricalFilesUntouched();
});

await test("real file hints are scoped, and recovery catches a separate dropped hint", async (t) => {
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
  let wakes = 0;
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
    wakes += 1;
  });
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
  const beforeObserver = wakes;
  fs.writeFileSync(path.join(path.dirname(telemetry), "unindexed.tmp"), "");
  write(telemetry, { turns: 1 });
  await t.waitFor(() => assert.ok(wakes > beforeObserver), hintWait);
  const observerRefresh = scan();
  assert.deepEqual(observerRefresh.invalidated, new Set());
  assert.deepEqual(observerRefresh.observerRunIds, new Set(["untouched"]));
  const firstDir = path.join(base, "first");
  const beforeResult = wakes;
  write(path.join(firstDir, "result.json"), {
    id: "first",
    owner,
    status: "completed",
    endedAt: 10,
  });
  await t.waitFor(() => assert.ok(wakes > beforeResult), hintWait);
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
  // Stay in the publishing stack so the real watcher cannot deliver the hint.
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

  let wakes = 0;
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
    wakes += 1;
  });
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

  const beforeCommand = wakes;
  enqueue(base, launch, { action: "run" });
  await t.waitFor(
    () => assert.ok(wakes > beforeCommand, "command publication wakes the owner"),
    hintWait,
  );
  assert.deepEqual(scan().invalidated, new Set([launch.id]));
  const beforeAdmission = wakes;
  write(path.join(root, "admissions", `${launch.id}.json`), {
    id: launch.id,
    action: "run",
    at: 1,
  });
  await t.waitFor(
    () => assert.ok(wakes > beforeAdmission, "admission publication wakes the owner"),
    hintWait,
  );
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
