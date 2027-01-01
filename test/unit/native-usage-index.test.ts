import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { captureResult, saveResult } from "../../src/agent/runner-result.ts";
import {
  readCanonicalResult,
  readResult,
  runTelemetry,
  UsageIndex,
} from "../../src/agent/usage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { observeReads } from "../support/runtime-fs.ts";
import { usageTempDir } from "../support/usage-journal-fixture.ts";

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

await test("a resident usage index parses only appended native records and keeps terminal, baseline and validation semantics", (t) => {
  const dir = usageTempDir(t);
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
});

await test("a resident usage index rebuilds from byte 0 after same-size edits, shrink, inode replacement and native migration", (t) => {
  const dir = usageTempDir(t);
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
});

await test("invalid native billing blocks telemetry and settlement without rescanning the journal on every live append", async (t) => {
  const dir = usageTempDir(t);
  const manager = SessionManager.create(dir, dir);
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  const launch = { ...usageLaunch(file), sessionId: manager.getSessionId() };
  const native = await createNativeSessionFixture({
    cwd: dir,
    agentDir: dir,
    sessionManager: manager,
  });
  deferCleanup(t, native.dispose);
  const index = new UsageIndex();
  const watcher = index.watch(dir, launch, new Set());
  deferCleanup(t, watcher.close);

  const append = (total: number) =>
    manager.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "x".repeat(1024) }],
      api: "faux",
      provider: "p",
      model: "m",
      usage: { ...usage, cost: { ...usage.cost, total } },
      stopReason: "stop",
      timestamp: 2,
    });
  for (let i = 0; i < 100; i++) {
    append(1);
  }
  watcher.refresh();
  const prior = { turns: 100, compactions: 0, costUsd: 100 };
  assert.deepEqual(runTelemetry(dir, launch, undefined), prior);

  const reads: number[] = [];
  observeReads(t, ({ position }) => reads.push(Number(position)));
  let boundary = fs.statSync(file).size;
  const badId = append(-1);
  watcher.refresh();
  assert.deepEqual(reads, [boundary]);
  assert.deepEqual(runTelemetry(dir, launch, undefined), prior);
  let terminal = badId;
  for (let i = 0; i < 3; i++) {
    reads.length = 0;
    boundary = fs.statSync(file).size;
    terminal = append(2);
    watcher.refresh();
    assert.deepEqual(reads, [boundary], "bad billing must not invalidate the structural prefix");
    assert.deepEqual(runTelemetry(dir, launch, undefined), prior);
  }
  const captured = captureResult(launch, {
    session: native.session,
    baseline: new Set(),
    accounting: index,
    stopping: false,
  });
  saveResult(dir, captured);
  const receipt = readCanonicalResult(dir, launch);
  assert.equal(receipt?.status, "completed");
  assert.equal(receipt.contributions, undefined);
  assert.equal(receipt.accountingPending?.terminalCandidate, terminal);
  assert.match(receipt.accountingError ?? "", /usage\/cost\/total/);
  assert.deepEqual(readResult(dir, launch), receipt, "inspection cannot bill invalid usage");

  const repaired = fs.readFileSync(file, "utf8").replace('"total":-1', '"total":4');
  assert.match(repaired, /"total":4/);
  fs.writeFileSync(file + ".new", repaired);
  fs.renameSync(file + ".new", file);
  watcher.refresh();
  assert.deepEqual(runTelemetry(dir, launch, undefined), {
    turns: 104,
    compactions: 0,
    costUsd: 110,
  });
  const recovered = readResult(dir, launch);
  assert.equal(recovered?.terminalEntryId, terminal);
  assert.equal(recovered.accountingPending, undefined);
  assert.equal(recovered.contributions?.length, 104);
  assert.deepEqual(readCanonicalResult(dir, launch), recovered);
});
