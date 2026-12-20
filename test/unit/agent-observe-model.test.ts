import assert from "node:assert/strict";
import { once } from "node:events";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import type { Launch } from "../../src/agent/contracts.ts";
import { DetailsDrawer } from "../../src/agent/observe-details.ts";
import { RosterList } from "../../src/agent/observe-list.ts";
import {
  breakpointOf,
  conflictingModels,
  duplicateNames,
  effectiveModel,
  effectiveProvider,
  effectiveThinking,
  filterAndGroupRows,
  formatAgeOrDuration,
  formatCompactDuration,
  formatCost,
  formatModelForBudget,
  formatModelLabel,
  formatThinkingBadge,
  rowSearchText,
  shortenCwd,
  statusGlyph,
  tabCounts,
  type FilterAndGroupOptions,
  type ObserverFilter,
  type ObserverRow,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "../../src/agent/observe-model.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  agentObservationSocketPath,
  preparePrivateSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { createTuiActions } from "../../src/shared/tui-action-factory.ts";
import { usageLaunch } from "../support/agent-launch.ts";

const now = new Date(2026, 0, 1, 12).getTime();

function row(
  id: string,
  status: ObserverRow["status"] = "running",
  fields: Partial<ObserverRow> = {},
): ObserverRow {
  return { id, name: id, status, live: status === "running", createdAt: now - 60_000, ...fields };
}

function groups(
  rows: readonly ObserverRow[],
  tab: ObserverFilter,
  options: Partial<Pick<FilterAndGroupOptions, "query" | "fuzzyMatch" | "pinnedSettledIds">> = {},
) {
  return filterAndGroupRows({
    rows,
    tab,
    now,
    query: "",
    pinnedSettledIds: new Set(),
    ...options,
  }).map((group) => [group.label].concat(group.rows.map((item) => item.id)));
}

nodeTest("the roster changes layout at 72 and 120 columns", () => {
  assert.deepEqual([46, 58, 71, 72, 94, 119, 120, 150].map(breakpointOf), [
    "narrow",
    "narrow",
    "narrow",
    "medium",
    "medium",
    "medium",
    "wide",
    "wide",
  ]);
});

nodeTest(
  "Active prioritizes the oldest pauses, then newest running and waiting work, retaining in-view settlements",
  () => {
    const rows = [
      row("waiting-old", "running", { waitingCount: 1, createdAt: 10 }),
      row("running-old", "running", { createdAt: 20 }),
      row("unreadable", "unavailable", { createdAt: 0 }),
      row("recent-pause", "running", { paused: "review", createdAt: 40 }),
      row("finished", "completed"),
      row("failed", "failed"),
      row("waiting-new", "running", { waitingCount: 2, createdAt: 50 }),
      row("running-new", "running", { waitingCount: 0, createdAt: 60 }),
      row("long-pause", "running", { paused: "shape", waitingCount: 1, createdAt: 30 }),
      row("other", "stopped"),
    ];
    assert.deepEqual(groups(rows, "active"), [
      ["Needs attention", "long-pause", "recent-pause", "unreadable"],
      ["Running", "running-new", "running-old"],
      ["Waiting", "waiting-new", "waiting-old"],
    ]);
    const pinnedSettledIds = new Set(["finished", "failed"]);
    assert.deepEqual(groups(rows, "active", { pinnedSettledIds }), [
      ["Needs attention", "long-pause", "recent-pause", "unreadable", "failed"],
      ["Running", "running-new", "running-old", "finished"],
      ["Waiting", "waiting-new", "waiting-old"],
    ]);
    assert.deepEqual(tabCounts(rows, 83, pinnedSettledIds), { active: 9, attention: 4, all: 83 });
    assert.deepEqual(tabCounts(rows, 83, pinnedSettledIds, false), {
      active: 7,
      attention: 4,
      all: 83,
    });
    assert.deepEqual(tabCounts(rows, 0, new Set()), { active: 7, attention: 4, all: 10 });
  },
);

nodeTest(
  "Attention orders paused runs longest-waiting first and unavailable/failed/interrupted newest first",
  () => {
    const rows = [
      row("lost-old", "interrupted", { createdAt: 10 }),
      row("lost-new", "interrupted", { createdAt: 20 }),
      row("healthy"),
      row("done", "completed"),
      row("error-old", "failed", { createdAt: 30 }),
      row("error-new", "failed", { createdAt: 40 }),
      row("cancelled", "stopped"),
      row("missing-old", "unavailable", { createdAt: 50 }),
      row("missing-new", "unavailable", { createdAt: 60 }),
      row("review-new", "running", { paused: "approval", createdAt: 80 }),
      row("review-old", "running", { paused: "shape", createdAt: 70 }),
    ];
    assert.deepEqual(groups(rows, "attention"), [
      ["Paused", "review-old", "review-new"],
      ["Unavailable", "missing-new", "missing-old"],
      ["Failed", "error-new", "error-old"],
      ["Interrupted", "lost-new", "lost-old"],
    ]);
  },
);

nodeTest("All orders live rows ahead of local settlement dates across a year boundary", () => {
  const yesterday = new Date(2025, 11, 31, 23, 59).getTime();
  const rows = [
    row("oldest", "interrupted", { createdAt: new Date(2025, 1, 3, 10).getTime() }),
    row("cancelled", "stopped", { createdAt: yesterday - 1000, endedAt: yesterday }),
    row("early", "completed", { createdAt: yesterday, endedAt: now - 5000 }),
    row("long-lived", "running", { createdAt: yesterday }),
    row("older", "failed", { createdAt: new Date(2025, 10, 30, 12).getTime() }),
    row("latest", "completed", { createdAt: yesterday - 2000, endedAt: now }),
    row("unknown", "unavailable", { createdAt: 0 }),
  ];
  assert.deepEqual(groups(rows, "all"), [
    ["Active", "unknown", "long-lived"],
    ["Today", "latest", "early"],
    ["Yesterday", "cancelled"],
    ["2025-11-30", "older"],
    ["2025-02-03", "oldest"],
  ]);
});

nodeTest(
  "search combines case-insensitive terms across identity, model, pause, error and directory fields",
  () => {
    const rows = [
      row("a91bc", "running", {
        name: "Reviewer",
        provider: "Anthropic",
        model: "Sonnet",
        thinking: "xhigh",
        paused: "approval pending",
        pauseSummary: "Schema migration",
        cwd: "/projects/ledger",
      }),
      row("broken", "failed", { name: "Builder", error: "Compiler timed out" }),
      row("unrelated"),
    ];
    for (const query of [
      "view",
      "91b",
      "THROP",
      "onne",
      "xhi",
      "proval",
      "migrat",
      "edger",
      "  SONNET   reviewer  ",
    ]) {
      assert.deepEqual(groups(rows, "all", { query }), [["Active", "a91bc"]], query);
    }
    assert.deepEqual(groups(rows, "all", { query: "compiler" }), [["Today", "broken"]]);
    assert.deepEqual(groups(rows, "all", { query: "compiler ledger" }), []);
  },
);

nodeTest(
  "default multi-token substring search rejects scattered UUID matches and xhigh vs high false positives",
  () => {
    const rows = [
      row("0e1a2b3c-4d5e-6f70-8901-abcdef123456", "running", {
        name: "node-engine-one",
        provider: "google",
        model: "gemini-4-neon",
        thinking: "xhigh",
        mode: "persistent · 2m elapsed",
      }),
      row("1a2b3c4d-5e6f-7081-92a3-bcdef0123456", "running", {
        name: "network-export-owner-note",
        provider: "chatgpt-rotate",
        model: "gpt-6.3-astra",
        thinking: "high",
      }),
      row("2b3c4d5e-6f70-8192-a3b4-cdef01234567", "running", {
        name: "other",
        provider: "google",
        model: "gemini-4-neon",
        thinking: "high",
      }),
      row("pause-new", "running", {
        paused: "reviewer flag #2",
        createdAt: 20,
      }),
      row("pause-old", "running", {
        paused: "reviewer flag #1",
        createdAt: 10,
      }),
    ];
    assert.deepEqual(groups(rows, "active", { query: "neon" }), [
      ["Running", "0e1a2b3c-4d5e-6f70-8901-abcdef123456", "2b3c4d5e-6f70-8192-a3b4-cdef01234567"],
    ]);
    assert.deepEqual(groups(rows, "active", { query: "xhigh" }), [
      ["Running", "0e1a2b3c-4d5e-6f70-8901-abcdef123456"],
    ]);
    assert.deepEqual(groups(rows, "active", { query: "neon xhigh" }), [
      ["Running", "0e1a2b3c-4d5e-6f70-8901-abcdef123456"],
    ]);
    assert.deepEqual(groups(rows, "active", { query: "persistent" }), [
      ["Running", "0e1a2b3c-4d5e-6f70-8901-abcdef123456"],
    ]);
    assert.deepEqual(groups(rows, "active", { query: "google/gemini-4-neon" }), [
      ["Running", "0e1a2b3c-4d5e-6f70-8901-abcdef123456", "2b3c4d5e-6f70-8192-a3b4-cdef01234567"],
    ]);
    assert.deepEqual(groups(rows, "attention", { query: "flag" }), [
      ["Paused", "pause-old", "pause-new"],
    ]);
  },
);

nodeTest(
  "formatModelForBudget preserves model IDs when long or colliding providers exceed the budget",
  () => {
    const gateway = row("gw", "running", {
      provider: "cloudflare-ai-gateway",
      model: "gpt-6.3-astra",
    });
    const rotate = row("rot", "running", {
      provider: "chatgpt-rotate",
      model: "gpt-6.3-astra",
    });
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 18, compact: true, forceProvider: false }),
      "gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 40, compact: false, forceProvider: true }),
      "cloudflare-ai-gateway/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 24, compact: true, forceProvider: true }),
      "cloudflare/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 22, compact: true, forceProvider: true }),
      "cloudfl…/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(rotate, { maxWidth: 24, compact: true, forceProvider: true }),
      "chatgpt/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 12, compact: true, forceProvider: true }),
      "gpt-6.3-astra",
    );
    const peers = new Set(["cloudflare-ai-gateway", "cloudflare-workers"]);
    assert.equal(
      formatModelForBudget(gateway, {
        maxWidth: 22,
        compact: true,
        forceProvider: true,
        peerProviders: peers,
      }),
      "cag/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(
        row("wk", "running", { provider: "cloudflare-workers", model: "gpt-6.3-astra" }),
        { maxWidth: 22, compact: true, forceProvider: true, peerProviders: peers },
      ),
      "cw/gpt-6.3-astra",
    );
  },
);

nodeTest("Pi fuzzy matches keep relevance order within the selected tab", () => {
  const rows = [
    row("new", "running", { name: "Revisit contracts", createdAt: 20 }),
    row("old", "running", { name: "Rvct", createdAt: 10 }),
    row("other"),
    row("settled", "completed", { name: "Rvct" }),
  ];
  assert.deepEqual(
    groups(rows, "active", {
      query: "rvct",
      fuzzyMatch: (items, query) => tui.fuzzyFilter([...items], query, rowSearchText),
    }),
    [["Running", "old", "new"]],
  );
});

nodeTest("duplicate names and cross-provider model collisions are independent", () => {
  const local = row("one", "running", { name: "Audit", provider: "local", model: "local/alpha" });
  const hosted = row("two", "running", { name: "Build", model: "hosted/alpha" });
  const unique = row("three", "running", { name: "Audit", provider: "hosted", model: "beta" });
  const rows = [
    local,
    hosted,
    unique,
    row("four", "running", { provider: "hosted", model: "beta" }),
  ];
  assert.deepEqual(duplicateNames(rows), new Set(["Audit"]));
  const conflicts = conflictingModels(rows);
  assert.deepEqual(conflicts, new Set(["alpha"]));
  const compact = { compact: true, forceProvider: conflicts.has("alpha") };
  assert.equal(formatModelLabel(local, compact), "local/alpha");
  assert.equal(formatModelLabel(hosted, compact), "hosted/alpha");
  assert.equal(formatModelLabel(unique, { compact: true, forceProvider: false }), "beta");
  assert.equal(formatModelLabel(unique, { compact: false, forceProvider: false }), "hosted/beta");
});

nodeTest("each live model field supersedes only its own launch value, including in search", () => {
  const launch = row("review", "running", { provider: "local", model: "alpha", thinking: "high" });
  const live = { ...launch, liveProvider: "hosted", liveModel: "beta", liveThinking: "xhigh" };
  assert.deepEqual(
    [effectiveProvider(live), effectiveModel(live), effectiveThinking(live)],
    ["hosted", "beta", "xhigh"],
  );
  assert.deepEqual(formatThinkingBadge(live), { text: "xhigh", color: "thinkingXhigh" });
  assert.deepEqual(groups([live], "active", { query: "hosted beta xhigh" }), [
    ["Running", "review"],
  ]);
  assert.deepEqual(groups([live], "active", { query: "alpha" }), []);
  for (const fallback of [
    launch,
    { ...launch, liveProvider: "", liveModel: "", liveThinking: "" },
  ]) {
    assert.deepEqual(
      [effectiveProvider(fallback), effectiveModel(fallback), effectiveThinking(fallback)],
      ["local", "alpha", "high"],
    );
  }
});

nodeTest(
  "thinking badges use native theme colors and persistent mode overrides fixed effort",
  () => {
    for (const [thinking, color] of Object.entries({
      off: "thinkingOff",
      minimal: "thinkingMinimal",
      low: "thinkingLow",
      medium: "thinkingMedium",
      high: "thinkingHigh",
      xhigh: "thinkingXhigh",
      max: "thinkingMax",
    })) {
      assert.deepEqual(formatThinkingBadge(row("run", "running", { thinking })), {
        text: thinking,
        color,
      });
    }
    assert.deepEqual(
      formatThinkingBadge(row("run", "running", { persistent: true, liveThinking: "max" })),
      { text: "pers", color: "accent" },
    );
    assert.equal(formatThinkingBadge(row("run")), undefined);
  },
);

nodeTest("status glyphs distinguish pauses, waiting, errors and cancellations", () => {
  const rows = [
    row("live"),
    row("paused", "running", { paused: "approval" }),
    row("idle", "running", { waitingCount: 2 }),
    row("ok", "completed"),
    row("error", "failed"),
    row("lost", "interrupted"),
    row("missing", "unavailable"),
    row("stop", "stopped"),
  ];
  assert.deepEqual(rows.map(statusGlyph), [
    { glyph: "…", color: "warning", label: "running" },
    { glyph: "…", color: "warning", label: "paused" },
    { glyph: "…", color: "muted", label: "waiting" },
    { glyph: "✓", color: "success", label: "done" },
    { glyph: "✗", color: "error", label: "failed" },
    { glyph: "✗", color: "warning", label: "interrupted" },
    { glyph: "✗", color: "error", label: "unavailable" },
    { glyph: "⊘", color: "muted", label: "cancelled" },
  ]);
});

nodeTest("compact time displays live age, then freezes duration at settlement", () => {
  assert.deepEqual(
    [-1, 59_999, 60_000, 61_999, 3_600_000, 3_661_000, 86_400_000, Number.NaN].map(
      formatCompactDuration,
    ),
    ["0s", "59s", "1m", "1m1s", "1h", "1h1m", "1d", ""],
  );
  assert.equal(formatAgeOrDuration(row("live"), now), "1m");
  const done = row("done", "completed", { endedAt: now - 20_000 });
  assert.equal(formatAgeOrDuration(done, now), "40s");
  assert.equal(formatAgeOrDuration({ ...done, elapsedMs: 3000 }, now), "3s");
  assert.equal(formatAgeOrDuration(row("lost", "interrupted"), now), "1m ago");
  assert.equal(formatAgeOrDuration(row("missing", "unavailable", { createdAt: 0 }), now), "");
});

nodeTest(
  "cost suppresses missing or nonpositive amounts and cwd shortens only a true home prefix",
  () => {
    assert.deepEqual([undefined, Number.NaN, -1, 0, 1.2, 12.349].map(formatCost), [
      "",
      "",
      "",
      "",
      "$1.20",
      "$12.35",
    ]);
    assert.equal(shortenCwd("/home/dev", "/home/dev/"), "~");
    assert.equal(shortenCwd("/home/dev/code", "/home/dev"), "~/code");
    assert.equal(shortenCwd("/home/develop/code", "/home/dev"), "/home/develop/code");
    assert.equal(shortenCwd("C:\\Users\\dev\\repo", "C:\\Users\\dev"), "~\\repo");
    assert.equal(shortenCwd(undefined), "");
  },
);

function fixture(t: TestContext, onActivity?: () => void) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "obs-"));
  const store = new ObserverStore({ base, owner: "parent", onUpdate: () => undefined, onActivity });
  store.setActivityLimit(0);
  t.after(() => {
    store.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, store };
}

function saveRun(base: string, id: string, createdAt: number): string {
  const dir = path.join(base, id);
  const launch: Launch = {
    ...usageLaunch(path.join(dir, "session.jsonl")),
    id,
    rootId: id,
    sessionId: `session-${id}`,
    createdAt,
    provider: "hosted",
    model: "alpha",
    thinking: "high",
    readOnly: true,
    context: "fork",
    cwd: base,
  };
  write(path.join(dir, "launch.json"), launch);
  return dir;
}

function saveActor(base: string, id: string, createdAt: number): string {
  const dir = saveRun(base, id, createdAt);
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: id });
  return dir;
}

nodeTest(
  "inventory keeps failures, All keeps completions, and only live or unavailable runs reach the strip",
  async (t) => {
    const { base, store } = fixture(t);
    const failed = saveRun(base, "failed", 100);
    write(path.join(failed, "result.json"), {
      id: "failed",
      owner: "parent",
      status: "failed",
      endedAt: 5000,
      telemetry: { turns: 7, compactions: 2, costUsd: 1.25 },
      error: "Build failed",
    });
    const completed = saveRun(base, "completed", 200);
    write(path.join(completed, "result.json"), {
      id: "completed",
      owner: "parent",
      status: "completed",
      endedAt: 6000,
    });
    saveActor(base, "live", 50);
    write(path.join(base, "broken", "launch.json"), { version: 1 });
    await store.scanNow();
    assert.equal(store.totalCount(), 4);
    assert.deepEqual(
      store.allRows().map((item) => item.status),
      ["running", "completed", "failed", "unavailable"],
    );
    assert.deepEqual(
      store.inventory().map((item) => item.id),
      ["live", "failed", "broken"],
    );
    assert.deepEqual(
      store.strip().map((item) => item.id),
      ["live", "broken"],
    );
    assert.partialDeepStrictEqual(store.row("failed"), {
      provider: "hosted",
      model: "alpha",
      thinking: "high",
      readOnly: true,
      context: "fork",
      cwd: base,
      turns: 7,
      compactions: 2,
      costUsd: 1.25,
      error: "Build failed",
      elapsedMs: 4900,
    });
    fs.rmSync(completed, { recursive: true });
    await store.scanNow();
    assert.equal(store.totalCount(), 3);
    assert.equal(store.row("completed"), undefined);
  },
);

nodeTest(
  "details distinguish an unscanned actor from a lost run and read fresh diagnostics without rescanning",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveActor(base, "active", 100);
    saveRun(base, "lost", 200);
    write(path.join(dir, "telemetry.json"), { turns: 13, compactions: 1, costUsd: 0.42 });
    write(path.join(dir, "escalation.json"), {
      id: "pause",
      runId: "active",
      owner: "parent",
      at: 300,
      pauseNumber: 2,
      kind: "final_diff",
      summary: "Review deletion",
      changedFiles: ["old.ts"],
      diffExcerpt: "-old",
      diffDigest: "digest",
      since: "launch",
      steers: 1,
    });
    const scan = store.scanNow();
    assert.equal(store.checking(), true);
    assert.equal(store.totalCount(), 2);
    assert.equal(store.row("active"), undefined);
    assert.equal(store.details("active")?.row.status, "running");
    assert.equal(store.details("lost")?.row.status, "interrupted");
    await scan;
    assert.equal(store.ready, true);
    assert.partialDeepStrictEqual(store.row("active"), {
      live: true,
      status: "running",
      turns: 13,
      costUsd: 0.42,
      paused: "paused: final diff check #2, 1 steer",
      pauseKind: "final_diff",
      pauseNumber: 2,
      pauseSummary: "Review deletion",
      pauseSteers: 1,
      pauseFiles: 1,
    });
    const before = store.details("active");
    assert.equal(before?.escalation?.diffExcerpt, "-old");
    assert.equal(before.outputBytes, undefined);
    assert.equal(before.waiting, undefined);
    const outputFile = path.join(dir, "output.txt");
    fs.writeFileSync(outputFile, "雪😀\n");
    write(path.join(dir, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    write(path.join(dir, "wake-failure.json"), { at: 500, reason: "Missing session" });
    write(path.join(dir, "judge-checkpoints.json"), {
      version: 1,
      checkpoints: [
        {
          at: 600,
          judge: "skeptic",
          outcome: "flagged",
          model: "reviewer",
          blockingCount: 1,
          noteCount: 2,
          droppedUngrounded: 0,
        },
        { at: 700, judge: "sentinel", outcome: "unavailable", error: "Timeout" },
      ],
    });
    write(path.join(dir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note",
          runId: "active",
          owner: "parent",
          at: 800,
          model: "reviewer",
          findings: [],
          summary: "Inspect migrations",
        },
      ],
    });
    const after = store.details("active");
    assert.ok(after);
    assert.equal(after.outputFile, outputFile);
    assert.equal(after.outputBytes, 8);
    assert.equal(after.wakeFailure, "Missing session");
    assert.deepEqual(after.waiting?.work, [{ id: "build", description: "Running CI" }]);
    assert.deepEqual(
      after.judgeCheckpoints?.map(({ kind, verdict, summary }) => [kind, verdict, summary]),
      [
        ["skeptic", "flagged", "reviewer (1 blocking, 2 note)"],
        ["sentinel", "unavailable", "Timeout"],
      ],
    );
    assert.deepEqual(after.overseerNotes, ["[reviewer] Inspect migrations"]);
  },
);

nodeTest(
  "malformed optional JSON degrades per run without aborting batch commits or details()",
  async (t) => {
    const { base, store } = fixture(t);
    const activeDir = saveActor(base, "active-corrupt", 100);
    const doneDir = saveRun(base, "completed-sibling", 200);
    write(path.join(doneDir, "result.json"), {
      id: "completed-sibling",
      owner: "parent",
      status: "completed",
      endedAt: 5000,
    });
    fs.writeFileSync(path.join(activeDir, "waiting.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "escalation.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "telemetry.json"), "{broken json");
    await store.scanNow();
    assert.equal(store.error(), "");
    assert.equal(store.row("active-corrupt")?.status, "running");
    assert.equal(store.row("active-corrupt")?.waitingCount, undefined);
    assert.equal(store.row("active-corrupt")?.paused, undefined);
    assert.equal(store.row("completed-sibling")?.status, "completed");

    fs.writeFileSync(path.join(activeDir, "overseer-notes.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "wake-failure.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "judge-unavailable.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "judge-checkpoints.json"), "{broken json");
    const snapshot = store.details("active-corrupt");
    assert.ok(snapshot);
    assert.equal(snapshot.row.status, "running");
    assert.equal(snapshot.waiting, undefined);
    assert.equal(snapshot.escalation, undefined);
    assert.equal(snapshot.overseerNotes, undefined);
    assert.equal(snapshot.wakeFailure, undefined);
    assert.equal(snapshot.judgeUnavailable, undefined);
    assert.equal(snapshot.judgeCheckpoints, undefined);
  },
);

const plainTheme: ObserverTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
  inverse: (text) => text,
};

function makeRoster(rows: readonly ObserverRow[], selected: string) {
  const roster = new RosterList({
    theme: plainTheme,
    onSelect: () => undefined,
    onFocusInspector: () => undefined,
    onToggleGroup: () => undefined,
  });
  const baseState = {
    groups: [{ key: "running", label: "Running", rows }],
    selected,
    collapsedGroups: new Set<string>(),
    focused: true,
    checking: false,
    loadedCount: rows.length,
    totalCount: rows.length,
    now,
    emptyMessage: "Empty",
  };
  return { roster, baseState };
}

nodeTest(
  "RosterList enables 2-line rows when zoomed at medium width and preserves model + thinking badge on paused rows",
  () => {
    const paused = row("paused", "running", {
      name: "Reviewer",
      paused: "paused: reviewer flag #1",
      provider: "chatgpt-rotate",
      model: "gpt-6.3-astra",
      thinking: "high",
    });
    const { roster, baseState } = makeRoster([paused], "paused");
    roster.update({
      ...baseState,
      breakpoint: "medium",
      zoomed: false,
      bodyHeight: 40,
    });
    const oneLine = roster.render(94);
    assert.equal(oneLine.length, 2);

    roster.update({
      ...baseState,
      breakpoint: "medium",
      zoomed: true,
      bodyHeight: 40,
    });
    const twoLine = roster.render(94);
    assert.equal(twoLine.length, 3);
    assert.match(twoLine[2] ?? "", /chatgpt-rotate\/gpt-6\.3-astra/);
    assert.match(twoLine[2] ?? "", /high/);

    roster.update({
      ...baseState,
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 30,
    });
    const wideSplit = roster.render(62);
    assert.equal(wideSplit.length, 3);
    assert.match(wideSplit[2] ?? "", /gpt-6\.3-astra/);
    assert.match(wideSplit[2] ?? "", /high/);
  },
);

nodeTest("RosterList keeps the selected row revealed across 58 -> 94 -> 150 -> 58 resizes", () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(`run-${String(index).padStart(2, "0")}`, "running", { name: `worker-${index}` }),
  );
  const target = "run-15";
  const { roster, baseState } = makeRoster(rows, target);
  const steps: readonly { width: number; breakpoint: "narrow" | "medium" | "wide"; vh: number }[] =
    [
      { width: 58, breakpoint: "narrow", vh: 10 },
      { width: 94, breakpoint: "medium", vh: 10 },
      { width: 150, breakpoint: "wide", vh: 22 },
      { width: 58, breakpoint: "narrow", vh: 10 },
    ];
  for (const step of steps) {
    roster.getContentWidth(step.width);
    roster.update({
      ...baseState,
      breakpoint: step.breakpoint,
      zoomed: false,
      bodyHeight: step.vh,
    });
    const lines = roster.render(step.width);
    roster.updateLayout(lines.length, step.vh, () => undefined);
    const visible = lines.slice(roster.scrollTop, roster.scrollTop + step.vh);
    assert.ok(
      visible.some((line) => line.includes("◉") && line.includes("worker-15")),
      `expected worker-15 visible at width=${step.width} scrollTop=${roster.scrollTop}`,
    );
  }
});

nodeTest("DetailsDrawer uses singular and plural units for turns and compactions", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  const baseLaunch = usageLaunch("/tmp/session.jsonl");
  const snapshot = (turns: number, compactions: number): RunDetailsSnapshot => ({
    launch: baseLaunch,
    row: row("r1", "completed", { turns, compactions }),
  });
  drawer.update(snapshot(1, 1), now);
  const singularText = drawer.render(100).join("\n");
  assert.match(singularText, /\b1 turn\b/);
  assert.match(singularText, /\b1 compaction\b/);

  drawer.update(snapshot(2, 3), now);
  const pluralText = drawer.render(100).join("\n");
  assert.match(pluralText, /\b2 turns\b/);
  assert.match(pluralText, /\b3 compactions\b/);
});

nodeTest(
  "raising and lowering the activity limit connects and releases the next live peer",
  { timeout: 5000 },
  async (t) => {
    const updated = Promise.withResolvers<undefined>();
    const { base, store } = fixture(t, () => updated.resolve(undefined));
    const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
    process.env.PI_INTERCOM_RUNTIME_DIR = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = previous;
      }
    });
    saveActor(base, "first", 200);
    saveActor(base, "second", 100);
    const socketPath = preparePrivateSocketPath(agentObservationSocketPath("second"));
    const connected = Promise.withResolvers<net.Socket>();
    const server = net.createServer((socket) => {
      socket.resume();
      connected.resolve(socket);
    });
    t.after(() => {
      server.close();
    });
    server.listen(socketPath);
    await once(server, "listening");
    fs.chmodSync(socketPath, 0o600);
    store.setActivityLimit(1);
    await store.scanNow();
    // A second scan projects any existing peer, including one still connecting.
    await store.scanNow();
    assert.equal(store.row("second")?.activity, undefined);
    store.setActivityLimit(2);
    const socket = await connected.promise;
    writeMessage(socket, {
      t: "snapshot",
      v: 1,
      generation: "second",
      rootId: "second",
      sessionId: "session-second",
      seq: 0,
      leafId: null,
      activity: {
        phase: "Working",
        tools: ["read"],
        provider: "local",
        model: "beta",
        thinking: "xhigh",
      },
    });
    await updated.promise;
    assert.partialDeepStrictEqual(store.row("second"), {
      activity: "Working · read",
      runningTools: 1,
      liveProvider: "local",
      liveModel: "beta",
      liveThinking: "xhigh",
    });
    const closed = once(socket, "close");
    store.setActivityLimit(1);
    await closed;
    await store.scanNow();
    assert.equal(store.row("second")?.liveThinking, undefined);
  },
);

const { actionRow, packedHints } = createTuiActions(tui);

function mouse(
  component: tui.Component,
  type: tui.TuiMouseEventType,
  x: number,
  width: number,
  y = 0,
  button: tui.TuiMouseButton = "left",
) {
  return component.handleMouse?.({
    type,
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

nodeTest(
  "row taps select on press and open once on click, including in the final padded column",
  () => {
    const actions: string[] = [];
    const target = actionRow(new tui.TruncatedText("Run"), {
      onPress: () => actions.push("select"),
      onClick: () => actions.push("open"),
    });
    assert.deepEqual(target.render(12), ["Run         "]);
    for (const x of [0, 11]) {
      actions.length = 0;
      assert.equal(mouse(target, "press", x, 12)?.handled, true);
      mouse(target, "release", x, 12);
      assert.deepEqual(actions, ["select"]);
      assert.equal(mouse(target, "click", x, 12)?.handled, true);
      assert.deepEqual(actions, ["select", "open"]);
    }
  },
);

nodeTest("leaving the row cancels a tap; the next valid tap still works", () => {
  let opens = 0;
  const target = actionRow(new tui.TruncatedText("Run"), {
    onClick: () => {
      opens++;
    },
  });
  mouse(target, "press", 1, 12);
  mouse(target, "drag", 1, 12, 1);
  mouse(target, "release", 1, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 0);
  mouse(target, "press", 1, 12);
  mouse(target, "release", 12, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 0);
  mouse(target, "click", -1, 12);
  mouse(target, "click", 12, 12);
  mouse(target, "click", 1, 12, 1);
  mouse(target, "click", 1, 12, 0, "right");
  assert.equal(opens, 0);
  mouse(target, "press", 1, 12);
  mouse(target, "release", 1, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 1);
});

nodeTest("a synthesized click survives a roster rebuild between press and release", () => {
  const actions: string[] = [];
  const previous = actionRow(new tui.TruncatedText("Run"), {
    onPress: () => actions.push("select"),
    onClick: () => actions.push("stale"),
  });
  assert.equal(mouse(previous, "press", 3, 12)?.render, true);
  const rebuilt = actionRow(new tui.TruncatedText("Selected"), {
    onClick: () => actions.push("open"),
  });
  mouse(rebuilt, "release", 3, 12);
  mouse(rebuilt, "click", 3, 12);
  assert.deepEqual(actions, ["select", "open"]);
});

nodeTest("packed hints skip oversized actions and hit only the displayed terminal columns", () => {
  const actions: string[] = [];
  const hints = [
    { text: "View", display: "\u001b[1m看\u001b[0m", action: () => actions.push("view") },
    { text: "Show details", action: () => actions.push("details") },
    { text: "Go", action: () => actions.push("go") },
  ];
  const render = (width: number) =>
    packedHints(hints, { width }).render(width).map(tui.stripTerminalSequences);
  assert.deepEqual(render(1), [" "]);
  assert.deepEqual(render(6), ["看    "]);
  assert.deepEqual(render(7), ["看 · Go"]);
  const target = packedHints(hints, { width: 10 });
  assert.deepEqual(target.render(10).map(tui.stripTerminalSequences), ["看 · Go   "]);
  const columns = ["view", "view", "", "", "", "go", "go", "", "", ""];
  for (const [x, expected] of columns.entries()) {
    mouse(target, "press", x, 10);
    mouse(target, "release", x, 10);
    mouse(target, "click", x, 10);
    assert.deepEqual(actions.splice(0), expected === "" ? [] : [expected], `column ${x}`);
  }
  mouse(target, "press", 0, 10);
  mouse(target, "release", 5, 10);
  mouse(target, "click", 5, 10);
  mouse(target, "click", 0, 10, 0, "right");
  assert.deepEqual(actions, []);
});
