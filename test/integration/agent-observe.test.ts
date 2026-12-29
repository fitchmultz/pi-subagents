import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import {
  Container,
  ProcessTerminal,
  ScrollView,
  stripTerminalSequences,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  type Component,
  type TUI,
} from "@earendil-works/pi-tui";
import * as sdk from "@earendil-works/pi-coding-agent";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  InMemoryCredentialStore,
  type AssistantMessage,
} from "@earendil-works/pi-ai";
import { nativeSdkRoot } from "../support/native-sdk.ts";
import { assertDefined, record } from "../support/assertions.ts";
import { spy, stub } from "sinon";
import { usageLaunch } from "../support/agent-launch.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { Observer } from "../../src/agent/observe.ts";
import { registerAgentsCommand } from "../../src/agent/observe-command.ts";
import { write } from "../../src/agent/storage.ts";
import type { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import type { ObservationClient } from "../../src/agent/observe-client.ts";

// These tests exercise an already-configured Pi, not the first-run fullscreen overlay.
const observerSettings = { quietStartup: true, theme: "dark", radiusIntroShown: true };

function components(component: Component): Component[] {
  return [
    component,
    ...(component instanceof Container ? component.children.flatMap(components) : []),
  ];
}

function observesNativeProgress(
  component: Component,
): component is Container & Pick<ObserverTranscript, "observe" | "version"> {
  return (
    component instanceof Container &&
    "observe" in component &&
    typeof component.observe === "function" &&
    "version" in component &&
    typeof component.version === "number"
  );
}

class CaptureTerminal extends ProcessTerminal {
  output = "";
  input?: ((data: string) => void) | undefined;
  resize?: (() => void) | undefined;
  width = 100;
  height = 32;
  override get columns(): number {
    return this.width;
  }
  override get rows(): number {
    return this.height;
  }
  override start(input: (data: string) => void, resize: () => void): void {
    this.input = input;
    this.resize = resize;
  }
  override stop(): void {
    this.input = undefined;
    this.resize = undefined;
  }
  override write(data: string): void {
    this.output = (this.output + data).slice(-1048576);
  }
  override moveBy(lines: number): void {
    this.write(`\x1b[${Math.abs(lines)}${lines < 0 ? "A" : "B"}`);
  }
  override hideCursor(): void {
    this.write("\x1b[?25l");
  }
  override showCursor(): void {
    this.write("\x1b[?25h");
  }
  override clearLine(): void {
    this.write("\x1b[K");
  }
  override clearFromCursor(): void {
    this.write("\x1b[J");
  }
  override clearScreen(): void {
    this.write("\x1b[2J\x1b[H");
  }
  override setTitle(title: string): void {
    this.write(`\x1b]0;${title}\x07`);
  }
  override setProgress(active: boolean): void {
    this.write(`\x1b]9;4;${active ? 3 : 0}\x07`);
  }
  override async drainInput(): Promise<void> {
    return Promise.resolve();
  }
  send(data: string): void {
    this.input?.(data);
  }
  click(screen: TuiAltScreen, text: string, rowText = text): void {
    const rows = screen.getScreenLines().map(stripTerminalSequences);
    const y = rows.findIndex((row) => row.includes(rowText) && row.includes(text));
    assert.ok(y >= 0, `visible mouse target: ${text}\n${rows.join("\n")}`);
    const targetRow = rows[y];
    assert.ok(targetRow !== undefined, `visible mouse target row: ${text}`);
    const x = visibleWidth(targetRow.slice(0, targetRow.indexOf(text)));
    this.clickAt(x, y);
  }
  clickAt(x: number, y: number): void {
    this.send(`\x1b[<0;${x + 1};${y + 1}M`);
    this.send(`\x1b[<0;${x + 1};${y + 1}m`);
  }
  setSize(width: number, height?: number): void {
    this.width = width;
    if (height !== undefined) {
      this.height = height;
    }
    this.resize?.();
  }
  text(): string {
    return stripTerminalSequences(this.output);
  }
  clear(): void {
    this.output = "";
  }
}
async function until(
  check: () => boolean,
  reason: string,
  detail?: () => string,
  timeout = 15000,
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!check()) {
    assert.ok(Date.now() < deadline, `${reason}\n${detail?.() ?? ""}`);
    await delay(20);
  }
}
async function waitForCompletionTurn(session: sdk.AgentSession, id: string): Promise<void> {
  await until(
    () =>
      session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom_message" &&
            entry.customType === "agent-completion" &&
            typeof entry.details === "object" &&
            entry.details !== null &&
            "id" in entry.details &&
            entry.details.id === id,
        ),
    `asynchronous child ${id} completion reaches the parent`,
  );
  await session.waitForIdle();
}
function requests(root: string): number {
  return fs.readFileSync(path.join(root, "requests.jsonl"), "utf8").trim().split("\n").length;
}

function actorExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && "code" in error && error.code === "ESRCH";
  }
}
function restoreEnvironment(prior: Record<string, string | undefined>): void {
  for (const [key, value] of Object.entries(prior)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}
async function cleanupActors(root: string): Promise<void> {
  const file = path.join(root, "sessions.jsonl");
  const entries = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
  const pids = entries
    .map((line) => record(JSON.parse(line)))
    .filter((entry) => entry.child === true)
    .map((entry) => {
      assert.ok(typeof entry.pid === "number");
      return entry.pid;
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
  const visible = () =>
    view instanceof TuiAltScreen
      ? view.getScreenLines().map(stripTerminalSequences).join("\n")
      : terminal.text();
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
  assert.match(visible(), /\.jsonl/);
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

async function resizeLiveReading(options: {
  terminal: CaptureTerminal;
  visible: () => string;
}): Promise<void> {
  const { terminal, visible } = options;
  terminal.clear();
  terminal.width = 120;
  terminal.resize?.();
  await until(
    () => visible().includes("CHILD_TEXT_LIVE") && visible().includes("watch-child"),
    "wide split keeps roster and live reading visible simultaneously",
    visible,
  );
  terminal.clear();
  terminal.send("\t");
  await until(
    () => visible().includes("enter read"),
    "wide Tab focuses roster while keeping live reading visible",
    visible,
  );
  terminal.clear();
  terminal.width = 94;
  terminal.resize?.();
  await until(
    () =>
      visible().includes("watch-child") &&
      visible().includes("CHILD_TEXT_LIVE") &&
      visible().includes("Inspector"),
    "medium width keeps roster and live reading mounted simultaneously",
    visible,
  );
  terminal.clear();
  terminal.width = 58;
  terminal.resize?.();
  await until(
    () => visible().includes("watch-child") && visible().includes("CHILD_TEXT_LIVE"),
    "narrow width keeps peek roster and live reading mounted simultaneously",
    visible,
  );
  terminal.clear();
  terminal.send("z");
  await until(
    () => visible().includes("Watching") && !visible().includes("CHILD_TEXT_LIVE"),
    "z zooms roster and pauses/hides the live transcript",
    visible,
  );
  terminal.clear();
  terminal.send("z");
  await until(
    () => visible().includes("CHILD_TEXT_LIVE"),
    "z returns to split and restores the live reading without changing focus",
    visible,
  );
  terminal.clear();
  terminal.width = 120;
  terminal.resize?.();
  await until(
    () => visible().includes("CHILD_TEXT_LIVE") && visible().includes("enter read"),
    "widening restores wide split with roster focus intact",
    visible,
  );
  terminal.send("\t");
  await until(() => visible().includes("tab list"), "Tab returns focus to inspector", visible);
}

function publishUnavailable(options: { directory: string; launch: object }): void {
  const { directory, launch } = options;
  write(path.join(directory, "launch.json"), {
    ...launch,
    id: "foreign-owner",
    rootId: "foreign-owner",
    owner: "another-native-parent",
  });
}

async function rejectUnavailableSelection(options: {
  terminal: CaptureTerminal;
  screen: TUI | undefined;
  directory: string;
  launch: object;
  content: string;
  reconcile?: () => void;
}): Promise<void> {
  const { terminal, screen, directory, content } = options;
  if (!(screen instanceof TuiAltScreen)) {
    return;
  }
  const shown = () => screen.getScreenLines().map(stripTerminalSequences).join("\n");
  publishUnavailable(options);
  options.reconcile?.();
  await until(
    () => shown().includes("unavailable"),
    "the wide side list publishes the unavailable run",
    shown,
  );
  terminal.click(screen, "unavailable");
  await until(
    () => shown().includes("Saved child metadata is unavailable or belongs to another parent."),
    "the rejected selection displays its error",
    shown,
  );
  assert.ok(shown().includes(content), "failed selection keeps the healthy reading on screen");
  fs.rmSync(directory, { recursive: true });
  options.reconcile?.();
}

async function exerciseReading(options: {
  t: TestContext;
  terminal: CaptureTerminal;
  screen: TuiAltScreen;
  mode: sdk.InteractiveMode;
  session: sdk.AgentSession;
  a: ReturnType<typeof usageLaunch>;
  b: ReturnType<typeof usageLaunch>;
  journalReads: () => number;
  reconcile: () => void;
}): Promise<void> {
  const { terminal, screen, a, b } = options;
  const native = sdk.SessionManager.open(a.sessionFile);
  native.appendMessage({ role: "user", content: "READING_FIXTURE", timestamp: 1 });
  for (let index = 0; index < 56; index++) {
    const marker = `HISTORY_${String(index).padStart(2, "0")}`;
    native.appendMessage(
      fauxAssistantMessage(`${marker}\n${`${marker} independent history row 雪😀 `.repeat(15)}\n`),
    );
  }
  const page = (label: string) => `${label}\n${"W".repeat(32768 - label.length - 2)}\n`;
  native.appendMessage(
    fauxAssistantMessage(`${page("PAGE_ONE")}${page("PAGE_TWO")}PAGE_THREE\nLATEST_TAIL`),
  );
  const other = sdk.SessionManager.open(b.sessionFile);
  other.appendMessage({ role: "user", content: "SECOND_READING_FIXTURE", timestamp: 1 });
  other.appendMessage(fauxAssistantMessage("OTHER_CHILD_ONLY"));
  const shown = () => screen.getScreenLines().map(stripTerminalSequences).join("\n");
  const overlays = spy(screen, "showOverlay");
  options.t.after(() => overlays.restore());
  const assertLoading = () => {
    // Render the new window before its first asynchronous journal read settles.
    screen.renderNow();
    assert.equal(shown().match(/Loading published content…/g)?.length, 1, shown());
  };
  const activeTranscript = () => {
    const overlay = overlays.lastCall;
    assertDefined(overlay);
    const transcript = components(overlay.args[0]).find(observesNativeProgress);
    assertDefined(transcript);
    return transcript;
  };
  const resumePendingHistory = async () => {
    terminal.send("z");
    screen.renderNow();
    assert.doesNotMatch(shown(), /Loading published content/);
    terminal.send("z");
    assertLoading();
    // Repaint after the first resumed journal read, before all the other entries can mask a gap.
    const resumed = activeTranscript();
    const version = resumed.version;
    while (resumed.version === version) {
      await setImmediate(undefined, { signal: options.t.signal });
    }
    screen.renderNow();
  };
  const renderHydrated = () => {
    const transcript = activeTranscript();
    // Paging placeholders can skip the target before its native journal read publishes.
    if (transcript.children.some((card) => "ready" in card && card.ready !== true)) {
      return false;
    }
    screen.renderNow();
    return true;
  };
  const keyUntil = (key: string, text: string, repeats = 1) => {
    const overlay = overlays.lastCall;
    assertDefined(overlay);
    const transcript = activeTranscript();
    const scroll = components(overlay.args[0]).find(
      (component) => component instanceof ScrollView && component.children.includes(transcript),
    );
    assert.ok(scroll instanceof ScrollView);
    let previous: { version: number; top: number } | undefined;
    return until(
      () => {
        if (!renderHydrated()) {
          return false;
        }
        if (shown().includes(text)) {
          return true;
        }
        // Uniform wrapped lines can look identical across several pages.
        if (previous?.version === transcript.version && previous.top === scroll.scrollTop) {
          return false;
        }
        previous = { version: transcript.version, top: scroll.scrollTop };
        for (let index = 0; index < repeats; index++) {
          terminal.send(key);
        }
        return false;
      },
      `keyboard reaches ${text}`,
      shown,
    );
  };
  const command = options.mode.getUserInput().then((text) => options.session.prompt(text));
  terminal.send(`/agents ${a.id}`);
  terminal.send("\r");
  await until(
    () => shown().includes("LATEST_TAIL"),
    "opening starts at the latest content page",
    shown,
  );
  assert.match(shown(), /Content page 3\/3/);
  terminal.send("\x1b[5~");
  await until(
    () => shown().includes("Content page 2/3"),
    "backward content navigation lands at the previous page end",
    shown,
  );
  await keyUntil("\x1b[5~", "PAGE_TWO");
  terminal.send("\x1b[5~");
  await until(
    () => shown().includes("Content page 1/3"),
    "the next backward content navigation preserves its landing",
    shown,
  );
  await keyUntil("\x1b[5~", "PAGE_ONE");
  await keyUntil("\x1b[5~", "HISTORY_45");
  const anchor = shown().match(/HISTORY_\d+/)?.[0];
  assert.ok(anchor !== undefined);
  terminal.width = 46;
  terminal.resize?.();
  await until(
    () => visibleWidth(screen.getScreenLines()[0] ?? "") === 46,
    "reading resizes to46 columns",
  );
  assert.ok(shown().includes(anchor), "width reflow preserves the observed native entry");
  await keyUntil("\x1b[5~", "HISTORY_00");
  const saved = shown().match(/HISTORY_\d+/)?.[0];
  assert.ok(saved !== undefined);
  terminal.click(screen, "reader-b");
  assertLoading();
  await until(
    () => shown().includes("OTHER_CHILD_ONLY") && shown().includes("SECOND_READING_FIXTURE"),
    "switching in place at narrow width hydrates only the selected child",
    shown,
  );
  assert.doesNotMatch(shown(), /HISTORY_\d+/);
  assert.doesNotMatch(shown(), /Loading published content/);
  terminal.click(screen, "reader-a");
  await until(
    () => shown().includes(saved),
    "returning in place restores the first child's entry anchor",
    shown,
  );
  assert.doesNotMatch(
    shown(),
    /OTHER_CHILD_ONLY/,
    "late hydration cannot replace the selected child",
  );
  await keyUntil("\x1b[6~", "HISTORY_45");
  assert.match(
    shown(),
    /Reading earlier|New activity below/,
    "forward history does not silently resume live follow",
  );
  terminal.send("\x1b[F");
  await until(
    () => shown().includes("LATEST_TAIL") && shown().includes("Following live"),
    "End returns to the latest page, not an old page of the last message",
    shown,
  );
  terminal.height = 12;
  terminal.resize?.();
  await keyUntil("\x1b[A", "Load earlier activity", 25);
  await until(
    () => !shown().includes("Loading published content") && /HISTORY_\d+/.test(shown()),
    "the top overlap card has rendered its published content",
    shown,
    5000,
  );
  const overlap = shown().match(/HISTORY_(\d+)/)?.[1];
  assert.ok(overlap !== undefined && Number(overlap) > 0, shown());
  terminal.width = 60;
  terminal.resize?.();
  await until(
    () => visibleWidth(screen.getScreenLines()[0] ?? "") === 60,
    "the frozen reading renders at 60 columns",
  );
  terminal.send("\t");
  await until(
    () => shown().includes("tab read") && shown().includes(`HISTORY_${overlap}`),
    "narrow list focus keeps the frozen reading mounted in split view",
    shown,
  );
  terminal.width = 120;
  terminal.resize?.();
  await until(
    () =>
      visibleWidth(screen.getScreenLines()[0] ?? "") === 120 &&
      shown().includes("Load earlier activity") &&
      shown().includes(`HISTORY_${overlap}`),
    "widening keeps the same frozen anchor without changing list focus",
    shown,
  );
  assert.match(shown(), /enter read/);
  terminal.click(screen, "Load earlier activity");
  assertLoading();
  const previous = `HISTORY_${String(Number(overlap) - 1).padStart(2, "0")}`;
  await resumePendingHistory();
  assert.ok(shown().includes(previous), shown());
  await until(
    () => renderHydrated() && shown().includes(previous),
    "zoom pause/resume continues mouse history hydration above a taller-than-viewport overlap card",
    shown,
    5000,
  );
  assert.doesNotMatch(shown(), /Loading published content/);
  const resizedAnchor = shown().match(/HISTORY_\d+/)?.[0];
  assertDefined(resizedAnchor);
  terminal.send("z");
  await until(
    () => shown().includes("Watching") && !shown().includes(resizedAnchor),
    "zoom-roster hides and pauses the frozen reading",
    shown,
  );
  const hiddenReads = options.journalReads();
  write(path.join(path.dirname(b.sessionFile), "result.json"), {
    id: b.id,
    owner: b.owner,
    status: "stopped",
    endedAt: 1,
  });
  options.reconcile();
  await until(
    () => shown().includes("reader-b") && shown().includes("cancelled"),
    "the zoomed roster processes the owner's published inventory update",
    shown,
  );
  assert.equal(
    options.journalReads(),
    hiddenReads,
    "owner updates do not open the hidden reading's native journal",
  );
  terminal.send("z");
  await until(
    () => shown().includes(resizedAnchor),
    "unzooming reveals the reading again preserving its frozen entry",
    shown,
  );
  assert.match(shown(), /Reading earlier|New activity below/);
  terminal.send("\t");
  await keyUntil("\x1b[B", "Load later activity", 25);
  terminal.click(screen, "Load later activity");
  await until(
    () => shown().includes(`HISTORY_${overlap}`) && !shown().includes("Load later activity"),
    "mouse forward history keeps the overlap instead of jumping to the new window's bottom",
    shown,
    5000,
  );
  assert.match(shown(), /Reading earlier|New activity below/);
  await keyUntil("\x1b[A", "Load earlier activity", 25);
  terminal.click(screen, "Load earlier activity");
  assertLoading();
  // The tall overlap is already scrollable before any earlier entry has loaded.
  terminal.send("\x1b[B");
  screen.renderNow();
  assert.doesNotMatch(shown(), /Load earlier activity/);
  assert.match(shown(), /Loading published content/);
  terminal.send("\x1b[<64;80;6M");
  assertLoading();
  assert.match(shown(), /Load earlier activity/);
  terminal.height = 32;
  terminal.resize?.();
  terminal.send("\x1b[F");
  await until(() => shown().includes("LATEST_TAIL"), "return to the live end", shown);
  const unavailable = {
    directory: path.join(path.dirname(path.dirname(a.sessionFile)), "foreign-owner"),
    launch: a,
  };
  await rejectUnavailableSelection({
    terminal,
    screen,
    ...unavailable,
    content: "LATEST_TAIL",
    reconcile: options.reconcile,
  });
  native.appendMessage(fauxAssistantMessage("AFTER_REJECTED_SELECTION"));
  options.reconcile();
  await until(
    () => shown().includes("AFTER_REJECTED_SELECTION"),
    "failed selection does not pause hydration of the displayed healthy reading",
    shown,
    5000,
  );
  fs.renameSync(a.sessionFile, `${a.sessionFile}.replaced`);
  fs.copyFileSync(`${a.sessionFile}.replaced`, a.sessionFile);
  options.reconcile();
  await until(
    () => shown().includes("Native journal was replaced or truncated; reopen this conversation."),
    "a genuine reading failure remains visible",
    shown,
  );
  const failedReads = options.journalReads();
  publishUnavailable(unavailable);
  options.reconcile();
  await until(
    () => shown().includes("unavailable"),
    "the failed reading processes another published owner update",
    shown,
  );
  assert.equal(
    options.journalReads(),
    failedReads,
    "owner updates do not open a genuinely failed reading's journal",
  );
  fs.rmSync(unavailable.directory, { recursive: true });
  options.reconcile();
  const readerARow = screen
    .getScreenLines()
    .map(stripTerminalSequences)
    .findIndex((line) => (line.split("│")[0] ?? "").includes("reader-a"));
  assert.ok(readerARow >= 0, shown());
  terminal.clickAt(4, readerARow);
  await until(
    () =>
      shown().includes("AFTER_REJECTED_SELECTION") &&
      !shown().includes("Native journal was replaced or truncated"),
    "reopening rebuilds the failed reading instead of resuming its invalid journal",
    shown,
  );
  native.appendMessage(fauxAssistantMessage("AFTER_REOPENED_READING"));
  options.reconcile();
  await until(
    () => shown().includes("AFTER_REOPENED_READING"),
    "the reopened reading hydrates new published content",
    shown,
  );
  assert.equal(
    options.session.isStreaming,
    false,
    "reading and switching never invoke the provider",
  );
  terminal.send("\x1b");
  await command;
}

async function verifyObserverExpandKey(
  terminal: CaptureTerminal,
  visible: () => string,
): Promise<void> {
  assert.match(
    visible(),
    /ctrl\+o to expand/i,
    "tool cards inside /agents render configured expand key hints",
  );
  terminal.send("\x0f");
  await until(
    () => visible().includes("LIVE_PROGRESS_1_END"),
    "configured app.tools.expand key expands the selected tool card in /agents",
    visible,
  );
  terminal.clear();
  terminal.send("\x0f");
  await until(
    () => /ctrl\+o to expand/i.test(visible()) && !visible().includes("LIVE_PROGRESS_1_END"),
    "configured app.tools.expand key collapses the selected tool card in /agents",
    visible,
  );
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
  const before = requests(root);
  assert.ok(screenLines().some((line) => line.includes("DELEGATE_OUTPUT_START")));
  assert.ok(
    !screenLines().some((line) => line.includes("DELEGATE_OUTPUT_END")),
    "one long logical line stays visually collapsed",
  );
  click("DELEGATE_OUTPUT_START");
  await until(
    () => screenLines().some((line) => line.includes("DELEGATE_OUTPUT_END")),
    "native card click expands the complete tool result",
  );
  click("DELEGATE_OUTPUT_END");
  await until(
    () =>
      screenLines().some((line) => line.includes("DELEGATE_OUTPUT_START")) &&
      !screenLines().some((line) => line.includes("DELEGATE_OUTPUT_END")),
    "native card click collapses the tool result",
  );
  terminal.clear();
  click("● watch-child");
  await until(
    () => screenLines().some((line) => line.includes("CHILD_TEXT_LIVE")),
    "native mouse click opens the child directly while the parent streams",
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
  click("tab list");
  await until(
    () => screenLines().some((line) => line.includes("enter read")),
    "clicking footer list hint switches focus to roster",
    () => screenLines().join("\n"),
  );
  click("z zoom");
  await until(
    () =>
      screenLines().some((line) => line.includes("Watching")) &&
      !screenLines().some((line) => line.includes("CHILD_TEXT_LIVE")),
    "clicking footer zoom hint enters zoom-roster and hides transcript",
    () => screenLines().join("\n"),
  );
  click("▸ open");
  await until(
    () => screenLines().some((line) => line.includes("CHILD_TEXT_LIVE")),
    "clicking watched summary bar reopens split inspector",
    () => screenLines().join("\n"),
  );
  terminal.setSize(46);
  await until(() => visibleWidth(screenLines()[0] ?? "") === 46, "narrow frame is rendered");
  assert.ok(
    screenLines().some((line) => line.includes("watch-child")) &&
      screenLines().some((line) => line.includes("CHILD_TEXT_LIVE")),
    "narrow frame keeps peek roster and live inspector mounted simultaneously",
  );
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
  assert.equal(requests(root), before, "mouse controls do not send or wake a model");
}

for (const tuiMode of ["fullscreen", "regular"] as const) {
  nodeTest(
    `native ${tuiMode} observer watches an actual child without waking or aborting either agent and clears on replacement`,
    { timeout: 45000 },
    async (t) => {
      const sdkRoot = nativeSdkRoot(process.env.PI_SINGLE_AGENT_TEST_SDK);
      const root = fs.mkdtempSync(path.join(process.env.HOME ?? "", "observer-"));
      const agentDir = path.join(root, "agent");
      fs.mkdirSync(agentDir);
      const prior = {
        PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
        PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
        OBSERVE_TEST_ROOT: process.env.OBSERVE_TEST_ROOT,
        OBSERVE_TEST_CONTEXT: process.env.OBSERVE_TEST_CONTEXT,
      };
      process.env.PI_PACKAGE_DIR = sdkRoot;
      process.env.PI_CODING_AGENT_DIR = agentDir;
      process.env.OBSERVE_TEST_ROOT = root;
      process.env.OBSERVE_TEST_CONTEXT = tuiMode === "regular" ? "fork" : "fresh";
      const providerFile = path.resolve("test/fixtures/agent-observe-provider.ts");
      fs.writeFileSync(
        path.join(agentDir, "settings.json"),
        JSON.stringify({
          ...observerSettings,
          extensions: [providerFile],
          compaction: { enabled: false },
          retry: { enabled: false },
        }),
      );
      const faux = fauxProvider({
        provider: "observe-fixture",
        models: [{ id: "native-observe", reasoning: false }],
      });
      let view: TUI | undefined;
      const runtime = await sdk.createAgentSessionRuntime(
        async ({ sessionManager, sessionStartEvent }) => {
          const services = await sdk.createAgentSessionServices({
            cwd: root,
            agentDir,
            modelRuntime: await sdk.ModelRuntime.create({
              credentials: new InMemoryCredentialStore(),
              modelsPath: null,
              refreshOnCreate: false,
            }),
            settingsManager: sdk.SettingsManager.create(root, agentDir),
            resourceLoaderOptions: {
              noExtensions: true,
              noSkills: true,
              noContextFiles: true,
              noThemes: true,
              noPromptTemplates: true,
              additionalExtensionPaths: [path.resolve("src/index.ts"), providerFile],
              extensionFactories: [
                (pi) => {
                  pi.on("session_start", (_event, ctx) => {
                    ctx.ui.setWidget("test-observer-screen", (tui) => {
                      view = tui;
                      return new Container();
                    });
                  });
                },
              ],
            },
          });
          assert.deepEqual(services.resourceLoader.getExtensions().errors, []);
          return {
            ...(await sdk.createAgentSessionFromServices({
              services,
              sessionManager,
              ...(sessionStartEvent === undefined ? {} : { sessionStartEvent }),
              model: faux.getModel(),
            })),
            services,
            diagnostics: services.diagnostics,
          };
        },
        {
          cwd: root,
          agentDir,
          sessionManager: sdk.SessionManager.create(root, path.join(root, "sessions")),
        },
      );
      const terminal = new CaptureTerminal();
      const mode = new sdk.InteractiveMode(runtime, {
        terminal,
        tuiMode,
        initialThemeSetting: "dark",
      });
      const screenPrototype = {
        fullscreen: TuiAltScreen.prototype,
        regular: TuiMainScreen.prototype,
      }[tuiMode];
      const overlays = spy(screenPrototype, "showOverlay");
      t.after(() => overlays.restore());
      const work: { prompt?: Promise<void>; disposed: boolean } = { disposed: false };
      const release = (name: string) =>
        fs.writeFileSync(path.join(root, `release-${name}`), "release");
      t.after(async () => {
        for (const name of ["child", "stream-start", "stream-middle", "parent"]) {
          release(name);
        }
        try {
          await work.prompt;
        } finally {
          try {
            if (!work.disposed) {
              await runtime.dispose();
            }
          } finally {
            await Promise.try(mode.stop.bind(mode));
            restoreEnvironment(prior);
            await cleanupActors(root);
          }
        }
      });
      await mode.init();
      const emptyCommand = mode.getUserInput().then((text) => runtime.session.prompt(text));
      terminal.send("/agents");
      terminal.send("\r");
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
        .find((entry) => entry.child === true);
      assert.ok(childStart !== undefined);
      assert.equal(
        childStart.observerCommand,
        false,
        "human command is not registered in native children",
      );
      const base = path.join(
        agentDir,
        "sessions/agent-runs",
        runtime.session.sessionManager.getSessionId(),
      );
      const runId = fs
        .readdirSync(base)
        .find((name) => fs.existsSync(path.join(base, name, "launch.json")));
      assert.ok(runId !== undefined);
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
      terminal.height = 10;
      terminal.resize?.();
      await until(
        () => terminal.text().includes("◉ … watch-child"),
        "selected child stays visible in a ten-row terminal",
        () => terminal.text(),
      );
      terminal.clear();
      terminal.height = 32;
      terminal.resize?.();
      await until(
        () =>
          terminal.text().includes("CHILD_TEXT_LIVE") && terminal.text().includes("observe_gate"),
        "published assistant text and pending native tool call appear",
        () => terminal.text(),
      );
      terminal.send("\r");
      await until(
        () =>
          (view instanceof TuiAltScreen
            ? view.getScreenLines().map(stripTerminalSequences).join("\n")
            : terminal.text()
          ).includes("tab list"),
        "Enter focuses inspector pane",
      );
      assert.match(terminal.text(), /native-observe/);
      assert.match(terminal.text(), /Following live/);
      const visible = () =>
        view instanceof TuiAltScreen
          ? view.getScreenLines().map(stripTerminalSequences).join("\n")
          : terminal.text();
      await firstPageNavigation(terminal, view, tuiMode === "regular");
      const launch = record(JSON.parse(fs.readFileSync(path.join(runDir, "launch.json"), "utf8")));
      assert.ok(typeof launch.sessionFile === "string");
      const journalFile = launch.sessionFile;
      await resizeLiveReading({ terminal, visible });
      await rejectUnavailableSelection({
        terminal,
        screen: view,
        directory: path.join(base, "foreign-owner"),
        launch,
        content: "CHILD_TEXT_LIVE",
      });
      fs.writeFileSync(path.join(root, "progress-child"), "1");
      await until(
        () => visible().includes("LIVE_PROGRESS_1"),
        "actual native tool progress appears before its result exists",
        visible,
      );
      assert.doesNotMatch(
        fs.readFileSync(journalFile, "utf8"),
        /LIVE_PROGRESS_1/,
        "progress is transient, not an already-published result",
      );
      await verifyObserverExpandKey(terminal, visible);
      terminal.send("\r");
      await until(
        () => visible().includes("LIVE_PROGRESS_1_END"),
        "local expansion reveals the full native partial output",
        visible,
      );
      terminal.send("\x1b[5~");
      await until(
        () => /Reading earlier|New activity below/.test(visible()),
        "Page Up suspends following",
        visible,
      );
      const anchors = visible()
        .split("\n")
        .filter((line) => line.includes("LIVE_ROW_1_"));
      assert.ok(anchors.length > 0, "earlier partial-output rows are actually visible");
      const shown = overlays.lastCall;
      assertDefined(shown);
      const transcript = components(shown.args[0]).find(observesNativeProgress);
      assert.ok(transcript !== undefined);
      const observe = transcript.observe.bind(transcript);
      let processed = false;
      const observation = t.mock.method(transcript, "observe", (client?: ObservationClient) => {
        observe(client);
        processed ||= [...(client?.tools.values() ?? [])].some(
          (tool) =>
            tool.name === "observe_gate" &&
            tool.partial !== undefined &&
            record(record(record(tool.partial).json).details).progress === "2",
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
      assert.ok(view !== undefined);
      view.renderNow(true);
      assert.match(visible(), /New activity below/);
      assert.doesNotMatch(
        visible(),
        /LIVE_ROW_2_/,
        "incoming progress does not reflow the earlier viewport",
      );
      if (view instanceof TuiAltScreen) {
        assert.deepEqual(
          visible()
            .split("\n")
            .filter((line) => line.includes("LIVE_ROW_1_")),
          anchors,
        );
      }
      terminal.send("\x1b[F");
      await until(
        () => visible().includes("LIVE_PROGRESS_2_END"),
        "End resumes live output and preserves local tool expansion",
        visible,
      );
      terminal.width = 46;
      terminal.resize?.();
      terminal.clear();
      const updates = spy(sdk.AssistantMessageComponent.prototype, "updateContent");
      t.after(() => updates.restore());
      release("child");
      // Live tokens can arrive before the tool's journal page finishes loading.
      // Keep the answer short until the tool result has actually been painted.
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
      terminal.width = 47;
      terminal.resize?.();
      await until(
        () => visible().includes("Completed · end of transcript"),
        "settled child repaints without Following live",
        visible,
      );
      assert.doesNotMatch(visible(), /Following live/, "settled run never claims Following live");
      const actor = record(
        JSON.parse(fs.readFileSync(path.join(runDir, "actor.lock/process.json"), "utf8")),
      );
      assert.ok(typeof actor.pid === "number");
      process.kill(actor.pid, 0);
      assert.equal(
        runtime.session.isStreaming,
        true,
        "watch input never aborted the active parent",
      );
      terminal.clear();
      terminal.send("\x1b");
      terminal.width = 100;
      terminal.resize?.();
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
      terminal.width = 60;
      terminal.resize?.();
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
      terminal.width = 120;
      terminal.height = 60;
      terminal.resize?.();
      if (view instanceof TuiAltScreen) {
        const screen = view;
        const screenLines = () => screen.getScreenLines().map(stripTerminalSequences);
        const before = requests(root);
        const command = mode.getUserInput().then((text) => runtime.session.prompt(text));
        terminal.send("/observer-cards");
        terminal.send("\r");
        await command;
        await until(
          () => screenLines().some((line) => line.includes("intercom_message")),
          "native custom cards have rendered",
        );
        const collapsed = screenLines().join("\n");
        assert.match(collapsed, /agent-completion/);
        assert.match(collapsed, /subagent-notify/);
        assert.match(collapsed, /subagent-human-message/);
        assert.match(collapsed, /CARD_START/);
        assert.doesNotMatch(collapsed, /\*\*CARD_START\*\*/, "collapsed Markdown stays rendered");
        assert.doesNotMatch(collapsed, /CARD_END/, "long custom cards start collapsed");
        terminal.click(screen, "[intercom_message]");
        await until(
          () =>
            screenLines().some((line) => line.includes("CARD_END")) &&
            screenLines().some(
              (line) => line.includes("[intercom_message]") && line.includes("to collapse"),
            ) &&
            screenLines().some(
              (line) => line.includes("[subagent-human-message]") && line.includes("to expand"),
            ),
          "clicking one custom card expands only that card",
        );
        // Click a distinct header word so rapid test clicks remain independent single clicks
        // rather than triggering TuiAltScreen's triple-click line selection on pi-fork.
        terminal.click(screen, "to collapse", "[intercom_message]");
        await until(
          () =>
            screenLines().some((line) => line.includes("CARD_START")) &&
            !screenLines().some((line) => line.includes("CARD_END")) &&
            screenLines().some(
              (line) => line.includes("[intercom_message]") && line.includes("to expand"),
            ),
          "clicking the expanded custom card collapses only that card",
        );
        terminal.click(screen, "[intercom_message]");
        await until(
          () => screenLines().some((line) => line.includes("CARD_END")),
          "clicking custom card re-expands it before global Ctrl+O",
        );
        terminal.send("\x0f");
        await until(
          () =>
            screenLines().some((line) => line.includes("CARD_END")) &&
            screenLines().some(
              (line) => line.includes("[subagent-human-message]") && line.includes("to collapse"),
            ),
          "native Ctrl+O expands full card content",
        );
        terminal.send("\x0f");
        await until(
          () =>
            screenLines().some((line) => line.includes("CARD_START")) &&
            !screenLines().some((line) => line.includes("CARD_END")),
          "native Ctrl+O collapses cards again",
        );
        assert.equal(requests(root), before, "card expansion does not wake the model");
        const cards = runtime.session.sessionManager
          .getBranch()
          .filter(
            (entry) =>
              entry.type === "custom_message" &&
              typeof entry.content === "string" &&
              entry.content.includes("CARD_START"),
          );
        assert.equal(cards.length, 4);
        assert.ok(
          cards.every(
            (entry) =>
              entry.type === "custom_message" &&
              typeof entry.content === "string" &&
              entry.content.endsWith("CARD_END"),
          ),
          "preview truncation never changes the saved model-visible content",
        );
        const shortCommand = mode.getUserInput().then((text) => runtime.session.prompt(text));
        terminal.send("/observer-cards short");
        terminal.send("\r");
        await shortCommand;
        await until(
          () => screenLines().some((line) => line.includes("SHORT_CARD")),
          "short native message has rendered",
        );
        const shortLines = screenLines();
        assert.doesNotMatch(shortLines.join("\n"), /\*\*SHORT_CARD\*\*/);
        const shortHeader = shortLines.findLast((line) => line.includes("[intercom_message]"));
        assert.ok(shortHeader !== undefined);
        assert.doesNotMatch(shortHeader, /to expand|to collapse/, "short cards have no false hint");
      }
      const manager = runtime.session.sessionManager;
      // A root already adopted by 0.52.130 keeps its native journal outside agent-runs.
      const external = sdk.SessionManager.create(root, path.join(root, "external-sessions"));
      external.appendMessage(fauxAssistantMessage("LEGACY_PUBLISHED_ACTIVITY"));
      const originalFile = external.getSessionFile();
      assert.ok(originalFile !== undefined);
      const original = fs.readFileSync(originalFile, "utf8");
      const inode = fs.statSync(originalFile).ino;
      const adopted = {
        ...usageLaunch(originalFile),
        id: "adopted-native",
        rootId: "adopted-native",
        predecessor: "legacy-observed",
        owner: manager.getSessionId(),
        cwd: root,
        agentDir,
        sdk: sdkRoot,
        entry: launch.entry,
        sessionId: external.getSessionId(),
        provider: "observe-fixture",
        model: "native-observe",
      };
      const adoptedDir = path.join(base, adopted.id);
      const commands = path.join(adoptedDir, "commands");
      fs.mkdirSync(commands, { recursive: true });
      write(path.join(base, `legacy-${adopted.predecessor}.json`), { id: adopted.id });
      write(path.join(adoptedDir, "launch.json"), adopted);
      write(path.join(adoptedDir, "result.json"), {
        id: adopted.id,
        owner: adopted.owner,
        status: "completed",
        endedAt: Date.now(),
      });
      const runs = runtime.session.agent.state.tools.find((tool) => tool.name === "agent_runs");
      assert.ok(runs !== undefined);
      // The parent's completion notice turn must settle before observation counts requests.
      await waitForCompletionTurn(runtime.session, adopted.id);
      const watch = async (id: string, expected: string) => {
        const before = requests(root);
        const published = fs.readFileSync(originalFile);
        const queued = fs.readdirSync(commands);
        terminal.clear();
        const command = mode.getUserInput().then((text) => runtime.session.prompt(text));
        terminal.send(`/agents ${id}`);
        terminal.send("\r");
        terminal.width = terminal.width === 120 ? 119 : 120;
        terminal.resize?.();
        await until(
          () => terminal.text().includes(expected),
          `native observer processes ${id}: ${expected}`,
          () => terminal.text(),
        );
        assert.equal(requests(root), before, "observing adopted evidence never wakes a model");
        assert.deepEqual(fs.readFileSync(originalFile), published, "watching is read-only");
        assert.deepEqual(fs.readdirSync(commands), queued, "watching sends no control commands");
        assert.equal(runtime.session.isStreaming, false);
        terminal.send("\x1b");
        await command;
      };
      await watch(adopted.id, "LEGACY_PUBLISHED_ACTIVITY");
      const continued = record(
        (
          await runs.execute("continue-observed", {
            action: "continue",
            id: adopted.id,
            prompt: "Continue the adopted conversation again",
          })
        ).details,
      );
      assert.ok(typeof continued.id === "string");
      assert.notEqual(continued.id, adopted.id);
      await waitForCompletionTurn(runtime.session, continued.id);
      assert.equal(continued.rootId, adopted.id);
      assert.equal(continued.sessionFile, originalFile);
      assert.equal(continued.sessionId, external.getSessionId());
      await watch(continued.id, "LEGACY_PUBLISHED_ACTIVITY");
      assert.ok(fs.readFileSync(originalFile, "utf8").startsWith(original));
      assert.equal(
        fs.statSync(originalFile).ino,
        inode,
        "adoption/continuation retain the journal",
      );
      for (const id of [adopted.id, continued.id]) {
        assert.deepEqual(
          fs.readdirSync(path.join(base, id)).filter((file) => file.endsWith(".jsonl")),
          [],
          "neither adoption nor later continuation copies the native evidence",
        );
      }
      write(path.join(base, "foreign-owner/launch.json"), {
        ...adopted,
        id: "foreign-owner",
        owner: "another-native-parent",
      });
      await watch("foreign-owner", "Saved child metadata is unavailable");
      fs.rmSync(path.join(base, "foreign-owner"), { recursive: true });
      write(path.join(base, "unadopted-path/launch.json"), {
        ...adopted,
        id: "unadopted-path",
        rootId: "unadopted-path",
      });
      await watch("unadopted-path", "Child journal path is outside");
      const foreign = sdk.SessionManager.create(root, path.join(root, "foreign-sessions"));
      foreign.appendMessage(fauxAssistantMessage("FOREIGN_NATIVE_ACTIVITY"));
      const foreignFile = foreign.getSessionFile();
      assert.ok(foreignFile !== undefined);
      write(path.join(base, "changed-adopted-path/launch.json"), {
        ...adopted,
        id: "changed-adopted-path",
        sessionFile: foreignFile,
      });
      await watch("changed-adopted-path", "Child journal path is outside");
      fs.renameSync(originalFile, originalFile + ".held");
      fs.symlinkSync(originalFile + ".held", originalFile);
      await watch(continued.id, "Child journal is not a regular file");
      assert.doesNotMatch(terminal.text(), /LEGACY_PUBLISHED_ACTIVITY|FOREIGN_NATIVE_ACTIVITY/);
      fs.unlinkSync(originalFile);
      fs.copyFileSync(foreignFile, originalFile);
      await watch(continued.id, "Native journal identity does not match this child");
      assert.doesNotMatch(terminal.text(), /LEGACY_PUBLISHED_ACTIVITY|FOREIGN_NATIVE_ACTIVITY/);
      fs.unlinkSync(originalFile);
      fs.renameSync(originalFile + ".held", originalFile);
      terminal.clear();
      const replacement = await runtime.newSession();
      assert.equal(replacement.cancelled, false);
      const newCommand = mode.getUserInput().then((text) => runtime.session.prompt(text));
      terminal.clear();
      terminal.send("/agents");
      terminal.send("\r");
      await until(
        () =>
          (view instanceof TuiAltScreen
            ? view.getScreenLines().map(stripTerminalSequences).join("\n")
            : terminal.text()
          ).includes("No saved child runs in this session."),
        "replacement cannot mix previous owner's children",
        () =>
          view instanceof TuiAltScreen
            ? view.getScreenLines().map(stripTerminalSequences).join("\n")
            : terminal.text(),
      );
      assert.equal(runtime.session.isStreaming, false);
      await runtime.dispose();
      work.disposed = true;
      await Promise.try(mode.stop.bind(mode));
      await newCommand;
      assert.equal(terminal.input, undefined, "native terminal transport is stopped");
    },
  );
}

nodeTest(
  "native observer caches completed metadata, probes each active root once per tick, strips only active work and resolves ambiguity beyond its row cache",
  { timeout: 30000 },
  async (t) => {
    const sdkRoot = nativeSdkRoot(process.env.PI_SINGLE_AGENT_TEST_SDK);
    const root = fs.mkdtempSync(path.join(process.env.HOME ?? "", "observer-cache-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir);
    const prior = {
      PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    };
    process.env.PI_PACKAGE_DIR = sdkRoot;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = path.join(agentDir, "sessions/agent-runs", owner);
    const identity = { ...ownIdentity(), token: "native-observer-fixture" };
    const writeFixture = (file: string, value: unknown) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(value)}\n`);
    };
    const publish = (id: string, complete: boolean) => {
      const dir = path.join(base, id);
      fs.mkdirSync(dir, { recursive: true });
      const native = sdk.SessionManager.create(root, dir);
      const file = native.getSessionFile();
      assert.ok(file !== undefined);
      fs.writeFileSync(file, JSON.stringify(native.getHeader()) + "\n");
      const launch = {
        ...usageLaunch(file),
        id,
        rootId: id,
        owner,
        sessionId: native.getSessionId(),
      };
      writeFixture(path.join(dir, "launch.json"), launch);
      writeFixture(path.join(dir, "actor.lock/process.json"), identity);
      writeFixture(path.join(dir, "commands/guidance.json"), {
        id: "guidance",
        runId: id,
        action: "steer",
        prompt: "private guidance",
        createdAt: 1,
      });
      fs.writeFileSync(path.join(dir, "output.txt"), "PRIVATE_OUTPUT");
      if (complete) {
        writeFixture(path.join(dir, "result.json"), { id, owner, status: "completed", endedAt: 1 });
      }
      return launch;
    };
    for (let i = 0; i < 122; i++) {
      publish(`completed-${i}`, true);
    }
    // Match runDirectories()'s deterministic sorted batch order across filesystems.
    const ids = fs.readdirSync(base).sort();
    const firstId = ids.at(-2);
    const secondId = ids.at(-1);
    // Keep stopped history in the final metadata batch with the active runs.
    const stoppedId = ids.at(-3);
    assert.ok(firstId !== undefined && secondId !== undefined && stoppedId !== undefined);
    const completedIds = new Set(ids.slice(0, -2));
    const stoppedLaunch = record(
      JSON.parse(fs.readFileSync(path.join(base, stoppedId, "launch.json"), "utf8")),
    );
    write(path.join(base, stoppedId, "launch.json"), {
      ...stoppedLaunch,
      name: "stopped-history",
      persistent: true,
      createdAt: 1000,
    });
    write(path.join(base, stoppedId, "result.json"), {
      id: stoppedId,
      owner,
      status: "stopped",
      endedAt: 1000 + 75 * 60_000,
    });
    const active = { ...publish(firstId, false), name: "active-first" };
    fs.rmSync(path.join(base, firstId, "result.json"));
    fs.rmSync(path.join(base, secondId, "result.json"));
    write(path.join(base, firstId, "launch.json"), active);
    write(path.join(base, secondId, "launch.json"), {
      ...active,
      id: secondId,
      name: "active-second",
      persistent: true,
      createdAt: Date.now() - (2 * 60 + 5) * 60_000,
      rootId: firstId,
      predecessor: firstId,
    });
    const models = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const faux = fauxProvider({ provider: "observe-fixture", models: [{ id: "native-observe" }] });
    models.registerNativeProvider(faux.provider);
    let view: TUI | undefined;
    let ui: sdk.ExtensionUIContext | undefined;
    let observer: Observer | undefined;
    const reconcile = () => {
      assert.ok(observer !== undefined);
      observer.scan();
    };
    const services = await sdk.createAgentSessionServices({
      cwd: root,
      agentDir,
      modelRuntime: models,
      settingsManager: sdk.SettingsManager.inMemory(observerSettings),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [
          (pi) => {
            registerAgentsCommand(pi, () => observer);
            pi.on("session_start", (_event, ctx) => {
              // Drive the view directly here to count its reads separately from completion delivery.
              observer = new Observer(ctx, base, () => {
                // This fixture explicitly advances each refresh.
              });
              reconcile();
              ui = ctx.ui;
              ctx.ui.setWidget("test-observer-screen", (tui) => {
                view = tui;
                return new Container();
              });
            });
            pi.on("session_shutdown", () => observer?.dispose());
          },
        ],
      },
    });
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services,
          sessionManager,
          model: faux.getModel(),
        })),
        services,
        diagnostics: services.diagnostics,
      }),
      { cwd: root, agentDir, sessionManager: manager },
    );
    const terminal = new CaptureTerminal();
    const mode = new sdk.InteractiveMode(runtime, {
      terminal,
      tuiMode: "fullscreen",
      initialThemeSetting: "dark",
    });
    const opens = spy(fs, "openSync");
    const probes = spy(process, "kill");
    const scans = spy(fs, "readdirSync");
    syncBuiltinESMExports();
    const opened = () =>
      opens.getCalls().flatMap((call) => {
        const args: readonly unknown[] = call.args;
        return typeof args[0] === "string" ? [args[0]] : [];
      });
    const identityProbes = () =>
      probes.getCalls().filter((call) => {
        const args: readonly unknown[] = call.args;
        return args[0] === process.pid && args[1] === 0;
      }).length;
    const scanned = () =>
      scans.getCalls().some((call) => {
        const args: readonly unknown[] = call.args;
        return args[0] === base;
      });
    t.after(async () => {
      try {
        if (t.signal.aborted) {
          t.diagnostic(
            `Cancelled observer-cache state: ${JSON.stringify({
              screen: view instanceof TuiAltScreen ? view.getScreenLines() : [],
              terminalTail: terminal.output.slice(-8192),
              opens: opened().slice(-20),
              scans: scans.callCount,
              probes: identityProbes(),
            })}`,
          );
        }
      } finally {
        try {
          await runtime.dispose();
        } finally {
          await Promise.try(mode.stop.bind(mode));
          opens.restore();
          probes.restore();
          scans.restore();
          syncBuiltinESMExports();
          restoreEnvironment(prior);
          fs.rmSync(root, { recursive: true, force: true });
        }
      }
    });
    await mode.init();
    assert.ok(view instanceof TuiAltScreen);
    const screen = view;
    const shown = () => screen.getScreenLines().map(stripTerminalSequences).join("\n");
    await until(
      () => terminal.text().includes("Agents: 0+ active (checking…) · 122 runs"),
      "incomplete native inventory qualifies the active count naturally",
    );
    terminal.clear();
    const loading = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents");
    terminal.send("\r");
    await until(
      () =>
        shown().includes("Agents · read-only") &&
        shown().includes("checking…") &&
        shown().includes("All 122"),
      "workbench is rendered before the final metadata batch",
      shown,
    );
    terminal.send("1");
    await until(
      () => shown().includes("Checking saved child runs…"),
      "Active tab reports checking while metadata scan is incomplete",
      shown,
    );
    assert.doesNotMatch(shown(), /No active child runs|No saved child runs/);
    terminal.send("3");
    reconcile();
    await until(
      () =>
        shown().includes("Active 2") &&
        shown().includes("All 122") &&
        !shown().includes("checking…"),
      "initial owner metadata scan has completed",
      shown,
    );
    await until(
      () =>
        shown().includes("stopped-history") &&
        shown().includes("cancelled") &&
        shown().includes("1h15m"),
      "All tab keeps stopped persistent history with frozen duration",
      shown,
    );
    terminal.send("1");
    await until(
      () =>
        shown().includes("◉ Active 2") &&
        shown().includes("active-first") &&
        shown().includes("active-second"),
      "Active tab shows active runs only",
      shown,
    );
    const activeRoster = shown().split("── Inspector ──")[0] ?? shown();
    assert.doesNotMatch(activeRoster, /completed-\d/, "completed rows stay out of the Active tab");
    terminal.send("\x1b");
    await loading;
    await until(
      () =>
        !shown().includes("Agents · read-only") &&
        shown().includes("● active-first · running") &&
        shown().includes("● active-second · persistent · 2h 5m elapsed · running"),
      "strip renders the completed inventory scan after the workbench closes",
      shown,
    );
    assert.doesNotMatch(shown(), /stopped-history/, "stopped history stays out of the strip");
    assert.doesNotMatch(shown(), /completed-\d/, "completed rows stay out of the widget");
    assertDefined(ui);
    const status = "Agents: 2 active · 122 runs · /agents";
    for (const name of ["light", "dark"]) {
      assert.equal(ui.setTheme(name).success, true);
      const accent = ui.getTheme(name)?.fg("accent", status);
      assertDefined(accent);
      await until(
        () => screen.getScreenLines().some((line) => line.includes(accent)),
        `native ${name} theme change restyles the visible strip`,
        shown,
      );
    }
    assert.equal(opened().filter((file) => file.endsWith("/launch.json")).length, 122);
    assert.ok(
      identityProbes() >= 1,
      "cold inventory proves liveness before presenting active runs",
    );
    opens.resetHistory();
    probes.resetHistory();
    scans.resetHistory();
    reconcile();
    await until(scanned, "next actual metadata scan processed the owner inventory");
    const reads = opened();
    assert.ok(
      reads.includes(path.join(base, secondId, "result.json")),
      "completed history never consumes the warm active refresh budget",
    );
    assert.equal(
      reads.filter((file) => file.endsWith("/launch.json")).length,
      0,
      "immutable launch prompts are not re-read",
    );
    assert.equal(
      reads.filter((file) => completedIds.has(path.relative(base, file).split(path.sep)[0] ?? ""))
        .length,
      0,
      "completed metadata and idle actors are cached",
    );
    assert.equal(
      reads.filter((file) => file.includes("/commands/") || file.endsWith("/output.txt")).length,
      0,
      "inventory never reads guidance prompts or output",
    );
    assert.equal(identityProbes(), 1, "one actual PID liveness probe per active root per tick");
    write(path.join(base, firstId, "successor.json"), { id: secondId });
    opens.resetHistory();
    probes.resetHistory();
    scans.resetHistory();
    reconcile();
    await until(scanned, "owner processes the published A-to-B successor on the next scan");
    assert.ok(opened().includes(path.join(base, firstId, "successor.json")));
    assert.equal(
      identityProbes(),
      1,
      "only successor B probes its shared live actor; superseded A does not",
    );
    await until(
      () =>
        shown().includes("Agents: 1 active · 122 runs") &&
        shown().includes("● active-second · persistent · 2h 5m elapsed · running"),
      "missing-result predecessor no longer inherits the successor's liveness",
      shown,
    );
    assert.doesNotMatch(shown(), /active-first|stopped-history/, "strip lists active work only");
    write(path.join(base, secondId, "escalation.json"), {
      id: "esc-active-second",
      runId: secondId,
      owner,
      at: 1,
      pauseNumber: 1,
      kind: "skeptic",
      summary: "Grounded concern in README.md",
      changedFiles: ["README.md"],
      diffExcerpt: "+# touched",
      diffDigest: "digest-second",
      since: "launch",
    });
    reconcile();
    await until(
      () =>
        shown().includes("○ active-second · persistent · 2h 5m elapsed · paused: reviewer flag #1"),
      "strip renders paused overseer escalations distinctly",
      shown,
    );
    terminal.click(screen, "○ active-second");
    await until(
      () =>
        shown().includes("active-second") &&
        shown().includes("paused: reviewer flag #1") &&
        shown().includes("p/selected · persistent · 2h 5m elapsed") &&
        shown().includes("Grounded concern in README.md"),
      "/agents header, banner, and roster surface paused overseer escalation state",
      shown,
    );
    terminal.send("2");
    await until(
      () =>
        shown().includes("◉ Attention 2") &&
        shown().includes("active-second") &&
        shown().includes("paused: reviewer flag #1") &&
        shown().includes("active-first") &&
        shown().includes("interrupted"),
      "Attention tab surfaces both the paused run and the interrupted predecessor",
      shown,
    );
    terminal.send("3");
    await until(
      () =>
        shown().includes("◉ All 122") &&
        shown().includes("paused: reviewer flag #1") &&
        shown().includes("stopped-history") &&
        shown().includes("cancelled"),
      "All tab surfaces saved history alongside the paused run",
      shown,
    );
    fs.rmSync(path.join(base, secondId, "escalation.json"), { force: true });
    reconcile();
    await until(
      () =>
        shown().includes("active-second") &&
        shown().includes("running") &&
        !shown().includes("paused: reviewer flag #1"),
      "clearing escalation restores normal running display",
      shown,
    );
    terminal.send("\x1b");
    await until(() => !shown().includes("Agents · read-only"), "workbench closes", shown);
    write(path.join(base, secondId, "result.json"), {
      id: secondId,
      owner,
      status: "completed",
      endedAt: 1,
    });
    opens.resetHistory();
    probes.resetHistory();
    scans.resetHistory();
    reconcile();
    await until(scanned, "owner processes B's canonical completion on the next scan");
    assert.ok(
      opened().includes(path.join(base, secondId, "result.json")),
      "warm B refresh is not delayed behind 120 completed histories",
    );
    assert.equal(
      opened().filter((file) => file.startsWith(path.join(base, firstId) + path.sep)).length,
      0,
      "immutable superseded A remains cached even without a result",
    );
    assert.equal(
      identityProbes(),
      0,
      "B's live idle actor is not probed after canonical completion",
    );
    await until(
      () => !shown().includes("Agents:"),
      "fully scanned zero-active work removes the strip despite interrupted and stopped history",
      shown,
    );
    terminal.clear();
    const retired = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents");
    terminal.send("\r");
    await until(
      () =>
        shown().includes("Active 0") &&
        shown().includes("◉ Attention 1") &&
        shown().includes("All 122") &&
        shown().includes("active-first") &&
        shown().includes("interrupted"),
      "completed successor cannot make the interrupted predecessor look active in the workbench",
      shown,
    );
    terminal.send("3");
    await until(
      () => shown().includes("◉ All 122") && shown().includes("active-first"),
      "All tab keeps the watched interrupted run selected and revealed",
      shown,
    );
    terminal.send("g");
    await until(
      () => shown().includes("stopped-history") && shown().includes("cancelled"),
      "All tab lists settled history after all active runs finish",
      shown,
    );
    terminal.send("1");
    await until(
      () => shown().includes("No active child runs"),
      "Active tab is empty after all active runs settle",
      shown,
    );
    terminal.send("\x1b");
    await retired;
    const unreadable = path.join(base, "foreign-owner");
    write(path.join(unreadable, "launch.json"), {
      ...active,
      id: "foreign-owner",
      rootId: "foreign-owner",
      owner: "another-native-parent",
    });
    reconcile();
    await until(
      () =>
        shown().includes("○ foreign-owner · unavailable") && shown().includes("inventory error"),
      "an unreadable run keeps uncertainty in the zero-active strip",
      shown,
    );
    fs.rmSync(unreadable, { recursive: true });
    reconcile();
    await until(() => !shown().includes("Agents:"), "resolved uncertainty clears the strip", shown);
    for (let i = 0; i < 101; i++) {
      publish(`padding-${String(i).padStart(3, "0")}`, true);
    }
    publish("zzprefix-first", true);
    publish("zzprefix-second", true);
    opens.resetHistory();
    terminal.clear();
    const ambiguous = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents zzprefix");
    terminal.send("\r");
    await until(
      () => terminal.text().includes("Ambiguous child run prefix"),
      "all canonical IDs, not just the first 50 cached rows, participate in prefix resolution",
    );
    assert.equal(
      opened().filter(
        (file) =>
          file.includes("/zzprefix-") &&
          (file.endsWith("/launch.json") || file.endsWith("/result.json")),
      ).length,
      0,
      "ambiguity is rejected while both matching rows remain outside the metadata cache",
    );
    terminal.send("\x1b");
    await ambiguous;
    terminal.clear();
    const missing = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents missing-run");
    terminal.send("\r");
    await until(
      () => terminal.text().includes("No child run matches that ID"),
      "missing ID has observer-specific, non-launch wording",
    );
    terminal.send("\x1b");
    await missing;
    const a = { ...publish("reader-a", false), name: "reader-a" };
    const b = { ...publish("reader-b", false), name: "reader-b" };
    write(path.join(base, a.id, "launch.json"), a);
    write(path.join(base, b.id, "launch.json"), b);
    await exerciseReading({
      t,
      terminal,
      screen,
      mode,
      session: runtime.session,
      a,
      b,
      journalReads: () => opened().filter((file) => file === a.sessionFile).length,
      reconcile,
    });
  },
);

class SilentWatcher extends EventEmitter implements fs.FSWatcher {
  close(): void {
    this.removeAllListeners();
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }
}

nodeTest(
  "observer surfaces newly launched runs immediately when fs.watch is silent or launch.json races actor.lock/process.json",
  { timeout: 30000 },
  async (t) => {
    const root = fs.mkdtempSync(path.join(process.env.HOME ?? "", "observer-silent-watch-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const priorAgentDir = process.env.PI_CODING_AGENT_DIR;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const watchStub = stub(fs, "watch").callsFake(() => new SilentWatcher());
    syncBuiltinESMExports();
    t.after(() => {
      watchStub.restore();
      syncBuiltinESMExports();
      if (priorAgentDir === undefined) {
        delete process.env.PI_CODING_AGENT_DIR;
      } else {
        process.env.PI_CODING_AGENT_DIR = priorAgentDir;
      }
      fs.rmSync(root, { recursive: true, force: true });
    });

    const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = path.join(agentDir, "sessions/agent-runs", owner);
    const models = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const faux = fauxProvider({ provider: "observe-silent", models: [{ id: "native-observe" }] });
    models.registerNativeProvider(faux.provider);
    let view: TUI | undefined;
    const services = await sdk.createAgentSessionServices({
      cwd: root,
      agentDir,
      modelRuntime: models,
      settingsManager: sdk.SettingsManager.inMemory(observerSettings),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noThemes: true,
        noPromptTemplates: true,
        additionalExtensionPaths: [path.resolve("src/index.ts")],
        extensionFactories: [
          (pi) => {
            pi.on("session_start", (_event, ctx) => {
              ctx.ui.setWidget("test-silent-watch-screen", (tui) => {
                view = tui;
                return new Container();
              });
            });
          },
        ],
      },
    });
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services,
          sessionManager,
          model: faux.getModel(),
        })),
        services,
        diagnostics: services.diagnostics,
      }),
      { cwd: root, agentDir, sessionManager: manager },
    );
    const terminal = new CaptureTerminal();
    const mode = new sdk.InteractiveMode(runtime, {
      terminal,
      tuiMode: "fullscreen",
      initialThemeSetting: "dark",
    });
    t.after(async () => {
      await runtime.dispose();
      await Promise.try(mode.stop.bind(mode));
    });
    await mode.init();
    assert.ok(view instanceof TuiAltScreen);
    const screen = view;
    const shown = () => screen.getScreenLines().map(stripTerminalSequences).join("\n");

    const spawnDummy = () => {
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
        detached: true,
        stdio: "ignore",
      });
      assert.ok(child.pid !== undefined);
      t.after(() => {
        child.kill("SIGKILL");
      });
      return child.pid;
    };
    const makeLaunch = (id: string, name: string) => ({
      ...usageLaunch(path.join(base, id, "session.jsonl")),
      id,
      rootId: id,
      owner,
      name,
    });

    // 1. In-process launch notification shows run-1 immediately even though fs.watch emits nothing.
    const run1Id = "silent-run-1";
    const run1Row = "● audit-slice-1 · running";
    write(path.join(base, run1Id, "launch.json"), makeLaunch(run1Id, "audit-slice-1"), true);
    write(path.join(base, run1Id, "actor.lock", "process.json"), {
      ...ownIdentity(spawnDummy()),
      token: "tok-1",
    });
    notifyInventory(base, run1Id);
    await until(
      () => shown().includes("Agents: 1 active") && shown().includes(run1Row),
      "in-process wake shows run-1 immediately despite silent fs.watch",
      shown,
      3000,
    );

    const scratch = path.join(base, run1Id, "scratch");
    write(path.join(scratch, "nested", "result.json"), { scratch: true });
    assert.equal(
      watchStub.withArgs(base).callCount,
      1,
      "completion and inventory share one root watch",
    );
    assert.equal(watchStub.withArgs(path.join(base, run1Id, "actor.lock")).callCount, 1);
    const ownerWatches = watchStub
      .getCalls()
      .filter(
        ({ args: [target] }) =>
          typeof target === "string" && (target === base || target.startsWith(base + path.sep)),
      );
    assert.ok(
      ownerWatches.every(
        ({ args: [target, options] }) =>
          !String(target).startsWith(scratch) && record(options).recursive !== true,
      ),
      "owner watches never descend into scratch directories",
    );

    // Finish run-1 so no live runs or pending ids remain and fast refresh stops.
    write(path.join(base, run1Id, "result.json"), {
      id: run1Id,
      owner,
      status: "completed",
      endedAt: 1,
    });
    notifyInventory(base, run1Id);
    // The completion notice keeps the name in the transcript after the active row disappears.
    await until(
      () => !shown().includes("Agents:") && !shown().includes(run1Row),
      "completing run-1 clears the active strip and stops periodic refresh",
      shown,
      3000,
    );

    // 2. When run-2's launch.json is scanned before actor.lock/process.json exists, and run-3's
    // launch.json arrives at the same time while no periodic interval is running, notifying run-2
    // prioritizes re-scanning run-2 so it flips from interrupted to running immediately.
    // During run-1's completion turn Pi dispatches /agents directly, bypassing getUserInput().
    await waitForCompletionTurn(runtime.session, run1Id);
    const opening = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents");
    terminal.send("\r");
    await until(
      () => shown().includes("Agents · read-only"),
      "/agents opens to observe run-2 readiness",
      shown,
      3000,
    );
    const run2Id = "silent-run-2";
    write(path.join(base, run2Id, "launch.json"), makeLaunch(run2Id, "audit-slice-2"), true);
    notifyInventory(base, run2Id);
    await until(
      () => shown().includes("audit-slice-2") && shown().includes("interrupted"),
      "observer caches run-2 as interrupted before actor.lock/process.json exist",
      shown,
      3000,
    );
    terminal.send("\x1b");
    await opening;
    await until(
      () => !shown().includes("Agents · read-only"),
      "/agents closes back to the editor",
      shown,
      3000,
    );
    assert.doesNotMatch(shown(), /Agents:/, "interrupted run-2 stays hidden from the active strip");

    const run3Id = "silent-run-3";
    write(path.join(base, run3Id, "launch.json"), makeLaunch(run3Id, "audit-slice-3"), true);
    write(path.join(base, run2Id, "actor.lock", "process.json"), {
      ...ownIdentity(spawnDummy()),
      token: "tok-2",
    });
    notifyInventory(base, run2Id);
    await until(
      () => shown().includes("Agents: 1 active") && shown().includes("● audit-slice-2 · running"),
      "wake prioritizes run-2 ahead of newly arrived run-3 with no periodic timer",
      shown,
      3000,
    );
  },
);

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
  readonly escalation?: { readonly summary: string; readonly changedFiles: readonly string[] };
  readonly messages: readonly (string | AssistantMessage)[];
}

interface WorkbenchFixture {
  readonly terminal: CaptureTerminal;
  readonly screen: TuiAltScreen;
  readonly shown: () => string;
  readonly lines: () => string[];
  readonly overlayRoot: () => Component;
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
  if (spec.escalation !== undefined) {
    write(path.join(dir, "escalation.json"), {
      id: `esc-${spec.id}`,
      runId: spec.id,
      owner,
      at: spec.createdAt + 1000,
      pauseNumber: 1,
      kind: "skeptic",
      summary: spec.escalation.summary,
      changedFiles: [...spec.escalation.changedFiles],
      diffExcerpt: "+lock()",
      diffDigest: `digest-${spec.id}`,
      since: "launch",
    });
  }
}

function populateWorkbenchRuns(root: string, base: string, owner: string): void {
  const identity = { ...ownIdentity(), token: "workbench-actor" };
  const now = Date.now();
  const w1Messages: (string | AssistantMessage)[] = [];
  for (let i = 0; i < 20; i++) {
    const tag = `ANCHOR_${String(i).padStart(2, "0")}`;
    w1Messages.push(`${tag}\n${`${tag} history row `.repeat(8)}`);
  }
  w1Messages.push(
    fauxAssistantMessage([
      fauxThinking("SECRET_THOUGHT_01 deep reasoning block"),
      fauxText(`VISIBLE_ANSWER_01\n${"ANSWER_BODY_01 ".repeat(12)}`),
    ]),
  );
  for (let i = 21; i < 36; i++) {
    const tag = `ANCHOR_${String(i).padStart(2, "0")}`;
    w1Messages.push(`${tag}\n${`${tag} trailing row `.repeat(8)}`);
  }
  w1Messages.push("W01_TAIL");
  publishWorkbenchRun({
    root,
    base,
    owner,
    identity,
    spec: {
      id: "wb-worker-01",
      name: "worker-01",
      createdAt: now - 10_000,
      provider: "anthropic",
      model: "claude-sonnet-4",
      thinking: "high",
      live: true,
      messages: w1Messages,
    },
  });
  publishWorkbenchRun({
    root,
    base,
    owner,
    identity,
    spec: {
      id: "wb-worker-02",
      name: "worker-02",
      createdAt: now - 11_000,
      provider: "openai",
      model: "gpt-5.4",
      thinking: "xhigh",
      live: true,
      escalation: { summary: "Review payment lock", changedFiles: ["pay.ts"] },
      messages: [
        fauxAssistantMessage([
          fauxThinking("SECRET_THOUGHT_02 paused reasoning"),
          fauxText("W02_MARKER"),
        ]),
      ],
    },
  });
  for (let index = 3; index <= 17; index++) {
    const num = String(index).padStart(2, "0");
    publishWorkbenchRun({
      root,
      base,
      owner,
      identity,
      spec: {
        id: `wb-worker-${num}`,
        name: `worker-${num}`,
        createdAt: now - (10_000 + index * 1000),
        provider: "google",
        model: "gemini-4",
        thinking: "low",
        live: true,
        messages: [`W${num}_MARKER`],
      },
    });
  }
  publishWorkbenchRun({
    root,
    base,
    owner,
    identity,
    spec: {
      id: "wb-done-run",
      name: "done-run",
      createdAt: now - 50_000,
      provider: "anthropic",
      model: "claude-sonnet-4",
      thinking: "medium",
      result: { status: "completed", endedAt: now - 30_000 },
      messages: ["DONE_TRANSCRIPT"],
    },
  });
  publishWorkbenchRun({
    root,
    base,
    owner,
    identity,
    spec: {
      id: "wb-fail-run",
      name: "fail-run",
      createdAt: now - 45_000,
      provider: "openai",
      model: "gpt-5.4",
      thinking: "high",
      result: { status: "failed", endedAt: now - 25_000, error: "Exit code 1" },
      messages: ["FAIL_TRANSCRIPT"],
    },
  });
  publishWorkbenchRun({
    root,
    base,
    owner,
    identity,
    spec: {
      id: "wb-stop-run",
      name: "stop-run",
      createdAt: now - 40_000,
      provider: "google",
      model: "gemini-4",
      thinking: "low",
      result: { status: "stopped", endedAt: now - 20_000 },
      messages: ["STOP_TRANSCRIPT"],
    },
  });
}

async function verifyResponsiveAndCycling(fx: WorkbenchFixture): Promise<void> {
  const { terminal, shown, lines } = fx;
  for (const [width, height, expectedDivider] of [
    [150, 32, "│"],
    [94, 32, "── Inspector ──"],
    [58, 32, "── Inspector ──"],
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
    assert.match(shown(), /\bhigh\b/, `worker-01 high thinking badge surfaces at width ${width}`);
    assert.match(shown(), /\bxhigh\b/, `worker-02 xhigh thinking badge surfaces at width ${width}`);
    assert.match(shown(), /paused: reviewer flag #1/, `pause metadata surfaces at width ${width}`);
  }
  terminal.setSize(150, 32);
  await until(
    () =>
      shown().includes("anthropic/claude-sonnet-4") &&
      shown().includes("openai/gpt-5.4") &&
      shown().includes("Review payment lock"),
    "wide split roster and banner surface provider/model, thinking, and pause metadata",
    shown,
  );
  // Direct in-place cycling in inspector (←/→) and anywhere ([/]) with zero modal round-trips.
  terminal.send("\r");
  await until(() => shown().includes("tab list"), "Enter focuses inspector pane", shown);
  terminal.send("\x1b[C");
  await until(
    () => shown().includes("W01_TAIL") && shown().includes("tab list"),
    "→ cycles directly to worker-01 without leaving inspector",
    shown,
  );
  terminal.send("\x1b[D");
  await until(
    () => shown().includes("W02_MARKER") && shown().includes("tab list"),
    "← cycles back to worker-02 without leaving inspector",
    shown,
  );
  terminal.send("]");
  await until(() => shown().includes("W01_TAIL"), "] cycles forward from inspector", shown);
  terminal.send("\t");
  await until(() => shown().includes("enter read"), "Tab focuses roster", shown);
  terminal.send("]");
  await until(() => shown().includes("W03_MARKER"), "] cycles forward from roster", shown);
  terminal.send("[");
  await until(() => shown().includes("W01_TAIL"), "[ cycles backward from roster", shown);
  // `a` jumps directly to paused worker-02 and then failed fail-run.
  terminal.send("a");
  await until(
    () => shown().includes("W02_MARKER") && shown().includes("paused: reviewer flag #1"),
    "a jumps directly to paused child",
    shown,
  );
  terminal.send("a");
  await until(
    () =>
      shown().includes("FAIL_TRANSCRIPT") &&
      shown().includes("Failed · end of transcript") &&
      shown().includes("◉ Attention"),
    "second a jumps directly to failed child on Attention tab",
    shown,
  );
  assert.doesNotMatch(shown(), /Following live/, "failed run never claims Following live");
  terminal.send("a");
  await until(() => shown().includes("W02_MARKER"), "a cycles back to paused worker-02", shown);
}

async function verifyPagingAndLru(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown, lines, overlayRoot } = fx;
  terminal.send("1");
  await until(() => shown().includes("◉ Active"), "return to Active tab", shown);
  terminal.setSize(120, 18);
  await until(() => visibleWidth(lines()[0] ?? "") === 120, "resize to 120x18 for roster paging");
  if (shown().includes("tab list")) {
    terminal.send("\t");
    await until(() => shown().includes("enter read"), "focus roster before PgDn", shown);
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
  // Visit 5 other children after freezing worker-01 deep in history to prove the 16-entry LRU.
  terminal.setSize(150, 32);
  terminal.send("g");
  await until(() => shown().includes("W02_MARKER"), "g jumps to top of roster", shown);
  terminal.click(screen, "worker-01");
  await until(() => shown().includes("W01_TAIL"), "select worker-01", shown);
  terminal.send("\r");
  await until(() => shown().includes("tab list"), "focus worker-01 inspector", shown);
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
    await until(() => shown().includes(marker), `hydrate ${name} into reading LRU`, shown);
  }
  terminal.click(screen, "worker-01");
  await until(
    () => shown().includes(frozenAnchor) && shown().includes("Reading earlier"),
    "16-entry LRU retains worker-01 frozen history anchor after visiting 5 other children",
    shown,
  );
}

async function verifyTabsSearchAndSettled(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown } = fx;
  // Filter tabs via Shift+Tab and clicks.
  terminal.send("\x1b[Z");
  await until(() => shown().includes("◉ Attention 2"), "⇧Tab switches Active → Attention", shown);
  terminal.send("\x1b[Z");
  await until(() => shown().includes("◉ All 20"), "⇧Tab switches Attention → All", shown);
  terminal.click(screen, "▾ Active");
  await until(
    () => shown().includes("▸ Active") && shown().includes("done-run"),
    "collapsing Active group on All exposes completed and settled runs",
    shown,
  );
  terminal.click(screen, "Active 17");
  await until(
    () => shown().includes("◉ Active 17") && !shown().includes("done-run"),
    "clicking Active tab hides completed runs",
    shown,
  );
  terminal.click(screen, "All 20");
  await until(
    () => shown().includes("◉ All 20") && shown().includes("done-run"),
    "clicking All tab restores completed runs",
    shown,
  );
  terminal.click(screen, "▸ Active");
  await until(() => shown().includes("▾ Active"), "re-expanding Active group on All", shown);
  // Live `/` multi-token search + truthful settled terminal strips (Completed, Failed, Cancelled).
  terminal.send("/");
  await until(() => shown().includes("enter apply"), "/ opens inline live search", shown);
  terminal.send("done");
  await until(
    () => shown().includes("done-run") && !shown().includes("worker-01"),
    "live search narrows roster to done-run",
    shown,
  );
  terminal.send("\r");
  await until(
    () =>
      shown().includes("[/done]") &&
      shown().includes("DONE_TRANSCRIPT") &&
      shown().includes("Completed · end of transcript"),
    "applying search opens completed run with truthful Completed strip",
    shown,
  );
  assert.doesNotMatch(shown(), /Following live/, "completed run never claims Following live");
  terminal.send("\x1b");
  await until(() => shown().includes("[/]"), "Esc clears active search filter", shown);
  terminal.send("g");
  await until(() => shown().includes("◉ … worker-02"), "select active group row", shown);
  terminal.send("\x1b[D");
  await until(
    () => shown().includes("▸ Active") && shown().includes("stop-run"),
    "collapse Active group to reveal settled stop-run on All tab",
    shown,
  );
  terminal.click(screen, "stop-run");
  await until(
    () => shown().includes("STOP_TRANSCRIPT") && shown().includes("Cancelled · end of transcript"),
    "stopped run displays truthful Cancelled · end of transcript strip",
    shown,
  );
  assert.doesNotMatch(shown(), /Following live/, "stopped run never claims Following live");
  terminal.click(screen, "▸ Active");
  await until(
    () => shown().includes("worker-17"),
    "restore Active group on All tab while keeping selected stop-run visible",
    shown,
  );
}

async function verifyDetailsEscThinkingAndMouse(fx: WorkbenchFixture): Promise<void> {
  const { terminal, screen, shown, lines } = fx;
  terminal.send("1");
  await until(() => shown().includes("◉ Active 17"), "return to Active tab", shown);
  terminal.click(screen, "worker-02");
  await until(
    () => shown().includes("SECRET_THOUGHT_02") && shown().includes("W02_MARKER"),
    "worker-02 initially renders thinking block",
    shown,
  );
  terminal.click(screen, "worker-01");
  await until(() => shown().includes("Reading earlier"), "return to frozen worker-01", shown);
  if (shown().includes("enter read")) {
    terminal.send("\r");
    await until(() => shown().includes("tab list"), "focus worker-01 inspector", shown);
  }
  for (let step = 0; step < 12 && !shown().includes("VISIBLE_ANSWER_01"); step++) {
    terminal.send("\x1b[6~");
    await delay(40);
  }
  for (let step = 0; step < 6 && !shown().includes("SECRET_THOUGHT_01"); step++) {
    terminal.send("\x1b[A");
    await delay(20);
  }
  await until(
    () =>
      shown().includes("SECRET_THOUGHT_01") &&
      shown().includes("VISIBLE_ANSWER_01") &&
      shown().includes("Reading earlier"),
    "worker-01 is frozen on entry with thinking block",
    shown,
  );
  // Ctrl+T hides thinking across active + cached readings while preserving scroll anchors.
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
  await until(
    () => shown().includes("SECRET_THOUGHT_01") && shown().includes("VISIBLE_ANSWER_01"),
    "second Ctrl+T restores thinking while keeping anchor",
    shown,
  );
  // Details drawer (i / Ctrl+P) does not hijack End / Follow strip.
  terminal.send("i");
  await until(
    () => shown().includes("Identity & Lineage") && shown().includes("Reading earlier"),
    "i opens Details drawer while preserving follow strip",
    shown,
  );
  terminal.send("\x1b[F");
  await until(
    () =>
      shown().includes("Following live") &&
      shown().includes("W01_TAIL") &&
      shown().includes("Identity & Lineage"),
    "End resumes live following without being hijacked by Details drawer",
    shown,
  );
  terminal.send("\x10");
  await until(() => !shown().includes("Identity & Lineage"), "Ctrl+P closes Details drawer", shown);
  // Full-row trailing whitespace click, clickable group header, inspector header, and footer hints.
  const worker3Row = lines().findIndex((line) => line.includes("worker-03"));
  assert.ok(worker3Row >= 0, "worker-03 row is visible in wide roster");
  const dividerX = (lines()[worker3Row] ?? "").indexOf("│");
  assert.ok(dividerX > 10, "wide vertical divider locates trailing column of roster row");
  terminal.clickAt(dividerX - 2, worker3Row);
  await until(
    () => shown().includes("W03_MARKER"),
    "clicking trailing padded whitespace of roster row selects child",
    shown,
  );
  terminal.click(screen, "▾ Running");
  await until(
    () => shown().includes("▸ Running"),
    "clicking group header collapses Running group",
    shown,
  );
  terminal.click(screen, "▸ Running");
  await until(
    () => shown().includes("▾ Running"),
    "clicking collapsed group header expands Running group",
    shown,
  );
  terminal.click(screen, "i details");
  await until(
    () => shown().includes("Identity & Lineage"),
    "clickable footer opens details",
    shown,
  );
  terminal.click(screen, "▾ details");
  await until(
    () => !shown().includes("Identity & Lineage"),
    "clickable inspector header closes details",
    shown,
  );
  // Clean 4-layer Esc precedence: drawer → zoom → search → close.
  terminal.send("/");
  terminal.send("worker-01");
  terminal.send("\r");
  await until(() => shown().includes("[/worker-01]"), "search applied before Esc chain", shown);
  terminal.send("\r");
  await until(() => shown().includes("tab list"), "focus inspector before zoom", shown);
  terminal.send("z");
  await until(() => shown().includes("▾ split"), "z zooms inspector", shown);
  terminal.send("i");
  await until(() => shown().includes("Identity & Lineage"), "i opens drawer over zoom", shown);
  terminal.send("\x1b");
  await until(
    () => !shown().includes("Identity & Lineage") && shown().includes("▾ split"),
    "Esc #1 closes Details drawer first",
    shown,
  );
  terminal.send("\x1b");
  await until(
    () => shown().includes("▸ full") && shown().includes("[/worker-01]"),
    "Esc #2 exits zoom second",
    shown,
  );
  terminal.send("\x1b");
  await until(
    () => shown().includes("[/]") && shown().includes("Agents · read-only"),
    "Esc #3 clears search query third",
    shown,
  );
  terminal.send("\x1b");
  await until(() => !shown().includes("Agents · read-only"), "Esc #4 closes workbench last", shown);
}

nodeTest(
  "live split workbench supports responsive simultaneous panes, direct cycling, attention jump, paging, 16-entry LRU, filters, search, details/Esc precedence, live thinking toggle and mouse targets",
  { timeout: 30000 },
  async (t) => {
    const sdkRoot = nativeSdkRoot(process.env.PI_SINGLE_AGENT_TEST_SDK);
    const root = fs.mkdtempSync(path.join(process.env.HOME ?? "", "observer-workbench-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const prior = {
      PI_PACKAGE_DIR: process.env.PI_PACKAGE_DIR,
      PI_CODING_AGENT_DIR: process.env.PI_CODING_AGENT_DIR,
    };
    process.env.PI_PACKAGE_DIR = sdkRoot;
    process.env.PI_CODING_AGENT_DIR = agentDir;
    const manager = sdk.SessionManager.create(root, path.join(root, "sessions"));
    const owner = manager.getSessionId();
    const base = path.join(agentDir, "sessions/agent-runs", owner);
    populateWorkbenchRuns(root, base, owner);

    const models = await sdk.ModelRuntime.create({
      credentials: new InMemoryCredentialStore(),
      modelsPath: null,
      refreshOnCreate: false,
    });
    const faux = fauxProvider({
      provider: "observe-workbench",
      models: [{ id: "native-observe" }],
    });
    models.registerNativeProvider(faux.provider);
    let view: TUI | undefined;
    let observer: Observer | undefined;
    const services = await sdk.createAgentSessionServices({
      cwd: root,
      agentDir,
      modelRuntime: models,
      settingsManager: sdk.SettingsManager.inMemory(observerSettings),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noContextFiles: true,
        noThemes: true,
        noPromptTemplates: true,
        extensionFactories: [
          (pi) => {
            registerAgentsCommand(pi, () => observer);
            pi.on("session_start", (_event, ctx) => {
              observer = new Observer(ctx, base, () => undefined);
              observer.scan();
              ctx.ui.setWidget("test-workbench-screen", (tui) => {
                view = tui;
                return new Container();
              });
            });
            pi.on("session_shutdown", () => observer?.dispose());
          },
        ],
      },
    });
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({
          services,
          sessionManager,
          model: faux.getModel(),
        })),
        services,
        diagnostics: services.diagnostics,
      }),
      { cwd: root, agentDir, sessionManager: manager },
    );
    const terminal = new CaptureTerminal();
    const mode = new sdk.InteractiveMode(runtime, {
      terminal,
      tuiMode: "fullscreen",
      initialThemeSetting: "dark",
    });
    const overlays = spy(TuiAltScreen.prototype, "showOverlay");
    t.after(async () => {
      overlays.restore();
      try {
        await runtime.dispose();
      } finally {
        await Promise.try(mode.stop.bind(mode));
        restoreEnvironment(prior);
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
    await mode.init();
    assert.ok(view instanceof TuiAltScreen);
    const screen = view;
    const lines = () => screen.getScreenLines().map(stripTerminalSequences);
    const shown = () => lines().join("\n");
    await until(() => shown().includes("Agents: 17 active"), "initial workbench scan ready", shown);
    const openCommand = mode.getUserInput().then((text) => runtime.session.prompt(text));
    terminal.send("/agents");
    terminal.send("\r");
    await until(
      () => shown().includes("Agents · read-only") && shown().includes("W02_MARKER"),
      "live split workbench opens on Active tab with paused worker-02 selected",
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
