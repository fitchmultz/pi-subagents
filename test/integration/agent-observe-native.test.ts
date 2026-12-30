import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  Container,
  stripTerminalSequences,
  TuiAltScreen,
  TuiMainScreen,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import * as sdk from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { spy } from "sinon";
import { usageLaunch } from "../support/agent-launch.ts";
import { write } from "../../src/agent/storage.ts";
import type { ObservationClient } from "../../src/agent/observe-client.ts";
import { nativeSdkRoot } from "../support/native-sdk.ts";
import { assertDefined, record } from "../support/assertions.ts";
import {
  CaptureTerminal,
  components,
  observerSettings,
  observesNativeProgress,
  rejectUnavailableSelection,
  restoreEnvironment,
  until,
  waitForCompletionTurn,
} from "../support/agent-observe-integration.ts";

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

async function cleanupActors(root: string): Promise<void> {
  const file = path.join(root, "sessions.jsonl");
  const entries = fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : [];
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
      const sdkRoot = nativeSdkRoot(process.env["PI_SINGLE_AGENT_TEST_SDK"]);
      const root = fs.mkdtempSync(path.join(process.env["HOME"] ?? "", "observer-"));
      const agentDir = path.join(root, "agent");
      fs.mkdirSync(agentDir);
      const prior = {
        PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
        PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
        OBSERVE_TEST_ROOT: process.env["OBSERVE_TEST_ROOT"],
        OBSERVE_TEST_CONTEXT: process.env["OBSERVE_TEST_CONTEXT"],
      };
      process.env["PI_PACKAGE_DIR"] = sdkRoot;
      process.env["PI_CODING_AGENT_DIR"] = agentDir;
      process.env["OBSERVE_TEST_ROOT"] = root;
      process.env["OBSERVE_TEST_CONTEXT"] = tuiMode === "regular" ? "fork" : "fresh";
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
        .find((entry) => entry["child"] === true);
      assert.ok(childStart !== undefined);
      assert.equal(
        childStart["observerCommand"],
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
      assert.ok(typeof launch["sessionFile"] === "string");
      const journalFile = launch["sessionFile"];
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
      assert.ok(typeof actor["pid"] === "number");
      process.kill(actor["pid"], 0);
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
        entry: launch["entry"],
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
      assert.ok(typeof continued["id"] === "string");
      assert.notEqual(continued["id"], adopted.id);
      await waitForCompletionTurn(runtime.session, continued["id"]);
      assert.equal(continued["rootId"], adopted.id);
      assert.equal(continued["sessionFile"], originalFile);
      assert.equal(continued["sessionId"], external.getSessionId());
      await watch(continued["id"], "LEGACY_PUBLISHED_ACTIVITY");
      assert.ok(fs.readFileSync(originalFile, "utf8").startsWith(original));
      assert.equal(
        fs.statSync(originalFile).ino,
        inode,
        "adoption/continuation retain the journal",
      );
      for (const id of [adopted.id, continued["id"]]) {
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
      await watch(continued["id"], "Child journal is not a regular file");
      assert.doesNotMatch(terminal.text(), /LEGACY_PUBLISHED_ACTIVITY|FOREIGN_NATIVE_ACTIVITY/);
      fs.unlinkSync(originalFile);
      fs.copyFileSync(foreignFile, originalFile);
      await watch(continued["id"], "Native journal identity does not match this child");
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
