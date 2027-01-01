import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { notification } from "../../src/agent/completion-notice.ts";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import {
  completionDelivery,
  deliver,
  hold,
  notifications,
  settle,
} from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { completionReceipts } from "../../src/agent/receipts.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { makeCompletedRun } from "../support/completion-usage-fixture.ts";
import { text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { makeUsage, usageTempDir } from "../support/usage-journal-fixture.ts";

function emptyReceipts() {
  return {
    where: "file" as const,
    completions: () => new Map<string, string | undefined>(),
  };
}

await test("CompletionWatches rescans on changed dir and preserves settled cache when unwatched", (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-watches";
  const reporter = new BackgroundReporter(() => undefined);
  const watches = new CompletionWatches(reporter, () => undefined);
  t.after(() => watches.close());

  const runDir = path.join(base, "run-1");
  fs.mkdirSync(runDir, { recursive: true });
  const target = new Map([["run-1", new Set([path.join(runDir, "result.json")])]]);
  assert.equal(watches.update(base, target), "rescan", "newly armed watch requests rescan");
  assert.equal(watches.update(base, target), "hints", "unchanged armed watch uses hints");

  fs.writeFileSync(path.join(runDir, "result.json"), "1");
  assert.equal(watches.recover(), true, "recovery probes catch a result before its watch hint");
  watches.close();

  // B2-06: unwatched polling host keeps settled historical runs cached.
  const settled = makeCompletedRun(base, owner, "run-settled", { output: "done" });
  const activeDir = runDirectory(base, "run-active");
  write(path.join(activeDir, "launch.json"), {
    ...usageLaunch(path.join(activeDir, "child.jsonl")),
    id: "run-active",
    rootId: "run-active",
    owner,
  });
  const watchMock = t.mock.method(fs, "watch", () => {
    throw new Error("watch unsupported");
  });
  syncBuiltinESMExports();
  t.after(() => {
    watchMock.mock.restore();
    syncBuiltinESMExports();
  });
  const settledReceipts = {
    where: "file" as const,
    completions: () => new Map<string, string | undefined>([["run-settled", "e1"]]),
  };
  const first = watches.scan(settledReceipts, base, owner);
  assert.equal(first.outcome.kind, "complete");
  assert.equal(watches.update(base, first.paths), "poll");

  const settledLaunch = path.join(settled.dir, "launch.json");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  const second = watches.scan(settledReceipts, base, owner);
  assert.equal(second.outcome.kind, "complete");
  assert.equal(
    opens.mock.calls.filter((call) => call.arguments[0] === settledLaunch).length,
    0,
    "unwatched polling must not invalidate settled historical runs",
  );
});

for (const failure of ["stat", "read"]) {
  await test(`a failed output ${failure} preserves retry paths and leaves the wave slot for a healthy sibling`, (t) => {
    const base = usageTempDir(t);
    const owner = "owner";
    const bad = makeCompletedRun(base, owner, "run-bad", { output: "bad", endedAt: 100 });
    const good = makeCompletedRun(base, owner, "run-good", {
      output: "x".repeat(20 * 1024),
      endedAt: 200,
    });
    if (failure === "stat") {
      const stat = fs.statSync;
      const mock = t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) => {
        if (args[0] === bad.outputFile) {
          throw Object.assign(new Error("transient I/O"), { code: "EIO" });
        }
        return stat(...args);
      });
      syncBuiltinESMExports();
      t.after(() => {
        mock.mock.restore();
        syncBuiltinESMExports();
      });
    } else {
      fs.rmSync(bad.outputFile);
      fs.mkdirSync(bad.outputFile);
    }
    const scan = notifications(emptyReceipts(), base, owner, {
      waveBudget: { availableBytes: 0, hasReports: false },
    });
    assert.deepEqual(
      scan.notices.map(({ id }) => id),
      [good.launch.id],
    );
    assert.equal(scan.deferredCount, 0);
    assert.equal(scan.outcome.kind, "partial");
    assert.equal(scan.outcome.failedRunIds.has(bad.launch.id), true);
    assert.equal(scan.outcome.retryRunIds.has(bad.launch.id), failure === "stat");
    for (const file of [
      bad.outputFile,
      path.join(bad.dir, "launch.json"),
      path.join(bad.dir, "result.json"),
    ]) {
      assert.equal(scan.paths.get(bad.launch.id)?.has(file), true, `expected to watch ${file}`);
    }
  });
}

await test("CompletionSchedule applies exponential backoff on unreconciled scans even on polling hosts", (t) => {
  const delays: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  const mockTimeout = t.mock.method(
    globalThis,
    "setTimeout",
    (_fn: (...args: unknown[]) => void, ms?: number) => {
      delays.push(ms ?? 0);
      return origSetTimeout(() => undefined, 60_000).unref();
    },
  );
  t.after(() => mockTimeout.mock.restore());

  const schedule = new CompletionSchedule(
    () => undefined,
    () => undefined,
  );
  t.after(() => schedule.cancel());

  schedule.afterScan(false, "poll");
  schedule.afterScan(false, "poll");
  schedule.afterScan(false, "poll");
  for (let i = 0; i < 8; i += 1) {
    schedule.afterScan(false, "poll");
  }
  assert.equal(delays[0], 200);
  assert.equal(delays[1], 400);
  assert.equal(delays[2], 800);
  assert.equal(delays.at(-1), 15_000);

  schedule.afterScan(true, "poll");
  assert.equal(delays.at(-1), 200, "reconciled poll resets backoff to 200ms");
});

await test("completionReceipts falls back to in-memory entries on ENOENT deferred journal, not foreign header or EACCES", (t) => {
  const dir = usageTempDir(t);
  const manager = SessionManager.inMemory(dir);
  const owner = manager.getSessionId();
  const entryId = manager.appendCustomMessageEntry("agent-completion", "done", true, {
    owner,
    id: "run-deferred",
    completed: true,
  });

  // Deferred journal path not yet materialized on disk (ENOENT) -> falls back to remembered().
  const missingFile = path.join(dir, "deferred-not-yet-created.jsonl");
  const getFile = t.mock.method(manager, "getSessionFile", () => missingFile);
  t.after(() => getFile.mock.restore());
  assert.equal(completionReceipts(manager, owner).get("run-deferred"), entryId);

  // Materialized journal with foreign header -> must NOT fall back to remembered().
  const foreignFile = path.join(dir, "foreign.jsonl");
  fs.writeFileSync(
    foreignFile,
    `${JSON.stringify({ type: "session", version: 3, id: "foreign-owner", timestamp: "2026-01-01T00:00:00Z", cwd: dir })}\n`,
  );
  getFile.mock.mockImplementation(() => foreignFile);
  assert.equal(completionReceipts(manager, owner).size, 0);

  // Non-ENOENT stat error -> must throw, not fall back to remembered().
  const realStat = fs.statSync;
  const statMock = t.mock.method(fs, "statSync", (...args: Parameters<typeof realStat>) => {
    if (args[0] === foreignFile) {
      throw Object.assign(new Error("permission denied"), { code: "EACCES" });
    }
    return realStat(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    statMock.mock.restore();
    syncBuiltinESMExports();
  });
  assert.throws(() => completionReceipts(manager, owner), /permission denied/);
});

await test("a vanished settled result leaves retry paths and does not consume wave budget", (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-evict";
  t.after(() => settle(owner, false));
  const stale = makeCompletedRun(base, owner, "run-stale", {
    output: "a".repeat(20 * 1024),
    endedAt: 100,
  });
  const healthy = makeCompletedRun(base, owner, "run-healthy", {
    output: "b".repeat(20 * 1024),
    endedAt: 200,
  });

  // Populate settledRuns cache while holding both runs so they aren't delivered yet.
  hold(owner, stale.launch.id);
  hold(owner, healthy.launch.id);
  const first = notifications(emptyReceipts(), base, owner);
  assert.equal(first.outcome.kind, "complete");

  // Remove stale result.json behind the cache's back, release holds, and scan with clean dirtyRunIds
  // and budget for only one 20 KiB report.
  fs.rmSync(path.join(stale.dir, "result.json"));
  settle(owner, false);
  const second = notifications(emptyReceipts(), base, owner, {
    dirtyRunIds: new Set(),
    waveBudget: { availableBytes: 25 * 1024, hasReports: false },
  });
  assert.deepEqual(
    second.notices.map((n) => n.id),
    [healthy.launch.id],
    "healthy sibling receives the wave budget slot",
  );
  assert.equal(second.outcome.kind, "partial");
  assert.equal(second.outcome.retryRunIds.has(stale.launch.id), true);
  const repairPaths = second.paths.get(stale.launch.id);
  assert.ok(repairPaths);
  assert.ok(repairPaths.has(path.join(stale.dir, "result.json")));
  assert.ok(repairPaths.has(path.join(stale.dir, "launch.json")));
});

await test("deferNotices skips statSync/load/formatCompletionOutput while preserving deferredCount", (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-defer";
  const run = makeCompletedRun(base, owner, "run-deferred-scan", { output: "payload" });

  const opens = t.mock.method(fs, "openSync");
  const stats = t.mock.method(fs, "statSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    stats.mock.restore();
    syncBuiltinESMExports();
  });

  const deferred = notifications(emptyReceipts(), base, owner, { deferNotices: true });
  assert.deepEqual(deferred.notices, []);
  assert.equal(deferred.deferredCount, 1);
  assert.equal(
    stats.mock.calls.filter((call) => call.arguments[0] === run.outputFile).length,
    0,
    "output.txt must not be stat'd while deferred",
  );
  assert.equal(
    opens.mock.calls.filter((call) => call.arguments[0] === run.outputFile).length,
    0,
    "output.txt must not be opened while deferred",
  );
});

await test("a budgeted wave leaves the deferred suffix output unread", (t) => {
  const base = usageTempDir(t);
  const owner = "owner-budget-suffix";
  const output = "x".repeat(20 * 1024);
  const last = makeCompletedRun(base, owner, "a-last", { output, endedAt: 300 });
  makeCompletedRun(base, owner, "b-second", { output, endedAt: 200 });
  const first = makeCompletedRun(base, owner, "c-first", { output, endedAt: 100 });
  const stats = t.mock.method(fs, "statSync");
  syncBuiltinESMExports();
  t.after(() => {
    stats.mock.restore();
    syncBuiltinESMExports();
  });

  const result = notifications(emptyReceipts(), base, owner, {
    waveBudget: { availableBytes: 25 * 1024, hasReports: false },
  });
  assert.deepEqual(
    result.notices.map(({ id }) => id),
    [first.launch.id],
  );
  assert.equal(result.deferredCount, 2);
  assert.equal(
    stats.mock.calls.some(({ arguments: [file] }) => file === last.outputFile),
    false,
    "a deferred tail beyond the first blocked report is never queried",
  );
});

await test("repaired pending-accounting result caches its post-repair stamp on the next scan", (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-repair";
  const id = "run-repair";
  const dir = runDirectory(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const manager = SessionManager.create(dir, dir);
  const replyId = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage: makeUsage({ cost: { total: 0.25 } }),
    stopReason: "stop",
    timestamp: 100,
  });
  const journalFile = manager.getSessionFile();
  assert.ok(journalFile !== undefined);
  const launch = {
    ...usageLaunch(journalFile),
    id,
    rootId: id,
    owner,
    sessionId: manager.getSessionId(),
  };
  write(path.join(dir, "launch.json"), launch);
  const resultFile = path.join(dir, "result.json");
  write(resultFile, {
    id,
    owner,
    status: "completed",
    endedAt: 500,
    accountingPending: { terminalCandidate: replyId, baseline: [] },
  });

  const first = notifications(emptyReceipts(), base, owner);
  assert.equal(first.outcome.kind, "complete");
  assert.equal(first.notices.length, 1);

  // Second scan with full revalidation (dirtyRunIds: undefined) must hit the repaired resultStamp!
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  const second = notifications(
    { where: "file", completions: () => new Map([[id, "e1"]]) },
    base,
    owner,
  );
  assert.equal(second.outcome.kind, "complete");
  assert.equal(
    opens.mock.calls.filter((call) => call.arguments[0] === resultFile).length,
    0,
    "repaired result.json must hit the cached post-repair stamp without reopening",
  );
});

await test("completion notice caps errors surrogate-safely, budgets header bytes, and debits full UTF-8 content", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-notice";
  t.after(() => settle(owner, false));

  const longError = `${"e".repeat(2047)}😀${"z".repeat(3000)}`;
  const first = makeCompletedRun(base, owner, "err-1", { error: longError, endedAt: 100 });
  const notice = notification(
    first.launch,
    { id: first.launch.id, owner, status: "failed", endedAt: 100, error: longError },
    { file: first.outputFile, size: undefined, budget: 0 },
  );
  const content = text(notice.message.content);
  assert.equal(content.isWellFormed(), true);
  assert.match(content, /error truncated; see agent_runs inspect id=err-1/);
  assert.equal(notice.inlineBytes, 0, "inlineBytes stays strictly output-only");
  assert.ok(Buffer.byteLength(content, "utf8") > 2048);

  // Wave budget paces zero-output large-error notices by their header bytes.
  for (let i = 2; i <= 5; i += 1) {
    makeCompletedRun(base, owner, `err-${i}`, { error: longError, endedAt: 100 + i });
  }
  const scan = notifications(emptyReceipts(), base, owner, {
    waveBudget: { availableBytes: 5000, hasReports: false },
  });
  assert.equal(scan.notices.length, 2, "only two ~2.1 KiB headers fit in a 5000-byte wave");
  assert.equal(scan.deferredCount, 3);

  // deliver() debits full UTF-8 content bytes while notice.inlineBytes stays output-only.
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(() => native.dispose());
  t.mock.method(native.pi, "sendMessage", () => undefined);
  const debited: number[] = [];
  deliver(native.pi, native.context, [notice], (bytes) => debited.push(bytes));
  assert.deepEqual(debited, [Buffer.byteLength(content, "utf8")]);
});

await test("settle releases holds for non-attached states unless a different live generation owns attachment.json", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-settle";
  t.after(() => settle(owner, false));
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(() => native.dispose());
  const binding = {
    context: native.context,
    agentDir: base,
    owner,
    base,
    host: undefined,
  };

  // No attachment.json -> non-attached state releases holds.
  hold(owner, "r1");
  assert.equal(settle(owner, false, { kind: "failed", binding, generation: "g1" }), true);
  assert.equal(completionDelivery(owner, "r1", undefined).kind, "deliverable");

  // Different live generation owns attachment.json -> protected.
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: "g-live",
    attached: true,
  });
  hold(owner, "r2");
  assert.equal(settle(owner, false, { kind: "failed", binding, generation: "g-old" }), false);
  assert.equal(completionDelivery(owner, "r2", undefined).kind, "held");

  // Matching generation on attaching state -> releases.
  assert.equal(settle(owner, false, { kind: "attaching", binding, generation: "g-live" }), true);
  assert.equal(completionDelivery(owner, "r2", undefined).kind, "deliverable");

  // Detached state has no binding -> does not release.
  hold(owner, "r3");
  assert.equal(settle(owner, false, { kind: "detached" }), false);
  assert.equal(completionDelivery(owner, "r3", undefined).kind, "held");
});
