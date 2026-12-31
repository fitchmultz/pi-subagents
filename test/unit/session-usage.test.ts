import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import type { JsonObject, Usage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  collectSubagentSessionUsage,
  CONVERSATION_USAGE_FILE,
} from "../../src/agent/session-usage.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  assistantUsageEntry as assistantEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal as writeJournal,
} from "../support/usage-journal-fixture.ts";

function usageJson(usage: Usage): JsonObject {
  return {
    input: usage.input,
    output: usage.output,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    totalTokens: usage.totalTokens,
    cost: {
      input: usage.cost.input,
      output: usage.cost.output,
      cacheRead: usage.cost.cacheRead,
      cacheWrite: usage.cost.cacheWrite,
      total: usage.cost.total,
    },
  };
}

await test("fresh child counts all billing entry types, skips checkpoints/dups, normalizes totalFromProvider, and stays strictly read-only", async (t) => {
  const base = usageTempDir(t);
  const rootId = "run-fresh-1";
  const rootDir = runDirectory(base, rootId);
  const journalFile = path.join(rootDir, "2026-12-28_child-1.jsonl");
  const u1 = makeUsage({
    input: 100,
    output: 40,
    cacheRead: 10,
    cacheWrite: 5,
    reasoning: 12,
    cacheWrite1h: 4,
    cost: {
      input: 0.1,
      output: 0.2,
      cacheRead: 0.01,
      cacheWrite: 0.02,
      total: 0.33,
      totalFromProvider: true,
    },
  });
  const u2 = makeUsage({
    input: 50,
    output: 20,
    cacheRead: 0,
    cacheWrite: 0,
    cost: {
      input: 0.05,
      output: 0.1,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.15,
      totalFromProvider: false,
    },
  });
  const uTool = makeUsage({
    input: 10,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
  });
  const uCompaction = makeUsage({
    input: 20,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0.02, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.03 },
  });
  const uBranch = makeUsage({
    input: 15,
    output: 5,
    cacheRead: 0,
    cacheWrite: 0,
    cost: { input: 0.01, output: 0.01, cacheRead: 0, cacheWrite: 0, total: 0.02 },
  });
  const uBackground = makeUsage({
    input: 30,
    output: 10,
    cacheRead: 0,
    cacheWrite: 0,
    cost: {
      input: 0.03,
      output: 0.02,
      cacheRead: 0,
      cacheWrite: 0,
      total: 0.05,
      totalFromProvider: true,
    },
  });
  const uWarm = makeUsage({
    input: 40,
    output: 0,
    cacheRead: 0,
    cacheWrite: 40,
    cost: {
      input: 0.04,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0.01,
      total: 0.05,
      totalFromProvider: true,
    },
  });

  writeJournal(journalFile, [
    { type: "session", version: 3, id: "child-1" },
    assistantEntry("e1", u1, {
      provider: "openai",
      model: "requested-model",
      responseModel: "gpt-6.3-astra",
    }),
    // Duplicate entry ID must not be double-counted.
    assistantEntry("e1", u1, {
      provider: "openai",
      model: "requested-model",
      responseModel: "gpt-6.3-astra",
    }),
    assistantEntry("e2", u2, {
      provider: "openai",
      model: "gpt-6.3-astra",
    }),
    // Checkpoint copy must be skipped.
    assistantEntry("e-ckpt", u1, {
      provider: "openai",
      model: "gpt-6.3-astra",
      checkpoint: true,
    }),
    { type: "message", id: "e-tool", message: { role: "toolResult", usage: uTool } },
    { type: "compaction", id: "e-comp", usage: uCompaction },
    { type: "branch_summary", id: "e-branch", usage: uBranch },
    {
      type: "usage",
      id: "e-background",
      source: "background_usage",
      provider: "google",
      model: "gemini-4-neon",
      usage: uBackground,
    },
    {
      type: "usage",
      id: "e-warm",
      source: "cache_warm",
      provider: "google",
      model: "gemini-4-neon",
      usage: uWarm,
    },
  ]);

  // Write deliberately corrupt launch.json and pending result.json to prove neither is parsed or repaired!
  fs.writeFileSync(path.join(rootDir, "launch.json"), "{not-json-at-all");
  const pendingResultRaw = JSON.stringify({
    id: rootId,
    owner: "owner-1",
    status: "completed",
    endedAt: 1000,
    accountingPending: { terminalCandidate: "e2", baseline: [] },
  });
  const resultPath = path.join(rootDir, "result.json");
  fs.writeFileSync(resultPath, pendingResultRaw);

  const result = await collectSubagentSessionUsage({ base, owner: "owner-1" });
  assert.equal(
    fs.readFileSync(resultPath, "utf8"),
    pendingResultRaw,
    "session_usage must never repair or mutate result.json",
  );
  assert.equal(
    fs.existsSync(path.join(rootDir, CONVERSATION_USAGE_FILE)),
    false,
    "read-only query must never write conversation-usage.json",
  );

  assert.equal(result.sources.length, 1);
  const [source] = result.sources;
  assert.ok(source !== undefined);
  assert.equal(source.id, "subagents");
  assert.equal(source.label, "Subagents");
  assert.equal(source.runs, 1);
  assert.equal(source.activeRuns, 0);
  assert.equal(source.partial, undefined);
  assert.equal(source.note, "1 run");

  assert.equal(source.rows.length, 3);
  const [openaiRow, googleRow, unattributedRow] = source.rows;
  assert.ok(openaiRow !== undefined && googleRow !== undefined && unattributedRow !== undefined);

  assert.equal(openaiRow.provider, "openai");
  assert.equal(openaiRow.model, "gpt-6.3-astra");
  assert.equal(openaiRow.usage.input, 150);
  assert.equal(openaiRow.usage.output, 60);
  assert.equal(openaiRow.usage.reasoning, 12);
  assert.equal(openaiRow.usage.cacheWrite1h, 4);
  assert.ok(Math.abs(openaiRow.usage.cost.total - 0.48) < 1e-9);
  // Mixed true + false -> not provider-reported.
  assert.notEqual(openaiRow.usage.cost.totalFromProvider, true);

  assert.equal(googleRow.provider, "google");
  assert.equal(googleRow.model, "gemini-4-neon");
  assert.ok(Math.abs(googleRow.usage.cost.total - 0.1) < 1e-9);
  // Both parts had totalFromProvider: true -> true!
  assert.equal(googleRow.usage.cost.totalFromProvider, true);

  assert.equal(unattributedRow.provider, "");
  assert.equal(unattributedRow.model, "");
  assert.equal(unattributedRow.usage.input, 45);
  assert.ok(Math.abs(unattributedRow.usage.cost.total - 0.07) < 1e-9);
});

await test("forked children exclude inherited parent history (both forkParentEntryId and legacy fallback) while keeping continuations and Intercom wakes", async (t) => {
  const base = usageTempDir(t);
  const parentManager = SessionManager.inMemory(base);
  const inherited1 = parentManager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "anthropic",
    model: "claude-opus",
    usage: makeUsage({ cost: { total: 5.0 } }),
    stopReason: "stop",
    timestamp: 1,
  });
  const inherited2 = parentManager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "anthropic",
    model: "claude-opus",
    usage: makeUsage({ cost: { total: 4.0 } }),
    stopReason: "stop",
    timestamp: 2,
  });
  const owner = parentManager.getSessionId();

  // Fork 1: modern fork with forkParentEntryId + continuation + Intercom wake between & after continuations.
  const fork1Dir = runDirectory(base, "fork-modern");
  const fork1Journal = path.join(fork1Dir, "child.jsonl");
  writeJournal(fork1Journal, [
    { type: "session", version: 3, id: "child-fork-1", parentSession: "/tmp/parent.jsonl" },
    assistantEntry(inherited1, makeUsage({ cost: { total: 5.0 } }), { model: "claude-opus" }),
    assistantEntry(inherited2, makeUsage({ cost: { total: 4.0 } }), { model: "claude-opus" }),
    assistantEntry("child-run1", makeUsage({ cost: { total: 0.5 } }), { model: "claude-sonnet" }),
    // Intercom wake between run 1 and continuation run 2:
    assistantEntry("intercom-wake-1", makeUsage({ cost: { total: 0.25 } }), {
      model: "claude-sonnet",
    }),
    // Continuation run 2:
    assistantEntry("child-run2", makeUsage({ cost: { total: 0.75 } }), {
      model: "claude-sonnet",
    }),
    // Post-settlement Intercom wake:
    assistantEntry("intercom-wake-2", makeUsage({ cost: { total: 0.3 } }), {
      model: "claude-sonnet",
    }),
  ]);
  write(path.join(fork1Dir, "launch.json"), {
    ...usageLaunch(fork1Journal),
    id: "fork-modern",
    rootId: "fork-modern",
    owner,
    context: "fork",
    forkParentEntryId: inherited2,
  });
  write(path.join(fork1Dir, "result.json"), {
    id: "fork-modern",
    owner,
    status: "completed",
    endedAt: 10,
  });
  // Continuation directory (no .jsonl) sharing the root conversation.
  const contDir = runDirectory(base, "fork-modern-cont");
  write(path.join(contDir, "launch.json"), {
    ...usageLaunch(fork1Journal),
    id: "fork-modern-cont",
    rootId: "fork-modern",
    predecessor: "fork-modern",
    owner,
  });
  write(path.join(contDir, "result.json"), {
    id: "fork-modern-cont",
    owner,
    status: "completed",
    endedAt: 20,
  });

  // Fork 2: legacy fork WITHOUT forkParentEntryId in launch.json (relies on parent sessionManager IDs).
  const fork2Dir = runDirectory(base, "fork-legacy");
  const fork2Journal = path.join(fork2Dir, "child.jsonl");
  writeJournal(fork2Journal, [
    { type: "session", version: 3, id: "child-fork-2", parentSession: "/tmp/parent.jsonl" },
    assistantEntry(inherited1, makeUsage({ cost: { total: 5.0 } }), { model: "claude-opus" }),
    assistantEntry("legacy-child-turn", makeUsage({ cost: { total: 0.2 } }), {
      model: "claude-sonnet",
    }),
  ]);
  write(path.join(fork2Dir, "launch.json"), {
    ...usageLaunch(fork2Journal),
    id: "fork-legacy",
    rootId: "fork-legacy",
    owner,
    context: "fork",
  });
  write(path.join(fork2Dir, "result.json"), {
    id: "fork-legacy",
    owner,
    status: "completed",
    endedAt: 30,
  });

  const result = await collectSubagentSessionUsage({
    base,
    owner,
    sessionManager: parentManager,
  });
  const [source] = result.sources;
  assert.ok(source !== undefined);
  assert.equal(source.runs, 3);
  assert.equal(source.activeRuns, 0);
  assert.equal(source.rows.length, 1);
  const [row] = source.rows;
  assert.ok(row !== undefined);
  assert.equal(row.model, "claude-sonnet");
  // 0.50 + 0.25 + 0.75 + 0.30 + 0.20 = 2.00 (none of the $5/$4 inherited turns counted!)
  assert.ok(
    Math.abs(row.usage.cost.total - 2.0) < 1e-9,
    `expected 2.0, got ${row.usage.cost.total}`,
  );
});

await test("legacy pre-Oct-23 parent toolResult (agentUsage & parentUsage) and workflow subagent: usage entries are deduplicated without dropping newer turns", async (t) => {
  const base = usageTempDir(t);
  const parentManager = SessionManager.inMemory(base);
  const owner = parentManager.getSessionId();

  const u1 = makeUsage({ input: 100, output: 50, cost: { total: 1.0 } });
  const u2 = makeUsage({ input: 200, output: 60, cost: { total: 2.0 } });
  const u3 = makeUsage({ input: 300, output: 70, cost: { total: 3.0 } });
  const uUnmatched = makeUsage({ input: 50, output: 10, cost: { total: 0.5 } });
  const uWake = makeUsage({ input: 80, output: 20, cost: { total: 0.8 } });

  // Child journal has 5 turns: e1 (charged via agentUsage), e2 (charged via parentUsage),
  // e3 (charged via workflow usage entry), e4 (unmatched toolResult -> NOT subtracted),
  // e5 (newer Intercom wake -> NOT subtracted).
  const childDir = runDirectory(base, "legacy-child");
  const childJournal = path.join(childDir, "child.jsonl");
  writeJournal(childJournal, [
    { type: "session", version: 3, id: "sess-legacy" },
    assistantEntry("e1", u1),
    assistantEntry("e2", u2),
    assistantEntry("e3", u3),
    assistantEntry("e4", uUnmatched),
    assistantEntry("e5", uWake),
  ]);

  // 1. Historical delegate toolResult with matching details.agentUsage
  parentManager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: "delegate",
    content: [{ type: "text", text: "ok" }],
    details: {
      agentUsage: [
        {
          id: "sess-legacy:e1",
          provider: "anthropic",
          model: "claude-sonnet",
          usage: usageJson(u1),
        },
      ],
    },
    usage: u1,
    isError: false,
    timestamp: 10,
  });
  // 2. Historical subagent toolResult with matching details.parentUsage.contributions
  parentManager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-2",
    toolName: "subagent",
    content: [{ type: "text", text: "ok" }],
    details: {
      parentUsage: {
        contributions: [
          {
            id: "sess-legacy:e2",
            provider: "anthropic",
            model: "claude-sonnet",
            usage: usageJson(u2),
          },
        ],
      },
    },
    usage: u2,
    isError: false,
    timestamp: 20,
  });
  // 3. Historical toolResult whose usage does NOT match details.agentUsage (must NOT subtract e4!)
  parentManager.appendMessage({
    role: "toolResult",
    toolCallId: "tc-3",
    toolName: "agent_runs",
    content: [{ type: "text", text: "ok" }],
    details: {
      agentUsage: [
        {
          id: "sess-legacy:e4",
          provider: "anthropic",
          model: "claude-sonnet",
          usage: usageJson(uUnmatched),
        },
      ],
    },
    usage: makeUsage({ input: 999, cost: { total: 9.99 } }),
    isError: false,
    timestamp: 30,
  });
  // 4. Workflow-era type: "usage" entry with contributionId starting with "subagent:"
  const usageEntry = parentManager.appendUsage("workflow", "anthropic", "claude-sonnet", u3);
  Reflect.set(usageEntry, "contributionId", "subagent:sess-legacy:e3");

  const result = await collectSubagentSessionUsage({
    base,
    owner,
    sessionManager: parentManager,
  });
  const [source] = result.sources;
  assert.ok(source !== undefined);
  assert.equal(source.rows.length, 1);
  const [row] = source.rows;
  assert.ok(row !== undefined);
  // Only e4 ($0.50) + e5 ($0.80) = $1.30 remain!
  assert.ok(
    Math.abs(row.usage.cost.total - 1.3) < 1e-9,
    `expected 1.30 after legacy dedup, got ${row.usage.cost.total}`,
  );
  assert.equal(row.usage.input, 130);
});

await test("ignores checkpoint: true copies in parent receipt scan and rebuilds non-v3 journals via nativeAppend", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-cp-v2";
  const childDir = runDirectory(base, "run-cp");
  const childJournal = path.join(childDir, "child.jsonl");
  const u1 = makeUsage({ input: 100, output: 50, cost: { total: 0.4 } });
  const u2 = makeUsage({ input: 200, output: 100, cost: { total: 0.6 } });

  // Version 2 journal (not eligible for v3 append-only fast path).
  writeJournal(childJournal, [
    { type: "session", version: 2, id: "child-cp" },
    assistantEntry("cp1", u1),
  ]);

  // Parent contains checkpoint: true copies of both a usage entry and a legacy toolResult.
  const parentManager = SessionManager.inMemory();
  const fakeParentEntries = [
    {
      type: "usage",
      id: "p-usage-cp",
      parentId: null,
      timestamp: new Date().toISOString(),
      checkpoint: true,
      contributionId: "subagent:child-cp:cp1",
      usage: u1,
    },
    {
      type: "message",
      id: "p-tool-cp",
      parentId: "p-usage-cp",
      timestamp: new Date().toISOString(),
      checkpoint: true,
      message: {
        role: "toolResult",
        toolCallId: "tc-cp",
        toolName: "delegate",
        content: [{ type: "text", text: "done" }],
        details: { agentUsage: [{ id: "child-cp:cp1", usage: u1 }] },
        isError: false,
        timestamp: Date.now(),
        usage: u1,
      },
    },
  ];
  Object.defineProperty(parentManager, "getEntries", {
    value: () => fakeParentEntries,
  });

  const first = await collectSubagentSessionUsage({
    base,
    owner,
    sessionManager: parentManager,
  });
  assert.ok(Math.abs((first.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.4) < 1e-9);

  // Rewrite v2 journal with larger size and modified first entry: nativeAppend() returns false,
  // forcing a full rebuild from offset 0 so the updated entry is reflected accurately.
  writeJournal(childJournal, [
    { type: "session", version: 2, id: "child-cp" },
    assistantEntry("cp1", u2),
    assistantEntry("cp2", u1),
  ]);

  const second = await collectSubagentSessionUsage({
    base,
    owner,
    sessionManager: parentManager,
  });
  assert.ok(Math.abs((second.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 1.0) < 1e-9);
});
