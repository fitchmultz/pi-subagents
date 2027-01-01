import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { DetailsDrawer } from "../../src/agent/observe-details.ts";
import { syncLiveSets } from "../../src/agent/observe-keymap.ts";
import {
  breakpointOf,
  conflictingModels,
  duplicateNames,
  effectiveModel,
  effectiveProvider,
  effectiveThinking,
  formatAgeOrDuration,
  formatCompactDuration,
  formatCost,
  formatModelForBudget,
  formatModelLabel,
  formatThinkingBadge,
  shortenCwd,
  statusGlyph,
  tabCounts,
} from "../../src/agent/observe-model.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { groups, now, plainTheme, row } from "../support/agent-observe-model.ts";

nodeTest("the roster changes layout at 72 and 120 columns", () => {
  assert.deepEqual([71, 72, 119, 120].map(breakpointOf), ["narrow", "medium", "medium", "wide"]);
});

nodeTest(
  "Active shows live runs and keeps in-view settlements separate from unavailable runs",
  () => {
    const rows = [
      row("waiting-old", "running", { waitingCount: 1, createdAt: 10 }),
      row("running-old", "running", { createdAt: 20 }),
      row("unreadable", "unavailable", { createdAt: 0 }),
      row("finished", "completed"),
      row("failed", "failed"),
      row("interrupted", "interrupted", { endedAt: now - 1 }),
      row("waiting-new", "running", { waitingCount: 2, createdAt: 50 }),
      row("running-new", "running", { waitingCount: 0, createdAt: 60 }),
      row("cancelled", "stopped", { endedAt: now - 1 }),
      row("other", "stopped"),
    ];
    assert.deepEqual(groups(rows, "active"), [
      ["Running", "running-new", "running-old"],
      ["Waiting", "waiting-new", "waiting-old"],
    ]);
    const pinnedSettledIds = new Set([
      "finished",
      "failed",
      "interrupted",
      "cancelled",
      "unreadable",
    ]);
    assert.deepEqual(groups(rows, "active", { pinnedSettledIds }), [
      ["Running", "running-new", "running-old"],
      ["Waiting", "waiting-new", "waiting-old"],
      ["Unavailable", "unreadable"],
      ["Finished", "cancelled", "interrupted", "failed", "finished"],
    ]);
    assert.deepEqual(tabCounts(rows, 83), { active: 4, issues: 3, all: 83 });
    assert.deepEqual(tabCounts(rows, 0), { active: 4, issues: 3, all: 10 });
  },
);

nodeTest("Issues groups unavailable, failed, and interrupted runs newest first", () => {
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
  ];
  assert.deepEqual(groups(rows, "issues"), [
    ["Unavailable", "missing-new", "missing-old"],
    ["Failed", "error-new", "error-old"],
    ["Interrupted", "lost-new", "lost-old"],
  ]);
});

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
    ["Active", "long-lived"],
    ["Today", "latest", "early"],
    ["Yesterday", "cancelled"],
    ["2025-11-30", "older"],
    ["2025-02-03", "oldest"],
    ["Unavailable", "unknown"],
  ]);
});

nodeTest(
  "search combines case-insensitive terms across identity, model, error, and directory fields",
  () => {
    const rows = [
      row("a91bc", "running", {
        name: "Reviewer",
        provider: "Anthropic",
        model: "Sonnet",
        thinking: "xhigh",
        cwd: "/projects/ledger",
        mode: "persistent · 2m elapsed",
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
      "edger",
      "  SONNET   reviewer  ",
      "anthropic/sonnet persistent",
    ]) {
      assert.deepEqual(groups(rows, "all", { query }), [["Active", "a91bc"]], query);
    }
    assert.deepEqual(groups(rows, "all", { query: "compiler" }), [["Today", "broken"]]);
    assert.deepEqual(groups(rows, "all", { query: "compiler ledger" }), []);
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
    const neon = row("neon", "running", { provider: "google", model: "gemini-4-neon" });
    const workers = row("wk", "running", {
      provider: "cloudflare-workers",
      model: "gpt-6.3-astra",
    });
    const peers = new Set(["cloudflare-ai-gateway", "cloudflare-workers"]);

    const cases: readonly (readonly [
      typeof gateway,
      Parameters<typeof formatModelForBudget>[1],
      string,
    ])[] = [
      [neon, { maxWidth: 20, compact: false, forceProvider: false }, "google/gemini-4-neon"],
      [neon, { maxWidth: 17, compact: false, forceProvider: false }, "gemini-4-neon"],
      [gateway, { maxWidth: 18, compact: false, forceProvider: true }, "clo…/gpt-6.3-astra"],
      [gateway, { maxWidth: 18, compact: true, forceProvider: false }, "gpt-6.3-astra"],
      [
        gateway,
        { maxWidth: 40, compact: false, forceProvider: true },
        "cloudflare-ai-gateway/gpt-6.3-astra",
      ],
      [gateway, { maxWidth: 24, compact: true, forceProvider: true }, "cloudflare/gpt-6.3-astra"],
      [gateway, { maxWidth: 22, compact: true, forceProvider: true }, "cloudfl…/gpt-6.3-astra"],
      [rotate, { maxWidth: 24, compact: true, forceProvider: true }, "chatgpt/gpt-6.3-astra"],
      [gateway, { maxWidth: 12, compact: true, forceProvider: true }, "c…/gpt-6.3-astra"],
      [
        gateway,
        { maxWidth: 22, compact: true, forceProvider: true, peerProviders: peers },
        "cag/gpt-6.3-astra",
      ],
      [
        workers,
        { maxWidth: 22, compact: true, forceProvider: true, peerProviders: peers },
        "cw/gpt-6.3-astra",
      ],
    ];
    for (const [target, options, expected] of cases) {
      assert.equal(formatModelForBudget(target, options), expected);
    }
  },
);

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
  assert.deepEqual(conflicts, new Map([["alpha", new Set(["local", "hosted"])]]));
  const compact = { compact: true, forceProvider: conflicts.has("alpha") };
  assert.equal(formatModelLabel(local, compact), "local/alpha");
  assert.equal(formatModelLabel(hosted, compact), "hosted/alpha");
  assert.equal(formatModelLabel(unique, { compact: true, forceProvider: false }), "beta");
  assert.equal(formatModelLabel(unique, { compact: false, forceProvider: false }), "hosted/beta");
});

nodeTest(
  "Fireworks resource IDs shorten under provider aliases without losing model identity",
  () => {
    const resource = "accounts/sandbox-team/routers/review-engine";
    const provider = "local-review";
    const selector = `${provider}/${resource}`;
    const routed = row("route", "running", { provider, model: selector });
    const model = row("model", "running", {
      model: "hosted/accounts/another-team/models/review-engine",
    });
    const deployment = row("deployment", "running", {
      provider,
      model: "accounts/sandbox-team/deployments/review-engine",
    });
    const namespaced = row("namespace", "running", {
      provider,
      model: `${provider}/accounts/sandbox-team/catalog/review-engine`,
    });
    const compact = { compact: true, forceProvider: false };
    assert.equal(formatModelLabel(routed, compact), "review-engine");
    assert.equal(formatModelLabel(model, compact), "review-engine");
    assert.equal(formatModelLabel(deployment, compact), "review-engine");
    assert.equal(
      formatModelLabel(namespaced, compact),
      "accounts/sandbox-team/catalog/review-engine",
    );
    assert.deepEqual(
      conflictingModels([routed, model, deployment, namespaced]),
      new Map([["review-engine", new Set([provider, "hosted"])]]),
    );
    assert.equal(
      formatModelLabel(routed, { ...compact, forceProvider: true }),
      "local-review/review-engine",
    );
    assert.equal(
      formatModelLabel(model, { ...compact, forceProvider: true }),
      "hosted/review-engine",
    );
    const drawer = new DetailsDrawer({ theme: plainTheme });
    drawer.update(
      { launch: { ...usageLaunch("/tmp/session.jsonl"), provider, model: resource }, row: routed },
      now,
    );
    assert.ok(drawer.render(100).join("\n").includes(selector));
  },
);

nodeTest("each live model field supersedes only its own launch value, including in search", () => {
  const launch = row("review", "running", { provider: "local", model: "alpha", thinking: "high" });
  const live = { ...launch, liveProvider: "hosted", liveModel: "beta", liveThinking: "xhigh" };
  assert.deepEqual(
    [effectiveProvider(live), effectiveModel(live), effectiveThinking(live)],
    ["hosted", "beta", "xhigh"],
  );
  assert.deepEqual(formatThinkingBadge(live), { text: "xhigh", color: "thinkingXhigh" });
  const lowerEffort = row("other", "running", {
    provider: "hosted",
    model: "beta",
    thinking: "high",
  });
  assert.deepEqual(groups([live, lowerEffort], "active", { query: "hosted beta xhigh" }), [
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
    assert.equal(formatThinkingBadge(row("run", "running", { thinking: "off" })), undefined);
  },
);

nodeTest("status glyphs distinguish running, waiting, settlement, and cancellation", () => {
  const rows = [
    row("live"),
    row("idle", "running", { waitingCount: 2 }),
    row("ok", "completed"),
    row("error", "failed"),
    row("lost", "interrupted"),
    row("missing", "unavailable"),
    row("stop", "stopped"),
  ];
  assert.deepEqual(rows.map(statusGlyph), [
    { glyph: "…", color: "warning", label: "running" },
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
  "cost suppresses nonpositive amounts and shortenCwd normalizes home prefixes without abbreviating roots",
  () => {
    assert.deepEqual([undefined, Number.NaN, -1, 0, 1.2, 12.349].map(formatCost), [
      "",
      "",
      "",
      "",
      "$1.20",
      "$12.35",
    ]);
    const cwdCases: readonly (readonly [string | undefined, string | undefined, string])[] = [
      ["/home/dev", "/home/dev/", "~"],
      ["/home/dev/code", "/home/dev", "~/code"],
      ["/home/dev/code", "/home/dev///", "~/code"],
      ["/home/develop/code", "/home/dev", "/home/develop/code"],
      ["C:\\Users\\dev\\repo", "C:\\Users\\dev", "~\\repo"],
      ["C:\\Users\\dev\\repo", "C:\\Users\\dev\\\\", "~\\repo"],
      ["C:\\code", "C:\\", "C:\\code"],
      ["/code", "///", "/code"],
      [undefined, undefined, ""],
    ];
    for (const [cwd, home, expected] of cwdCases) {
      assert.equal(shortenCwd(cwd, home), expected);
    }
  },
);

nodeTest("out-of-range timestamps go to Earlier and never break Details", () => {
  const invalid = row("bad-time", "completed", { createdAt: 1e20, endedAt: 1e20 });
  assert.deepEqual(groups([invalid], "all"), [["Earlier", "bad-time"]]);
  const drawer = new DetailsDrawer({ theme: plainTheme });
  drawer.update(
    {
      launch: { ...usageLaunch("/tmp/session.jsonl"), createdAt: invalid.createdAt },
      row: invalid,
    },
    now,
  );
  const text = drawer.render(80).join("\n");
  assert.match(text, /Identity & Lineage/u);
  assert.doesNotMatch(text, /Started:|Ended:/u);
});

nodeTest("live and pinned inventories release disappeared run IDs", () => {
  const seen = new Set(["still-live", "settled", "removed-live"]);
  const pinned = new Set(["removed-pinned", "back-live"]);
  syncLiveSets([row("still-live"), row("settled", "completed"), row("back-live")], seen, pinned);
  assert.deepEqual(seen, new Set(["still-live", "back-live"]));
  assert.deepEqual(pinned, new Set(["settled"]));
});
