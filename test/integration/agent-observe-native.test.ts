import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as sdk from "@earendil-works/pi-coding-agent";
import {
  stripTerminalSequences,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import { spy } from "sinon";
import type { ObservationClient } from "../../src/agent/observe-client.ts";
import { renderCompactResult } from "../../src/shared/compact-cards.ts";
import {
  CaptureTerminal,
  components,
  observesNativeProgress,
  until,
} from "../support/agent-observe-integration.ts";
import { createObserveTuiSession, visibleText } from "../support/agent-observe-tui.ts";
import { assertDefined, record } from "../support/assertions.ts";

function requests(root: string): number {
  const file = path.join(root, "requests.jsonl");
  if (!fs.existsSync(file)) {
    return 0;
  }
  const raw = fs.readFileSync(file, "utf8").trim();
  return raw === "" ? 0 : raw.split("\n").length;
}

function actorExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}

async function cleanupActors(root: string): Promise<void> {
  const file = path.join(root, "sessions.jsonl");
  const raw = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "";
  const entries = raw === "" ? [] : raw.split("\n");
  const pids = entries
    .map((line) => record(JSON.parse(line)))
    .filter((entry) => entry["child"] === true)
    .map((entry) => {
      assert.ok(typeof entry["pid"] === "number");
      return entry["pid"];
    });
  await until(
    () => pids.every(actorExited),
    "actual owned native actors exit after attachment shutdown",
  );
  fs.rmSync(root, { recursive: true, force: true });
}

async function firstPageNavigation(
  terminal: CaptureTerminal,
  view: TUI | undefined,
  fork: boolean,
): Promise<void> {
  const visible = () => visibleText(terminal, view);
  terminal.clear();
  terminal.send("\x10");
  await until(
    () => visible().includes("Identity & Lineage") && visible().includes("▾ details"),
    "Details drawer is keyboard reachable",
    visible,
  );
  if (fork) {
    assert.match(visible(), /Fork context: includes inherited parent activity/);
  }
  terminal.clear();
  terminal.send("\x1b[6~");
  await until(
    () => visible().includes(".jsonl"),
    "Details drawer scrolls via keyboard to the complete journal identity",
    visible,
  );
  for (let step = 0; step < 6 && !visible().includes("Assignment preview"); step++) {
    terminal.send("\x1b[B");
    await delay(20);
  }
  await until(
    () => visible().includes(".jsonl") && visible().includes("Assignment preview"),
    "Details drawer scrolls via keyboard to the complete journal identity and assignment preview",
    visible,
  );
  terminal.clear();
  terminal.send("\x1b");
  await until(
    () =>
      view instanceof TuiAltScreen
        ? !visible().includes("Identity & Lineage") && visible().includes("Following live")
        : visible().includes("▸ details") && visible().includes("esc close"),
    "Escape closes Details drawer before the workbench",
    visible,
  );
  terminal.clear();
  terminal.send("\x1b[5~");
  await until(
    () => /Reading earlier|New activity below/.test(visible()),
    "first-page Page Up suspends follow",
    visible,
  );
  if (view instanceof TuiAltScreen) {
    assert.match(
      visible(),
      /CHILD_TEXT_LIVE|observe_gate/,
      "Page Up at the beginning cannot blank the first conversation page",
    );
  }
  terminal.send("\x1b[F");
  await until(
    () => visible().includes("Following live"),
    "End returns from the first page",
    visible,
  );
}

async function resizeLiveReading(terminal: CaptureTerminal, visible: () => string): Promise<void> {
  const steps: readonly (readonly [() => void, () => boolean, string])[] = [
    [
      () => terminal.setSize(120),
      () => visible().includes("CHILD_TEXT_LIVE") && visible().includes("watch-child"),
      "wide split keeps roster and live reading visible simultaneously",
    ],
    [
      () => terminal.send("\t"),
      () => visible().includes("enter read"),
      "wide Tab focuses roster while keeping live reading visible",
    ],
    [
      () => terminal.setSize(94),
      () =>
        visible().includes("watch-child") &&
        visible().includes("CHILD_TEXT_LIVE") &&
        visible().includes("Inspector"),
      "medium width keeps roster and live reading mounted simultaneously",
    ],
    [
      () => terminal.setSize(58),
      () => visible().includes("watch-child") && visible().includes("CHILD_TEXT_LIVE"),
      "narrow width keeps peek roster and live reading mounted simultaneously",
    ],
    [
      () => terminal.send("z"),
      () => visible().includes("Watching") && !visible().includes("CHILD_TEXT_LIVE"),
      "z zooms roster and pauses/hides the live transcript",
    ],
    [
      () => terminal.send("z"),
      () => visible().includes("CHILD_TEXT_LIVE"),
      "z returns to split and restores the live reading without changing focus",
    ],
    [
      () => terminal.setSize(120),
      () => visible().includes("CHILD_TEXT_LIVE") && visible().includes("enter read"),
      "widening restores wide split with roster focus intact",
    ],
    [() => terminal.send("\t"), () => visible().includes("tab list"), "Tab returns to inspector"],
  ];
  for (const [act, check, reason] of steps) {
    terminal.clear();
    act();
    await until(check, reason, visible);
  }
}

function renderedViewport(view: TuiAltScreen | TuiMainScreen): string {
  if (view instanceof TuiAltScreen) {
    return view.getScreenLines().map(stripTerminalSequences).join("\n");
  }
  // Regular mode only writes changed rows to the terminal.
  const { previousLines, previousViewportTop, previousHeight } = view.captureRenderState();
  return previousLines
    .slice(previousViewportTop, previousViewportTop + previousHeight)
    .map(stripTerminalSequences)
    .join("\n");
}

async function openRunningTool(terminal: CaptureTerminal, frame: () => string): Promise<void> {
  await until(
    () =>
      frame().includes("◉ ▾ Activity · 1 call · 1 running") &&
      frame().includes("▸ observe_gate · running"),
    "the live call is visible with its output closed before any disclosure",
    frame,
  );
  terminal.send("\x0f");
  await until(
    () =>
      frame().includes("◉ ▸ Activity · 1 call · 1 running") &&
      !frame().includes("observe_gate · running"),
    "configured app.tools.expand key closes the default-open group in one press",
    frame,
  );
  terminal.send("\r");
  await until(
    () => frame().includes("▾ Activity") && frame().includes("▸ observe_gate · running"),
    "Enter reopens the Activity group without expanding the tool",
    frame,
  );
  terminal.send("\x1b[B");
  await until(
    () => frame().includes("◉ ▸ observe_gate · running"),
    "Down selects the folded tool in the Activity group",
    frame,
  );
  terminal.send("\r");
  await until(() => frame().includes("◉ observe_gate"), "Enter opens the running tool", frame);
  assert.match(frame(), /Following live/u, "opening a tool that fits keeps following");
}

function visibleProgressRows(frame: string): string[] {
  return frame.split("\n").flatMap((line) => {
    const start = line.indexOf("LIVE_ROW_1_");
    return start < 0 ? [] : [line.slice(start)];
  });
}

async function verifyFullscreenMouseControls(options: {
  readonly terminal: CaptureTerminal;
  readonly view: TUI | undefined;
  readonly root: string;
  readonly runtime: sdk.AgentSessionRuntime;
}): Promise<void> {
  const { terminal, view, root, runtime } = options;
  assert.ok(view instanceof TuiAltScreen);
  const screen = view;
  const screenLines = () => screen.getScreenLines().map(stripTerminalSequences);
  const click = (text: string) => terminal.click(screen, text);
  const frame = () => screenLines().join("\n");
  const before = requests(root);

  const summary = "Delegate watch-child 雪 · OBSERVE_CHILD";
  const context = "Fresh context";
  const compactParent = "getCompactView" in runtime.session.settingsManager;
  const parentGroup = "▸ Activity · 1 call";
  if (compactParent) {
    await until(() => frame().includes(parentGroup), "the parent honors full compact view", frame);
    click(parentGroup);
  }
  const showsSummary = () =>
    frame().includes(summary) &&
    frame().includes("Launch recorded") &&
    !frame().includes(context) &&
    (compactParent || frame().includes("ctrl+o to expand"));
  await until(showsSummary, "settled delegate card summarizes the launch receipt", frame);
  click(summary);
  await until(
    () =>
      frame().includes(context) &&
      frame().includes("Launch recorded") &&
      !frame().includes("ctrl+o to expand"),
    "native card click expands the actual launch receipt and its context",
    frame,
  );
  click(context);
  await until(showsSummary, "native card click collapses back to the launch summary", frame);
  if (compactParent) {
    click("▾ Activity · 1 call");
    await until(() => frame().includes(parentGroup), "the parent group closes again", frame);
  }

  terminal.clear();
  click("● watch-child");
  await until(
    () => frame().includes("CHILD_TEXT_LIVE") && frame().includes("▸ observe_gate · running"),
    "the widget opens the live child directly with its folded tool row visible",
    () => screenLines().join("\n"),
  );
  assert.equal(requests(root), before, "click-to-watch does not wake either model");
  assert.equal(runtime.session.isStreaming, true, "click-to-watch does not abort the parent");

  click("▸ full");
  await until(
    () =>
      screenLines().some((line) => line.includes("▾ split")) &&
      screenLines().some((line) => line.includes("CHILD_TEXT_LIVE")),
    "header zoom control expands inspector full-screen",
    () => screenLines().join("\n"),
  );
  click("▾ split");
  await until(
    () => screenLines().some((line) => line.includes("▸ full")),
    "header split control restores split view",
    () => screenLines().join("\n"),
  );

  terminal.setSize(46);
  await until(() => visibleWidth(screenLines()[0] ?? "") === 46, "narrow frame is rendered");
  assert.ok(
    (screenLines().at(-1) ?? "").startsWith("esc close"),
    `expected esc close on the far left of the narrow footer:\n${screenLines().at(-1) ?? ""}`,
  );
  click("esc close");
  await until(
    () => !screenLines().some((line) => line.includes("Agents · read-only")),
    "clicking esc close exits workbench in one click",
    () => screenLines().join("\n"),
  );
  terminal.setSize(100);
  if (compactParent) {
    await until(
      () => frame().includes(parentGroup),
      "leaving the child inspector keeps the parent group collapsed",
      frame,
    );
  }
  assert.equal(requests(root), before, "mouse controls do not send or wake a model");
}

nodeTest("native fullscreen card collapses a generic long logical tool output line", async (t) => {
  sdk.initTheme("dark", false);
  const terminal = new CaptureTerminal();
  const screen = new TuiAltScreen(terminal);
  t.after(() => screen.stop());
  const card = new sdk.ToolExecutionComponent(
    "delegate",
    "generic-output",
    {},
    {},
    { renderResult: renderCompactResult },
    screen,
    process.cwd(),
  );
  card.updateResult({
    content: [
      { type: "text", text: `OUTPUT_START ${"wrapped 雪😀 output ".repeat(100)} OUTPUT_END` },
    ],
    details: {},
    isError: false,
  });
  screen.addChild(card);
  screen.start();

  const lines = () => screen.getScreenLines().map(stripTerminalSequences);
  const frame = () => lines().join("\n");
  const collapsed = () => /OUTPUT_START[\s\S]*more lines.*to expand/u.test(frame());
  await until(collapsed, "the generic preview renders with an expand hint", frame);
  assert.equal(lines().filter((line) => line.includes("wrapped 雪😀 output")).length, 4);
  assert.doesNotMatch(frame(), /OUTPUT_END/u);

  terminal.click(screen, "OUTPUT_START");
  await until(() => frame().includes("OUTPUT_END"), "click reveals the full long line", frame);
  terminal.click(screen, "OUTPUT_END");
  await until(
    () => collapsed() && !frame().includes("OUTPUT_END"),
    "click restores the generic visual preview",
    frame,
  );
});

for (const tuiMode of ["fullscreen", "regular"] as const) {
  nodeTest(
    `native ${tuiMode} observer watches an actual child without waking or aborting either agent and clears on replacement`,
    { timeout: 45000 },
    async (t) => {
      const providerFile = path.resolve("test/fixtures/agent-observe-provider.ts");
      const screenPrototype = {
        fullscreen: TuiAltScreen.prototype,
        regular: TuiMainScreen.prototype,
      }[tuiMode];
      const overlays = spy(screenPrototype, "showOverlay");
      t.after(() => overlays.restore());

      const work: { prompt?: Promise<void>; root?: string } = {};
      const release = (name: string) => {
        if (work.root !== undefined) {
          fs.writeFileSync(path.join(work.root, `release-${name}`), "release");
        }
      };

      const session = await createObserveTuiSession(t, {
        prefix: "observer-",
        providerName: "observe-fixture",
        observerMode: "extension",
        tuiMode,
        perSessionServices: true,
        additionalExtensionPaths: [providerFile],
        settingsJson: {
          ...(tuiMode === "fullscreen" ? { compactView: true } : {}),
          extensions: [providerFile],
          compaction: { enabled: false },
          retry: { enabled: false },
        },
        extraEnv: (root) => ({
          OBSERVE_TEST_ROOT: root,
          OBSERVE_TEST_CONTEXT: tuiMode === "regular" ? "fork" : "fresh",
        }),
        onBeforeDispose: async () => {
          for (const name of ["child", "stream-start", "stream-middle", "parent"]) {
            release(name);
          }
          await work.prompt;
        },
        onAfterRestore: cleanupActors,
      });

      work.root = session.root;
      const { root, base, terminal, runtime, shown: visible, sendCommand, disposeNow } = session;
      const view = session.view();
      assert.ok(view instanceof TuiAltScreen || view instanceof TuiMainScreen);
      const frame = () => renderedViewport(view);

      const emptyCommand = sendCommand("/agents");
      await until(
        () => terminal.text().includes("No saved child runs in this session."),
        "native command opens empty inventory",
        () => terminal.text(),
      );
      terminal.send("\x1b");
      await emptyCommand;

      work.prompt = runtime.session.prompt("START_OBSERVE");
      await until(
        () =>
          fs.existsSync(path.join(root, "child-ready")) &&
          fs.existsSync(path.join(root, "parent-ready")),
        "actual provider and child tool are both live",
      );
      await until(
        () => terminal.text().includes("● watch-child 雪 ·"),
        "above-editor widget names the running child without opening /agents",
      );
      const childStart = fs
        .readFileSync(path.join(root, "sessions.jsonl"), "utf8")
        .trim()
        .split("\n")
        .map((line) => record(JSON.parse(line)))
        .find((entry) => entry["child"] === true);
      assertDefined(childStart);
      assert.equal(
        childStart["observerCommand"],
        false,
        "human command is not registered in native children",
      );

      const runId = fs
        .readdirSync(base)
        .find((name) => fs.existsSync(path.join(base, name, "launch.json")));
      assertDefined(runId);
      const runDir = path.join(base, runId);
      if (tuiMode === "fullscreen") {
        await verifyFullscreenMouseControls({ terminal, view, root, runtime });
      }

      terminal.clear();
      terminal.send("/agents");
      terminal.send("\r");
      await until(
        () => terminal.text().includes("watch-child") && terminal.text().includes("enter read"),
        "native key path lists child while parent streams",
      );
      const calls = requests(root);
      terminal.clear();
      terminal.setSize(100, 10);
      await until(
        () => terminal.text().includes("◉ … watch-child"),
        "selected child stays visible in a ten-row terminal",
        () => terminal.text(),
      );
      terminal.clear();
      terminal.setSize(100, 32);
      await until(
        () =>
          terminal.text().includes("CHILD_TEXT_LIVE") && terminal.text().includes("observe_gate"),
        "published assistant text and pending native tool call appear",
        () => terminal.text(),
      );
      terminal.send("\r");
      await until(() => visible().includes("tab list"), "Enter focuses inspector pane");
      assert.match(terminal.text(), /native-observe/);
      assert.match(terminal.text(), /Following live/);

      await firstPageNavigation(terminal, view, tuiMode === "regular");
      const launch = record(JSON.parse(fs.readFileSync(path.join(runDir, "launch.json"), "utf8")));
      assert.ok(typeof launch["sessionFile"] === "string");
      const journalFile = launch["sessionFile"];
      await resizeLiveReading(terminal, visible);

      await openRunningTool(terminal, frame);
      fs.writeFileSync(path.join(root, "progress-child"), "1");
      await until(
        () => frame().includes("LIVE_PROGRESS_1_END") && frame().includes("Following live"),
        "actual native tool progress appears without pressing End and before its result exists",
        frame,
      );
      assert.doesNotMatch(
        fs.readFileSync(journalFile, "utf8"),
        /LIVE_PROGRESS_1/,
        "progress is transient, not an already-published result",
      );
      terminal.send("\x0f");
      await until(
        () => frame().includes("▸ observe_gate · running") && !frame().includes("LIVE_PROGRESS_1"),
        "configured app.tools.expand key folds the selected tool output",
        frame,
      );
      terminal.send("\r");
      await until(
        () =>
          frame().includes("◉ observe_gate") && /Reading earlier|New activity below/u.test(frame()),
        "opening long output keeps its heading in view by pausing follow",
        frame,
      );
      assert.doesNotMatch(frame(), /LIVE_PROGRESS_1_END/u, "the reader stays at the tool heading");
      terminal.send("\x1b[F");
      await until(
        () => frame().includes("LIVE_PROGRESS_1_END") && frame().includes("Following live"),
        "End resumes following the expanded native partial output",
        frame,
      );
      terminal.clear();
      terminal.send("\x1b[5~");
      await until(
        () => /Reading earlier|New activity below/.test(visible()),
        "Page Up suspends following",
        visible,
      );
      const anchors = visibleProgressRows(visible());
      assert.ok(anchors.length > 0, "earlier partial-output rows are actually visible");

      const shown = overlays.lastCall;
      assertDefined(shown);
      const transcript = components(shown.args[0]).find(observesNativeProgress);
      assertDefined(transcript);
      const observe = transcript.observe.bind(transcript);
      let processed = false;
      const observation = t.mock.method(transcript, "observe", (client?: ObservationClient) => {
        observe(client);
        processed ||= [...(client?.tools.values() ?? [])].some(
          (tool) =>
            tool.name === "observe_gate" &&
            tool.partial !== undefined &&
            record(record(record(tool.partial)["json"])["details"])["progress"] === "2",
        );
      });
      terminal.clear();
      fs.writeFileSync(path.join(root, "progress-child"), "2");
      await until(
        () => processed,
        "selected viewer processes native progress 2 before checking the frozen viewport",
        visible,
      );
      observation.mock.restore();
      view.renderNow(true);
      assert.match(visible(), /New activity below/);
      assert.doesNotMatch(
        visible(),
        /LIVE_ROW_2_/,
        "incoming progress does not reflow the earlier viewport",
      );
      if (view instanceof TuiAltScreen) {
        assert.deepEqual(visibleProgressRows(visible()), anchors);
      }

      terminal.send("\x1b[F");
      await until(
        () => visible().includes("LIVE_PROGRESS_2_END"),
        "End resumes live output and preserves local tool expansion",
        visible,
      );

      terminal.setSize(46);
      terminal.clear();
      const updates = spy(sdk.AssistantMessageComponent.prototype, "updateContent");
      t.after(() => updates.restore());
      release("child");
      await until(
        () =>
          fs.existsSync(path.join(root, "gate-stream-start")) &&
          visible().includes("CHILD_TOOL_ERROR_FACT") &&
          visible().includes("CHILD_STREAM_START"),
        "the same watch shows the tool result and the start of the live answer",
        visible,
      );
      const beforeAnswer = fs.readFileSync(journalFile, "utf8");
      assert.match(beforeAnswer, /CHILD_TOOL_ERROR_FACT/);
      assert.doesNotMatch(
        beforeAnswer,
        /CHILD_STREAM_START/,
        "visible assistant text is genuinely live",
      );
      assert.match(visible(), /CHILD_THINKING_FACT/);

      release("stream-start");
      await until(
        () =>
          fs.existsSync(path.join(root, "gate-stream-middle")) &&
          visible().includes("Child streaming row 20"),
        "the live answer keeps growing below its completed thinking",
        visible,
      );
      const streamed = updates
        .getCalls()
        .filter((call) =>
          call.args[0].content.some(
            (block) => block.type === "text" && block.text.includes("CHILD_STREAM_START"),
          ),
        );
      assert.ok(streamed.length > 1, "several answer revisions reached the native component");
      assert.doesNotMatch(
        fs.readFileSync(journalFile, "utf8"),
        /CHILD_FINAL_FACT/,
        "the parse count covers only the live message",
      );
      assert.equal(
        new Set(streamed.map((call): unknown => call.thisValue)).size,
        1,
        "answer revisions reuse one native assistant component",
      );

      release("stream-middle");
      await until(
        () => visible().includes("CHILD_FINAL_FACT"),
        "the same watch follows the answer to its final line",
        visible,
      );
      assert.equal(
        requests(root),
        calls + 1,
        "only the child's post-tool provider request occurred",
      );
      await until(
        () => fs.existsSync(path.join(runDir, "result.json")),
        "canonical completion is published",
      );
      assert.match(fs.readFileSync(journalFile, "utf8"), /CHILD_FINAL_FACT/);
      await until(
        () => visible().includes("Completed · end of transcript"),
        "settled child renders truthful Completed terminal strip instead of Following live",
        visible,
      );

      terminal.clear();
      terminal.setSize(47);
      await until(
        () => visible().includes("Completed · end of transcript"),
        "settled child repaints without Following live",
        visible,
      );
      assert.doesNotMatch(visible(), /Following live/, "settled run never claims Following live");
      const actor = record(
        JSON.parse(fs.readFileSync(path.join(runDir, "actor.lock/process.json"), "utf8")),
      );
      assert.ok(typeof actor["pid"] === "number");
      process.kill(actor["pid"], 0);
      assert.equal(
        runtime.session.isStreaming,
        true,
        "watch input never aborted the active parent",
      );

      terminal.clear();
      terminal.send("\x1b");
      terminal.setSize(100);
      await until(
        () =>
          view instanceof TuiAltScreen
            ? !visible().includes("Agents · read-only") && !visible().includes("Agents:")
            : !visible().includes("Agents · read-only"),
        "single Escape closes split workbench and zero-active strip clears",
        visible,
      );

      terminal.clear();
      terminal.send("/agents");
      terminal.send("\r");
      await until(
        () => visible().includes("Active 0") && visible().includes("◉ All 1"),
        "reopening after settlement defaults to All tab showing completed history",
        visible,
      );
      terminal.clear();
      terminal.send("1");
      await until(
        () => visible().includes("No active child runs"),
        "completed child is hidden on the Active tab",
        visible,
      );
      terminal.send("\r");
      view.renderNow();
      assert.doesNotMatch(
        visible(),
        /Use a full child run ID/,
        "confirming on an empty /agents list does not show an empty-ID error",
      );
      assert.doesNotMatch(visible(), /watch-child 雪 · done/);
      assert.equal(requests(root), calls + 1, "hiding completed work never wakes a model");
      terminal.send("\x1b");

      terminal.clear();
      terminal.send(`/agents ${runId.slice(0, 8)}`);
      terminal.send("\r");
      terminal.setSize(60);
      await until(
        () => terminal.text().includes("CHILD_FINAL_FACT"),
        "visible unique eight-character prefix opens the child read-only",
        () => terminal.text(),
      );
      assert.doesNotMatch(terminal.text(), /\.jsonl/, "journal paths stay behind Details");
      assert.equal(requests(root), calls + 1, "direct watching is also non-waking");

      release("parent");
      await work.prompt;
      await runtime.session.waitForIdle();
      terminal.send("\x1b");
      terminal.clear();

      const replacement = await runtime.newSession();
      assert.equal(replacement.cancelled, false);
      const newCommand = sendCommand("/agents");
      terminal.clear();
      await until(
        () => visible().includes("No saved child runs in this session."),
        "replacement cannot mix previous owner's children",
        visible,
      );
      assert.equal(runtime.session.isStreaming, false);
      await disposeNow();
      await newCommand;
      assert.equal(terminal.input, undefined, "native terminal transport is stopped");
    },
  );
}
