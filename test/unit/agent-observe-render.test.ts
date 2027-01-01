import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { Card } from "../../src/agent/observe-card.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { RosterList } from "../../src/agent/observe-list.ts";
import type { ObserverRow, ObserverTheme } from "../../src/agent/observe-model.ts";
import { now, plainTheme, row, VirtualTerminal } from "../support/agent-observe-model.ts";

function makeRoster(
  rows: readonly ObserverRow[],
  selected: string,
  theme: ObserverTheme = plainTheme,
) {
  const roster = new RosterList({
    theme,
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
  "RosterList enables 2-line rows when zoomed at medium width and preserves model and thinking badges",
  () => {
    const running = row("running", "running", {
      name: "Reviewer",
      provider: "chatgpt-rotate",
      model: "gpt-6.3-astra",
      thinking: "high",
    });
    const { roster, baseState } = makeRoster([running], "running");
    roster.update({ ...baseState, breakpoint: "medium", zoomed: false, bodyHeight: 40 });
    assert.equal(roster.render(94).length, 2);

    roster.update({ ...baseState, breakpoint: "medium", zoomed: true, bodyHeight: 40 });
    const twoLine = roster.render(94);
    assert.equal(twoLine.length, 3);
    assert.match(twoLine[2] ?? "", /chatgpt-rotate\/gpt-6\.3-astra/);
    assert.match(twoLine[2] ?? "", /high/);

    roster.update({ ...baseState, breakpoint: "wide", zoomed: false, bodyHeight: 30 });
    const wideSplit = roster.render(62);
    assert.equal(wideSplit.length, 3);
    assert.match(wideSplit[2] ?? "", /gpt-6\.3-astra/);
    assert.match(wideSplit[2] ?? "", /high/);
  },
);

nodeTest(
  "RosterList keeps the selected row revealed across 58 -> 94 -> 150 -> 58 resizes and viewport shrink",
  () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      row(`run-${String(index).padStart(2, "0")}`, "running", { name: `worker-${index}` }),
    );
    const { roster, baseState } = makeRoster(rows, "run-15");
    const steps: readonly {
      width: number;
      breakpoint: "narrow" | "medium" | "wide";
      vh: number;
    }[] = [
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

    for (const index of [10, 19]) {
      roster.update({
        ...baseState,
        selected: `run-${String(index).padStart(2, "0")}`,
        breakpoint: "narrow",
        zoomed: false,
        bodyHeight: 8,
      });
      const lines = roster.render(58);
      for (const height of [8, 4]) {
        roster.updateLayout(lines.length, height, () => undefined);
        const visible = lines.slice(roster.scrollTop, roster.scrollTop + height);
        assert.ok(visible.some((line) => line.includes("◉") && line.includes(`worker-${index}`)));
      }
    }
  },
);

nodeTest(
  "RosterList reserves the scrollbar column for overflow and wrapped checking footers",
  () => {
    const { roster, baseState } = makeRoster([row("live")], "live");
    const narrow = { ...baseState, breakpoint: "narrow" as const, zoomed: false, bodyHeight: 2 };
    roster.update(narrow);
    roster.updateLayout(roster.render(20).length, 2, () => undefined);
    assert.equal(roster.getContentWidth(20), 20);
    roster.update({ ...narrow, checking: true, totalCount: 50 });
    assert.equal(roster.getContentWidth(20), 19);

    const many = makeRoster(
      Array.from({ length: 20 }, (_, index) => row(`many-${index}`, "running")),
      "many-0",
    );
    many.roster.update({ ...many.baseState, breakpoint: "narrow", zoomed: false, bodyHeight: 10 });
    many.roster.updateLayout(many.roster.render(40).length, 10, () => undefined);
    assert.equal(many.roster.getContentWidth(40), 39, "scrollbar reserves the right column");
  },
);

nodeTest(
  "RosterList truncation preserves ANSI colors and keeps selectedBg continuous across SGR resets",
  () => {
    const bgOpen = "\u001b[48;5;238m";
    const bgClose = "\u001b[49m";
    const ansiTheme: ObserverTheme = {
      fg: (color, text) => {
        if (color === "accent") {
          return `\u001b[38;2;0;128;255m${text}\u001b[39m`;
        }
        if (color === "warning") {
          return `\u001b[38;5;49m${text}\u001b[39m`;
        }
        return `\u001b[90m${text}\u001b[39m`;
      },
      bg: (_color, text) => `${bgOpen}${text}${bgClose}`,
      bold: (text) => `\u001b[1m${text}\u001b[22m`,
      italic: (text) => `\u001b[3m${text}\u001b[23m`,
      inverse: (text) => `\u001b[7m${text}\u001b[27m`,
    };

    const narrowRows = [
      row("sel", "running", { name: "very-long-selected-worker-name" }),
      row("unsel", "running", { name: "very-long-unselected-worker-name", waitingCount: 2 }),
    ];
    const narrow = makeRoster(narrowRows, "sel", ansiTheme);
    narrow.roster.update({
      ...narrow.baseState,
      breakpoint: "narrow",
      zoomed: false,
      bodyHeight: 10,
    });
    const narrowLines = narrow.roster.render(12);
    assert.equal(narrowLines.length, 2, "single ordinary group in narrow peek omits header");
    const [narrowSelected = "", narrowUnselected = ""] = narrowLines;
    assert.equal(tui.visibleWidth(narrowSelected), 12);
    assert.equal(tui.visibleWidth(narrowUnselected), 12);
    assert.ok(tui.stripTerminalSequences(narrowSelected).includes("…"));
    assert.ok(tui.stripTerminalSequences(narrowUnselected).includes("…"));
    assert.ok(narrowSelected.includes(bgOpen), "selected truncated row keeps selectedBg");
    assert.ok(
      narrowSelected.includes("\u001b[38;2;0;128;255m"),
      "selected truncated row keeps accent ANSI color",
    );
    assert.ok(
      narrowSelected.includes("\u001b[38;5;49m"),
      "selected truncated row keeps status ANSI color",
    );
    assert.ok(narrowSelected.includes("\u001b[1m"), "selected truncated row keeps bold ANSI style");
    assert.ok(
      narrowUnselected.includes("\u001b[90m…"),
      "unselected truncated waiting row keeps its muted status glyph",
    );
    assert.ok(
      narrowUnselected.includes("\u001b[1m"),
      "unselected truncated row keeps bold ANSI style",
    );

    const wide = makeRoster(
      [
        row("sel", "running", {
          name: "parity-mesh-batch-worker-very-long-name",
          turns: 4,
          costUsd: 0.12,
        }),
      ],
      "sel",
      ansiTheme,
    );
    wide.roster.update({ ...wide.baseState, breakpoint: "wide", zoomed: false, bodyHeight: 24 });
    const selectedLine = wide.roster.render(34)[1] ?? "";
    const plain = tui.stripTerminalSequences(selectedLine);
    assert.equal(tui.visibleWidth(selectedLine), 34);
    assert.ok(plain.includes("parity-mesh-"), `expected truncated name in "${plain}"`);
    assert.ok(plain.includes("…"), `expected ellipsis in "${plain}"`);
    assert.ok(plain.includes("1m"), `expected right-side age metric in "${plain}"`);
    assert.ok(selectedLine.includes("\u001b[0m"), "truncated segment emits SGR reset inside row");

    let bgActive = false;
    let visibleOutsideBg = 0;
    for (const [token] of selectedLine.matchAll(/\u001b\[[0-9;]*m|[^\u001b]+/gu)) {
      if (token === bgOpen) {
        bgActive = true;
      } else if (token === bgClose || token === "\u001b[0m" || token === "\u001b[m") {
        bgActive = false;
      } else if (!token.startsWith("\u001b[") && !bgActive) {
        visibleOutsideBg += token.length;
      }
    }
    assert.equal(
      visibleOutsideBg,
      0,
      `every visible cell in a selected row must be covered by selectedBg: ${JSON.stringify(selectedLine)}`,
    );
    assert.ok(
      !selectedLine.includes("\u001b[38;2;0;128;255m\u001b[48;5;238m"),
      "truecolor fg containing 0 does not falsely trigger selectedBg re-emit",
    );
    assert.ok(
      !selectedLine.includes("\u001b[38;5;49m\u001b[48;5;238m"),
      "256-color fg containing 49 does not falsely trigger selectedBg re-emit",
    );
  },
);

nodeTest(
  "RosterList two-line layout drops non-colliding provider under tight model budget and preserves colliding providers",
  () => {
    const running = row("p1", "running", {
      name: "parity-mesh-batch",
      provider: "google",
      model: "gemini-4-neon",
      thinking: "xhigh",
    });
    const { roster, baseState } = makeRoster([running], "p1");
    roster.update({ ...baseState, breakpoint: "wide", zoomed: false, bodyHeight: 20 });
    const singlePlain = roster.render(48).map(tui.stripTerminalSequences).join("\n");
    assert.ok(singlePlain.includes("gemini-4-neon"), singlePlain);
    assert.equal(singlePlain.includes("go…/gemini-4-neon"), false, singlePlain);

    const peer = row("p2", "running", {
      name: "peer-neon",
      provider: "cloudflare-ai-gateway",
      model: "gemini-4-neon",
      thinking: "high",
    });
    const colliding = makeRoster([running, peer], "p1");
    colliding.roster.update({
      ...colliding.baseState,
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 20,
    });
    const collidingPlain = colliding.roster.render(48).map(tui.stripTerminalSequences).join("\n");
    assert.ok(
      collidingPlain.includes("go…/gemini-4-neon") ||
        collidingPlain.includes("google/gemini-4-neon"),
      collidingPlain,
    );
  },
);

nodeTest("narrow roster identifies same-model peers without cutting their thinking badges", () => {
  const rows = [
    row("run-one", "running", {
      name: "lane-01-compile-plan",
      model: "cloudflare-ai-gateway/gpt-6.3-astra",
      thinking: "xhigh",
    }),
    row("run-two", "running", {
      name: "lane-02-compile-plan",
      model: "cloudflare-workers/gpt-6.3-astra",
      thinking: "xhigh",
    }),
  ];
  const { roster, baseState } = makeRoster(rows, "run-one");
  roster.update({ ...baseState, breakpoint: "narrow", zoomed: false, bodyHeight: 20 });
  const lines = roster.render(46).map(tui.stripTerminalSequences);
  assert.equal(lines.length, 2);
  assert.match(lines[0] ?? "", /lane-01-compile-plan · cag\/gpt… · xhigh/u);
  assert.match(lines[1] ?? "", /lane-02-compile-plan · cw\/gpt-… · xhigh/u);
});

for (const [description, identities, expected] of [
  [
    "keeps the full model when the displayed aliases differ",
    [
      ["openai", "openai-run"],
      ["openai-codex", "codex-peer"],
    ],
    ["ope…/gpt-6.3-astra", "oc/gpt-6.3-astra"],
  ],
  [
    "uses the distinguishing provider token when initials collide",
    [
      ["openai-codex", "lane-01-compile-plan"],
      ["openai-compatible", "lane-02-compile-plan"],
    ],
    ["cod…/gp…", "com…/gp…"],
  ],
] as const) {
  nodeTest(`narrow roster ${description}`, () => {
    const rows = identities.map(([provider, name]) =>
      row(provider, "running", {
        name,
        provider,
        model: "gpt-6.3-astra",
        thinking: "xhigh",
      }),
    );
    const { roster, baseState } = makeRoster(rows, identities[0][0]);
    roster.update({ ...baseState, breakpoint: "narrow", zoomed: false, bodyHeight: 20 });
    const lines = roster.render(46).map(tui.stripTerminalSequences);
    assert.deepEqual(
      lines.map((line) => line.replace(/ +/gu, " ").split(" · ").slice(1)),
      expected.map((model) => [model, "xhigh 1m"]),
    );
    assert.ok(lines.every((line) => tui.visibleWidth(line) <= 46));
  });
}

nodeTest("tabular roster shows the tool name without spending model width on its phase", () => {
  const active = row("audit", "running", {
    name: "catalog-import-audit",
    model: "catalog-review-v4p1-flash",
    thinking: "high",
    activity: "tool · review_progress",
    createdAt: now - 32_000,
    turns: 4,
    costUsd: 0.0094,
  });
  const { roster, baseState } = makeRoster([active], active.id);
  roster.update({ ...baseState, breakpoint: "medium", zoomed: false, bodyHeight: 10 });
  for (const width of [97, 92]) {
    const line = tui.stripTerminalSequences(roster.render(width)[1] ?? "");
    assert.match(
      line,
      /catalog-import-audit · review_progress · catalog-review-v4p1-fla… · high +32s 4t 0\.94¢/u,
    );
    assert.ok(tui.visibleWidth(line) <= width);
  }
});

nodeTest(
  "wide two-line roster packs whole tool names and still shows a sub-cent saved cost",
  () => {
    const leaf = "compact-versioned-test-model";
    const rows = [
      row("live", "running", {
        provider: "cloudflare-ai-gateway",
        model: leaf,
        thinking: "xhigh",
        activity: "tool · very_long_tool_name · bash",
      }),
      row("saved", "completed", { model: leaf, thinking: "off", costUsd: 0.004 }),
    ];
    const { roster, baseState } = makeRoster(rows, "live");
    roster.update({ ...baseState, breakpoint: "wide", zoomed: false, bodyHeight: 28 });
    // The 136-column split workbench allots 51 columns to the roster.
    const lines = roster.render(51).map((line) => tui.stripTerminalSequences(line).trimEnd());
    assert.equal(lines.length, 5);
    assert.equal(lines[2]?.trimStart(), `${leaf} · xhigh · bash`);
    assert.match(lines[3] ?? "", /saved.*0\.4¢/u);
    assert.equal(lines[4]?.trimStart(), leaf);
  },
);

nodeTest(
  "RosterList keeps a visible selected row on live updates without overriding wheel-away",
  () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      row(`run-${String(index).padStart(2, "0")}`, "running", { name: `worker-${index}` }),
    );
    const { roster, baseState } = makeRoster(rows, "run-10");
    const state = {
      ...baseState,
      breakpoint: "narrow" as const,
      zoomed: false,
      bodyHeight: 10,
    };
    roster.update(state);
    const initial = roster.render(40);
    roster.updateLayout(initial.length, 10, () => undefined);
    assert.ok(
      initial
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .some((line) => line.includes("◉") && line.includes("worker-10")),
      "selected row starts visible",
    );

    const inserted = [
      ...Array.from({ length: 15 }, (_, index) =>
        row(`new-${index}`, "running", { name: `new-worker-${index}` }),
      ),
      ...rows,
    ];
    roster.update({
      ...state,
      groups: [{ key: "running", label: "Running", rows: inserted }],
      loadedCount: inserted.length,
      totalCount: inserted.length,
    });
    const updated = roster.render(40);
    roster.updateLayout(updated.length, 10, () => undefined);
    assert.ok(
      updated
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .some((line) => line.includes("◉") && line.includes("worker-10")),
      "selected row remains visible after rows are inserted above it",
    );

    roster.scrollTo(0);
    roster.update({
      ...state,
      groups: [
        {
          key: "running",
          label: "Running",
          rows: [row("new-extra", "running", { name: "new-extra" }), ...inserted],
        },
      ],
      loadedCount: inserted.length + 1,
      totalCount: inserted.length + 1,
    });
    const away = roster.render(40);
    roster.updateLayout(away.length, 10, () => undefined);
    assert.equal(roster.scrollTop, 0, "wheeled-away scroll position is not overridden");
    assert.ok(
      away
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .every((line) => !line.includes("worker-10")),
      "selected row stays off-screen after the reader scrolled away",
    );
  },
);

nodeTest("peek rows keep a readable urgent status fallback at narrow widths", () => {
  const unavailable = row("unavailable", "unavailable", { name: "worker", live: false });
  const failed = row("failed", "failed", {
    name: "worker",
    live: false,
    error: "Compiler timed out with a very long diagnostic message",
  });
  const { roster, baseState } = makeRoster([unavailable, failed], "unavailable");
  roster.update({ ...baseState, breakpoint: "narrow", zoomed: false, bodyHeight: 10 });
  const lines = roster.render(28).map((line) => tui.stripTerminalSequences(line).trimEnd());
  assert.match(lines[0] ?? "", /\bunavail…/u);
  assert.match(lines[1] ?? "", /\bfailed\b/u);
});

nodeTest("Card places the selected tool glyph after leading background SGR codes", () => {
  initTheme("dark", false);
  const hostTui = new tui.TuiAltScreen(new VirtualTerminal(80, 24), false);
  hostTui.requestRender = () => undefined;
  const card = new Card("tool-card-1");
  card.selected = true;
  card.publish(
    {
      page: 0,
      pages: 1,
      message: {
        role: "toolResult",
        toolName: "read",
        toolCallId: "call-1",
        content: [{ type: "text", text: "line one\nline two" }],
        isError: false,
      },
    },
    { path: "src/agent/observe-card.ts" },
    { tui: hostTui, cwd: process.cwd(), hideThinking: false },
  );
  const width = 44;
  const lines = card.render(width);
  const headerIndex = lines
    .map(tui.stripTerminalSequences)
    .findIndex((line) => line.includes("◉ "));
  assert.ok(headerIndex >= 0, "selected tool card renders ◉ header prefix");
  const headerLine = lines[headerIndex] ?? "";
  assert.ok(tui.visibleWidth(headerLine) <= width);
  const bgMatch = /^\u001b\[48;[0-9;]+m/u.exec(headerLine);
  assert.ok(bgMatch !== null, `expected leading background SGR in ${JSON.stringify(headerLine)}`);
  assert.ok(headerLine.indexOf("◉ ") >= bgMatch[0].length);
});
