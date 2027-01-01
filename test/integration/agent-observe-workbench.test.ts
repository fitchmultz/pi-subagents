import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  fauxAssistantMessage,
  fauxText,
  fauxThinking,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { ScrollView, TuiAltScreen, visibleWidth, type Component } from "@earendil-works/pi-tui";
import { spy } from "sinon";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  components,
  observesNativeProgress,
  until,
  type CaptureTerminal,
} from "../support/agent-observe-integration.ts";
import { createObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined } from "../support/assertions.ts";

interface WorkbenchRunSpec {
  readonly id: string;
  readonly name: string;
  readonly createdAt: number;
  readonly provider?: string;
  readonly model?: string;
  readonly thinking?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  readonly live?: boolean;
  readonly result?: {
    readonly status: "completed" | "failed" | "stopped";
    readonly endedAt: number;
    readonly error?: string;
  };
  readonly messages: readonly (string | AssistantMessage)[];
}

interface WorkbenchFixture {
  readonly terminal: CaptureTerminal;
  readonly screen: TuiAltScreen;
  readonly shown: () => string;
  readonly lines: () => string[];
  readonly overlayRoot: () => Component;
}

function waitAll(
  fx: Pick<WorkbenchFixture, "shown">,
  parts: readonly string[],
  reason: string,
): Promise<void> {
  return until(() => parts.every((part) => fx.shown().includes(part)), reason, fx.shown);
}

function publishWorkbenchRun(options: {
  readonly root: string;
  readonly base: string;
  readonly owner: string;
  readonly identity: ReturnType<typeof ownIdentity> & { readonly token: string };
  readonly spec: WorkbenchRunSpec;
}): void {
  const { root, base, owner, identity, spec } = options;
  const dir = path.join(base, spec.id);
  fs.mkdirSync(dir, { recursive: true });
  const native = sdk.SessionManager.create(root, dir);
  native.appendMessage({ role: "user", content: `TASK_${spec.id}`, timestamp: spec.createdAt });
  for (const item of spec.messages) {
    native.appendMessage(typeof item === "string" ? fauxAssistantMessage(item) : item);
  }
  const file = native.getSessionFile();
  assertDefined(file);
  write(path.join(dir, "launch.json"), {
    ...usageLaunch(file),
    id: spec.id,
    rootId: spec.id,
    owner,
    name: spec.name,
    createdAt: spec.createdAt,
    sessionId: native.getSessionId(),
    provider: spec.provider ?? "openai",
    model: spec.model ?? "gpt-5.4",
    thinking: spec.thinking ?? "medium",
  });
  if (spec.live === true) {
    write(path.join(dir, "actor.lock", "process.json"), identity);
  }
  if (spec.result !== undefined) {
    write(path.join(dir, "result.json"), { id: spec.id, owner, ...spec.result });
  }
}

function populateWorkbenchRuns(root: string, base: string, owner: string): void {
  const identity = { ...ownIdentity(), token: "workbench-actor" };
  const now = Date.now();
  const publish = (spec: WorkbenchRunSpec) =>
    publishWorkbenchRun({ root, base, owner, identity, spec });
  const anchorRange = (from: number, to: number, label: string) =>
    Array.from({ length: to - from }, (_, offset) => {
      const tag = `ANCHOR_${String(from + offset).padStart(2, "0")}`;
      return `${tag}\n${`${tag} ${label} `.repeat(8)}`;
    });

  publish({
    id: "wb-worker-01",
    name: "worker-01",
    createdAt: now - 10_000,
    provider: "anthropic",
    model: "claude-sonnet-4",
    thinking: "high",
    live: true,
    messages: [
      ...anchorRange(0, 20, "history row"),
      fauxAssistantMessage([
        fauxThinking("SECRET_THOUGHT_01 deep reasoning block"),
        fauxText(`VISIBLE_ANSWER_01\n${"ANSWER_BODY_01 ".repeat(12)}`),
      ]),
      ...anchorRange(21, 36, "trailing row"),
      "W01_TAIL",
    ],
  });
  publish({
    id: "wb-worker-02",
    name: "worker-02",
    createdAt: now - 9_000,
    provider: "fireworks",
    model: "accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast",
    thinking: "xhigh",
    live: true,
    messages: [
      fauxAssistantMessage([fauxThinking("SECRET_THOUGHT_02 reasoning"), fauxText("W02_MARKER")]),
    ],
  });
  for (let index = 3; index <= 17; index++) {
    const num = String(index).padStart(2, "0");
    publish({
      id: `wb-worker-${num}`,
      name: index === 3 ? "worker-03-long-lane-name-with-a-descriptive-title" : `worker-${num}`,
      createdAt: now - (10_000 + index * 1000),
      provider: "google",
      model: "gemini-4",
      thinking: "low",
      live: true,
      messages: [`W${num}_MARKER`],
    });
  }
  const settled: readonly WorkbenchRunSpec[] = [
    {
      id: "wb-done-run",
      name: "done-run",
      createdAt: now - 50_000,
      provider: "anthropic",
      model: "claude-sonnet-4",
      thinking: "medium",
      result: { status: "completed", endedAt: now - 30_000 },
      messages: ["DONE_TRANSCRIPT"],
    },
    {
      id: "wb-fail-run",
      name: "fail-run",
      createdAt: now - 45_000,
      provider: "openai",
      model: "gpt-5.4",
      thinking: "high",
      result: { status: "failed", endedAt: now - 25_000, error: "Exit code 1" },
      messages: ["FAIL_TRANSCRIPT"],
    },
    {
      id: "wb-lost-run",
      name: "lost-run",
      createdAt: now - 41_000,
      messages: ["LOST_TRANSCRIPT"],
    },
    {
      id: "wb-stop-run",
      name: "stop-run",
      createdAt: now - 40_000,
      provider: "google",
      model: "gemini-4",
      thinking: "low",
      result: { status: "stopped", endedAt: now - 20_000 },
      messages: ["STOP_TRANSCRIPT"],
    },
  ];
  for (const spec of settled) {
    publish(spec);
  }
}

async function verifyResponsiveAndCycling(fx: WorkbenchFixture): Promise<void> {
  const { terminal, shown, lines } = fx;
  for (const [width, height, expectedDivider] of [
    [150, 32, "│"],
    [94, 32, "── Inspector ──"],
    [67, 29, "── Inspector ──"],
    [46, 18, "── Inspector ──"],
  ] as const) {
    terminal.setSize(width, height);
    await until(
      () =>
        visibleWidth(lines()[0] ?? "") === width &&
        shown().includes("worker-02") &&
        shown().includes("W02_MARKER") &&
        shown().includes(expectedDivider),
      `simultaneous overview + live inspector mounts at ${width}x${height}`,
      shown,
    );
    assert.match(shown(), /deepseek-v4p1/u, `${width} columns show the model identity`);
    assert.doesNotMatch(shown(), /accounts\/fireworks/u, "roster chrome omits the resource path");
    assert.doesNotMatch(shown(), /�/u, "native rendering preserves terminal characters");
  }
  terminal.setSize(150, 32);
  await waitAll(
    fx,
    ["anthropic/claude-sonnet-4", "fireworks/deepseek-v4p1"],
    "wide split roster and banner surface both provider and model",
  );

  terminal.send("\r");
  await waitAll(fx, ["tab list"], "Enter focuses inspector pane");
  for (const [key, expected, reason] of [
    ["\x1b[C", ["W01_TAIL", "tab list"], "→ cycles directly to worker-01 in inspector"],
    ["\x1b[D", ["W02_MARKER", "tab list"], "← cycles back to worker-02 in inspector"],
    ["]", ["W01_TAIL"], "] cycles forward from inspector"],
    ["\t", ["enter read"], "Tab focuses roster"],
    ["]", ["W03_MARKER"], "] cycles forward from roster"],
    ["[", ["W01_TAIL"], "[ cycles backward from roster"],
  ] as const) {
    terminal.send(key);
    await waitAll(fx, expected, reason);
  }

  terminal.send("a");
  await waitAll(
    fx,
    ["FAIL_TRANSCRIPT", "Failed · end of transcript", "◉ Issues"],
    "a jumps directly to the failed child on Issues",
  );
  assert.doesNotMatch(shown(), /Following live/, "failed run never claims Following live");
  terminal.send("a");
  await waitAll(
    fx,
    ["LOST_TRANSCRIPT", "Interrupted · end of transcript"],
    "a cycles to the interrupted child",
  );
  terminal.send("a");
  await waitAll(fx, ["FAIL_TRANSCRIPT"], "a cycles back to the failed child");

  terminal.send("\r");
  await waitAll(fx, ["tab list"], "Enter focuses the failed child's short transcript");
  terminal.send("\x1b[B");
  fx.screen.renderNow();
  assert.match(
    shown(),
    /Failed · end of transcript/u,
    "Down leaves a fully visible failure at end",
  );
  assert.match(shown(), /│ ?◉ \[\d+\/\d+\] ✗ fail-run/u, "the inspector marks keyboard focus");
  assert.match(shown(), /○ ✗ fail-run/u, "the roster still marks the watched row without focus");

  terminal.setSize(196, 61);
  terminal.send("i");
  await waitAll(
    fx,
    ["Identity & Lineage", "Model:", "Assignment preview:", "Failed · end of transcript"],
    "a tall Details drawer shows the failed run's metadata without clipping the follow strip",
  );
  terminal.setSize(46, 18);
  await until(
    () =>
      visibleWidth(lines()[0] ?? "") === 46 &&
      shown().includes("Identity & Lineage") &&
      lines().at(-1)?.includes("↑↓ scroll") === true,
    "resize the open Details drawer to 46 columns",
    shown,
  );
  for (let page = 0; !shown().includes("Assignment preview:") && page < 12; page++) {
    terminal.send("\x1b[6~");
    fx.screen.renderNow();
  }
  assert.match(shown(), /Assignment preview:/u, "Details can reach the last section at 46 columns");
  assert.match(shown(), /Failed · end of transcript/u);
  terminal.send("\x1b");
  await waitAll(fx, ["tab list"], "Escape returns focus to the inspector");
  terminal.send("\t");
  await waitAll(fx, ["tab read"], "Tab returns focus to the narrow roster");
}

async function verifyPagingAndLru(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown, lines, overlayRoot } = fx;
  terminal.send("1");
  await waitAll(fx, ["◉ Active"], "return to Active tab");
  terminal.setSize(120, 18);
  await until(() => visibleWidth(lines()[0] ?? "") === 120, "resize to 120x18 for roster paging");
  if (shown().includes("tab list")) {
    terminal.send("\t");
    await waitAll(fx, ["enter read"], "focus roster before PgDn");
  }
  const rosterScroll = () =>
    components(overlayRoot()).find(
      (component): component is ScrollView =>
        component instanceof ScrollView &&
        !components(component).some(observesNativeProgress) &&
        component.viewportHeight > 0,
    );
  const beforeTop = rosterScroll()?.scrollTop ?? 0;
  const beforeSelected = lines()
    .slice(1)
    .find((line) => line.includes("◉ "));
  terminal.send("\x1b[6~");
  await until(() => {
    const scroll = rosterScroll();
    const afterSelected = lines()
      .slice(1)
      .find((line) => line.includes("◉ "));
    return (
      scroll !== undefined &&
      scroll.scrollTop > beforeTop &&
      afterSelected !== undefined &&
      afterSelected !== beforeSelected
    );
  }, "PgDn moves roster selection and viewport together");
  const pagedTop = rosterScroll()?.scrollTop ?? 0;
  terminal.send("\x1b[5~");
  await until(() => {
    const scroll = rosterScroll();
    return scroll !== undefined && scroll.scrollTop < pagedTop;
  }, "PgUp moves roster selection and viewport back up together");

  terminal.setSize(150, 32);
  terminal.send("g");
  await waitAll(fx, ["W02_MARKER"], "g jumps to top of roster");
  terminal.click(screen, "worker-01");
  await waitAll(fx, ["W01_TAIL"], "select worker-01");
  terminal.send("\r");
  await waitAll(fx, ["tab list"], "focus worker-01 inspector");
  for (let step = 0; step < 12 && !shown().includes("ANCHOR_15"); step++) {
    terminal.send("\x1b[5~");
    await delay(40);
  }
  await until(
    () => /ANCHOR_\d+/.test(shown()) && shown().includes("Reading earlier"),
    "worker-01 freezes on earlier history anchor",
    shown,
  );
  const frozenAnchor = shown().match(/ANCHOR_\d+/)?.[0];
  assertDefined(frozenAnchor);
  for (const [name, marker] of [
    ["worker-02", "W02_MARKER"],
    ["worker-03", "W03_MARKER"],
    ["worker-04", "W04_MARKER"],
    ["worker-05", "W05_MARKER"],
    ["worker-06", "W06_MARKER"],
  ] as const) {
    terminal.click(screen, name);
    await waitAll(fx, [marker], `hydrate ${name} into reading LRU`);
  }
  terminal.click(screen, "worker-01");
  await waitAll(
    fx,
    [frozenAnchor, "Reading earlier"],
    "16-entry LRU retains worker-01 frozen history anchor after visiting 5 other children",
  );
}

async function verifyTabsSearchAndSettled(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown, lines } = fx;
  terminal.send("\x1b[Z");
  await waitAll(fx, ["◉ Issues 2"], "⇧Tab switches Active → Issues");
  terminal.setSize(67, 29);
  await until(() => visibleWidth(lines()[0] ?? "") === 67, "render Issues at Fold width", shown);
  assert.doesNotMatch(shown(), /�/u, "Issues at 67 columns emits no replacement characters");
  terminal.setSize(150, 32);
  terminal.send("\x1b[Z");
  await waitAll(fx, ["◉ All 21"], "⇧Tab switches Issues → All");
  if (shown().includes("tab list")) {
    terminal.send("\t");
    await waitAll(fx, ["enter read"], "focus roster before jumping to its top");
  }
  terminal.send("g");
  await waitAll(fx, ["W02_MARKER"], "newest worker is selected");
  terminal.send("\x1b[<64;10;5M");
  await waitAll(fx, ["▾ Active"], "Active group header is visible");
  terminal.click(screen, "▾ Active");
  await waitAll(fx, ["▸ Active", "done-run"], "collapsing Active group exposes settled runs");
  terminal.click(screen, "Active 17");
  await until(
    () => shown().includes("◉ Active 17") && !shown().includes("done-run"),
    "clicking Active tab hides completed runs",
    shown,
  );
  terminal.click(screen, "All 21");
  await waitAll(fx, ["◉ All 21", "done-run"], "clicking All tab restores completed runs");
  terminal.click(screen, "▸ Active");
  await waitAll(fx, ["▾ Active"], "re-expanding Active group on All");

  terminal.send("/");
  await waitAll(fx, ["enter apply"], "/ opens inline live search");
  terminal.send("done");
  await until(
    () => shown().includes("done-run") && !shown().includes("worker-01"),
    "live search narrows roster to done-run",
    shown,
  );
  terminal.send("\r");
  await waitAll(
    fx,
    ["[/done]", "DONE_TRANSCRIPT", "Completed · end of transcript"],
    "applying search opens completed run with truthful Completed strip",
  );
  assert.doesNotMatch(shown(), /Following live/, "completed run never claims Following live");
  terminal.send("\x1b");
  await waitAll(fx, ["[/]"], "Esc clears active search filter");

  terminal.send("g");
  await waitAll(fx, ["◉ … worker-02"], "select active group row");
  terminal.send("\x1b[D");
  await waitAll(fx, ["▸ Active", "stop-run"], "collapse Active group to reveal settled stop-run");
  terminal.click(screen, "stop-run");
  await waitAll(
    fx,
    ["STOP_TRANSCRIPT", "Cancelled · end of transcript"],
    "stopped run displays truthful Cancelled · end of transcript strip",
  );
  assert.doesNotMatch(shown(), /Following live/, "stopped run never claims Following live");
  terminal.click(screen, "▸ Active");
  await waitAll(fx, ["worker-17"], "restore Active group on All tab");
}

async function verifyDetailsEscThinkingAndMouse(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown, lines } = fx;
  terminal.send("1");
  await waitAll(fx, ["◉ Active 17"], "return to Active tab");
  terminal.click(screen, "worker-02");
  await waitAll(fx, ["SECRET_THOUGHT_02", "W02_MARKER"], "worker-02 initially renders thinking");
  terminal.send("i");
  await waitAll(
    fx,
    ["accounts/fireworks/routers/deepseek-v4p1-flash-1214-ultrafast"],
    "Details still exposes the original provider resource ID",
  );
  terminal.send("\x1b");
  await until(() => !shown().includes("Identity & Lineage"), "close raw Details", shown);
  terminal.click(screen, "worker-01");
  await waitAll(fx, ["Reading earlier"], "return to frozen worker-01");
  if (shown().includes("enter read")) {
    terminal.send("\r");
    await waitAll(fx, ["tab list"], "focus worker-01 inspector");
  }
  for (let step = 0; step < 12 && !shown().includes("VISIBLE_ANSWER_01"); step++) {
    terminal.send("\x1b[6~");
    await delay(40);
  }
  for (let step = 0; step < 6 && !shown().includes("SECRET_THOUGHT_01"); step++) {
    terminal.send("\x1b[A");
    await delay(20);
  }
  await waitAll(
    fx,
    ["SECRET_THOUGHT_01", "VISIBLE_ANSWER_01", "Reading earlier"],
    "worker-01 is frozen on entry with thinking block",
  );

  terminal.send("\x14");
  await until(
    () =>
      !shown().includes("SECRET_THOUGHT_01") &&
      shown().includes("VISIBLE_ANSWER_01") &&
      shown().includes("Reading earlier"),
    "Ctrl+T hides thinking live while keeping worker-01 scroll anchor",
    shown,
  );
  terminal.click(screen, "worker-02");
  await until(
    () => shown().includes("W02_MARKER") && !shown().includes("SECRET_THOUGHT_02"),
    "Ctrl+T also updated cached worker-02 reading",
    shown,
  );
  terminal.click(screen, "worker-01");
  await until(
    () =>
      shown().includes("VISIBLE_ANSWER_01") &&
      shown().includes("Reading earlier") &&
      !shown().includes("SECRET_THOUGHT_01"),
    "returning to worker-01 keeps hidden thinking and frozen anchor",
    shown,
  );
  terminal.send("\x14");
  await waitAll(
    fx,
    ["SECRET_THOUGHT_01", "VISIBLE_ANSWER_01"],
    "second Ctrl+T restores thinking while keeping anchor",
  );

  terminal.send("i");
  await waitAll(
    fx,
    ["Identity & Lineage", "Reading earlier"],
    "i opens Details drawer while preserving follow strip",
  );
  terminal.send("\x1b[F");
  await waitAll(
    fx,
    ["Following live", "W01_TAIL", "Identity & Lineage"],
    "End resumes live following without being hijacked by Details drawer",
  );
  terminal.send("\x10");
  await until(() => !shown().includes("Identity & Lineage"), "Ctrl+P closes Details drawer", shown);

  const worker3Row = lines().findIndex((line) => line.includes("worker-03"));
  assert.ok(worker3Row >= 0, "worker-03 row is visible in wide roster");
  const dividerX = (lines()[worker3Row] ?? "").indexOf("│");
  assert.ok(dividerX > 10, "wide vertical divider locates trailing column of roster row");
  terminal.clickAt(dividerX - 3, worker3Row); // Leave the gutter and roster scrollbar outside the click.
  await waitAll(fx, ["W03_MARKER"], "clicking trailing whitespace of roster row selects child");

  terminal.send("\x1b[<64;10;5M");
  await waitAll(fx, ["▾ Running"], "Running group header is visible");
  terminal.click(screen, "▾ Running");
  await waitAll(fx, ["▸ Running"], "clicking group header collapses Running group");
  terminal.click(screen, "▸ Running");
  await waitAll(fx, ["▾ Running"], "clicking collapsed group header expands Running group");
  terminal.click(screen, "i details");
  await waitAll(fx, ["Identity & Lineage"], "clickable footer opens details");
  terminal.click(screen, "▾ details");
  await until(
    () => !shown().includes("Identity & Lineage"),
    "clickable inspector header closes details",
    shown,
  );

  terminal.send("/");
  terminal.send("worker-01");
  terminal.send("\r");
  await waitAll(fx, ["[/worker-01]"], "search applied before Esc chain");
  terminal.send("\r");
  await waitAll(fx, ["tab list"], "focus inspector before zoom");
  terminal.send("z");
  await waitAll(fx, ["▾ split"], "z zooms inspector");
  terminal.send("i");
  await waitAll(fx, ["Identity & Lineage"], "i opens drawer over zoom");

  terminal.send("\x1b");
  await until(
    () => !shown().includes("Identity & Lineage") && shown().includes("▾ split"),
    "Esc #1 closes Details drawer first",
    shown,
  );
  terminal.send("\x1b");
  await waitAll(fx, ["▸ full", "[/worker-01]"], "Esc #2 exits zoom second");
  terminal.send("\x1b");
  await waitAll(fx, ["[/]", "Agents · read-only"], "Esc #3 clears search query third");
  terminal.send("\x1b");
  await until(() => !shown().includes("Agents · read-only"), "Esc #4 closes workbench last", shown);
}

nodeTest(
  "live split workbench supports responsive panes, direct cycling, issue jump, paging, 16-entry LRU, filters, search, details/Esc precedence, live thinking toggle, and mouse targets",
  { timeout: 30000 },
  async (t) => {
    const overlays = spy(TuiAltScreen.prototype, "showOverlay");
    t.after(() => overlays.restore());

    const session = await createObserveTuiSession(t, {
      prefix: "observer-workbench-",
      providerName: "observe-workbench",
      observerMode: "manual",
      prepare: ({ root, base, owner }) => populateWorkbenchRuns(root, base, owner),
    });

    const { terminal, runtime, shown, lines, sendCommand } = session;
    const screen = session.screen();
    const status = "Agents: 17 active · showing 4 · /agents";
    for (const [width, height] of [
      [67, 29],
      [46, 18],
      [150, 32],
    ] as const) {
      terminal.setSize(width, height);
      await until(
        () => shown().includes(status) && lines().length === height,
        `live-only strip fits ${width}×${height}`,
        shown,
      );
      const strip = lines().filter((line) => line.includes("Agents:") || line.includes("● worker"));
      assert.equal(strip.length, 3, "the strip is a heading and two compact rows");
      assert.equal(strip.join("").match(/\/agents/gu)?.length, 1);
      assert.equal(strip.join("").match(/● worker-/gu)?.length, 4);
      assert.ok(
        strip.every((line) => visibleWidth(line) <= width),
        strip.join("\n"),
      );
      assert.doesNotMatch(strip.join(""), /Issues|Attention|�/u);
    }
    terminal.setSize(46, 18);
    await until(() => lines().length === 18, "resize before native strip tap", shown);
    for (const [target, marker] of [
      ["● worker-02", "W02_MARKER"],
      ["● worker-01", "W01_TAIL"],
    ] as const) {
      terminal.click(screen, target);
      await waitAll({ shown }, ["◉ Active 17", marker], `tap ${target} opens its run`);
      terminal.send("\x1b");
      await until(() => shown().includes(status), "return from tapped child to editor", shown);
    }
    terminal.setSize(100, 32);
    const openCommand = sendCommand("/agents");
    await until(
      () => shown().includes("Agents · read-only") && shown().includes("W02_MARKER"),
      "live split workbench opens on Active with newest worker-02 selected",
      shown,
    );
    const fx: WorkbenchFixture = {
      terminal,
      screen,
      shown,
      lines,
      overlayRoot: () => {
        const call = overlays.lastCall;
        assertDefined(call);
        return call.args[0];
      },
    };
    await verifyResponsiveAndCycling(fx);
    await verifyPagingAndLru(fx);
    await verifyTabsSearchAndSettled(fx);
    await verifyDetailsEscThinkingAndMouse(fx);
    await openCommand;
    assert.equal(runtime.session.isStreaming, false, "workbench navigation never wakes a model");
  },
);

nodeTest(
  "the Active roster counts only live work while retaining a finished reading",
  async (t) => {
    const session = await createObserveTuiSession(t, {
      prefix: "observer-finished-",
      providerName: "observe-finished",
      observerMode: "manual",
      prepare: ({ root, base, owner }) => {
        const identity = { ...ownIdentity(), token: "workbench-actor" };
        for (const [index, name] of ["working", "waiting", "finishing"].entries()) {
          publishWorkbenchRun({
            root,
            base,
            owner,
            identity,
            spec: {
              id: name,
              name,
              createdAt: Date.now() + index,
              live: true,
              messages: [
                ...Array.from({ length: 45 }, (_, row) => `Record ${row}`),
                `TAIL_${name}`,
              ],
            },
          });
        }
        write(path.join(base, "waiting", "waiting.json"), {
          since: Date.now(),
          work: [{ id: "check", description: "Verify build" }],
        });
      },
    });
    const { terminal, shown, lines, sendCommand } = session;
    const screen = session.screen();
    const wait = (parts: readonly string[], reason: string) =>
      until(() => parts.every((part) => shown().includes(part)), reason, shown);
    terminal.setSize(136, 30);
    await wait(["Agents: 3 active"], "initial live roster");
    const open = sendCommand("/agents finishing");
    await wait(["Active 3", "Running (2)", "Waiting (1)", "TAIL_finishing"], "mixed live groups");
    terminal.send("\x1b[H");
    await wait(["Record 25", "Reading earlier", "end live"], "reading before settlement");

    write(path.join(session.base, "finishing", "result.json"), {
      id: "finishing",
      owner: session.owner,
      status: "completed",
      endedAt: Date.now(),
    });
    session.reconcile();
    await wait(
      ["Active 2", "Running (1)", "Waiting (1)", "Finished (1)", "Record 25", "end latest"],
      "settlement updates counts and preserves the history position",
    );
    assert.doesNotMatch(shown(), /end live/u);
    terminal.click(screen, "end latest");
    await wait(
      ["Completed · end of transcript", "TAIL_finishing"],
      "footer opens the finished tail",
    );

    terminal.click(screen, "▾ Finished");
    await wait(
      ["▸ Finished (1)", "Active 2", "TAIL_finishing"],
      "collapsed group keeps the reading",
    );
    terminal.click(screen, "▸ Finished");
    await wait(["▾ Finished (1)"], "finished runs can be shown again");
    terminal.click(screen, "working");
    await wait(["TAIL_working", "Following live"], "a live child is still selectable");
    terminal.send("\t");
    await wait(["enter read"], "focus the roster before selecting the last row");
    terminal.send("\x1b[F");
    await wait(["Completed · end of transcript", "TAIL_finishing"], "roster End selects the pin");

    terminal.setSize(46, 18);
    await until(
      () =>
        visibleWidth(lines()[0] ?? "") === 46 &&
        shown().includes("Active 2") &&
        shown().includes("TAIL_finishing"),
      "the narrow roster retains the count and selected reading",
      shown,
    );
    terminal.send("\x1b");
    await open;
  },
);
