import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { SessionManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CompletionCoordinator,
  type ObserverFactory,
} from "../../src/agent/completion-coordinator.ts";
import { notification } from "../../src/agent/completion-notice.ts";
import { CompletionSchedule } from "../../src/agent/completion-schedule.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { ConversationJournal } from "../../src/agent/journal-tail.ts";
import { rememberOwner, settledRuns } from "../../src/agent/notification-scan-cache.ts";
import {
  completionDelivery,
  deliver,
  hold,
  notifications,
  settle,
  type Completion,
} from "../../src/agent/notifications.ts";
import { Observer } from "../../src/agent/observe.ts";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { completionReceipts } from "../../src/agent/receipts.ts";
import { branchReports, REPORT_VERSION, safePrefix } from "../../src/agent/reports.ts";
import { collectSubagentSessionUsage } from "../../src/agent/session-usage.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { runTelemetry, telemetryText, UsageIndex } from "../../src/agent/usage.ts";
import { renderInspection, renderInventory } from "../../src/agent/view.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { record, records, text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function tempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function emptyReceipts() {
  return {
    where: "file" as const,
    completions: () => new Map<string, string | undefined>(),
  };
}

function makeUsage(costUsd: number) {
  return {
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 150,
    cost: { input: costUsd, output: 0, cacheRead: 0, cacheWrite: 0, total: costUsd },
  };
}

function makeCompletedRun(
  base: string,
  owner: string,
  id: string,
  options: {
    readonly output?: string;
    readonly error?: string;
    readonly status?: "completed" | "failed";
    readonly name?: string;
    readonly endedAt?: number;
    readonly createdAt?: number;
  } = {},
) {
  const dir = runDirectory(base, id);
  const launch = {
    ...usageLaunch(path.join(dir, "child.jsonl")),
    id,
    rootId: id,
    owner,
    createdAt: options.createdAt ?? 100,
    ...(options.name === undefined ? {} : { name: options.name }),
  };
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "result.json"), {
    id,
    owner,
    status: options.status ?? (options.error === undefined ? "completed" : "failed"),
    endedAt: options.endedAt ?? 200,
    ...(options.error === undefined ? {} : { error: options.error }),
  });
  const outputFile = path.join(dir, "output.txt");
  if (options.output !== undefined) {
    fs.writeFileSync(outputFile, options.output);
  }
  return { dir, launch, outputFile };
}

nodeTest(
  "B2-01 & B2-06: CompletionWatches rescans on changed dir and preserves settled cache when unwatched",
  (t) => {
    const base = tempDir(t, "b2-watches-");
    const owner = "owner-b2-watches";
    const reporter = new BackgroundReporter(() => undefined);
    const watches = new CompletionWatches(reporter, () => undefined);
    t.after(() => watches.close());

    const runDir = path.join(base, "run-1");
    fs.mkdirSync(runDir, { recursive: true });
    const target = new Set([path.join(runDir, "result.json")]);
    assert.equal(watches.update(base, target), "rescan", "newly armed watch requests rescan");
    assert.equal(watches.update(base, target), "hints", "unchanged armed watch uses hints");

    // Mutate directory mtime directly so DirectoryWatch.ensure() observes "changed".
    fs.writeFileSync(path.join(runDir, "touch.tmp"), "1");
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(runDir, future, future);
    assert.equal(
      watches.update(base, target),
      "rescan",
      "changed directory state triggers rescan instead of hints",
    );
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
    assert.equal(watches.update(base, first.watchPaths), "poll");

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
  },
);

nodeTest(
  "B2-02: damaged output.txt or load error isolates one pending run so healthy siblings deliver",
  (t) => {
    const base = tempDir(t, "b2-damaged-");
    const owner = "owner-b2-damaged";
    const bad = makeCompletedRun(base, owner, "run-bad", { output: "bad", endedAt: 100 });
    const good = makeCompletedRun(base, owner, "run-good", { output: "good", endedAt: 200 });

    const realStat = fs.statSync;
    const statMock = t.mock.method(fs, "statSync", (...args: Parameters<typeof realStat>) => {
      if (args[0] === bad.outputFile) {
        throw Object.assign(new Error("transient io"), { code: "EIO" });
      }
      return realStat(...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      statMock.mock.restore();
      syncBuiltinESMExports();
    });

    const scan = notifications(emptyReceipts(), base, owner);
    assert.deepEqual(
      scan.notices.map((n) => n.id),
      [good.launch.id],
      "healthy sibling still delivers",
    );
    assert.equal(scan.outcome.kind, "partial");
    assert.equal(scan.outcome.retryRunIds.has("run-bad"), true);
    assert.equal(scan.watchPaths.has(bad.outputFile), true);
    assert.equal(scan.watchPaths.has(path.join(bad.dir, "launch.json")), true);
    assert.equal(scan.watchPaths.has(path.join(bad.dir, "result.json")), true);
    statMock.mock.restore();
    syncBuiltinESMExports();

    // A run whose output.txt passes statSync (EISDIR directory) must not consume a wave slot.
    const baseDirCase = tempDir(t, "b2-eisdir-");
    const ownerDirCase = "owner-b2-eisdir";
    const dirBad = makeCompletedRun(baseDirCase, ownerDirCase, "run-eisdir", { endedAt: 100 });
    fs.mkdirSync(dirBad.outputFile, { recursive: true });
    const dirGood = makeCompletedRun(baseDirCase, ownerDirCase, "run-healthy-after-eisdir", {
      output: "x".repeat(20 * 1024),
      endedAt: 200,
    });
    const tightScan = notifications(emptyReceipts(), baseDirCase, ownerDirCase, {
      waveBudget: { availableBytes: 0, unconsumedBytes: 0 },
    });
    assert.deepEqual(
      tightScan.notices.map((n) => n.id),
      [dirGood.launch.id],
      "EISDIR output.txt must free the tight wave slot for the healthy sibling on the same scan",
    );
    assert.equal(tightScan.deferredCount, 0);
    assert.equal(tightScan.outcome.kind, "partial");
    assert.equal(tightScan.watchPaths.has(dirBad.outputFile), true);
  },
);

nodeTest(
  "B2-03: CompletionSchedule applies exponential backoff on unreconciled scans even on polling hosts",
  (t) => {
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
  },
);

nodeTest(
  "B2-04: completionReceipts falls back to in-memory entries on ENOENT deferred journal, not foreign header or EACCES",
  (t) => {
    const dir = tempDir(t, "b2-receipts-");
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
  },
);

nodeTest(
  "B2-05: missing result.json during cached fallback load evicts cache and does not consume wave budget",
  (t) => {
    const base = tempDir(t, "b2-evict-");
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
    const cacheKey = JSON.stringify([base, owner]);
    assert.equal(settledRuns.get(cacheKey)?.has(stale.launch.id), true);

    // Remove stale result.json behind the cache's back, release holds, and scan with clean dirtyRunIds
    // and budget for only one 20 KiB report.
    fs.rmSync(path.join(stale.dir, "result.json"));
    settle(owner, false);
    const second = notifications(emptyReceipts(), base, owner, {
      dirtyRunIds: new Set(),
      waveBudget: { availableBytes: 25 * 1024, unconsumedBytes: 0 },
    });
    assert.equal(
      settledRuns.get(cacheKey)?.has(stale.launch.id),
      false,
      "evicted from settledRuns",
    );
    assert.deepEqual(
      second.notices.map((n) => n.id),
      [healthy.launch.id],
      "healthy sibling receives the wave budget slot",
    );
    assert.equal(second.outcome.kind, "partial");
    assert.equal(second.outcome.retryRunIds.has(stale.launch.id), true);
    assert.equal(second.watchPaths.has(path.join(stale.dir, "result.json")), true);
    assert.equal(second.watchPaths.has(path.join(stale.dir, "launch.json")), true);
  },
);

nodeTest(
  "B2-07 & B2-08: CompletionCoordinator guards re-entrant close during sendMessage/events and stale observer loads",
  async (t) => {
    const base = tempDir(t, "b2-coord-");
    const owner = "owner-b2-coord";
    t.after(() => settle(owner, false));
    const sessionManager = SessionManager.inMemory(base);
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base, sessionManager });
    t.after(() => native.dispose());
    const { pi, context } = native;
    const reporter = new BackgroundReporter(() => context);
    const binding = {
      context,
      base,
      owner: sessionManager.getSessionId(),
      agentDir: base,
      host: undefined,
    };

    makeCompletedRun(base, binding.owner, "run-close-1", { output: "hello 1", endedAt: 100 });
    makeCompletedRun(base, binding.owner, "run-close-2", { output: "hello 2", endedAt: 200 });

    let observerLoads = 0;
    const coordinator = new CompletionCoordinator(pi, reporter, () => {
      observerLoads += 1;
      return Promise.reject(new Error("unused"));
    });
    t.after(() => coordinator.close());

    const closedDuringSend: string[] = [];
    const sendMock = t.mock.method(pi, "sendMessage", (msg: Completion["message"]) => {
      closedDuringSend.push(text(record(msg.details)["id"]));
      coordinator.close();
    });
    t.after(() => sendMock.mock.restore());

    coordinator.start(binding);
    coordinator.scan();
    assert.deepEqual(
      closedDuringSend,
      ["run-close-1"],
      "second sibling notice must not be sent after first notice closes coordinator",
    );
    assert.equal(
      completionDelivery(binding.owner, "run-close-2", undefined).kind,
      "deliverable",
      "second sibling notice must not be held after re-entrant close",
    );
    assert.equal(observerLoads, 0);

    // Re-start and verify re-entrant close did not keep stale unconsumedBytes and both deliver.
    sendMock.mock.restore();
    const sent: string[] = [];
    const send2 = t.mock.method(pi, "sendMessage", (msg: Completion["message"]) => {
      sent.push(text(record(msg.details)["id"]));
    });
    t.after(() => send2.mock.restore());
    settle(binding.owner, false);
    coordinator.start(binding);
    coordinator.scan();
    assert.deepEqual(sent, ["run-close-1", "run-close-2"]);
    coordinator.close();

    // B2-08: stale getObserver() resolve after close() + start(sameBinding) must not overwrite observer.
    const tuiContext: ExtensionContext = { ...context, mode: "tui" };
    const tuiBinding = { ...binding, context: tuiContext };
    const firstDeferred = Promise.withResolvers<ObserverFactory>();
    const secondDeferred = Promise.withResolvers<ObserverFactory>();
    let attempt = 0;
    const created: string[] = [];
    const obsCoord = new CompletionCoordinator(pi, reporter, () => {
      attempt += 1;
      return attempt === 1 ? firstDeferred.promise : secondDeferred.promise;
    });
    t.after(() => obsCoord.close());

    obsCoord.start(tuiBinding);
    const p1 = obsCoord.getObserver();
    obsCoord.close();
    obsCoord.start(tuiBinding);
    const p2 = obsCoord.getObserver();

    secondDeferred.resolve((b, changed) => {
      created.push("create:2");
      return new Observer(b.context, b.base, changed);
    });
    const obs2 = await p2;
    assert.ok(obs2 !== undefined);

    firstDeferred.resolve((b, changed) => {
      created.push("create:1");
      return new Observer(b.context, b.base, changed);
    });
    const obs1 = await p1;
    assert.equal(obs1, undefined, "stale observer load must resolve to undefined");
    assert.deepEqual(created, ["create:2"], "stale factory must never run");

    // Rejected-promise caching remains intact until close().
    let rejectCalls = 0;
    const failCoord = new CompletionCoordinator(pi, reporter, () => {
      rejectCalls += 1;
      return Promise.reject(new Error("boom"));
    });
    t.after(() => failCoord.close());
    failCoord.start(tuiBinding);
    await assert.rejects(failCoord.getObserver(), /boom/);
    await assert.rejects(failCoord.getObserver(), /boom/);
    assert.equal(rejectCalls, 1, "rejected observer promise stays cached");
  },
);

nodeTest("B2-09: notification scan cache holds 64 owners before LRU eviction", () => {
  const cache = new Map<string, number>();
  for (let i = 0; i < 64; i += 1) {
    rememberOwner(cache, `owner-${i}`, i);
  }
  assert.equal(cache.size, 64);
  assert.equal(cache.has("owner-0"), true);
  rememberOwner(cache, "owner-64", 64);
  assert.equal(cache.size, 64);
  assert.equal(cache.has("owner-0"), false);
  assert.equal(cache.has("owner-64"), true);
});

nodeTest(
  "B2-10: deferNotices skips statSync/load/formatCompletionOutput while preserving deferredCount",
  (t) => {
    const base = tempDir(t, "b2-defer-");
    const owner = "owner-b2-defer";
    const run = makeCompletedRun(base, owner, "run-deferred-scan", { output: "payload" });

    // Warm cache so completed() doesn't need to read output.txt.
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
  },
);

nodeTest(
  "B2-11: repaired pending-accounting result caches its post-repair stamp on the next scan",
  (t) => {
    const base = tempDir(t, "b2-repair-stamp-");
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
      usage: makeUsage(0.25),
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
  },
);

nodeTest(
  "B2-12: completion notice caps errors surrogate-safely, budgets header bytes, and debits full UTF-8 content",
  async (t) => {
    const base = tempDir(t, "b2-notice-budget-");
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
      waveBudget: { availableBytes: 5000, unconsumedBytes: 0 },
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
  },
);

nodeTest(
  "B2-13: settle releases holds for non-attached states unless a different live generation owns attachment.json",
  async (t) => {
    const base = tempDir(t, "b2-settle-");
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
  },
);

nodeTest(
  "B2-14 & B2-23: session-usage detects forks after header-only initial cache and streams non-fork journals",
  async (t) => {
    const base = tempDir(t, "b2-session-usage-");
    const parentManager = SessionManager.inMemory(base);
    const owner = parentManager.getSessionId();
    const parentEntryId = parentManager.appendMessage({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "p",
      model: "m",
      usage: makeUsage(5),
      stopReason: "stop",
      timestamp: 10,
    });

    // Child 1 starts header-only (no parentSession, no entries yet).
    const forkDir = runDirectory(base, "fork-header-only");
    fs.mkdirSync(forkDir, { recursive: true });
    const forkJournal = path.join(forkDir, "child.jsonl");
    fs.writeFileSync(
      forkJournal,
      `${JSON.stringify({ type: "session", version: 3, id: "child-fork", timestamp: "2026-01-01T00:00:00Z", cwd: base })}\n`,
    );

    // Child 2 is a multi-entry non-fork journal streamed directly into the aggregate.
    const freshDir = runDirectory(base, "fresh-streamed");
    fs.mkdirSync(freshDir, { recursive: true });
    const freshJournal = path.join(freshDir, "child.jsonl");
    fs.writeFileSync(
      freshJournal,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "child-fresh",
          timestamp: "2026-01-01T00:00:00Z",
          cwd: base,
        }),
        JSON.stringify({
          type: "message",
          id: "f1",
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(2) },
        }),
        JSON.stringify({
          type: "message",
          id: "f2",
          parentId: "f1",
          timestamp: "2026-01-01T00:00:02Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(3) },
        }),
      ].join("\n") + "\n",
    );

    const first = await collectSubagentSessionUsage({ base, owner, sessionManager: parentManager });
    assert.equal(first.sources[0]?.rows[0]?.usage.cost.total, 5);

    // Now append inherited parent entry ($5) + child entry ($1) to the previously header-only journal.
    fs.appendFileSync(
      forkJournal,
      [
        JSON.stringify({
          type: "message",
          id: parentEntryId,
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(5) },
        }),
        JSON.stringify({
          type: "message",
          id: "child-own-1",
          parentId: parentEntryId,
          timestamp: "2026-01-01T00:00:02Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(1) },
        }),
      ].join("\n") + "\n",
    );

    const second = await collectSubagentSessionUsage({
      base,
      owner,
      sessionManager: parentManager,
    });
    assert.equal(
      second.sources[0]?.rows[0]?.usage.cost.total,
      6,
      "inherited parent entry must be excluded after firstEntryId backfills",
    );
  },
);

nodeTest(
  "B2-15, B2-21 & B2-22: LiveState tool reuse, branch departure, and Viewer frame.full message guard",
  async (t) => {
    const base = tempDir(t, "b2-obs-");
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(() => native.dispose());
    const manager = native.session.sessionManager;
    const model = native.faux.getModel();
    const state = new LiveState(
      native.session,
      () => undefined,
      (error) => {
        throw new Error("unexpected failure", { cause: error });
      },
    );
    state.observe(true);

    const socket = new net.Socket();
    t.after(() => socket.destroy());
    const viewer = new Viewer(socket, "detail");

    // B2-15: reusing a non-oldest tool ID at cap 256 does not evict the oldest unrelated tool.
    for (let i = 1; i <= 256; i += 1) {
      state.tool({
        type: "tool_execution_start",
        toolCallId: `tool-${i}`,
        toolName: "read",
        args: {},
      });
    }
    viewer.snapshot(state, `{"t":"snapshot","v":1,"leafId":null`, state.activity(false));
    const evictedBefore = state.evicted;
    state.tool({
      type: "tool_execution_start",
      toolCallId: "tool-100",
      toolName: "read",
      args: { v: 2 },
    });
    assert.equal(state.tools.size, 256);
    assert.equal(state.tools.has("tool-1"), true, "oldest unrelated tool-1 must remain");
    assert.equal(state.evicted, evictedBefore + 1);
    assert.equal(viewer.stale(state), true, "viewer must resync after reused tool ID");

    // B2-21: branch departure clears live message and tools without publishing historical entries.
    const branchA = manager.appendMessage({
      role: "user",
      content: "branch A",
      timestamp: 1,
    });
    state.resolve();
    manager.branch(branchA);
    const branchB = manager.appendMessage({
      role: "user",
      content: "branch B",
      timestamp: 2,
    });
    state.resolve();
    state.apply({
      type: "message_start",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "in-flight on B" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: makeUsage(0),
        stopReason: "stop",
        timestamp: 3,
      },
    });
    assert.ok(state.message !== undefined);
    // Jump to branchA (not a descendant of watermark branchB -> departed === true).
    manager.branch(branchA);
    const settledBefore = state.settled;
    const evictedBeforeDepart = state.evicted;
    assert.equal(state.resolve(), true);
    assert.equal(state.message, undefined, "stale live message cleared on branch departure");
    assert.equal(state.tools.size, 0, "stale tools retired on branch departure");
    assert.equal(state.settled, settledBefore, "historical branch entries are not re-published");
    assert.equal(state.evicted, evictedBeforeDepart + 1);

    // B2-21 regression: branch switch followed by a new message_start before flush preserves the new message.
    manager.branch(branchB);
    const newBranchMessage = {
      role: "assistant" as const,
      content: [{ type: "text" as const, text: "started on B before flush" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeUsage(0),
      stopReason: "stop" as const,
      timestamp: 3.5,
    };
    const currentMessage = () => state.message;
    state.apply({ type: "message_start", message: newBranchMessage });
    assert.equal(currentMessage()?.message, newBranchMessage);
    state.resolve();
    assert.equal(
      currentMessage()?.message,
      newBranchMessage,
      "resolve() must preserve a live message started after switching branches",
    );
    state.apply({ type: "message_end", message: newBranchMessage });
    state.observe(true);
    assert.ok(branchB.length > 0);

    // B2-22: Viewer.delta skips message() when frame.full is already true from tools.
    viewer.snapshot(state, `{"t":"snapshot","v":1,"leafId":null`, state.activity(false));
    const bigArg = "a".repeat(50 * 1024);
    for (let i = 1; i <= 6; i += 1) {
      state.tool({
        type: "tool_execution_start",
        toolCallId: `big-${i}`,
        toolName: "bash",
        args: { payload: bigArg },
      });
    }
    state.apply({
      type: "message_start",
      message: {
        role: "assistant",
        content: [{ type: "text", text: "hello after full frame" }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: makeUsage(0),
        stopReason: "stop",
        timestamp: 4,
      },
    });
    const frame1Json = viewer.delta(state);
    assert.ok(frame1Json !== undefined);
    assert.ok(Buffer.byteLength(frame1Json, "utf8") <= 256 * 1024 - 4);
    const frame1 = record(JSON.parse(frame1Json));
    assert.equal(frame1["message"], undefined, "message skipped while frame is full");
    assert.equal(viewer.wants(state), true, "viewer stays dirty to deliver message on next frame");

    // Drain remaining tools + message across subsequent frames and confirm message arrives with reset: true.
    let messageFrame: Record<string, unknown> | undefined;
    for (let i = 0; i < 4 && viewer.wants(state); i += 1) {
      const nextJson = viewer.delta(state);
      if (nextJson === undefined) {
        break;
      }
      const parsed = record(JSON.parse(nextJson));
      if (isRecord(parsed["message"])) {
        messageFrame = parsed["message"];
      }
    }
    assert.ok(messageFrame !== undefined);
    assert.equal(messageFrame["reset"], true);
  },
);

nodeTest(
  "B2-17: ConversationJournal.call uses targeted toolCall projection without calling page()",
  async (t) => {
    const dir = tempDir(t, "b2-call-proj-");
    const file = path.join(dir, "child.jsonl");
    fs.writeFileSync(
      file,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "s1",
          timestamp: "2026-01-01T00:00:00Z",
          cwd: dir,
        }),
        JSON.stringify({
          type: "message",
          id: "m1",
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "t".repeat(100_000) },
              { type: "text", text: "x".repeat(100_000) },
              {
                type: "toolCall",
                id: "tc-1",
                name: "bash",
                arguments: { command: "echo ok", nested: [1, 2] },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "m2",
          parentId: "m1",
          timestamp: "2026-01-01T00:00:02Z",
          message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [] },
        }),
      ].join("\n") + "\n",
    );

    const journal = new ConversationJournal(file, "s1");
    journal.entries();
    const pageSpy = t.mock.method(journal, "page");
    const found = await journal.call("tc-1", "m2");
    assert.equal(pageSpy.mock.callCount(), 0, "call() must not hydrate via page()");
    assert.deepEqual(found, {
      type: "toolCall",
      id: "tc-1",
      name: "bash",
      arguments: { command: "echo ok", nested: [1, 2] },
    });

    // Preserves cancellation check.
    const aborted = new AbortController();
    aborted.abort();
    await assert.rejects(journal.call("tc-1", "m2", aborted.signal));
  },
);

nodeTest("B2-18: UsageIndex.read and LiveAggregate deduplicate repeated entry IDs", (t) => {
  const dir = tempDir(t, "b2-usage-dedup-");
  const file = path.join(dir, "child.jsonl");
  const header = JSON.stringify({
    type: "session",
    version: 3,
    id: "sess-dup",
    timestamp: "2026-01-01T00:00:00Z",
    cwd: dir,
  });
  const a1 = JSON.stringify({
    type: "message",
    id: "a1",
    parentId: null,
    timestamp: "2026-01-01T00:00:01Z",
    message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(3) },
  });
  const c1 = JSON.stringify({
    type: "compaction",
    id: "c1",
    parentId: "a1",
    timestamp: "2026-01-01T00:00:02Z",
    usage: makeUsage(1),
  });
  const a2 = JSON.stringify({
    type: "message",
    id: "a2",
    parentId: "c1",
    timestamp: "2026-01-01T00:00:03Z",
    message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(2) },
  });
  fs.writeFileSync(file, `${[header, a1, a1, c1, c1, a2].join("\n")}\n`);

  const launch = { ...usageLaunch(file), id: "run-dup", rootId: "run-dup", sessionId: "sess-dup" };
  const index = new UsageIndex();
  const readResult = index.read(launch, new Set(), "a2");
  assert.deepEqual(readResult.telemetry, { turns: 2, compactions: 1, costUsd: 6 });
  assert.equal(readResult.contributions.length, 3);

  // Live watch deduplicates both within one batch and across incremental appends.
  const liveIndex = new UsageIndex();
  const watcher = liveIndex.watch(dir, launch, new Set());
  t.after(() => watcher.close());
  watcher.refresh();
  assert.deepEqual(runTelemetry(dir, launch, undefined), { turns: 2, compactions: 1, costUsd: 6 });

  // Append another duplicate of a1 and a new turn a3 ($4).
  const a3 = JSON.stringify({
    type: "message",
    id: "a3",
    parentId: "a2",
    timestamp: "2026-01-01T00:00:04Z",
    message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(4) },
  });
  fs.appendFileSync(file, `${a1}\n${a3}\n`);
  watcher.refresh();
  assert.deepEqual(runTelemetry(dir, launch, undefined), { turns: 3, compactions: 1, costUsd: 10 });
});

nodeTest("B2-19: mergeAllChildRows yields between duplicate-session rebuilds", async (t) => {
  const base = tempDir(t, "b2-merge-yield-");
  for (const id of ["dup-a", "dup-b", "dup-c"]) {
    const dir = runDirectory(base, id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "child.jsonl"),
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "shared-child",
          timestamp: "2026-01-01T00:00:00Z",
          cwd: base,
        }),
        JSON.stringify({
          type: "message",
          id: "shared-entry",
          parentId: null,
          timestamp: "2026-01-01T00:00:01Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(4) },
        }),
        JSON.stringify({
          type: "message",
          id: `unique-${id}`,
          parentId: "shared-entry",
          timestamp: "2026-01-01T00:00:02Z",
          message: { role: "assistant", provider: "p", model: "m", usage: makeUsage(1) },
        }),
      ].join("\n") + "\n",
    );
  }
  let fakeNow = 0;
  const nowMock = t.mock.method(performance, "now", () => {
    fakeNow += 20;
    return fakeNow;
  });
  t.after(() => nowMock.mock.restore());

  const openCounts = new Map<string, number>();
  let forcedReopens = 0;
  let markerFiredAtReopen: number | undefined;
  const realOpen = fs.openSync;
  const openMock = t.mock.method(fs, "openSync", (...args: Parameters<typeof realOpen>) => {
    const file = typeof args[0] === "string" ? args[0] : "";
    if (file.endsWith("child.jsonl")) {
      const count = (openCounts.get(file) ?? 0) + 1;
      openCounts.set(file, count);
      if (count === 2) {
        forcedReopens += 1;
        if (forcedReopens === 1) {
          setImmediate(() => {
            markerFiredAtReopen = forcedReopens;
          });
        }
      }
    }
    return realOpen(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    openMock.mock.restore();
    syncBuiltinESMExports();
  });

  const usage = await collectSubagentSessionUsage({ base, owner: "owner-dup" });
  assert.equal(usage.sources[0]?.rows[0]?.usage.cost.total, 7, "deduplicated shared + 3 unique");
  assert.equal(forcedReopens, 3, "all three duplicate journals were forcibly reopened");
  assert.equal(
    markerFiredAtReopen,
    1,
    "event loop yielded after first forced duplicate reopen before second/third reopen",
  );
});

nodeTest(
  "B2-20, B2-24, B2-25, B2-26 & B2-27: view/reports outputText guard, safeId, token wake-failure, sub-cent USD, surrogate-safe prefixes",
  async (t) => {
    const base = tempDir(t, "b2-view-");
    const owner = "owner-b2-view";
    const longName = `${"n".repeat(255)}😀tail`;
    const longError = `${"e".repeat(2047)}😀tail`;
    const { dir, launch } = makeCompletedRun(base, owner, "run-view", {
      output: "😀ab",
      name: longName,
      error: longError,
    });

    // B2-20: empty UTF-8 continuation page does not render an inverted range like 2-1.
    const inspectedEmpty = renderInspection(base, launch, undefined, { offset: 1, length: 1 });
    const inspectedEmptyText = inspectedEmpty.content[0]?.text ?? "";
    assert.doesNotMatch(inspectedEmptyText, /Output bytes 2-1/);
    assert.match(inspectedEmptyText, /0 bytes at offset 2 of 6/);

    // B2-24: invalid traversal command.id is skipped without crashing or reading outside admissions/.
    write(path.join(dir, "commands", "bad.json"), {
      id: "../outside",
      runId: launch.id,
      action: "steer",
      prompt: "bad",
      createdAt: 100,
    });
    write(path.join(dir, "outside.json"), { id: "../outside", action: "steer", at: 999 });
    write(path.join(dir, "commands", "good.json"), {
      id: "cmd-good",
      runId: launch.id,
      action: "steer",
      prompt: "good",
      createdAt: 150,
    });
    write(path.join(dir, "admissions", "cmd-good.json"), {
      id: "cmd-good",
      action: "steer",
      at: 151,
    });

    // B2-25: token-scoped wake-failure-${token}.json fallback without extra process.json open.
    const actorToken = "tok-wake-view";
    const processFile = path.join(dir, "actor.lock", "process.json");
    write(processFile, { ...ownIdentity(), token: actorToken });
    write(path.join(dir, `wake-failure-${actorToken}.json`), {
      at: 500,
      reason: "token wake failed",
    });

    // B2-26: sub-cent spend ($0.0040) vs zero spend ($0.00).
    assert.equal(
      telemetryText({ turns: 1, compactions: 0, costUsd: 0.004 }),
      "1 turn, 0 compactions, $0.0040",
    );
    assert.equal(
      telemetryText({ turns: 0, compactions: 0, costUsd: 0 }),
      "0 turns, 0 compactions, $0.00",
    );

    write(path.join(dir, "result.json"), {
      id: launch.id,
      owner,
      status: "failed",
      endedAt: 200,
      error: longError,
      telemetry: { turns: 1, compactions: 0, costUsd: 0.004 },
    });

    const inspected = renderInspection(base, launch);
    const inspDetails = record(inspected.details);
    assert.equal(records(inspDetails["guidance"]).length, 1);
    assert.equal(records(inspDetails["guidance"])[0]?.["id"], "cmd-good");
    assert.equal(record(inspDetails["lastWakeFailure"])["reason"], "token wake failed");
    assert.match(inspected.content[0]?.text ?? "", /token wake failed/);
    assert.match(inspected.content[0]?.text ?? "", /\$0\.0040/);

    const opens = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.mock.restore();
      syncBuiltinESMExports();
    });
    const listed = await renderInventory(base, [launch], undefined, {});
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === processFile).length,
      1,
      "renderInventory must open actor.lock/process.json only once",
    );
    const row = records(record(listed.details)["runs"])[0];
    assert.ok(row !== undefined);
    assert.equal(record(row["lastWakeFailure"])["reason"], "token wake failed");
    assert.match(listed.content[0]?.text ?? "", /\[wake failed: inspect\]/);
    assert.match(listed.content[0]?.text ?? "", /\$0\.0040/);

    // B2-27: surrogate-safe prefixes in view.ts and reports.ts.
    const listedName = text(row["name"]);
    const listedError = text(record(row["result"])["error"]);
    assert.equal(listedName.isWellFormed(), true);
    assert.equal(listedName.length, 255);
    assert.equal(listedError.isWellFormed(), true);
    assert.equal(listedError.length, 2047);
    assert.equal(safePrefix(`${"a".repeat(255)}😀`, 256), "a".repeat(255));

    const manager = SessionManager.inMemory(base);
    manager.appendCustomMessageEntry("agent-completion", "done", true, {
      owner: manager.getSessionId(),
      id: "rep-1",
      name: longName,
      completed: true,
      reportVersion: REPORT_VERSION,
      status: "interrupted",
    });
    const rep = branchReports(manager).get("rep-1");
    assert.ok(rep?.name !== undefined);
    assert.equal(rep.name.isWellFormed(), true);
    assert.equal(rep.name.length, 255);
  },
);

nodeTest(
  "CompletionCoordinator emits both boolean children-active and exact children-count transitions",
  async (t) => {
    const root = tempDir(t, "coord-active-count-");
    const base = path.join(root, "runs");
    fs.mkdirSync(base, { recursive: true });
    const sessionManager = SessionManager.inMemory(root);
    const native = await createNativeSessionFixture({ cwd: root, agentDir: root, sessionManager });
    const { pi, context } = native;
    const owner = sessionManager.getSessionId();
    const binding = { context, base, owner, agentDir: root, host: undefined };
    const activeFlags: unknown[] = [];
    const activeCounts: unknown[] = [];
    pi.events.on("pi-subagents:children-active", (active) => activeFlags.push(active));
    pi.events.on("pi-subagents:children-count", (event) => activeCounts.push(event));

    const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const actorExited = once(actor, "exit");
    await once(actor, "spawn");
    assert.ok(actor.pid !== undefined);
    const actorIdentity = ownIdentity(actor.pid);

    const writeActiveRun = (id: string) => {
      const dir = runDirectory(base, id);
      write(path.join(dir, "launch.json"), {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        createdAt: Date.now(),
      });
      write(path.join(dir, "actor.lock", "process.json"), {
        ...actorIdentity,
        token: `token-${id}`,
      });
      notifyInventory(base, id);
    };

    const waitUntil = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
        await sleep(10);
      }
    };

    const coordinator = new CompletionCoordinator(pi, new BackgroundReporter(() => context), () =>
      Promise.reject(new Error("unused")),
    );
    t.after(async () => {
      coordinator.close();
      actor.stdin.end();
      await actorExited;
      await native.dispose();
    });
    coordinator.start(binding);

    // 0 active initially: no transition from initial 0 / false.
    coordinator.scan();
    assert.deepEqual(activeFlags, []);
    assert.deepEqual(activeCounts, []);

    // 0 -> 1 emits both boolean true and count 1.
    writeActiveRun("run-active-1");
    coordinator.scan();
    await waitUntil(() => activeCounts.length === 1, "active count 1");
    assert.deepEqual(activeFlags, [true]);
    assert.deepEqual(activeCounts, [{ activeCount: 1 }]);

    // 1 -> 2 emits count 2 without re-emitting boolean true.
    writeActiveRun("run-active-2");
    coordinator.scan();
    await waitUntil(() => activeCounts.length === 2, "active count 2");
    assert.deepEqual(activeFlags, [true]);
    assert.deepEqual(activeCounts, [{ activeCount: 1 }, { activeCount: 2 }]);

    // 2 -> 0 emits both boolean false and count 0.
    fs.rmSync(runDirectory(base, "run-active-1"), { recursive: true, force: true });
    fs.rmSync(runDirectory(base, "run-active-2"), { recursive: true, force: true });
    notifyInventory(base);
    coordinator.scan();
    await waitUntil(() => activeCounts.length === 3, "active count 0");
    assert.deepEqual(activeFlags, [true, false]);
    assert.deepEqual(activeCounts, [{ activeCount: 1 }, { activeCount: 2 }, { activeCount: 0 }]);
  },
);

nodeTest(
  "CompletionCoordinator drops activeCount to 0 even when damaged completion output forces a partial scan",
  async (t) => {
    const root = tempDir(t, "coord-partial-count-");
    const base = path.join(root, "runs");
    fs.mkdirSync(base, { recursive: true });
    const sessionManager = SessionManager.inMemory(root);
    const native = await createNativeSessionFixture({ cwd: root, agentDir: root, sessionManager });
    const { pi, context } = native;
    const owner = sessionManager.getSessionId();
    const binding = { context, base, owner, agentDir: root, host: undefined };
    const activeFlags: unknown[] = [];
    const activeCounts: unknown[] = [];
    pi.events.on("pi-subagents:children-active", (active) => activeFlags.push(active));
    pi.events.on("pi-subagents:children-count", (event) => activeCounts.push(event));

    const actor = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    const actorExited = once(actor, "exit");
    await once(actor, "spawn");
    assert.ok(actor.pid !== undefined);
    const actorIdentity = ownIdentity(actor.pid);

    const reported: string[] = [];
    const reporter = new BackgroundReporter(() => context);
    const reportSpy = t.mock.method(reporter, "report", (_owner: unknown, message: string) => {
      reported.push(message);
    });
    const coordinator = new CompletionCoordinator(pi, reporter, () =>
      Promise.reject(new Error("unused")),
    );
    t.after(async () => {
      reportSpy.mock.restore();
      coordinator.close();
      actor.stdin.end();
      await actorExited;
      await native.dispose();
    });

    const id = "run-partial-1";
    const dir = runDirectory(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      createdAt: Date.now(),
    });
    write(path.join(dir, "actor.lock", "process.json"), {
      ...actorIdentity,
      token: "token-partial-1",
    });

    const waitUntil = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 5000;
      while (!predicate()) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${label}`);
        await sleep(10);
      }
    };

    coordinator.start(binding);
    coordinator.scan();
    await waitUntil(() => activeCounts.length === 1, "initial active count 1");
    assert.deepEqual(activeFlags, [true]);
    assert.deepEqual(activeCounts, [{ activeCount: 1 }]);

    // Finish the run with damaged output.txt (directory -> EISDIR) so reconciliation returns partial.
    write(path.join(dir, "result.json"), {
      id,
      owner,
      status: "completed",
      endedAt: Date.now(),
    });
    fs.mkdirSync(path.join(dir, "output.txt"), { recursive: true });
    notifyInventory(base, id);
    coordinator.scan();
    await waitUntil(() => activeCounts.length === 2, "active count drops to 0 on partial scan");
    assert.deepEqual(activeFlags, [true, false]);
    assert.deepEqual(activeCounts, [{ activeCount: 1 }, { activeCount: 0 }]);
    assert.ok(
      reported.some((msg) => msg.includes("Agent completion reconciliation:")),
      "expected partial reconciliation failure to be reported",
    );
  },
);
