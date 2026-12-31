import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  Container,
  ScrollView,
  stripTerminalSequences,
  TuiAltScreen,
  visibleWidth,
  type TUI,
} from "@earendil-works/pi-tui";
import * as sdk from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { spy, stub } from "sinon";
import { nativeSdkRoot } from "../support/native-sdk.ts";
import { assertDefined, record } from "../support/assertions.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  CaptureTerminal,
  components,
  observerSettings,
  observesNativeProgress,
  publishUnavailable,
  rejectUnavailableSelection,
  restoreEnvironment,
  until,
  waitForCompletionTurn,
} from "../support/agent-observe-integration.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { notifyInventory } from "../../src/agent/inventory-events.ts";
import { Observer } from "../../src/agent/observe.ts";
import { registerAgentsCommand } from "../../src/agent/observe-command.ts";
import { write } from "../../src/agent/storage.ts";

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

nodeTest(
  "native observer caches completed metadata, probes each active root once per tick, strips only active work and resolves ambiguity beyond its row cache",
  { timeout: 30000 },
  async (t) => {
    const sdkRoot = nativeSdkRoot(process.env["PI_SINGLE_AGENT_TEST_SDK"]);
    const root = fs.mkdtempSync(path.join(process.env["HOME"] ?? "", "observer-cache-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir);
    const prior = {
      PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
      PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    };
    process.env["PI_PACKAGE_DIR"] = sdkRoot;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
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
    terminal.click(screen, "● active-second");
    await until(
      () =>
        shown().includes("Agents · read-only") &&
        shown().includes("active-second") &&
        shown().includes("p/selected · persistent · 2h 5m elapsed"),
      "clicking the strip opens the live successor",
      shown,
    );
    terminal.send("2");
    await until(
      () =>
        shown().includes("◉ Attention 1") &&
        shown().includes("active-first") &&
        shown().includes("interrupted"),
      "Attention surfaces the interrupted predecessor while its successor runs",
      shown,
    );
    terminal.send("3");
    await until(
      () => shown().includes("◉ All 122") && shown().includes("active-second"),
      "All surfaces live and historical runs",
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
    const root = fs.mkdtempSync(path.join(process.env["HOME"] ?? "", "observer-silent-watch-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const priorAgentDir = process.env["PI_CODING_AGENT_DIR"];
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
    const watchStub = stub(fs, "watch").callsFake(() => new SilentWatcher());
    syncBuiltinESMExports();
    t.after(() => {
      watchStub.restore();
      syncBuiltinESMExports();
      if (priorAgentDir === undefined) {
        delete process.env["PI_CODING_AGENT_DIR"];
      } else {
        process.env["PI_CODING_AGENT_DIR"] = priorAgentDir;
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
    // The first launch also loads and attaches the observer. Measure rendering from its first scan.
    await until(
      () => watchStub.calledWith(base),
      "launch notification attaches the inventory watch for this fresh session",
      shown,
    );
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
          !String(target).startsWith(scratch) && record(options)["recursive"] !== true,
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
