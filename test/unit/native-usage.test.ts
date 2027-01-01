import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runDirectory } from "../../src/agent/storage.ts";
import { readResult, runTelemetry, settledReply, UsageIndex } from "../../src/agent/usage.ts";
import { getDeferredBranch } from "../../src/shared/session-entries.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { makeUsage, usageTempDir } from "../support/usage-journal-fixture.ts";

const usage = {
  input: 10,
  output: 20,
  cacheRead: 30,
  cacheWrite: 40,
  cacheWrite1h: 15,
  reasoning: 5,
  totalTokens: 100,
  cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
};

await test("native accounting excludes inherited entries and checkpoints and includes tool/summary/usage entries", (t) => {
  const dir = usageTempDir(t);
  const file = path.join(dir, "session.jsonl");
  const assistant = (id: string, checkpoint = false) => ({
    type: "message",
    id,
    checkpoint,
    message: {
      role: "assistant",
      provider: "provider",
      model: "requested",
      responseModel: "actual",
      usage,
    },
  });
  fs.writeFileSync(
    file,
    [
      { type: "session", id: "child" },
      assistant("inherited"),
      assistant("first"),
      assistant("checkpoint-copy", true),
      { type: "message", id: "nested", message: { role: "toolResult", usage } },
      { type: "compaction", id: "summary", usage },
      { type: "branch_summary", id: "branch", usage },
      { type: "usage", id: "native-usage", provider: "other", model: "small", usage },
      { type: "usage", id: "background", provider: "", model: "", usage },
      assistant("review"),
    ]
      .map((entry) => JSON.stringify(entry))
      .join("\n") + "\n",
  );
  const { contributions, telemetry } = new UsageIndex().read(
    usageLaunch(file),
    new Set(["inherited"]),
    "review",
  );
  assert.deepEqual(telemetry, { turns: 3, compactions: 1, costUsd: 70 });
  assert.deepEqual(
    contributions.map((part) => part.usage),
    Array.from({ length: 7 }, () => usage),
    "each native entry keeps its exact usage, including optional subset counters",
  );
  assert.deepEqual(
    contributions.map((part) => part.id),
    [
      "child:first",
      "child:nested",
      "child:summary",
      "child:branch",
      "child:native-usage",
      "child:background",
      "child:review",
    ],
  );
  const [nativeContribution, toolContribution] = contributions;
  assert.ok(
    nativeContribution !== undefined && toolContribution !== undefined,
    "expected native and tool contributions",
  );
  assert.equal(nativeContribution.model, "actual");
  assert.deepEqual(
    [toolContribution.provider, toolContribution.model],
    ["p", "selected"],
    "tool usage has the frozen launch attribution",
  );
  assert.deepEqual(contributions[4], {
    id: "child:native-usage",
    provider: "other",
    model: "small",
    usage,
  });
  assert.deepEqual(contributions[5], {
    id: "child:background",
    provider: "p",
    model: "selected",
    usage,
  });
  assert.deepEqual(
    new UsageIndex().read(
      usageLaunch(file),
      new Set([
        "inherited",
        "first",
        "nested",
        "summary",
        "branch",
        "native-usage",
        "background",
        "review",
      ]),
    ).contributions,
    [],
  );
});

await test("settlement includes post-reply compactions and usage on the active branch only", async (t) => {
  const dir = usageTempDir(t);
  const manager = SessionManager.create(dir, dir);
  const inherited = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage,
    stopReason: "stop",
    timestamp: 1,
  });
  const file = manager.getSessionFile();
  assert.ok(file !== undefined, "expected a persisted child journal");
  const launch = { ...usageLaunch(file), sessionId: manager.getSessionId() };
  const index = new UsageIndex();
  const baseline = new Set([inherited]);
  const live = index.watch(dir, launch, baseline);
  t.after(live.close);
  const compaction = manager.appendCompaction(
    "native summary",
    inherited,
    100,
    undefined,
    false,
    usage,
  );
  await waitFor(
    () => runTelemetry(dir, launch, undefined)?.compactions === 1,
    "the live compaction snapshot",
  );
  assert.deepEqual(runTelemetry(dir, launch, undefined), {
    turns: 0,
    compactions: 1,
    costUsd: 10,
  });
  const liveReply = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage,
    stopReason: "stop",
    timestamp: 1.5,
  });
  await waitFor(
    () => runTelemetry(dir, launch, undefined)?.turns === 1,
    "the incremental live assistant turn snapshot",
  );
  // A native boundary can refresh the same prefix already observed by the watcher.
  live.refresh();
  assert.deepEqual(runTelemetry(dir, launch, undefined), {
    turns: 1,
    compactions: 1,
    costUsd: 20,
  });
  live.close();
  const terminal = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage,
    stopReason: "stop",
    timestamp: 2,
  });
  manager.appendUsage("cache_warm", "p", "abandoned", usage);
  manager.appendCompaction("abandoned summary", terminal, 100, undefined, false, usage);
  manager.branch(terminal);
  manager.appendCustomEntry("checkpoint", {});
  const postReply = manager.appendCompaction(
    "post-reply summary",
    terminal,
    100,
    undefined,
    false,
    usage,
  );
  manager.appendCompaction("unbilled post-reply summary", terminal, 100);
  const warm = manager.appendUsage("cache_warm", "p", "warm-model", usage);
  manager.appendCustomEntry("settled", {});
  const reply = settledReply(getDeferredBranch(manager), baseline);
  assert.ok(reply !== undefined, "expected the actual final assistant reply");
  assert.equal(reply.id, terminal);
  const { trailingUsage } = reply;
  manager.appendUsage("cache_warming", "p", "after-settle", usage);

  const expected = [
    { id: `${launch.sessionId}:${compaction}`, provider: "p", model: "selected", usage },
    { id: `${launch.sessionId}:${liveReply}`, provider: "p", model: "m", usage },
    { id: `${launch.sessionId}:${terminal}`, provider: "p", model: "m", usage },
    { id: `${launch.sessionId}:${postReply}`, provider: "p", model: "selected", usage },
    { id: `${launch.sessionId}:${warm.id}`, provider: "p", model: "warm-model", usage },
  ];
  const telemetry = { turns: 2, compactions: 3, costUsd: 50 };
  assert.deepEqual(index.read(launch, baseline, terminal, trailingUsage), {
    contributions: expected,
    telemetry,
  });

  const resultDir = path.join(dir, launch.id);
  fs.writeFileSync(
    path.join(resultDir, "result.json"),
    JSON.stringify({
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: 2,
      accountingPending: { terminalCandidate: terminal, baseline: [inherited], trailingUsage },
    }),
  );
  const repaired = readResult(dir, launch);
  assert.ok(repaired !== undefined, "expected the repaired result");
  assert.equal(repaired.terminalEntryId, terminal, "the receipt still points to the final reply");
  assert.equal(repaired.accountingPending, undefined);
  assert.deepEqual(repaired.contributions, expected);
  assert.deepEqual(repaired.telemetry, telemetry);

  const nextBaseline = new Set(manager.getEntries().map((entry) => entry.id));
  const next = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage,
    stopReason: "stop",
    timestamp: 3,
  });
  const continuation = settledReply(getDeferredBranch(manager), nextBaseline);
  assert.ok(continuation !== undefined, "expected the continuation reply");
  assert.equal(continuation.id, next);
  assert.deepEqual(index.read(launch, nextBaseline, continuation.id, continuation.trailingUsage), {
    contributions: [{ id: `${launch.sessionId}:${next}`, provider: "p", model: "m", usage }],
    telemetry: { turns: 1, compactions: 0, costUsd: 10 },
  });
});

await test("missing, foreign and malformed journals cannot authorize native accounting", (t) => {
  const dir = usageTempDir(t);
  const file = path.join(dir, "session.jsonl");
  assert.throws(() => new UsageIndex().read(usageLaunch(file), new Set()), /ENOENT/);
  fs.writeFileSync(file, JSON.stringify({ type: "session", id: "foreign" }) + "\n");
  assert.throws(
    () => new UsageIndex().read(usageLaunch(file), new Set()),
    /Foreign native usage journal/,
  );
  fs.writeFileSync(file, "not JSON\n");
  assert.throws(() => new UsageIndex().read(usageLaunch(file), new Set()), SyntaxError);
});

await test("new assistant/native usage requires complete billing evidence; tool/summary usage is optional and inherited work is excluded", (t) => {
  const dir = usageTempDir(t);
  const file = path.join(dir, "session.jsonl");
  const write = (entries: readonly object[]) =>
    fs.writeFileSync(
      file,
      [{ type: "session", id: "child" }, ...entries]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );
  for (const entry of [
    { type: "message", id: "required", message: { role: "assistant" } },
    { type: "usage", id: "required" },
  ]) {
    write([entry]);
    assert.throws(
      () => new UsageIndex().read(usageLaunch(file), new Set()),
      /Required native usage is unavailable/,
    );
    assert.deepEqual(
      new UsageIndex().read(usageLaunch(file), new Set(["required"])).contributions,
      [],
    );
  }
  write([
    { type: "message", id: "tool", message: { role: "toolResult" } },
    { type: "compaction", id: "summary" },
  ]);
  assert.deepEqual(new UsageIndex().read(usageLaunch(file), new Set()).contributions, []);
});

await test("runTelemetry ignores damaged or schema-invalid telemetry snapshots", (t) => {
  const dir = usageTempDir(t);
  const launch = usageLaunch(path.join(dir, "session.jsonl"));
  const runDir = runDirectory(dir, launch.id);
  fs.mkdirSync(runDir, { recursive: true });
  const file = path.join(runDir, "telemetry.json");
  fs.writeFileSync(file, JSON.stringify({ turns: 2, compactions: 1, costUsd: 0.5 }));
  assert.deepEqual(runTelemetry(dir, launch, undefined), {
    turns: 2,
    compactions: 1,
    costUsd: 0.5,
  });
  fs.writeFileSync(file, "{invalid-json");
  assert.equal(runTelemetry(dir, launch, undefined), undefined);
  fs.writeFileSync(file, JSON.stringify({ turns: -1, compactions: "bad" }));
  assert.equal(runTelemetry(dir, launch, undefined), undefined);
});

await test("attribution falls back from blank responseModel to message.model before launch.model while keeping toolResult pinned", (t) => {
  const dir = usageTempDir(t);
  const file = path.join(dir, "session.jsonl");
  const launch = { ...usageLaunch(file), provider: "launch-p", model: "launch-m" };
  const lines = [
    { type: "session", version: 3, id: "child", cwd: dir },
    {
      type: "message",
      id: "blank-response",
      message: {
        role: "assistant",
        provider: "msg-p",
        model: " selected-m ",
        responseModel: "   ",
        usage,
      },
    },
    {
      type: "message",
      id: "empty-both",
      message: {
        role: "assistant",
        provider: "  ",
        model: "",
        responseModel: "",
        usage,
      },
    },
    {
      type: "message",
      id: "actual-response",
      message: {
        role: "assistant",
        provider: "msg-p",
        model: "selected-m",
        responseModel: " actual-m ",
        usage,
      },
    },
    {
      type: "message",
      id: "tool-entry",
      message: {
        role: "toolResult",
        provider: "ignored-p",
        model: "ignored-m",
        usage,
      },
    },
  ];
  fs.writeFileSync(file, `${lines.map((item) => JSON.stringify(item)).join("\n")}\n`);
  const { contributions } = new UsageIndex().read(launch, new Set());
  assert.deepEqual(
    contributions.map(({ id, provider, model }) => ({ id, provider, model })),
    [
      { id: "child:blank-response", provider: "msg-p", model: " selected-m " },
      { id: "child:empty-both", provider: "launch-p", model: "launch-m" },
      { id: "child:actual-response", provider: "msg-p", model: " actual-m " },
      { id: "child:tool-entry", provider: "launch-p", model: "launch-m" },
    ],
  );
});

await test("settledReply includes post-terminal branch_summary entries and bills their usage", (t) => {
  const dir = usageTempDir(t);
  const manager = SessionManager.create(dir, dir);
  const terminal = manager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage,
    stopReason: "stop",
    timestamp: 1,
  });
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  const launch = { ...usageLaunch(file), sessionId: manager.getSessionId() };

  const branch = getDeferredBranch(manager);
  const summaryWithUsage = {
    type: "branch_summary" as const,
    id: "bs-billed",
    parentId: terminal,
    timestamp: "2026-01-01T00:00:02.000Z",
    fromId: terminal,
    summary: "branch summary",
    provider: "p",
    model: "summary-m",
    usage,
  };
  const summaryWithoutUsage = {
    type: "branch_summary" as const,
    id: "bs-free",
    parentId: "bs-billed",
    timestamp: "2026-01-01T00:00:03.000Z",
    fromId: "bs-billed",
    summary: "unbilled branch summary",
  };
  const reply = settledReply([...branch, summaryWithUsage, summaryWithoutUsage], new Set());
  assert.ok(reply !== undefined);
  assert.equal(reply.id, terminal);
  assert.deepEqual(reply.trailingUsage, ["bs-billed", "bs-free"]);

  fs.appendFileSync(
    file,
    `${JSON.stringify(summaryWithUsage)}\n${JSON.stringify(summaryWithoutUsage)}\n`,
  );
  const billed = new UsageIndex().read(launch, new Set(), reply.id, reply.trailingUsage);
  assert.deepEqual(
    billed.contributions.map(({ id, model }) => ({ id, model })),
    [
      { id: `${launch.sessionId}:${terminal}`, model: "m" },
      { id: `${launch.sessionId}:bs-billed`, model: "summary-m" },
    ],
  );
  assert.equal(billed.telemetry.costUsd, 20);
});

await test("settled and live accounting deduplicate assistant and compaction records", async (t) => {
  const dir = usageTempDir(t);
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
    message: {
      role: "assistant",
      provider: "p",
      model: "m",
      usage: makeUsage({ cost: { total: 3 } }),
    },
  });
  const c1 = JSON.stringify({
    type: "compaction",
    id: "c1",
    parentId: "a1",
    timestamp: "2026-01-01T00:00:02Z",
    usage: makeUsage({ cost: { total: 1 } }),
  });
  const a2 = JSON.stringify({
    type: "message",
    id: "a2",
    parentId: "c1",
    timestamp: "2026-01-01T00:00:03Z",
    message: {
      role: "assistant",
      provider: "p",
      model: "m",
      usage: makeUsage({ cost: { total: 2 } }),
    },
  });
  const launch = { ...usageLaunch(file), id: "run-dup", rootId: "run-dup", sessionId: "sess-dup" };
  const watcher = new UsageIndex().watch(dir, launch, new Set());
  deferCleanup(t, watcher.close);
  fs.writeFileSync(file, `${[header, a1, a1, c1, c1, a2].join("\n")}\n`);
  const live = () => runTelemetry(dir, launch, undefined);
  await waitFor(() => live()?.turns === 2, "live usage after journal creation");
  assert.deepEqual(live(), { turns: 2, compactions: 1, costUsd: 6 });

  const index = new UsageIndex();
  const snapshot = index.read(launch, new Set(), "a2");
  assert.deepEqual(snapshot.telemetry, { turns: 2, compactions: 1, costUsd: 6 });
  assert.equal(snapshot.contributions.length, 3);

  // Append another duplicate of a1 and a new turn a3 ($4).
  const a3 = JSON.stringify({
    type: "message",
    id: "a3",
    parentId: "a2",
    timestamp: "2026-01-01T00:00:04Z",
    message: {
      role: "assistant",
      provider: "p",
      model: "m",
      usage: makeUsage({ cost: { total: 4 } }),
    },
  });
  fs.appendFileSync(file, `${a1}\n${a3}\n`);
  await waitFor(() => live()?.turns === 3, "live usage after an in-place journal append");
  assert.deepEqual(live(), { turns: 3, compactions: 1, costUsd: 10 });
});
