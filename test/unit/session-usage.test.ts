import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import type { JsonObject, Usage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import agents from "../../src/agent/index.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { buildTopBar } from "../../src/agent/observe-chrome.ts";
import { Input } from "../../src/agent/observe-layout.ts";
import type { ObserverTheme } from "../../src/agent/observe-model.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import {
  buildConversationUsageSnapshot,
  collectSubagentSessionUsage,
  CONVERSATION_USAGE_FILE,
  formatSessionUsageSummary,
  writeConversationUsageSnapshot,
} from "../../src/agent/session-usage.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { UsageIndex } from "../../src/agent/usage.ts";
import { formatCompactTokens, formatCompactUsd } from "../../src/durable/usage-format.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { numberValue, record, records } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { observeReads } from "../support/runtime-fs.ts";

nodeTest("compact usage promotes a unit at its rounding boundary", () => {
  assert.equal(formatCompactTokens(999_949, "token"), "999.9K tokens");
  assert.equal(formatCompactTokens(999_950, "token"), "1.0M tokens");
  assert.equal(formatCompactTokens(999_949_999, "token"), "999.9M tokens");
  assert.equal(formatCompactTokens(999_950_000, "token"), "1.0B tokens");
  assert.equal(formatCompactUsd(0.00994), "$0.0099");
  assert.equal(formatCompactUsd(0.00996), "$0.01");
});

function makeCost(overrides?: Partial<Usage["cost"]>): Usage["cost"] {
  const input = overrides?.input ?? 0.01;
  const output = overrides?.output ?? 0.02;
  const cacheRead = overrides?.cacheRead ?? 0.005;
  const cacheWrite = overrides?.cacheWrite ?? 0.005;
  const total = overrides?.total ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    ...(overrides?.totalFromProvider === undefined
      ? {}
      : { totalFromProvider: overrides.totalFromProvider }),
  };
}

function makeUsage(
  overrides: Partial<Omit<Usage, "cost">> & { readonly cost?: Partial<Usage["cost"]> } = {},
): Usage {
  const input = overrides.input ?? 100;
  const output = overrides.output ?? 50;
  const cacheRead = overrides.cacheRead ?? 20;
  const cacheWrite = overrides.cacheWrite ?? 10;
  const totalTokens = overrides.totalTokens ?? input + output + cacheRead + cacheWrite;
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(overrides.reasoning === undefined ? {} : { reasoning: overrides.reasoning }),
    ...(overrides.cacheWrite1h === undefined ? {} : { cacheWrite1h: overrides.cacheWrite1h }),
    ...(overrides.imageOutput === undefined ? {} : { imageOutput: overrides.imageOutput }),
    totalTokens,
    cost: makeCost(overrides.cost),
  };
}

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

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeJournal(file: string, items: readonly object[]): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, items.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
}

function assistantEntry(
  id: string,
  usage: Usage | (Usage & Record<string, unknown>),
  options: {
    readonly provider?: string;
    readonly model?: string;
    readonly responseModel?: string;
    readonly checkpoint?: boolean;
  } = {},
) {
  return {
    type: "message",
    id,
    ...(options.checkpoint === true ? { checkpoint: true } : {}),
    message: {
      role: "assistant",
      provider: options.provider ?? "anthropic",
      model: options.model ?? "claude-sonnet",
      ...(options.responseModel === undefined ? {} : { responseModel: options.responseModel }),
      content: [{ type: "text", text: "huge payload ".repeat(100) }],
      usage,
    },
  };
}

nodeTest("empty or missing owner returns no sources and never mutates disk", async (t) => {
  const root = makeTempDir(t, "session-usage-empty-");
  const missingBase = path.join(root, "does-not-exist");
  assert.deepEqual(await collectSubagentSessionUsage({ base: missingBase, owner: "owner-1" }), {
    sources: [],
  });
  assert.equal(fs.existsSync(missingBase), false, "query must not create owner directories");

  const emptyBase = path.join(root, "empty-owner");
  fs.mkdirSync(emptyBase);
  assert.deepEqual(await collectSubagentSessionUsage({ base: emptyBase, owner: "owner-1" }), {
    sources: [],
  });
});

nodeTest(
  "fresh child counts all billing entry types, skips checkpoints/dups, normalizes totalFromProvider, and stays strictly read-only",
  async (t) => {
    const base = makeTempDir(t, "session-usage-fresh-");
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
  },
);

nodeTest(
  "forked children exclude inherited parent history (both forkParentEntryId and legacy fallback) while keeping continuations and Intercom wakes",
  async (t) => {
    const base = makeTempDir(t, "session-usage-fork-");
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
  },
);

nodeTest(
  "counts active runs (including active continuations), interrupted runs, partial/unreadable journals, and ignores trailing partial lines",
  async (t) => {
    const base = makeTempDir(t, "session-usage-states-");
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
  },
);

nodeTest(
  "legacy pre-Oct-23 parent toolResult (agentUsage & parentUsage) and workflow subagent: usage entries are deduplicated without dropping newer turns",
  async (t) => {
    const base = makeTempDir(t, "session-usage-legacy-");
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
  },
);

nodeTest(
  "incremental append cache and persisted conversation-usage.json sidecar avoid rereading settled prefixes",
  async (t) => {
    const base = makeTempDir(t, "session-usage-cache-");
    const rootId = "run-cache";
    const rootDir = runDirectory(base, rootId);
    const journalFile = path.join(rootDir, "child.jsonl");
    const u1 = makeUsage({ input: 100, output: 40, cost: { total: 0.4 } });
    const u2 = makeUsage({ input: 200, output: 80, cost: { total: 0.6 } });
    const u3 = makeUsage({ input: 300, output: 100, cost: { total: 0.9 } });

    writeJournal(journalFile, [
      { type: "session", version: 3, id: "child-cache" },
      assistantEntry("t1", u1),
    ]);
    const launch = {
      ...usageLaunch(journalFile),
      id: rootId,
      rootId,
      owner: "owner-cache",
      sessionId: "child-cache",
    };

    // Simulate child runner settlement writing conversation-usage.json via UsageIndex.prefixView()
    const index = new UsageIndex();
    index.read(launch, new Set(), "t1");
    const built = buildConversationUsageSnapshot(launch, index.prefixView());
    assert.ok(built !== undefined);
    writeConversationUsageSnapshot(base, built.rootId, built.snapshot);
    assert.equal(fs.existsSync(path.join(rootDir, CONVERSATION_USAGE_FILE)), true);

    const readRanges: Array<[number, number]> = [];
    observeReads(t, ({ position, count }) => {
      if (position !== null) {
        readRanges.push([Number(position), Number(position) + count]);
      }
    });

    // 1. Cold query seeds from conversation-usage.json with ZERO journal reads!
    // (readJsonProjection reads conversation-usage.json, which is tiny; journal size is larger)
    const journalSizeAfterT1 = fs.statSync(journalFile).size;
    readRanges.length = 0;
    const cold = await collectSubagentSessionUsage({ base, owner: "owner-cache" });
    assert.ok(Math.abs((cold.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.4) < 1e-9);
    // Journal is > 1.3 KB because of "huge payload ".repeat(100); sidecar is ~400 B.
    assert.ok(
      readRanges.every(([, end]) => end < journalSizeAfterT1),
      "cold query should seed from conversation-usage.json without scanning child journal",
    );

    // 2. Second query on unchanged journal hits in-memory cache with ZERO reads!
    readRanges.length = 0;
    const warm = await collectSubagentSessionUsage({ base, owner: "owner-cache" });
    assert.equal(readRanges.length, 0);
    assert.ok(Math.abs((warm.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.4) < 1e-9);

    // 3. Appending t2 reads ONLY the appended tail starting at journalSizeAfterT1!
    fs.appendFileSync(journalFile, JSON.stringify(assistantEntry("t2", u2)) + "\n");
    const journalSizeAfterT2 = fs.statSync(journalFile).size;
    readRanges.length = 0;
    const appended = await collectSubagentSessionUsage({ base, owner: "owner-cache" });
    assert.deepEqual(readRanges, [[journalSizeAfterT1, journalSizeAfterT2]]);
    assert.ok(Math.abs((appended.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 1.0) < 1e-9);

    // 4. Cold query against a symlinked/fresh base path with appended t3 after sidecar watermark
    // scans ONLY bytes after snapshot.end (journalSizeAfterT1)!
    fs.appendFileSync(journalFile, JSON.stringify(assistantEntry("t3", u3)) + "\n");
    const journalSizeAfterT3 = fs.statSync(journalFile).size;
    const coldAlias = path.join(makeTempDir(t, "session-usage-alias-"), "base-link");
    fs.symlinkSync(base, coldAlias);
    readRanges.length = 0;
    const coldAppended = await collectSubagentSessionUsage({
      base: coldAlias,
      owner: "owner-cache",
    });
    assert.ok(Math.abs((coldAppended.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 1.9) < 1e-9);
    assert.ok(
      readRanges.some(([start, end]) => start === journalSizeAfterT1 && end === journalSizeAfterT3),
      `expected tail-only read [${journalSizeAfterT1}, ${journalSizeAfterT3}], got ${JSON.stringify(readRanges)}`,
    );

    // 5. Corrupt sidecar falls back cleanly to full journal scan without throwing!
    fs.writeFileSync(path.join(rootDir, CONVERSATION_USAGE_FILE), "{corrupt-sidecar");
    const coldCorruptAlias = path.join(makeTempDir(t, "session-usage-corrupt-"), "base-link");
    fs.symlinkSync(base, coldCorruptAlias);
    const recovered = await collectSubagentSessionUsage({
      base: coldCorruptAlias,
      owner: "owner-cache",
    });
    assert.ok(Math.abs((recovered.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 1.9) < 1e-9);
  },
);

nodeTest(
  "agents extension registers session_usage hook and reports read-only spend for main sessions only",
  async (t) => {
    const agentDir = getPiAgentDir();
    const manager = SessionManager.inMemory(process.cwd());
    const owner = manager.getSessionId();
    const base = ownerDirectory(agentDir, owner);
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));

    const native = await createNativeSessionFixture({
      cwd: process.cwd(),
      agentDir,
      sessionManager: manager,
      configure: agents,
    });
    t.after(async () => {
      await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await native.dispose();
    });

    const handlers = native.extensions.flatMap((ext) => ext.handlers.get("session_usage") ?? []);
    assert.equal(handlers.length, 1, "expected exactly one registered session_usage handler");
    const [handler] = handlers;
    assert.ok(handler !== undefined);

    const emitSessionUsage = async () => {
      const raw: unknown = await handler({ type: "session_usage" }, native.context);
      return record(raw);
    };

    // Empty session returns empty sources without creating owner directory.
    assert.deepEqual(records((await emitSessionUsage())["sources"]), []);
    assert.equal(fs.existsSync(base), false);

    // Add a child journal under this owner and verify session_usage reports it.
    const childDir = runDirectory(base, "run-hook-1");
    writeJournal(path.join(childDir, "child.jsonl"), [
      { type: "session", version: 3, id: "child-hook-1" },
      assistantEntry("h1", makeUsage({ input: 500, output: 100, cost: { total: 0.75 } })),
    ]);

    const reported = records((await emitSessionUsage())["sources"]);
    assert.equal(reported.length, 1);
    const firstSource = reported[0];
    assert.ok(firstSource !== undefined);
    assert.equal(firstSource["id"], "subagents");
    assert.equal(firstSource["runs"], 1);
    const firstRow = records(firstSource["rows"])[0];
    assert.ok(firstRow !== undefined);
    assert.ok(
      Math.abs(numberValue(record(record(firstRow["usage"])["cost"])["total"]) - 0.75) < 1e-9,
    );

    // In toolHost mode, session_usage returns empty sources.
    await native.session.extensionRunner.emit(
      Object.assign(
        { type: "session_start" as const, reason: "startup" as const },
        { toolHost: true },
      ),
    );
    assert.deepEqual(records((await emitSessionUsage())["sources"]), []);
  },
);

nodeTest(
  "/agents top bar and ObserverStore surface aggregate session usage rollup cleanly across widths",
  async (t) => {
    const base = makeTempDir(t, "session-usage-observe-");
    const owner = "owner-obs";
    const childDir = runDirectory(base, "run-obs-1");
    const childJournal = path.join(childDir, "child.jsonl");
    writeJournal(childJournal, [
      { type: "session", version: 3, id: "child-obs-1" },
      assistantEntry(
        "o1",
        makeUsage({
          input: 1_000_000,
          output: 200_000,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 1_200_000,
          cost: { total: 4.25 },
        }),
      ),
      // Intercom-wake turn not in result.json still shows up in /agents rollup!
      assistantEntry(
        "o2",
        makeUsage({
          input: 800_000,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 800_000,
          cost: { total: 0.75 },
        }),
      ),
    ]);
    write(path.join(childDir, "launch.json"), {
      ...usageLaunch(childJournal),
      id: "run-obs-1",
      rootId: "run-obs-1",
      owner,
      sessionId: "child-obs-1",
    });

    let usageResolved: (() => void) | undefined;
    const usageReady = new Promise<void>((resolve) => {
      usageResolved = resolve;
    });
    const store = new ObserverStore({
      owner,
      base,
      onUpdate: () => {
        if (store.usageSummary().length > 0) {
          usageResolved?.();
        }
      },
    });
    t.after(() => store.dispose());
    store.setUsageTracking(true);
    await store.scanNow("invalidate");
    // Inventory rows are already visible without waiting on the background spend scan.
    assert.equal(store.allRows().length, 1);
    await usageReady;
    assert.equal(store.usageSummary(), "$5.00 · 2.0M tok");

    const theme: ObserverTheme = {
      fg: (_color, text) => text,
      bg: (_color, text) => text,
      bold: (text) => text,
      italic: (text) => text,
      inverse: (text) => text,
    };
    const searchInput = new Input({ prompt: "/ " });
    const renderTopBar = (width: number, usageSummary: string) => {
      const lines = buildTopBar({
        width,
        theme,
        tab: "all",
        counts: { active: 0, attention: 0, all: 1 },
        usageSummary,
        checking: false,
        error: "",
        searching: false,
        searchQuery: "",
        searchInput,
        onSelectTab: () => undefined,
        onOpenSearch: () => undefined,
      }).render(width);
      assert.equal(lines.length, 1);
      const [line] = lines;
      assert.ok(line !== undefined);
      assert.ok(visibleWidth(line) <= width, `top bar exceeded width ${width}: ${line}`);
      return stripTerminalSequences(line);
    };

    const wide = renderTopBar(120, "$5.00 · 2.0M tok");
    assert.match(wide, /\$5\.00 · 2\.0M tok/);
    assert.match(wide, /\[\/\]/);

    // Narrow pane stays within width without overflowing or breaking tabs/search trigger.
    const narrow = renderTopBar(50, "$5.00 · 2.0M tok");
    assert.match(narrow, /\[\/\]/);

    assert.equal(
      formatSessionUsageSummary({
        id: "subagents",
        label: "Subagents",
        rows: [
          {
            provider: "openai",
            model: "gpt-6.3-astra",
            usage: makeUsage({ totalTokens: 222_400_000, cost: { total: 47.09 } }),
          },
        ],
        partial: true,
      }),
      "~$47.09 · 222.4M tok",
    );
    assert.equal(
      formatSessionUsageSummary({
        id: "subagents",
        label: "Subagents",
        rows: [],
        partial: true,
      }),
      "usage partial",
    );
  },
);

nodeTest(
  "deduplicates overlapping entries across files sharing a childSessionId and preserves explicit provider/model on tool/compaction entries",
  async (t) => {
    const base = makeTempDir(t, "session-usage-dedup-");
    const owner = "owner-dedup";
    const uShared = makeUsage({ input: 100, output: 50, cost: { total: 0.5 } });
    const uExtra = makeUsage({ input: 40, output: 20, cost: { total: 0.2 } });
    const uAttributedCompaction = makeUsage({ input: 30, output: 10, cost: { total: 0.1 } });

    writeJournal(path.join(runDirectory(base, "copy-a"), "a.jsonl"), [
      { type: "session", version: 3, id: "shared-sess" },
      assistantEntry("same-id", uShared, { provider: "openai", model: "gpt-6.3-astra" }),
      {
        type: "compaction",
        id: "comp-attributed",
        provider: "anthropic",
        model: "claude-haiku",
        usage: uAttributedCompaction,
      },
    ]);
    writeJournal(path.join(runDirectory(base, "copy-b"), "b.jsonl"), [
      { type: "session", version: 3, id: "shared-sess" },
      assistantEntry("same-id", uShared, { provider: "openai", model: "gpt-6.3-astra" }),
      assistantEntry("unique-b", uExtra, { provider: "openai", model: "gpt-6.3-astra" }),
    ]);

    const result = await collectSubagentSessionUsage({ base, owner });
    const [source] = result.sources;
    assert.ok(source !== undefined);
    assert.equal(source.rows.length, 2);
    const [openaiRow, anthropicRow] = source.rows;
    assert.ok(openaiRow !== undefined && anthropicRow !== undefined);
    assert.equal(openaiRow.provider, "openai");
    assert.equal(openaiRow.model, "gpt-6.3-astra");
    // same-id ($0.50) counted once + unique-b ($0.20) = $0.70!
    assert.ok(Math.abs(openaiRow.usage.cost.total - 0.7) < 1e-9);
    assert.equal(anthropicRow.provider, "anthropic");
    assert.equal(anthropicRow.model, "claude-haiku");
    assert.ok(Math.abs(anthropicRow.usage.cost.total - 0.1) < 1e-9);
  },
);

nodeTest(
  "ignores checkpoint: true copies in parent receipt scan and rebuilds non-v3 journals via nativeAppend",
  async (t) => {
    const base = makeTempDir(t, "session-usage-checkpoint-v2-");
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
  },
);

nodeTest(
  "settled journals count valid final lines without trailing newline, increment cleanly on later append, and flag truncated trailing JSON as partial",
  async (t) => {
    const base = makeTempDir(t, "session-usage-eof-newline-");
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
  },
);

nodeTest(
  "preserves billed prefix before torn/corrupt lines (both unterminated and newline-terminated) and marks partial",
  async (t) => {
    const base = makeTempDir(t, "session-usage-damaged-prefix-");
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
  },
);

nodeTest(
  "active-only runs set partial: true, duplicate journals include later appends, in-memory parent forks exclude inherited spend, and adopted conversations + extended usage counters are preserved",
  async (t) => {
    const base = makeTempDir(t, "session-usage-edge-cases-");

    // A. Active-only run (zero unreadable journals) sets partial: true.
    const activeBase = path.join(base, "active-only");
    const activeDir = runDirectory(activeBase, "run-live");
    fs.mkdirSync(path.join(activeDir, "actor.lock"), { recursive: true });
    write(path.join(activeDir, "actor.lock", "process.json"), {
      ...ownIdentity(),
      token: "tok-live-only",
    });
    writeJournal(path.join(activeDir, "child.jsonl"), [
      { type: "session", version: 3, id: "child-live-only" },
      assistantEntry("l1", makeUsage({ cost: { total: 0.25 } })),
    ]);
    const activeRes = await collectSubagentSessionUsage({
      base: activeBase,
      owner: "owner-active-only",
    });
    const [activeSource] = activeRes.sources;
    assert.ok(activeSource !== undefined);
    assert.equal(activeSource.activeRuns, 1);
    assert.equal(activeSource.partial, true);
    assert.equal(activeSource.note, "1 run, 1 active");

    // B. Duplicate childSessionId files include newly appended entries on subsequent scans.
    const dupBase = path.join(base, "dup-append");
    const dupFileA = path.join(runDirectory(dupBase, "dup-a"), "a.jsonl");
    const dupFileB = path.join(runDirectory(dupBase, "dup-b"), "b.jsonl");
    writeJournal(dupFileA, [
      { type: "session", version: 3, id: "dup-sess" },
      assistantEntry("d1", makeUsage({ cost: { total: 0.3 } })),
    ]);
    writeJournal(dupFileB, [
      { type: "session", version: 3, id: "dup-sess" },
      assistantEntry("d1", makeUsage({ cost: { total: 0.3 } })),
    ]);
    const dupFirst = await collectSubagentSessionUsage({ base: dupBase, owner: "owner-dup" });
    assert.ok(Math.abs((dupFirst.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.3) < 1e-9);
    fs.appendFileSync(
      dupFileB,
      `${JSON.stringify(assistantEntry("d2", makeUsage({ cost: { total: 0.4 } })))}\n`,
    );
    const dupSecond = await collectSubagentSessionUsage({ base: dupBase, owner: "owner-dup" });
    assert.ok(Math.abs((dupSecond.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.7) < 1e-9);

    // C. Real in-memory parent fork via prepareLaunch() (header omits parentSession) excludes inherited spend.
    const memAgentDir = makeTempDir(t, "session-usage-mem-agent-");
    const memCwd = makeTempDir(t, "session-usage-mem-cwd-");
    const memParent = SessionManager.inMemory(memCwd);
    const memFixture = await createNativeSessionFixture({
      cwd: memCwd,
      agentDir: memAgentDir,
      sessionManager: memParent,
    });
    t.after(() => memFixture.dispose());
    memParent.appendMessage({
      role: "assistant",
      content: [{ type: "text", text: "parent turn" }],
      api: "openai-responses",
      provider: "openai",
      model: "gpt-6.3-astra",
      usage: makeUsage({ cost: { total: 5.0 } }),
      stopReason: "stop",
      timestamp: Date.now(),
    });
    const memOwner = memParent.getSessionId();
    const memBase = ownerDirectory(memAgentDir, memOwner);
    fs.mkdirSync(memBase, { recursive: true });
    const launched = await prepareLaunch({
      input: { prompt: "child task", context: "fork" },
      context: memFixture.context,
      base: memBase,
      owner: memOwner,
      agentDir: memAgentDir,
      executionCwd: memCwd,
      thinking: "off",
      signal: undefined,
    });
    // Confirm launch.ts truly omitted parentSession in the written header for an in-memory parent.
    const rawFirstLine = fs.readFileSync(launched.sessionFile, "utf8").split("\n")[0] ?? "";
    const parsedHeader = record(JSON.parse(rawFirstLine));
    assert.equal(parsedHeader["parentSession"], undefined);
    // Append the child's own $0.50 turn to the real forked journal.
    fs.appendFileSync(
      launched.sessionFile,
      `${JSON.stringify(assistantEntry("child-new-1", makeUsage({ cost: { total: 0.5 } })))}\n`,
    );
    const memRes = await collectSubagentSessionUsage({
      base: memBase,
      owner: memOwner,
      sessionManager: memParent,
    });
    assert.ok(Math.abs((memRes.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 0.5) < 1e-9);

    // D. Adopted legacy conversation (verified via legacy-<pred>.json) is counted; unverified external path is ignored.
    const adoptBase = path.join(base, "adopted");
    const adoptOwner = "owner-adopt";
    const externalDir = path.join(base, "external-journals");
    fs.mkdirSync(externalDir, { recursive: true });
    const verifiedExternal = path.join(externalDir, "verified.jsonl");
    const unverifiedExternal = path.join(externalDir, "unverified.jsonl");
    const malformedModality = { text: 50, audio: 10, ["__proto__"]: 999, bogus: 123 };
    writeJournal(verifiedExternal, [
      { type: "session", version: 3, id: "adopted-sess" },
      assistantEntry("ad1", {
        ...makeUsage({ cost: { total: 0.65 } }),
        cacheWrite12h: 120,
        inputTokensByModality: { text: 100, image: 40 },
      }),
      assistantEntry("ad2", {
        ...makeUsage({ cost: { total: 0.35 } }),
        cacheWrite12h: 80,
        inputTokensByModality: malformedModality,
      }),
    ]);
    writeJournal(unverifiedExternal, [
      { type: "session", version: 3, id: "unverified-sess" },
      assistantEntry("unv1", makeUsage({ cost: { total: 99.0 } })),
    ]);
    const adoptedDir = runDirectory(adoptBase, "run-adopted");
    write(path.join(adoptedDir, "launch.json"), {
      ...usageLaunch(verifiedExternal),
      id: "run-adopted",
      rootId: "run-adopted",
      owner: adoptOwner,
      predecessor: "old-predecessor",
      sessionId: "adopted-sess",
    });
    write(path.join(adoptBase, "legacy-old-predecessor.json"), { id: "run-adopted" });
    const unverifiedDir = runDirectory(adoptBase, "run-unverified");
    write(path.join(unverifiedDir, "launch.json"), {
      ...usageLaunch(unverifiedExternal),
      id: "run-unverified",
      rootId: "run-unverified",
      owner: adoptOwner,
      predecessor: "missing-link",
      sessionId: "unverified-sess",
    });
    const adoptRes = await collectSubagentSessionUsage({ base: adoptBase, owner: adoptOwner });
    const [adoptRow] = adoptRes.sources[0]?.rows ?? [];
    assert.ok(adoptRow !== undefined);
    assert.ok(Math.abs(adoptRow.usage.cost.total - 1.0) < 1e-9);
    assert.equal(adoptRow.usage.cacheWrite12h, 200);
    assert.deepEqual(adoptRow.usage.inputTokensByModality, { text: 150, image: 40, audio: 10 });

    // Once legacy-<pred>.json and successor.json appear for a previously unverified dir,
    // the negative cache is invalidated and its external journal spend is picked up.
    write(path.join(adoptBase, "legacy-missing-link.json"), { id: "run-unverified" });
    write(path.join(unverifiedDir, "successor.json"), { id: "run-unverified-next" });
    const adoptAfter = await collectSubagentSessionUsage({ base: adoptBase, owner: adoptOwner });
    assert.ok(Math.abs((adoptAfter.sources[0]?.rows[0]?.usage.cost.total ?? 0) - 100.0) < 1e-9);

    // Malformed adoption predecessor (e.g. "old.id") is isolated as partial/unreadable without
    // aborting sibling runs' spend.
    const badAdoptDir = runDirectory(adoptBase, "run-bad-predecessor");
    write(path.join(badAdoptDir, "launch.json"), {
      ...usageLaunch(unverifiedExternal),
      id: "run-bad-predecessor",
      rootId: "run-bad-predecessor",
      owner: adoptOwner,
      predecessor: "old.id",
      sessionId: "bad-predecessor-sess",
    });
    const adoptWithMalformed = await collectSubagentSessionUsage({
      base: adoptBase,
      owner: adoptOwner,
    });
    const [badAdoptSource] = adoptWithMalformed.sources;
    assert.ok(badAdoptSource !== undefined);
    assert.equal(badAdoptSource.partial, true);
    assert.match(badAdoptSource.note ?? "", /1 unreadable/);
    assert.ok(Math.abs((badAdoptSource.rows[0]?.usage.cost.total ?? 0) - 100.0) < 1e-9);
  },
);

nodeTest(
  "open /agents ObserverStore refreshes spend when a settled child wakes via Intercom",
  async (t) => {
    const base = makeTempDir(t, "session-usage-open-wake-");
    const owner = "owner-open-wake";
    const childDir = runDirectory(base, "run-settled-wake");
    const childJournal = path.join(childDir, "child.jsonl");
    writeJournal(childJournal, [
      { type: "session", version: 3, id: "child-settled-wake" },
      assistantEntry("sw1", makeUsage({ totalTokens: 100_000, cost: { total: 1.0 } })),
    ]);
    write(path.join(childDir, "launch.json"), {
      ...usageLaunch(childJournal),
      id: "run-settled-wake",
      rootId: "run-settled-wake",
      owner,
      sessionId: "child-settled-wake",
    });
    write(path.join(childDir, "result.json"), {
      id: "run-settled-wake",
      owner,
      status: "completed",
      endedAt: Date.now(),
    });

    let waitTarget = "$1.00";
    let notifyMatch: (() => void) | undefined;
    const waitForUsage = (expected: string, message: string) =>
      new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          notifyMatch = undefined;
          reject(new Error(message));
        }, 5_000);
        waitTarget = expected;
        notifyMatch = () => {
          clearTimeout(timer);
          notifyMatch = undefined;
          resolve();
        };
      });
    const store = new ObserverStore({
      owner,
      base,
      onUpdate: () => {
        if (store.usageSummary().startsWith(waitTarget)) {
          notifyMatch?.();
        }
      },
    });
    t.after(() => store.dispose());

    const firstReady = waitForUsage("$1.00", "expected initial usage refresh");
    store.setUsageTracking(true);
    await store.scanNow("invalidate");
    assert.equal(store.needsRefresh, true);
    await firstReady;
    assert.equal(store.usageSummary(), "$1.00 · 100.0K tok");

    // Settled child wakes via Intercom and writes a new turn while /agents stays open.
    const secondReady = waitForUsage("$2.50", "expected wake-triggered usage refresh");
    fs.appendFileSync(
      childJournal,
      `${JSON.stringify(assistantEntry("sw2", makeUsage({ totalTokens: 150_000, cost: { total: 1.5 } })))}\n`,
    );
    store.recoverActivity();
    await secondReady;
    assert.equal(store.usageSummary(), "$2.50 · 250.0K tok");

    store.setUsageTracking(false);
    assert.equal(store.needsRefresh, false);
  },
);

nodeTest(
  "resolveLiveRoots honors exit receipts and rescans EOF lines when a run transitions from live to dead",
  async (t) => {
    const base = makeTempDir(t, "session-usage-live-to-dead-");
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
  },
);

nodeTest(
  "adoption retries when legacy link appears without successor and unfinished continuations do not double-count activeRuns",
  async (t) => {
    const base = makeTempDir(t, "session-usage-imp009-");
    const owner = "owner-imp009";
    const externalDir = makeTempDir(t, "session-usage-imp009-external-");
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
  },
);

nodeTest(
  "malformed exit receipt on one root does not reject usage rollup for healthy sibling journals",
  async (t) => {
    const base = makeTempDir(t, "session-usage-malformed-exit-");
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
  },
);
