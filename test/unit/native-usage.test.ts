import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { runDirectory } from "../../src/agent/storage.ts";
import { readResult, runTelemetry, settledReply, UsageIndex } from "../../src/agent/usage.ts";
import { getDeferredBranch } from "../../src/shared/session-entries.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { waitFor } from "../support/native-readiness.ts";
import { observeReads } from "../support/runtime-fs.ts";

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

nodeTest(
  "native accounting excludes inherited entries and checkpoints and includes tool/summary/usage entries",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
  },
);

nodeTest(
  "settlement includes post-reply compactions and usage on the active branch only",
  async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-settled-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
    assert.deepEqual(
      index.read(launch, nextBaseline, continuation.id, continuation.trailingUsage),
      {
        contributions: [{ id: `${launch.sessionId}:${next}`, provider: "p", model: "m", usage }],
        telemetry: { turns: 1, compactions: 0, costUsd: 10 },
      },
    );
  },
);

nodeTest("missing, foreign and malformed journals cannot authorize native accounting", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

nodeTest(
  "new assistant/native usage requires complete billing evidence; tool/summary usage is optional and inherited work is excluded",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-required-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
  },
);

const header = (version?: number) =>
  JSON.stringify({ type: "session", version, id: "child" }) + "\n";
const turn = (id: string, input: number) =>
  JSON.stringify({
    type: "message",
    id,
    message: { role: "assistant", provider: "p", model: "m", usage: { ...usage, input } },
  }) + "\n";
/**
 * One resident index over `file`, reporting each read's contributed inputs and the journal byte
 * ranges it consumed. Contiguous reads coalesce, so the syscall partition is not observed.
 */
function residentIndex(t: TestContext, file: string) {
  const index = new UsageIndex();
  const ranges: [start: number, end: number][] = [];
  let interference: (() => void) | undefined;
  observeReads(t, ({ position, count }) => {
    const start = Number(position);
    const last = ranges.at(-1);
    if (last?.[1] === start) {
      last[1] += count;
    } else {
      ranges.push([start, start + count]);
    }
    const interfere = interference;
    interference = undefined;
    interfere?.();
  });
  return (baseline: readonly string[], terminal?: string, whileReading?: () => void) => {
    ranges.length = 0;
    interference = whileReading;
    const inputs = index
      .read(usageLaunch(file), new Set(baseline), terminal)
      .contributions.map((part) => [part.id, part.usage.input]);
    return { inputs, ranges: ranges.map(([start, end]) => [start, end]) };
  };
}

nodeTest(
  "a resident usage index parses only appended native records and keeps terminal, baseline and validation semantics",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-index-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session.jsonl");
    const read = residentIndex(t, file);
    const size = () => fs.statSync(file).size;
    fs.writeFileSync(file, header(3) + turn("a", 1));
    assert.deepEqual(read([], "a"), {
      inputs: [["child:a", 1]],
      ranges: [[0, size()]],
    });
    let boundary = size();
    fs.appendFileSync(file, turn("b", 2));
    assert.deepEqual(
      read(["a"], "b"),
      { inputs: [["child:b", 2]], ranges: [[boundary, size()]] },
      "a continuation parses only the records appended after the retained LF boundary",
    );
    assert.deepEqual(
      read([], "b"),
      {
        inputs: [
          ["child:a", 1],
          ["child:b", 2],
        ],
        ranges: [],
      },
      "baselines and terminals apply to retained records without rereading them",
    );
    fs.appendFileSync(file, "not JSON\n");
    assert.deepEqual(
      read(["a"], "b"),
      { inputs: [["child:b", 2]], ranges: [] },
      "a predecessor's terminal still ends its accounting before later bytes",
    );
    fs.appendFileSync(file, turn("c", 3));
    assert.throws(
      () => read(["a", "b"], "c"),
      SyntaxError,
      "a successor validates every record it newly requests",
    );
    fs.writeFileSync(file, header(3) + turn("a", 1) + turn("b", 2));
    assert.deepEqual(read(["a"], "b").inputs, [["child:b", 2]]);
    fs.appendFileSync(file, turn("c", 3));
    assert.throws(
      () => read(["a", "b"], "c", () => fs.appendFileSync(file, turn("late", 4))),
      /Native usage journal changed while reading/,
    );
    assert.deepEqual(
      read(["a", "b"], "late"),
      {
        inputs: [
          ["child:c", 3],
          ["child:late", 4],
        ],
        ranges: [[0, size()]],
      },
      "a failed read leaves no retained records",
    );
    boundary = size();
    fs.appendFileSync(file, turn("d", 5).slice(0, -1));
    assert.deepEqual(
      read(["a", "b", "c", "late"]),
      { inputs: [], ranges: [[boundary, size()]] },
      "an unterminated record stays outside the retained LF boundary",
    );
    fs.appendFileSync(file, "\n");
    assert.deepEqual(read(["a", "b", "c", "late"], "d"), {
      inputs: [["child:d", 5]],
      ranges: [[boundary, size()]],
    });
  },
);

nodeTest(
  "a resident usage index rebuilds from byte 0 after same-size edits, shrink, inode replacement and native migration",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-rebuild-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session.jsonl");
    const read = residentIndex(t, file);
    const full = () => [[0, fs.statSync(file).size]];
    fs.writeFileSync(file, header(3) + turn("a", 1) + turn("b", 2));
    assert.deepEqual(read([], "b").ranges, full());
    assert.equal(turn("a", 5).length, turn("a", 1).length);
    const before = fs.statSync(file);
    fs.writeFileSync(file, header(3) + turn("a", 5) + turn("b", 2));
    // Coarse filesystem clocks can repeat a timestamp; make the changed stamp explicit.
    fs.utimesSync(file, before.atime, new Date(before.mtimeMs + 1000));
    assert.deepEqual(read([], "b"), {
      inputs: [
        ["child:a", 5],
        ["child:b", 2],
      ],
      ranges: full(),
    });
    fs.truncateSync(file, Buffer.byteLength(header(3) + turn("a", 5)));
    assert.deepEqual(read([], "a"), { inputs: [["child:a", 5]], ranges: full() });
    fs.writeFileSync(file + ".next", header(3) + turn("a", 5) + turn("c", 3));
    fs.renameSync(file + ".next", file);
    assert.deepEqual(read(["a"], "c"), { inputs: [["child:c", 3]], ranges: full() });
    fs.writeFileSync(file + ".next", header(1) + turn("legacy", 1));
    fs.renameSync(file + ".next", file);
    assert.deepEqual(read([], "legacy").inputs, [["child:legacy", 1]], "warm the legacy prefix");
    const migrated = SessionManager.open(file);
    const [paid] = migrated.getEntries();
    assert.ok(paid !== undefined, "expected the migrated paid entry");
    assert.notEqual(paid.id, "legacy", "native migration publishes new entry IDs");
    const next = migrated.appendMessage({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "p",
      model: "m",
      usage: { ...usage, input: 2 },
      stopReason: "stop",
      timestamp: 2,
    });
    assert.deepEqual(
      read([], next).inputs,
      [
        [`child:${paid.id}`, 1],
        [`child:${next}`, 2],
      ],
      "the resident index bills the native-published IDs, not its obsolete cached ID",
    );
  },
);

nodeTest("runTelemetry ignores damaged or schema-invalid telemetry snapshots", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-corrupt-telemetry-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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

nodeTest(
  "attribution falls back from blank responseModel to message.model before launch.model while keeping toolResult pinned",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-attribution-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
  },
);

nodeTest(
  "settledReply includes post-terminal branch_summary entries and bills their usage",
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "native-usage-branch-summary-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
  },
);
