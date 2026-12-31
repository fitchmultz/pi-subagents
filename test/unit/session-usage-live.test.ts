import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { ownIdentity } from "../../src/agent/process.ts";
import { collectSubagentSessionUsage } from "../../src/agent/session-usage.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  assistantUsageEntry as assistantEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal as writeJournal,
} from "../support/usage-journal-fixture.ts";

await test("counts active runs (including active continuations), interrupted runs, partial/unreadable journals, and ignores trailing partial lines", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-states";

  // 1. Active root with live actor (this process PID) and trailing unterminated JSON line.
  const activeRoot = "run-active-root";
  const activeRootDir = runDirectory(base, activeRoot);
  const activeJournal = path.join(activeRootDir, "child.jsonl");
  fs.mkdirSync(path.join(activeRootDir, "actor.lock"), { recursive: true });
  write(path.join(activeRootDir, "actor.lock", "process.json"), {
    ...ownIdentity(),
    token: "tok-1",
  });
  fs.writeFileSync(
    activeJournal,
    [
      JSON.stringify({ type: "session", version: 3, id: "child-active" }),
      JSON.stringify(assistantEntry("a1", makeUsage({ cost: { total: 0.4 } }))),
    ].join("\n") + '\n{"type":"message","id":"unterminated',
  );
  // Corrupt launch.json on fresh active root to prove it is NOT parsed when actor.lock / .jsonl exists!
  fs.writeFileSync(path.join(activeRootDir, "launch.json"), "{not-parsed");

  // 2. Settled root with an active continuation directory pointing back to the root.
  const contRoot = "run-cont-root";
  const contRootDir = runDirectory(base, contRoot);
  const contJournal = path.join(contRootDir, "child.jsonl");
  writeJournal(contJournal, [
    { type: "session", version: 3, id: "child-cont" },
    assistantEntry("c1", makeUsage({ cost: { total: 0.6 } })),
  ]);
  write(path.join(contRootDir, "result.json"), {
    id: contRoot,
    owner,
    status: "completed",
    endedAt: 100,
  });
  write(path.join(contRootDir, "successor.json"), { id: "run-cont-next" });
  fs.mkdirSync(path.join(contRootDir, "actor.lock"), { recursive: true });
  write(path.join(contRootDir, "actor.lock", "process.json"), {
    ...ownIdentity(),
    token: "tok-2",
  });
  const contNextDir = runDirectory(base, "run-cont-next");
  write(path.join(contNextDir, "launch.json"), {
    ...usageLaunch(contJournal),
    id: "run-cont-next",
    rootId: contRoot,
    predecessor: contRoot,
    owner,
  });

  // 3. Interrupted run (no result.json, no live actor) — turns still count, activeRuns stays 2.
  const interruptedDir = runDirectory(base, "run-interrupted");
  writeJournal(path.join(interruptedDir, "child.jsonl"), [
    { type: "session", version: 3, id: "child-interrupted" },
    assistantEntry("i1", makeUsage({ cost: { total: 0.25 } })),
  ]);

  // 4. Corrupt/unreadable child journal sets partial: true without failing healthy siblings.
  const brokenDir = runDirectory(base, "run-broken");
  fs.mkdirSync(brokenDir, { recursive: true });
  fs.writeFileSync(path.join(brokenDir, "broken.jsonl"), "not-valid-json\n");

  const result = await collectSubagentSessionUsage({ base, owner });
  const [source] = result.sources;
  assert.ok(source !== undefined);
  assert.equal(source.runs, 5);
  assert.equal(source.activeRuns, 2);
  assert.equal(source.partial, true);
  assert.equal(source.note, "5 runs, 2 active, 1 unreadable");
  const totalCost = source.rows.reduce((sum, row) => sum + row.usage.cost.total, 0);
  assert.ok(Math.abs(totalCost - 1.25) < 1e-9, `expected 1.25, got ${totalCost}`);
});

await test("settled journals count valid final lines without trailing newline, increment cleanly on later append, and flag truncated trailing JSON as partial", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-eof";

  // 1. Settled journal with valid final JSON record missing trailing newline.
  const validDir = runDirectory(base, "run-settled-no-nl");
  const validJournal = path.join(validDir, "child.jsonl");
  fs.mkdirSync(validDir, { recursive: true });
  fs.writeFileSync(
    validJournal,
    [
      JSON.stringify({ type: "session", version: 3, id: "child-no-nl" }),
      JSON.stringify(assistantEntry("n1", makeUsage({ cost: { total: 0.3 } }))),
    ].join("\n"),
  );

  const first = await collectSubagentSessionUsage({ base, owner });
  assert.equal(first.sources[0]?.partial, undefined);
  assert.ok(Math.abs((first.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.3) < 1e-9);

  // Later append writes the missing newline plus a new record: incremental scan stays clean.
  fs.appendFileSync(
    validJournal,
    `\n${JSON.stringify(assistantEntry("n2", makeUsage({ cost: { total: 0.2 } })))}\n`,
  );
  const second = await collectSubagentSessionUsage({ base, owner });
  assert.equal(second.sources[0]?.partial, undefined);
  assert.ok(Math.abs((second.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.5) < 1e-9);

  // 2. Settled journal with truncated/corrupt final JSON line missing trailing newline -> partial.
  const truncatedDir = runDirectory(base, "run-settled-truncated");
  fs.mkdirSync(truncatedDir, { recursive: true });
  fs.writeFileSync(
    path.join(truncatedDir, "child.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "child-trunc" })}\n{"type":"message","id":"cut`,
  );

  const third = await collectSubagentSessionUsage({ base, owner });
  const [thirdSource] = third.sources;
  assert.ok(thirdSource !== undefined);
  assert.equal(thirdSource.partial, true);
  assert.equal(thirdSource.note, "2 runs, 1 unreadable");
  // Healthy sibling's spend is still preserved.
  assert.ok(Math.abs((thirdSource.rows[0]?.usage.cost.total ?? 0) - 0.5) < 1e-9);
});

await test("preserves billed prefix before torn/corrupt lines (both unterminated and newline-terminated) and marks partial", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-damaged";

  // 1. Settled journal with $0.50 valid entry followed by an unterminated truncated line.
  const truncDir = runDirectory(base, "run-trunc-tail");
  const truncJournal = path.join(truncDir, "child.jsonl");
  fs.mkdirSync(truncDir, { recursive: true });
  fs.writeFileSync(
    truncJournal,
    `${JSON.stringify({ type: "session", version: 3, id: "child-trunc-tail" })}\n` +
      `${JSON.stringify(assistantEntry("t1", makeUsage({ cost: { total: 0.5 } })))}\n` +
      '{"type":"message","id":"torn',
  );

  // 2. Settled journal with $0.40 valid entry followed by a corrupt newline-terminated line.
  const corruptLineDir = runDirectory(base, "run-corrupt-line");
  fs.mkdirSync(corruptLineDir, { recursive: true });
  fs.writeFileSync(
    path.join(corruptLineDir, "child.jsonl"),
    `${JSON.stringify({ type: "session", version: 3, id: "child-corrupt-line" })}\n` +
      `${JSON.stringify(assistantEntry("c1", makeUsage({ cost: { total: 0.4 } })))}\n` +
      "{corrupt-json-line\n",
  );

  const first = await collectSubagentSessionUsage({ base, owner });
  const [source] = first.sources;
  assert.ok(source !== undefined);
  assert.equal(source.partial, true);
  assert.equal(source.note, "2 runs, 2 unreadable");
  // Both valid billed prefixes ($0.50 + $0.40 = $0.90) are preserved!
  assert.ok(Math.abs((source.rows[0]?.usage.cost.total ?? 0) - 0.9) < 1e-9);

  // Cached repeat scan still reports partial: true and $0.90!
  const repeat = await collectSubagentSessionUsage({ base, owner });
  const [repeatSource] = repeat.sources;
  assert.ok(repeatSource !== undefined);
  assert.equal(repeatSource.partial, true);
  assert.ok(Math.abs((repeatSource.rows[0]?.usage.cost.total ?? 0) - 0.9) < 1e-9);
});

await test("resolveLiveRoots honors exit receipts and rescans EOF lines when a run transitions from live to dead", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-live-to-dead";
  const rootDir = runDirectory(base, "run-eof-transition");
  const journalFile = path.join(rootDir, "child.jsonl");
  const identity = ownIdentity();
  fs.mkdirSync(path.join(rootDir, "actor.lock"), { recursive: true });
  write(path.join(rootDir, "actor.lock", "process.json"), { ...identity, token: "tok-eof" });
  fs.writeFileSync(
    journalFile,
    [
      JSON.stringify({ type: "session", version: 3, id: "child-eof-transition" }),
      JSON.stringify(assistantEntry("e1", makeUsage({ cost: { total: 0.4 } }))),
      JSON.stringify(assistantEntry("e2", makeUsage({ cost: { total: 0.6 } }))),
    ].join("\n"),
  );

  // While live (no exit receipt), the unterminated EOF line e2 is deferred and run is active/partial.
  const live = await collectSubagentSessionUsage({ base, owner });
  const [liveSource] = live.sources;
  assert.ok(liveSource !== undefined);
  assert.equal(liveSource.activeRuns, 1);
  assert.equal(liveSource.partial, true);
  assert.equal(liveSource.note, "1 run, 1 active");
  assert.ok(Math.abs((liveSource.rows[0]?.usage.cost.total ?? 0) - 0.4) < 1e-9);

  // Publishing exit-<token>.json transitions the run to dead without changing child.jsonl's stat.
  write(path.join(rootDir, "exit-tok-eof.json"), {
    pid: identity.pid,
    code: 0,
    signal: null,
    at: Date.now(),
  });
  const settled = await collectSubagentSessionUsage({ base, owner });
  const [settledSource] = settled.sources;
  assert.ok(settledSource !== undefined);
  assert.equal(settledSource.activeRuns, 0);
  assert.equal(settledSource.partial, undefined);
  assert.ok(Math.abs((settledSource.rows[0]?.usage.cost.total ?? 0) - 1.0) < 1e-9);
});

await test("adoption retries when legacy link appears without successor and unfinished continuations do not double-count activeRuns", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-imp009";
  const externalDir = usageTempDir(t);
  const externalJournal = path.join(externalDir, "adopted.jsonl");
  writeJournal(externalJournal, [
    { type: "session", version: 3, id: "sess-late-adopt" },
    assistantEntry("la1", makeUsage({ cost: { total: 0.75 } })),
  ]);

  const adoptDir = runDirectory(base, "run-late-adopt");
  write(path.join(adoptDir, "launch.json"), {
    ...usageLaunch(externalJournal),
    id: "run-late-adopt",
    rootId: "run-late-adopt",
    owner,
    predecessor: "late-pred",
    sessionId: "sess-late-adopt",
  });

  // Both root and continuation unfinished under one live actor must count as 1 active conversation.
  const convRoot = "run-conv-root";
  const convRootDir = runDirectory(base, convRoot);
  const convJournal = path.join(convRootDir, "child.jsonl");
  fs.mkdirSync(path.join(convRootDir, "actor.lock"), { recursive: true });
  write(path.join(convRootDir, "actor.lock", "process.json"), {
    ...ownIdentity(),
    token: "tok-dedup",
  });
  writeJournal(convJournal, [
    { type: "session", version: 3, id: "sess-dedup" },
    assistantEntry("d1", makeUsage({ cost: { total: 0.25 } })),
  ]);
  const convContDir = runDirectory(base, "run-conv-cont");
  write(path.join(convContDir, "launch.json"), {
    ...usageLaunch(convJournal),
    id: "run-conv-cont",
    rootId: convRoot,
    predecessor: convRoot,
    owner,
    sessionId: "sess-dedup",
  });

  const before = await collectSubagentSessionUsage({ base, owner });
  const [beforeSource] = before.sources;
  assert.ok(beforeSource !== undefined);
  assert.equal(beforeSource.activeRuns, 1, "root and continuation share one live conversation");
  assert.ok(Math.abs((beforeSource.rows[0]?.usage.cost.total ?? 0) - 0.25) < 1e-9);

  // Publish ONLY legacy-<pred>.json (no successor.json): adoption must retry and pick up $0.75.
  write(path.join(base, "legacy-late-pred.json"), { id: "run-late-adopt" });
  const after = await collectSubagentSessionUsage({ base, owner });
  const [afterSource] = after.sources;
  assert.ok(afterSource !== undefined);
  assert.equal(afterSource.activeRuns, 1);
  assert.ok(Math.abs((afterSource.rows[0]?.usage.cost.total ?? 0) - 1.0) < 1e-9);
});

await test("malformed exit receipt on one root does not reject usage rollup for healthy sibling journals", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-malformed-exit";

  const corruptDir = runDirectory(base, "run-malformed-exit");
  fs.mkdirSync(path.join(corruptDir, "actor.lock"), { recursive: true });
  write(path.join(corruptDir, "actor.lock", "process.json"), {
    ...ownIdentity(),
    token: "tok-bad-exit",
  });
  fs.writeFileSync(path.join(corruptDir, "exit-tok-bad-exit.json"), "{corrupt-exit");
  writeJournal(path.join(corruptDir, "child.jsonl"), [
    { type: "session", version: 3, id: "sess-bad-exit" },
    assistantEntry("b1", makeUsage({ cost: { total: 0.3 } })),
  ]);

  const healthyDir = runDirectory(base, "run-healthy-sibling");
  writeJournal(path.join(healthyDir, "child.jsonl"), [
    { type: "session", version: 3, id: "sess-healthy" },
    assistantEntry("h1", makeUsage({ cost: { total: 0.5 } })),
  ]);
  write(path.join(healthyDir, "result.json"), {
    id: "run-healthy-sibling",
    owner,
    status: "completed",
    endedAt: Date.now(),
  });

  const result = await collectSubagentSessionUsage({ base, owner });
  const [source] = result.sources;
  assert.ok(source !== undefined);
  assert.equal(source.runs, 2);
  assert.ok(Math.abs((source.rows[0]?.usage.cost.total ?? 0) - 0.8) < 1e-9);
});
