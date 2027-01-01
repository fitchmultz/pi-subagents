import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import * as tui from "@earendil-works/pi-tui";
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
import { dispatchLayoutMouse, renderLayoutFrame } from "../../src/agent/observe-layout.ts";
import { rowSearchText, type RunDetailsSnapshot } from "../../src/agent/observe-model.ts";
import { populateStrip } from "../../src/agent/observe-strip.ts";
import { createTuiActions } from "../../src/shared/tui-action-factory.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { mouse, now, plainTheme, row } from "../support/agent-observe-model.ts";

const { actionRow, packedHints } = createTuiActions(tui);

function click(component: Pick<tui.Component, "handleMouse">, x: number, width: number): void {
  mouse(component, "press", x, width);
  mouse(component, "release", x, width);
  mouse(component, "click", x, width);
}

nodeTest(
  "DetailsDrawer fits wide values in 1 col, hangs wrapped values, and pluralizes counts",
  () => {
    const drawer = new DetailsDrawer({ theme: plainTheme });
    const baseLaunch = usageLaunch("/tmp/session.jsonl");
    const snapshot = (
      launchOverrides: Partial<typeof baseLaunch>,
      rowOverrides: Partial<ReturnType<typeof row>> = {},
    ): RunDetailsSnapshot => ({
      launch: { ...baseLaunch, ...launchOverrides },
      row: row("r1", "completed", rowOverrides),
    });

    drawer.update(snapshot({ cwd: "/界" }), now);
    const oneCol = drawer.render(1);
    assert.ok(oneCol.some((line) => line === "/"));
    for (const line of oneCol) {
      assert.ok(tui.visibleWidth(line) <= 1, line);
    }

    drawer.update(
      snapshot({ cwd: "/very/long/project/path/that/wraps/across/several/columns" }),
      now,
    );
    const wrapped = drawer.render(44).map(tui.stripTerminalSequences);
    const cwdIndex = wrapped.findIndex((line) => line.trimStart().startsWith("Cwd:"));
    assert.ok(cwdIndex >= 0);
    assert.match(
      wrapped[cwdIndex + 1] ?? "",
      /^ {5}\S/u,
      "wrapped value aligns under value column",
    );

    drawer.update(
      snapshot(
        { provider: "fireworks", model: "accounts/fireworks/routers/test-router" },
        { turns: 1, compactions: 1, costUsd: 0.004 },
      ),
      now,
    );
    const singular = drawer.render(100).join("\n");
    assert.match(singular, /\b1 turn\b/);
    assert.match(singular, /\b1 compaction\b/);
    assert.match(singular, /0\.4¢/u);
    assert.match(singular, /accounts\/fireworks\/routers\/test-router/u);

    drawer.update(snapshot({}, { turns: 2, compactions: 3 }), now);
    const plural = drawer.render(100).join("\n");
    assert.match(plural, /\b2 turns\b/);
    assert.match(plural, /\b3 compactions\b/);
  },
);

nodeTest("DetailsDrawer bounds waiting descriptions and rebuilds only for visible changes", (t) => {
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
  assert.equal(fg.mock.callCount(), initial, "unchanged displayed duration reuses cached body");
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
  "actionRow selects on press, opens once on click, cancels on leave, and survives rebuilds",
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

    actions.length = 0;
    mouse(target, "press", 1, 12);
    mouse(target, "drag", 1, 12, 1);
    mouse(target, "release", 1, 12);
    mouse(target, "click", 1, 12);
    mouse(target, "press", 1, 12);
    mouse(target, "release", 12, 12);
    mouse(target, "click", 1, 12);
    mouse(target, "click", -1, 12);
    mouse(target, "click", 12, 12);
    mouse(target, "click", 1, 12, 1);
    mouse(target, "click", 1, 12, 0, "right");
    assert.deepEqual(
      actions.filter((item) => item === "open"),
      [],
    );
    click(target, 1, 12);
    assert.equal(actions.filter((item) => item === "open").length, 1);

    actions.length = 0;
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
  },
);

nodeTest("packedHints skips oversized actions and hits only the displayed terminal columns", () => {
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
    click(target, x, 10);
    assert.deepEqual(actions.splice(0), expected === "" ? [] : [expected], `column ${x}`);
  }
  mouse(target, "press", 0, 10);
  mouse(target, "release", 5, 10);
  mouse(target, "click", 5, 10);
  mouse(target, "click", 0, 10, 0, "right");
  assert.deepEqual(actions, []);
});

nodeTest(
  "buildFooterHints keeps esc first across modes and narrow truncation with aligned hitboxes",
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
      ["inspector wide", { paneFocus: "inspector", width: 120 }, "esc close · ←→ agent"],
      ["inspector narrow", { paneFocus: "inspector", width: 60 }, "esc close  tab list"],
      [
        "inspector drawer",
        { paneFocus: "inspector", width: 72, drawerOpen: true, following: false },
        "esc hide details · ",
      ],
      [
        "inspector zoomed",
        { paneFocus: "inspector", width: 60, layoutMode: "zoom-inspector" },
        "esc split  tab list",
      ],
      ["roster wide", { paneFocus: "roster", width: 120 }, "esc close · ↑↓ select"],
      ["roster narrow", { paneFocus: "roster", width: 60 }, "esc close  tab read"],
      ["roster drawer", { paneFocus: "roster", width: 20, drawerOpen: true }, "esc back  tab read"],
      [
        "details wide",
        { paneFocus: "details", width: 120, drawerOpen: true },
        "esc close · ↑↓/pgdn",
      ],
      [
        "details narrow",
        { paneFocus: "details", width: 60, drawerOpen: true },
        "esc close  ↑↓ scroll",
      ],
      ["search wide", { paneFocus: "search", width: 120, hasQuery: true }, "esc clear · ↑↓ match"],
      ["search narrow", { paneFocus: "search", width: 60, hasQuery: true }, "esc clear  ↑↓ match"],
    ];
    for (const [label, opts, prefix] of modes) {
      const { line } = renderHints(opts);
      assert.ok(line.startsWith(prefix), `${label}: expected "${prefix}", got "${line}"`);
    }

    for (const paneFocus of ["inspector", "roster", "details", "search"] as const) {
      const expected = paneFocus === "search" ? "esc clear" : "esc close";
      assert.equal(renderHints({ paneFocus, width: 12 }).line.trimEnd(), expected);
    }
    assert.equal(
      renderHints({ paneFocus: "roster", width: 12, drawerOpen: true }).line.trimEnd(),
      "esc back",
    );

    const hit = (component: tui.Component, x: number, width: number) => {
      actions.length = 0;
      click(component, x, width);
      return [...actions];
    };
    const wide = renderHints({ paneFocus: "inspector", width: 120 });
    assert.deepEqual(hit(wide.component, 0, 120), ["escape"]);
    assert.deepEqual(hit(wide.component, 10, 120), []);
    assert.deepEqual(hit(wide.component, 12, 120), ["next-agent"]);
    assert.deepEqual(hit(wide.component, wide.line.indexOf("tab list"), 120), ["focus-roster"]);

    const narrow = renderHints({ paneFocus: "inspector", width: 60 });
    assert.deepEqual(hit(narrow.component, 0, 60), ["escape"]);
    assert.deepEqual(hit(narrow.component, 9, 60), []);
    assert.deepEqual(hit(narrow.component, 11, 60), ["focus-roster"]);

    for (const paneFocus of ["inspector", "details"] as const) {
      for (const width of [46, 120]) {
        for (const [live, label] of [
          [true, "end live"],
          [false, "end latest"],
        ] as const) {
          const { component, line } = renderHints({ paneFocus, width, live, following: false });
          const start = line.indexOf(label);
          assert.ok(start >= 0 && tui.visibleWidth(line) <= width, line);
          assert.deepEqual(hit(component, tui.visibleWidth(line.slice(0, start)), width), [
            "follow-live",
          ]);
        }
      }
    }

    const search = renderHints({ paneFocus: "search", width: 120, hasQuery: true });
    assert.deepEqual(hit(search.component, 0, 120), ["clear-search"]);
    assert.deepEqual(hit(search.component, search.line.indexOf("enter apply"), 120), [
      "apply-search",
    ]);

    assert.match(
      renderHints({ paneFocus: "inspector", width: 120, thinkingKey: "alt+t" }).line,
      /alt\+t thinking/u,
    );
    assert.doesNotMatch(renderHints({ paneFocus: "inspector", width: 120 }).line, /thinking/u);

    for (const width of [46, 72, 120]) {
      for (const pane of ["roster", "inspector"] as const) {
        const layoutMode = pane === "roster" ? "zoom-roster" : "zoom-inspector";
        const { line } = renderHints({ paneFocus: pane, layoutMode, width });
        assert.equal(line.match(/\bsplit\b/gu)?.length, 1, line);
        assert.ok(tui.visibleWidth(line) <= width, line);
      }
    }
    assert.match(renderHints({ paneFocus: "roster", width: 46 }).line, /↑↓ select/u);
    assert.match(renderHints({ paneFocus: "details", width: 36 }).line, /↑↓ scroll/u);
  },
);

nodeTest("metadata drops unaffordable fields whole, and statuses use display labels", () => {
  const component = buildInspectorHeader({
    width: 24,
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
  const meta = tui.stripTerminalSequences(component.render(24)[1] ?? "").trimEnd();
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

nodeTest("workbench usage carries its history scope wherever it fits", () => {
  const search = new tui.Input({ prompt: "/ " });
  for (const [width, expectedUsage] of [
    [46, ""],
    [67, "All runs: ~$5426.96"],
    [150, "All runs: ~$5426.96 · 11.3B tok"],
  ] as const) {
    const tabSelections: string[] = [];
    const top = buildTopBar({
      width,
      theme: plainTheme,
      tab: "active",
      counts: { active: 6, issues: 8, all: 2553 },
      usageSummary: "~$5426.96 · 11.3B tok",
      checking: false,
      searching: false,
      searchQuery: "",
      searchInput: search,
      onSelectTab: (tab) => tabSelections.push(tab),
      onOpenSearch: () => undefined,
    });
    const frame = renderLayoutFrame(top, width, 1, () => undefined);
    const line = tui.stripTerminalSequences(frame.lines[0] ?? "");
    assert.match(line, /◉ Active 6.*Issues 8.*All 2553.*\[\/\]/u);
    assert.equal(line.includes("$"), expectedUsage !== "", line);
    assert.ok(line.includes(expectedUsage) && tui.visibleWidth(line) <= width, line);
    if (expectedUsage !== "") {
      assert.match(line, /All 2553 {2,}All runs:/u);
    }
    const hitTop = {
      handleMouse: (event: tui.TuiMouseEvent) => dispatchLayoutMouse(top, frame, event),
    };
    click(hitTop, tui.visibleWidth(line.slice(0, line.indexOf("Issues"))), width);
    assert.deepEqual(tabSelections, ["issues"]);
  }
});

nodeTest("compact live strip shows whole activity or waiting fields without adding rows", () => {
  const rows = [
    row("transport", "running", { name: "lane-06-transport", activity: "tool · observe_gate" }),
    row("recovery", "running", { name: "lane-04-recovery", activity: "tool · observe_gate" }),
    row("events", "running", { name: "lane-07-events", waitingCount: 1, activity: "tool · bash" }),
    row("sync", "running", { name: "lane-sync", activity: "tool · bash" }),
  ];
  for (const width of [46, 67, 150]) {
    const content = new tui.Container();
    const opened: string[] = [];
    populateStrip(content, plainTheme, { liveness: "ready", activeCount: 4, rows }, width, (id) =>
      opened.push(id),
    );
    const lines = content.render(width).map(tui.stripTerminalSequences);
    assert.equal(lines.length, 3);
    assert.ok(lines.every((line) => tui.visibleWidth(line) <= width));
    const work = lines.slice(1).join("\n");
    assert.match(work, /lane-06-transport/u);
    assert.match(work, /lane-04-recovery/u);
    assert.match(work, /lane-07-events.*\bwait(?:ing)?\b/u);
    assert.match(work, /\bbash\b/u);
    assert.doesNotMatch(work, /\btool\b| · +(?:\n|$)|\bobs(?:…|\.\.\.)/u);
    if (width >= 67) {
      assert.equal(work.match(/\bobserve_gate\b/gu)?.length, 2);
    }
    for (const [i, run] of rows.entries()) {
      const y = 1 + Math.floor(i / 2);
      const line = lines[y] ?? "";
      const x = line.indexOf(run.name);
      assert.ok(x >= 0, line);
      click(
        { handleMouse: (event) => content.handleMouse({ ...event, y, height: lines.length }) },
        tui.visibleWidth(line.slice(0, x)),
        width,
      );
    }
    assert.deepEqual(
      opened,
      rows.map(({ id }) => id),
    );
  }
});

nodeTest("compact inspector leaves room for a whole tool name and keeps necessary identity", () => {
  const fixture = row("d1735f2500000000", "running", {
    name: "lane-06-transport",
    model: "native-observe",
    thinking: "off",
  });
  for (const width of [46, 67, 150]) {
    const options = {
      width,
      theme: plainTheme,
      row: fixture,
      position: { index: 0, total: 6 },
      activity: "tool · observe_gate",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      drawerOpen: false,
      zoomed: false,
      compactHeight: false,
      focused: true,
      now,
      onToggleDetails: () => undefined,
      onToggleZoom: () => undefined,
    };
    const header = buildInspectorHeader(options).render(width).map(tui.stripTerminalSequences);
    assert.match(header[0] ?? "", /lane-06-transport.*\bobserve_gate\b/u);
    assert.doesNotMatch(header.join("\n"), /d1735f25|\btool\b|\boff\b/u);
    const duplicate = buildInspectorHeader({ ...options, duplicateName: true }).render(width);
    assert.match(duplicate[0] ?? "", /lane-06-transport.*d1735f25/u);
  }
});

nodeTest(
  "inspector preserves the live model leaf, thinking badge, and activity at phone widths",
  () => {
    const leaf = "deepseek-v4p1-flash-1214-ultrafast";
    for (const [width, expected] of [
      [34, "deepseek-v4p1-flash-1214-… · xhigh"],
      [46, `${leaf} · xhigh`],
      [67, `${leaf} · xhigh`],
    ] as const) {
      const header = buildInspectorHeader({
        width,
        theme: plainTheme,
        row: row("child", "running", { name: "lane-06-transport", model: "old-model" }),
        position: { index: 0, total: 6 },
        activity: "tool · observe_gate",
        provider: "fireworks",
        model: `accounts/fireworks/routers/${leaf}`,
        thinking: "xhigh",
        drawerOpen: false,
        zoomed: false,
        compactHeight: false,
        focused: true,
        now,
        onToggleDetails: () => undefined,
        onToggleZoom: () => undefined,
      })
        .render(width)
        .map(tui.stripTerminalSequences);
      assert.equal(header.length, 2);
      if (width >= 46) {
        assert.match(header[0] ?? "", /lane-06-transport · observe_gate/u);
      }
      assert.equal(header[1]?.trimEnd(), expected);
      assert.ok(header.every((line) => tui.visibleWidth(line) <= width));
    }
  },
);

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
      counts: { active: 1234, issues: 99, all: 12345 },
      checking: false,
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
    click(top, trigger, 8);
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
      click(hitHeader, controls.indexOf(label), 10);
    }
    assert.deepEqual([details, zoom], [1, 1]);
  },
);
