import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import {
  Container,
  ScrollView,
  stripTerminalSequences,
  TuiAltScreen,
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
import { spy } from "sinon";
import { nativeSdkRoot } from "../support/native-sdk.ts";
import { assertDefined } from "../support/assertions.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  CaptureTerminal,
  components,
  observerSettings,
  observesNativeProgress,
  restoreEnvironment,
  until,
} from "../support/agent-observe-integration.ts";
import { Observer } from "../../src/agent/observe.ts";
import { registerAgentsCommand } from "../../src/agent/observe-command.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";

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
      createdAt: now - 9_000,
      provider: "openai",
      model: "gpt-5.4",
      thinking: "xhigh",
      live: true,
      messages: [
        fauxAssistantMessage([fauxThinking("SECRET_THOUGHT_02 reasoning"), fauxText("W02_MARKER")]),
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
      id: "wb-lost-run",
      name: "lost-run",
      createdAt: now - 41_000,
      messages: ["LOST_TRANSCRIPT"],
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
  }
  terminal.setSize(150, 32);
  await until(
    () => shown().includes("anthropic/claude-sonnet-4") && shown().includes("openai/gpt-5.4"),
    "wide split roster and banner surface both provider and model",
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
  // `a` cycles through failed and interrupted work.
  terminal.send("a");
  await until(
    () =>
      shown().includes("FAIL_TRANSCRIPT") &&
      shown().includes("Failed · end of transcript") &&
      shown().includes("◉ Attention"),
    "a jumps directly to the failed child on Attention",
    shown,
  );
  assert.doesNotMatch(shown(), /Following live/, "failed run never claims Following live");
  terminal.send("a");
  await until(
    () =>
      shown().includes("LOST_TRANSCRIPT") && shown().includes("Interrupted · end of transcript"),
    "a cycles to the interrupted child",
    shown,
  );
  terminal.send("a");
  await until(
    () => shown().includes("FAIL_TRANSCRIPT"),
    "a cycles back to the failed child",
    shown,
  );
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
  await until(() => shown().includes("◉ All 21"), "⇧Tab switches Attention → All", shown);
  if (shown().includes("tab list")) {
    terminal.send("\t");
    await until(
      () => shown().includes("enter read"),
      "focus roster before jumping to its top",
      shown,
    );
  }
  terminal.send("g");
  await until(() => shown().includes("W02_MARKER"), "newest worker is selected", shown);
  terminal.send("\x1b[<64;10;5M");
  await until(() => shown().includes("▾ Active"), "Active group header is visible", shown);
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
  terminal.click(screen, "All 21");
  await until(
    () => shown().includes("◉ All 21") && shown().includes("done-run"),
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
  terminal.send("\x1b[<64;10;5M");
  await until(() => shown().includes("▾ Running"), "Running group header is visible", shown);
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
    const sdkRoot = nativeSdkRoot(process.env["PI_SINGLE_AGENT_TEST_SDK"]);
    const root = fs.mkdtempSync(path.join(process.env["HOME"] ?? "", "observer-workbench-"));
    const agentDir = path.join(root, "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    const prior = {
      PI_PACKAGE_DIR: process.env["PI_PACKAGE_DIR"],
      PI_CODING_AGENT_DIR: process.env["PI_CODING_AGENT_DIR"],
    };
    process.env["PI_PACKAGE_DIR"] = sdkRoot;
    process.env["PI_CODING_AGENT_DIR"] = agentDir;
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
