import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { Card } from "../../src/agent/observe-card.ts";
import {
  activityLabel,
  buildFooterHints,
  buildInspectorHeader,
  buildStatusBanner,
  buildTopBar,
  type FooterActionId,
  type FooterHintsOptions,
} from "../../src/agent/observe-chrome.ts";
import { DetailsDrawer } from "../../src/agent/observe-details.ts";
import { nextMovedId, resolveScreenInput } from "../../src/agent/observe-keymap.ts";
import {
  dispatchLayoutMouse,
  initTheme,
  renderLayoutFrame,
} from "../../src/agent/observe-layout.ts";
import { RosterList } from "../../src/agent/observe-list.ts";
import {
  rowSearchText,
  type ObserverRow,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "../../src/agent/observe-model.ts";
import { createTuiActions } from "../../src/shared/tui-action-factory.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { mouse, now, plainTheme, row, VirtualTerminal } from "../support/agent-observe-model.ts";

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

const { actionRow, packedHints } = createTuiActions(tui);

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

nodeTest("RosterList keeps newly revealed rows visible on viewport shrink", () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(`run-${index}`, "running", { name: `worker-${index}` }),
  );
  const { roster, baseState } = makeRoster(rows, "run-10");
  for (const index of [10, 19]) {
    roster.update({
      ...baseState,
      selected: `run-${index}`,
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
});

nodeTest("DetailsDrawer fits labels and wide values into one column", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  drawer.update(
    { launch: { ...usageLaunch("/tmp/session.jsonl"), cwd: "/界" }, row: row("r1", "running") },
    now,
  );
  const lines = drawer.render(1);
  assert.ok(lines.some((line) => line === "/"));
  for (const line of lines) {
    assert.ok(tui.visibleWidth(line) <= 1, line);
  }
});

nodeTest("a wrapped checking footer reserves the narrow roster scrollbar", () => {
  const { roster, baseState } = makeRoster([row("live")], "live");
  const state = { ...baseState, breakpoint: "narrow" as const, zoomed: false, bodyHeight: 2 };
  roster.update(state);
  roster.updateLayout(roster.render(20).length, 2, () => undefined);
  assert.equal(roster.getContentWidth(20), 20);
  roster.update({ ...state, checking: true, totalCount: 50 });
  assert.equal(roster.getContentWidth(20), 19);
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

nodeTest("RosterList truncation preserves ANSI foreground colors and pads selected rows", () => {
  const ansiTheme: ObserverTheme = {
    fg: (color, text) => {
      if (color === "warning") {
        return `\x1b[33m${text}\x1b[39m`;
      }
      return color === "accent" ? `\x1b[36m${text}\x1b[39m` : `\x1b[90m${text}\x1b[39m`;
    },
    bg: (_color, text) => `\x1b[48;5;238m${text}\x1b[49m`,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    italic: (text) => `\x1b[3m${text}\x1b[23m`,
    inverse: (text) => `\x1b[7m${text}\x1b[27m`,
  };
  const roster = new RosterList({
    theme: ansiTheme,
    onSelect: () => undefined,
    onFocusInspector: () => undefined,
    onToggleGroup: () => undefined,
  });
  const rows = [
    row("sel", "running", { name: "very-long-selected-worker-name" }),
    row("unsel", "running", { name: "very-long-unselected-worker-name", waitingCount: 2 }),
  ];
  roster.update({
    groups: [{ key: "running", label: "Running", rows }],
    selected: "sel",
    collapsedGroups: new Set(),
    focused: true,
    checking: false,
    loadedCount: rows.length,
    totalCount: rows.length,
    now,
    breakpoint: "narrow",
    zoomed: false,
    bodyHeight: 10,
    emptyMessage: "Empty",
  });
  const lines = roster.render(12);
  assert.equal(lines.length, 2, "single non-attention group in narrow peek mode omits header");
  const selectedLine = lines[0] ?? "";
  const unselectedLine = lines[1] ?? "";
  assert.equal(tui.visibleWidth(selectedLine), 12);
  assert.equal(tui.visibleWidth(unselectedLine), 12);
  assert.ok(tui.stripTerminalSequences(selectedLine).includes("…"));
  assert.ok(tui.stripTerminalSequences(unselectedLine).includes("…"));
  assert.ok(selectedLine.includes("\x1b[48;5;238m"), "selected truncated row keeps selectedBg");
  assert.ok(selectedLine.includes("\x1b[36m"), "selected truncated row keeps accent ANSI color");
  assert.ok(selectedLine.includes("\x1b[33m"), "selected truncated row keeps status ANSI color");
  assert.ok(selectedLine.includes("\x1b[1m"), "selected truncated row keeps bold ANSI style");
  assert.ok(
    unselectedLine.includes("\x1b[90m…"),
    "unselected truncated waiting row keeps its muted status glyph",
  );
  assert.ok(unselectedLine.includes("\x1b[1m"), "unselected truncated row keeps bold ANSI style");
});

nodeTest(
  "RosterList re-applies selectedBg after truncation resets so the rest of the selected row stays highlighted",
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
    const roster = new RosterList({
      theme: ansiTheme,
      onSelect: () => undefined,
      onFocusInspector: () => undefined,
      onToggleGroup: () => undefined,
    });
    const rows = [
      row("sel", "running", {
        name: "parity-mesh-batch-worker-very-long-name",
        turns: 4,
        costUsd: 0.12,
      }),
    ];
    roster.update({
      groups: [{ key: "running", label: "Running", rows }],
      selected: "sel",
      collapsedGroups: new Set(),
      focused: true,
      checking: false,
      loadedCount: rows.length,
      totalCount: rows.length,
      now,
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 24,
      emptyMessage: "Empty",
    });
    const lines = roster.render(34);
    const selectedLine = lines[1] ?? "";
    const plain = tui.stripTerminalSequences(selectedLine);
    assert.equal(tui.visibleWidth(selectedLine), 34);
    assert.ok(plain.includes("parity-mesh-"), `expected truncated name in "${plain}"`);
    assert.ok(plain.includes("…"), `expected ellipsis in "${plain}"`);
    assert.ok(plain.includes("1m"), `expected right-side age metric in "${plain}"`);
    assert.ok(selectedLine.includes("\u001b[0m"), "truncated segment emits SGR reset inside row");
    let bgActive = false;
    let visibleOutsideBg = 0;
    const tokenRe = /\u001b\[[0-9;]*m|[^\u001b]+/gu;
    for (const [token] of selectedLine.matchAll(tokenRe)) {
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
    assert.ok(
      singlePlain.includes("gemini-4-neon"),
      `non-colliding two-line row keeps model ID: ${singlePlain}`,
    );
    assert.equal(
      singlePlain.includes("go…/gemini-4-neon"),
      false,
      `non-colliding two-line row avoids abbreviated provider: ${singlePlain}`,
    );

    const peer = row("p2", "running", {
      name: "peer-neon",
      provider: "cloudflare-ai-gateway",
      model: "gemini-4-neon",
      thinking: "high",
    });
    const colliding = makeRoster([running, peer], "p1");
    colliding.roster.update({
      ...colliding.baseState,
      groups: [{ key: "running", label: "Running", rows: [running, peer] }],
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 20,
    });
    const collidingPlain = colliding.roster.render(48).map(tui.stripTerminalSequences).join("\n");
    assert.ok(
      collidingPlain.includes("go…/gemini-4-neon") ||
        collidingPlain.includes("google/gemini-4-neon"),
      `colliding two-line row retains provider disambiguation: ${collidingPlain}`,
    );
  },
);

nodeTest("Card places the selected tool glyph after leading background SGR codes", () => {
  initTheme("dark", false);
  const terminal = new VirtualTerminal(80, 24);
  const hostTui = new tui.TuiAltScreen(terminal, false);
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
  const plainLines = lines.map(tui.stripTerminalSequences);
  const headerIndex = plainLines.findIndex((line) => line.includes("◉ "));
  assert.ok(headerIndex >= 0, "selected tool card renders ◉ header prefix");
  const headerLine = lines[headerIndex] ?? "";
  assert.ok(
    tui.visibleWidth(headerLine) <= width,
    `header visibleWidth (${tui.visibleWidth(headerLine)}) must not exceed ${width}`,
  );
  const bgMatch = /^\u001b\[48;[0-9;]+m/u.exec(headerLine);
  assert.ok(bgMatch !== null, `expected leading background SGR in ${JSON.stringify(headerLine)}`);
  assert.ok(
    headerLine.indexOf("◉ ") >= bgMatch[0].length,
    `◉ must appear after leading background SGR: ${JSON.stringify(headerLine)}`,
  );
});

nodeTest(
  "buildFooterHints places esc first across every mode, retains it under narrow truncation, and keeps click hitboxes aligned",
  () => {
    const actions: FooterActionId[] = [];
    const renderHints = (overrides: Partial<FooterHintsOptions> & { width: number }) => {
      const component = buildFooterHints({
        theme: plainTheme,
        paneFocus: "inspector",
        layoutMode: "split",
        rowCount: 3,
        live: true,
        following: true,
        drawerOpen: false,
        hasQuery: false,
        expandKey: "ctrl+o",
        onAction: (action) => actions.push(action),
        ...overrides,
      });
      const line = tui.stripTerminalSequences(component.render(overrides.width)[0] ?? "");
      return { component, line };
    };

    const modes: readonly (readonly [
      string,
      Partial<FooterHintsOptions> & { width: number },
      string,
    ])[] = [
      ["inspector 120", { paneFocus: "inspector", width: 120 }, "esc close · ←→ agent"],
      ["inspector 60", { paneFocus: "inspector", width: 60 }, "esc close  tab list"],
      ["inspector 46", { paneFocus: "inspector", width: 46 }, "esc close  tab list"],
      [
        "inspector 120 drawer",
        { paneFocus: "inspector", width: 120, drawerOpen: true },
        "esc hide details · ←→ agent",
      ],
      [
        "inspector 60 zoomed",
        { paneFocus: "inspector", width: 60, layoutMode: "zoom-inspector" },
        "esc split  tab list",
      ],
      ["roster 120", { paneFocus: "roster", width: 120 }, "esc close · ↑↓ select"],
      ["roster 60", { paneFocus: "roster", width: 60 }, "esc close  tab read"],
      ["roster 46", { paneFocus: "roster", width: 46 }, "esc close  tab read"],
      [
        "details 120",
        { paneFocus: "details", width: 120, drawerOpen: true },
        "esc close · ↑↓/pgdn",
      ],
      ["details 60", { paneFocus: "details", width: 60, drawerOpen: true }, "esc close  ↑↓/pgdn"],
      ["search 120", { paneFocus: "search", width: 120, hasQuery: true }, "esc clear · ↑↓ match"],
      ["search 60", { paneFocus: "search", width: 60, hasQuery: true }, "esc clear  ↑↓ match"],
    ];
    for (const [label, opts, prefix] of modes) {
      const { line } = renderHints(opts);
      assert.ok(line.startsWith(prefix), `${label}: expected "${prefix}" at col 0, got "${line}"`);
    }

    // Extreme narrow truncation drops every other hint before dropping esc across all modes.
    for (const paneFocus of ["inspector", "roster", "details", "search"] as const) {
      const expected = paneFocus === "search" ? "esc clear" : "esc close";
      const { line } = renderHints({ paneFocus, width: 12 });
      assert.equal(line.trimEnd(), expected, `${paneFocus} at width 12 must retain "${expected}"`);
    }
    assert.equal(
      renderHints({ paneFocus: "roster", width: 12, drawerOpen: true }).line.trimEnd(),
      "esc back",
    );
    assert.equal(
      renderHints({ paneFocus: "roster", width: 20, drawerOpen: true }).line.trimEnd(),
      "esc back  tab read",
    );
    assert.equal(
      renderHints({
        paneFocus: "inspector",
        width: 72,
        drawerOpen: true,
        following: false,
      }).line.startsWith("esc hide details · "),
      true,
    );

    const click = (component: tui.Component, x: number, width: number) => {
      actions.length = 0;
      mouse(component, "press", x, width);
      mouse(component, "release", x, width);
      mouse(component, "click", x, width);
      return [...actions];
    };

    // Wide inspector: "esc close · ←→ agent · ..."
    const wide = renderHints({ paneFocus: "inspector", width: 120 });
    assert.deepEqual(click(wide.component, 0, 120), ["escape"]);
    assert.deepEqual(click(wide.component, 8, 120), ["escape"]);
    assert.deepEqual(click(wide.component, 9, 120), []);
    assert.deepEqual(click(wide.component, 10, 120), []);
    assert.deepEqual(click(wide.component, 11, 120), []);
    assert.deepEqual(click(wide.component, 12, 120), ["next-agent"]);
    const tabListX = wide.line.indexOf("tab list");
    assert.ok(tabListX > 12);
    assert.deepEqual(click(wide.component, tabListX, 120), ["focus-roster"]);

    // Narrow inspector: "esc close  tab list  ..."
    const narrow = renderHints({ paneFocus: "inspector", width: 60 });
    assert.deepEqual(click(narrow.component, 0, 60), ["escape"]);
    assert.deepEqual(click(narrow.component, 8, 60), ["escape"]);
    assert.deepEqual(click(narrow.component, 9, 60), []);
    assert.deepEqual(click(narrow.component, 10, 60), []);
    assert.deepEqual(click(narrow.component, 11, 60), ["focus-roster"]);

    // Search mode: "esc clear · ↑↓ match · enter apply"
    const search = renderHints({ paneFocus: "search", width: 120, hasQuery: true });
    assert.deepEqual(click(search.component, 0, 120), ["clear-search"]);
    const applyX = search.line.indexOf("enter apply");
    assert.ok(applyX > 12);
    assert.deepEqual(click(search.component, applyX, 120), ["apply-search"]);

    assert.match(
      renderHints({ paneFocus: "inspector", width: 120, thinkingKey: "ctrl+t" }).line,
      /ctrl\+t thinking/u,
    );
    assert.match(
      renderHints({ paneFocus: "inspector", width: 120, thinkingKey: "alt+t" }).line,
      /alt\+t thinking/u,
    );
    assert.doesNotMatch(renderHints({ paneFocus: "inspector", width: 120 }).line, /thinking/u);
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

    const scrollable = makeRoster(
      Array.from({ length: 20 }, (_, index) => row(`many-${index}`, "running")),
      "many-0",
    );
    scrollable.roster.update({
      ...scrollable.baseState,
      breakpoint: "narrow",
      zoomed: false,
      bodyHeight: 10,
    });
    const lines = scrollable.roster.render(40);
    scrollable.roster.updateLayout(lines.length, 10, () => undefined);
    assert.equal(scrollable.roster.getContentWidth(40), 39, "scrollbar reserves the right column");
  },
);

nodeTest(
  "metadata drops trailing tokens whole while model truncates, and statuses use display labels",
  () => {
    const component = buildInspectorHeader({
      width: 30,
      theme: plainTheme,
      row: row("run", "running", {
        name: "worker",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "high",
        turns: 4,
        costUsd: 1.25,
        cwd: "/tmp/project",
      }),
      position: undefined,
      activity: "Working",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      drawerOpen: false,
      zoomed: false,
      compactHeight: false,
      now,
      onToggleDetails: () => undefined,
      onToggleZoom: () => undefined,
    });
    const meta = tui.stripTerminalSequences(component.render(30)[1] ?? "").trimEnd();
    assert.match(meta, /gpt-5\.4/u);
    assert.match(meta, /high/u);
    assert.match(meta, /4t/u);
    assert.doesNotMatch(meta, /\$/u, "cost is dropped whole, never sliced to $...");

    assert.equal(
      activityLabel({
        row: row("stopped", "stopped", { live: false }),
        client: undefined,
        connecting: false,
      }),
      "Cancelled",
    );
    const errorBanner = buildStatusBanner({
      theme: plainTheme,
      row: row("stopped", "stopped", { live: false, error: "boom" }),
    });
    assert.ok(errorBanner !== undefined);
    assert.match(tui.stripTerminalSequences(errorBanner.render(80)[0] ?? ""), /^Cancelled: boom/u);
    assert.match(rowSearchText(row("alpha", "completed", { live: false })), /\bdone\b/u);
    assert.match(rowSearchText(row("wait", "running", { waitingCount: 1 })), /\bwaiting\b/u);
  },
);

nodeTest("DetailsDrawer hangs wrapped values under their labels", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  const launch = usageLaunch("/tmp/session.jsonl");
  drawer.update(
    {
      launch: { ...launch, cwd: "/very/long/project/path/that/wraps/across/several/columns" },
      row: row("r1", "running"),
    },
    now,
  );
  const lines = drawer.render(44).map((line) => tui.stripTerminalSequences(line));
  const cwdIndex = lines.findIndex((line) => line.trimStart().startsWith("Cwd:"));
  assert.ok(cwdIndex >= 0);
  const continuation = lines[cwdIndex + 1] ?? "";
  assert.match(continuation, /^ {5}\S/u, "wrapped value starts under the value column");
});

nodeTest("roster Down starts at the first row and roster End is never Follow Live", () => {
  assert.equal(nextMovedId(["a", "b", "c"], "", 1), "a");
  assert.equal(nextMovedId(["a", "b", "c"], "", -1), "c");
  const keys = new tui.KeybindingsManager(tui.TUI_KEYBINDINGS);
  assert.deepEqual(resolveScreenInput("\x1b[F", "roster", keys), {
    scope: "roster",
    kind: "roster-edge",
    edge: "end",
  });
});

nodeTest("peek rows keep a readable urgent status fallback at narrow widths", () => {
  const unavailable = row("unavailable", "unavailable", { name: "worker", live: false });
  const failed = row("failed", "failed", {
    name: "worker",
    live: false,
    error: "Compiler timed out with a very long diagnostic message",
  });
  const { roster, baseState } = makeRoster([unavailable, failed], "unavailable");
  roster.update({
    ...baseState,
    breakpoint: "narrow",
    zoomed: false,
    bodyHeight: 10,
  });
  const unavailableLine = tui.stripTerminalSequences(roster.render(28)[0] ?? "").trimEnd();
  assert.match(unavailableLine, /\bunavail…/u);
  const failedLine = tui.stripTerminalSequences(roster.render(28)[1] ?? "").trimEnd();
  assert.match(failedLine, /\bfailed\b/u);
});

nodeTest("Details bounds waiting descriptions and rebuilds only for visible body changes", (t) => {
  const fg = t.mock.fn(plainTheme.fg);
  const drawer = new DetailsDrawer({ theme: { ...plainTheme, fg } });
  const launch = { ...usageLaunch("/tmp/session.jsonl"), createdAt: now - 6000 };
  const snapshot = {
    launch,
    row: row("drawer"),
    waiting: {
      since: now,
      work: Array.from({ length: 10 }, (_, i) => ({ id: `${i}`, description: `job-${i + 1}` })),
    },
  };
  drawer.update(snapshot, now);
  const render = () => drawer.render(100).join("\n");
  assert.match(render(), /Waiting \(10\):.*job-8 · … \+2 more/u);
  assert.doesNotMatch(render(), /job-9/u);
  const initial = fg.mock.callCount();
  drawer.update(snapshot, now + 1);
  assert.equal(fg.mock.callCount(), initial, "the same displayed duration keeps the body");
  snapshot.row.liveModel = "new-model";
  snapshot.row.liveProvider = "new-provider";
  snapshot.row.liveThinking = "new-thinking";
  drawer.update(snapshot, now + 1);
  assert.match(render(), /new-provider\/new-model · new-thinking/u);
  drawer.update(snapshot, now + 2000);
  assert.match(render(), /Elapsed: 8s/u);
  drawer.updateLayout(drawer.render(100).length, 4, () => undefined);
  drawer.scrollBy(6);
  assert.equal(drawer.scrollTop, 6);
  drawer.update({ ...snapshot, launch: { ...launch, id: "other" } }, now);
  assert.equal(drawer.scrollTop, 0);
});

nodeTest(
  "narrow chrome keeps search clickable and compacts inspector controls before clipping",
  () => {
    const search = new tui.Input({ prompt: "/ ", placeholder: "filter" });
    search.setValue("find");
    let opened = 0;
    const options = {
      width: 8,
      theme: plainTheme,
      tab: "all" as const,
      counts: { active: 1234, attention: 99, all: 12345 },
      checking: false,
      error: "",
      searching: false,
      searchQuery: "",
      searchInput: search,
      onSelectTab: () => undefined,
      onOpenSearch: () => {
        opened++;
      },
    };
    const top = buildTopBar(options);
    const line = tui.stripTerminalSequences(top.render(8)[0] ?? "");
    const trigger = line.indexOf("[/]");
    assert.ok(trigger >= 0);
    mouse(top, "press", trigger, 8);
    mouse(top, "release", trigger, 8);
    mouse(top, "click", trigger, 8);
    assert.equal(opened, 1);
    assert.match(buildTopBar({ ...options, searching: true }).render(8)[0] ?? "", /^\/ find/u);

    let details = 0;
    let zoom = 0;
    const header = buildInspectorHeader({
      width: 10,
      theme: plainTheme,
      row: row("narrow"),
      position: undefined,
      activity: "Working",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      drawerOpen: false,
      zoomed: false,
      compactHeight: true,
      now,
      onToggleDetails: () => {
        details++;
      },
      onToggleZoom: () => {
        zoom++;
      },
    });
    const frame = renderLayoutFrame(header, 10, 1, () => undefined);
    const controls = tui.stripTerminalSequences(frame.lines[0] ?? "");
    const hitHeader = {
      handleMouse: (event: tui.TuiMouseEvent) => dispatchLayoutMouse(header, frame, event),
    };
    assert.equal(tui.visibleWidth(controls), 10);
    assert.match(controls, /\[i\] \[z\]$/u);
    for (const label of ["[i]", "[z]"]) {
      const x = controls.indexOf(label);
      mouse(hitHeader, "press", x, 10);
      mouse(hitHeader, "release", x, 10);
      mouse(hitHeader, "click", x, 10);
    }
    assert.deepEqual([details, zoom], [1, 1]);
  },
);
