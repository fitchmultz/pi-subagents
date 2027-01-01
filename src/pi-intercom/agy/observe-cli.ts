import { homedir } from "node:os";
import * as path from "node:path";
import type { ThemeBg, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { CompletionSchedule } from "../../agent/completion-schedule.ts";
import { successorSchema, type Launch } from "../../agent/contracts.ts";
import type { ObserverTheme } from "../../agent/observe-model.ts";
import { ObserverStore } from "../../agent/observe-store.ts";
import { inspectActorClaim } from "../../agent/process.ts";
import { launchAt, ownerDirectory, read, runDirectory } from "../../agent/storage.ts";
import { readCanonicalResult } from "../../agent/usage.ts";
import { DirectoryWatch, type WatchState } from "../../agent/wake.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { parseJsonRecord } from "../harness/daemon-protocol.ts";
import { listAllHarnessSubagentsStatuses } from "../harness/paths.ts";
import {
  externalPeerId,
  parseExternalPeerId,
  type ExternalSubagentsStatus,
} from "../harness/types.ts";
import { errorMessage } from "../validation.ts";
import { agyPeerId, isValidConversationId, readAgyStateFile } from "./paths.ts";

const PANE_ID_RE = /^%(\d+)$/;
const ACTIVE_PROBE_MS = 1000;
const IDLE_PROBE_MS = 15_000;

export interface ObserveCliArgs {
  readonly owner?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly paneId?: string | undefined;
  readonly runId?: string | undefined;
  readonly waitOnEmpty: boolean;
  readonly help: boolean;
}

export interface ResolvedObserverTarget {
  readonly owner?: string | undefined;
  readonly conversationId: string;
  readonly source: "flag" | "pane" | "active-status";
}

function readNextFlagValue(argv: readonly string[], index: number, flag: string): string {
  const value = argv[index + 1];
  if (value === undefined || value.trim() === "") {
    throw new Error(`Missing value for ${flag}.`);
  }
  return value.trim();
}

function consumeCliArg(
  argv: readonly string[],
  index: number,
  current: ObserveCliArgs,
): { readonly next: ObserveCliArgs; readonly advance: number } {
  const arg = argv[index];
  if (arg === undefined) {
    return { next: current, advance: 0 };
  }
  switch (arg) {
    case "-h":
    case "--help":
      return { next: { ...current, help: true }, advance: 0 };
    case "--wait-on-empty":
      return { next: { ...current, waitOnEmpty: true }, advance: 0 };
    case "--owner":
    case "-o":
      return { next: { ...current, owner: readNextFlagValue(argv, index, arg) }, advance: 1 };
    case "--conversation":
    case "-c":
      return {
        next: { ...current, conversationId: readNextFlagValue(argv, index, arg) },
        advance: 1,
      };
    case "--pane":
      return { next: { ...current, paneId: readNextFlagValue(argv, index, arg) }, advance: 1 };
    default:
      if (arg.startsWith("-")) {
        throw new Error(`Unknown option: ${arg}`);
      }
      if (current.runId !== undefined) {
        throw new Error(`Unexpected extra argument: ${arg}`);
      }
      return { next: { ...current, runId: arg.trim() }, advance: 0 };
  }
}

export function parseObserveCliArgs(argv: readonly string[]): ObserveCliArgs {
  let parsed: ObserveCliArgs = { waitOnEmpty: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const step = consumeCliArg(argv, i, parsed);
    parsed = step.next;
    i += step.advance;
  }
  return parsed;
}

export function readPaneConversationId(paneId: string, home = homedir()): string | undefined {
  const match = PANE_ID_RE.exec(paneId.trim());
  if (!match) {
    return;
  }
  const digits = match[1];
  if (digits === undefined) {
    return;
  }
  const file = path.join(home, ".cache", "pocketmux", "agy", `pane_${digits}.json`);
  const snapshot = readAgyStateFile(file);
  const parsed = snapshot === undefined ? undefined : parseJsonRecord(snapshot.text);
  const id =
    typeof parsed?.["conversation_id"] === "string" ? parsed["conversation_id"].trim() : "";
  return isValidConversationId(id) ? id : undefined;
}

function isFinishedRun(base: string, launch: Launch): boolean {
  return (
    readCanonicalResult(base, launch) !== undefined ||
    read(path.join(runDirectory(base, launch.id), "successor.json"), successorSchema) !== undefined
  );
}

function expectedOwnerForStatus(status: ExternalSubagentsStatus): string | undefined {
  const parsed = parseExternalPeerId(status.owner);
  if (parsed === undefined || parsed.sessionId !== status.conversationId) {
    return undefined;
  }
  return externalPeerId(status.harness ?? parsed.harness, status.conversationId);
}

function hasVerifiedLiveActor(agentDir: string, status: ExternalSubagentsStatus): boolean {
  const owner = expectedOwnerForStatus(status);
  if (owner === undefined || status.owner !== owner) {
    return false;
  }
  const base = ownerDirectory(agentDir, owner);
  const seenRoots = new Set<string>();
  for (const entry of status.active) {
    try {
      const launch = launchAt(base, entry.id, owner);
      if (seenRoots.has(launch.rootId) || isFinishedRun(base, launch)) {
        continue;
      }
      seenRoots.add(launch.rootId);
      if (inspectActorClaim(base, launch).kind === "actor-live") {
        return true;
      }
    } catch {
      // Corrupted or foreign run records cannot prove a live actor for fallback selection.
    }
  }
  return false;
}

function findActiveStatusTarget(): ResolvedObserverTarget | undefined {
  const agentDir = path.resolve(getPiAgentDir());
  for (const status of listAllHarnessSubagentsStatuses()) {
    if (hasVerifiedLiveActor(agentDir, status)) {
      return status.owner.startsWith("agy-")
        ? { conversationId: status.conversationId, source: "active-status" }
        : { owner: status.owner, conversationId: status.conversationId, source: "active-status" };
    }
  }
  return undefined;
}

function resolveFlagOwner(owner: string): ResolvedObserverTarget {
  const parsed = parseExternalPeerId(owner);
  if (parsed === undefined) {
    throw new Error(`Invalid external harness owner peer ID: ${owner}`);
  }
  return { owner, conversationId: parsed.sessionId, source: "flag" };
}

function resolveFlagConversation(conversationId: string): ResolvedObserverTarget {
  if (!isValidConversationId(conversationId)) {
    throw new Error(`Invalid Antigravity conversation ID: ${conversationId}`);
  }
  for (const status of listAllHarnessSubagentsStatuses()) {
    if (status.conversationId !== conversationId) {
      continue;
    }
    const owner = expectedOwnerForStatus(status);
    if (owner !== undefined) {
      return { owner, conversationId, source: "flag" };
    }
  }
  return { conversationId, source: "flag" };
}

function resolvePaneTarget(
  pane: string | undefined,
  home: string,
): ResolvedObserverTarget | undefined {
  if (pane === undefined || pane.trim() === "") {
    return;
  }
  const conversationId = readPaneConversationId(pane, home);
  return conversationId !== undefined ? { conversationId, source: "pane" } : undefined;
}

export function resolveAgyObserverTarget(
  args: Pick<ObserveCliArgs, "owner" | "conversationId" | "paneId">,
  options: {
    readonly env?: NodeJS.ProcessEnv | undefined;
    readonly home?: string | undefined;
  } = {},
): ResolvedObserverTarget | undefined {
  if (args.owner !== undefined) {
    return resolveFlagOwner(args.owner);
  }
  if (args.conversationId !== undefined) {
    return resolveFlagConversation(args.conversationId);
  }
  const home = options.home ?? homedir();
  if (args.paneId !== undefined) {
    const fromPane = resolvePaneTarget(args.paneId, home);
    if (fromPane === undefined) {
      throw new Error(
        `Could not resolve a conversation for pane ${args.paneId}. Check the PocketMux pane mapping or pass --owner/--conversation.`,
      );
    }
    return fromPane;
  }
  const fromPane = resolvePaneTarget((options.env ?? process.env)["TMUX_PANE"], home);
  if (fromPane !== undefined) {
    return fromPane;
  }
  return findActiveStatusTarget();
}

const keepAliveTick = (): undefined => undefined;

function setRawModeSafe(stdin: NodeJS.ReadStream, enabled: boolean): void {
  try {
    stdin.setRawMode(enabled);
  } catch {
    // A disconnected terminal can no longer change its mode.
  }
}

interface SuspendControl {
  readonly suspend: () => void;
  readonly isSuspended: () => boolean;
  readonly dispose: () => void;
}

const neverSuspended = (): boolean => false;

function registerSuspendHandlers(callbacks: {
  readonly onSuspend: () => void;
  readonly onResume: () => void;
}): SuspendControl {
  if (process.platform === "win32") {
    return { suspend: keepAliveTick, isSuspended: neverSuspended, dispose: keepAliveTick };
  }
  let active = true;
  let suspended = false;
  let keepAlive: ReturnType<typeof setInterval> | undefined;
  const isActive = (): boolean => active;

  const clearResumeState = (): void => {
    if (keepAlive !== undefined) {
      clearInterval(keepAlive);
      keepAlive = undefined;
    }
    process.off("SIGCONT", onContinue);
  };

  const onContinue = (): void => {
    clearResumeState();
    if (!active || !suspended) {
      return;
    }
    suspended = false;
    process.on("SIGTSTP", onSuspend);
    callbacks.onResume();
  };

  const onSuspend = (): void => {
    if (!active || suspended) {
      return;
    }
    suspended = true;
    keepAlive = setInterval(keepAliveTick, 2 ** 30);
    process.once("SIGCONT", onContinue);
    let didSuspend = false;
    let tstpDetached = false;
    try {
      callbacks.onSuspend();
      didSuspend = true;
      if (!isActive()) {
        clearResumeState();
        return;
      }
      process.off("SIGTSTP", onSuspend);
      tstpDetached = true;
      process.kill(process.pid, "SIGTSTP");
    } catch (error) {
      clearResumeState();
      suspended = false;
      if (tstpDetached && isActive()) {
        process.on("SIGTSTP", onSuspend);
      }
      if (didSuspend && isActive()) {
        try {
          callbacks.onResume();
        } catch {
          // Preserve the original suspend error if terminal resume also fails.
        }
      }
      throw error;
    }
  };

  process.on("SIGTSTP", onSuspend);
  return {
    suspend: onSuspend,
    isSuspended: (): boolean => suspended,
    dispose: (): void => {
      active = false;
      suspended = false;
      process.off("SIGTSTP", onSuspend);
      clearResumeState();
    },
  };
}

function waitForKeypress(): Promise<void> {
  if (!process.stdin.isTTY) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    const events = ["data", "end", "close", "error"] as const;
    const signals = ["SIGTERM", "SIGHUP"] as const;
    let settled = false;
    const suspendControl = registerSuspendHandlers({
      onSuspend: () => {
        setRawModeSafe(stdin, wasRaw);
        stdin.pause();
      },
      onResume: () => {
        setRawModeSafe(stdin, true);
        stdin.resume();
      },
    });
    const onSigint = (): void => {
      if (suspendControl.isSuspended()) {
        return;
      }
      cleanup();
    };
    const cleanup = () => {
      if (settled) {
        return;
      }
      settled = true;
      suspendControl.dispose();
      for (const event of events) {
        stdin.off(event, cleanup);
      }
      process.off("SIGINT", onSigint);
      process.off("exit", cleanup);
      for (const signal of signals) {
        process.off(signal, cleanup);
      }
      setRawModeSafe(stdin, wasRaw);
      stdin.pause();
      resolve();
    };
    process.once("exit", cleanup);
    setRawModeSafe(stdin, true);
    for (const event of events) {
      stdin.once(event, cleanup);
    }
    process.on("SIGINT", onSigint);
    for (const signal of signals) {
      process.once(signal, cleanup);
    }
    stdin.resume();
  });
}

function selectInitialRun(store: ObserverStore, explicitRunId: string | undefined): string {
  if (explicitRunId !== undefined && explicitRunId !== "") {
    return explicitRunId;
  }
  if (store.inventoryFailed) {
    return "";
  }
  const live = store.inventory().filter((row) => row.live);
  return live.length === 1 ? (live[0]?.id ?? "") : "";
}

const STANDALONE_FG_ANSI: Readonly<Partial<Record<ThemeColor, readonly [string, string]>>> = {
  error: ["\x1b[31m", "\x1b[39m"],
  success: ["\x1b[32m", "\x1b[39m"],
  warning: ["\x1b[33m", "\x1b[39m"],
  muted: ["\x1b[90m", "\x1b[39m"],
  dim: ["\x1b[2;90m", "\x1b[22;39m"],
  border: ["\x1b[90m", "\x1b[39m"],
  borderMuted: ["\x1b[90m", "\x1b[39m"],
  borderAccent: ["\x1b[36m", "\x1b[39m"],
  thinkingOff: ["\x1b[90m", "\x1b[39m"],
  thinkingMinimal: ["\x1b[37m", "\x1b[39m"],
  thinkingLow: ["\x1b[34m", "\x1b[39m"],
  thinkingMedium: ["\x1b[36m", "\x1b[39m"],
  thinkingHigh: ["\x1b[35m", "\x1b[39m"],
  thinkingXhigh: ["\x1b[33m", "\x1b[39m"],
  thinkingMax: ["\x1b[31m", "\x1b[39m"],
};

const STANDALONE_BG_ANSI: Readonly<Partial<Record<ThemeBg, readonly [string, string]>>> = {
  selectedBg: ["\x1b[48;5;238m", "\x1b[49m"],
  searchMatchBg: ["\x1b[48;5;238m", "\x1b[49m"],
};

function isColorDisabled(): boolean {
  return process.env["NO_COLOR"] !== undefined && process.env["NO_COLOR"] !== "";
}

function createStandaloneTheme(heading: (text: string) => string): ObserverTheme {
  if (isColorDisabled()) {
    const plain = (text: string): string => text;
    return {
      fg: (_color: ThemeColor, text: string): string => text,
      bg: (_color: ThemeBg, text: string): string => text,
      bold: plain,
      italic: plain,
      inverse: plain,
    };
  }
  return {
    fg(color: ThemeColor, text: string): string {
      if (color === "accent") {
        return heading(text);
      }
      const ansi = STANDALONE_FG_ANSI[color];
      return ansi !== undefined ? `${ansi[0]}${text}${ansi[1]}` : text;
    },
    bg(color: ThemeBg, text: string): string {
      const ansi = STANDALONE_BG_ANSI[color];
      return ansi !== undefined ? `${ansi[0]}${text}${ansi[1]}` : text;
    },
    bold(text: string): string {
      return `\x1b[1m${text}\x1b[22m`;
    },
    italic(text: string): string {
      return `\x1b[3m${text}\x1b[23m`;
    },
    inverse(text: string): string {
      return `\x1b[7m${text}\x1b[27m`;
    },
  };
}

function ensureWatch(watch: DirectoryWatch): WatchState {
  try {
    return watch.ensure();
  } catch {
    watch.close();
    return "unwatched";
  }
}

async function openObserverScreen(owner: string, runId: string | undefined): Promise<void> {
  const [layout, { ObserverScreen, timelineSettings }] = await Promise.all([
    import("../../agent/observe-layout.ts"),
    import("../../agent/observe-screen.ts"),
  ]);
  const agentDir = path.resolve(getPiAgentDir());
  const base = ownerDirectory(agentDir, owner);
  const settings = layout.SettingsManager.create(process.cwd(), agentDir);
  layout.initTheme(settings.getTheme(), false);

  let screen: InstanceType<typeof ObserverScreen> | undefined;
  let refreshProbe: (() => void) | undefined;
  const store = new ObserverStore({
    owner,
    base,
    onUpdate: () => {
      screen?.update();
      refreshProbe?.();
    },
    onError: () => {
      screen?.update();
      refreshProbe?.();
    },
    onActivity: () => screen?.refreshActivity(),
  });
  store.setActivityLimit(16);

  const keys = new layout.KeybindingsManager({
    ...layout.TUI_KEYBINDINGS,
    "app.session.togglePath": { defaultKeys: "ctrl+p" },
    "app.tools.expand": { defaultKeys: "ctrl+o" },
    "app.thinking.toggle": { defaultKeys: "ctrl+t" },
  });
  const terminal = new layout.ProcessTerminal();
  const plainText = (text: string): string => text;
  const tui = new layout.TuiAltScreen(
    terminal,
    false,
    undefined,
    isColorDisabled()
      ? {
          mouse: true,
          searchMatchStyle: plainText,
          searchCurrentMatchStyle: plainText,
        }
      : { mouse: true },
  );
  const theme = createStandaloneTheme(layout.getMarkdownTheme().heading);

  await new Promise<void>((resolve, reject) => {
    let closed = false;
    let started = false;
    const schedule = new CompletionSchedule(
      () => store.scan(),
      () => {
        ensureWatch(dirWatch);
        store.scan();
      },
    );
    const dirWatch = new DirectoryWatch(
      base,
      () => true,
      () => schedule.wake(),
    );
    refreshProbe = (): void => {
      if (closed) {
        return;
      }
      const state = ensureWatch(dirWatch);
      if (state === "armed" || state === "changed") {
        schedule.wake();
      }
      schedule.probeIn(
        store.needsRefresh || state === "unwatched" ? ACTIVE_PROBE_MS : IDLE_PROBE_MS,
      );
    };

    const closeSignals = ["SIGTERM", "SIGHUP"] as const;
    const suspendControl = registerSuspendHandlers({
      onSuspend: () => {
        tui.stop({ preserveScreen: true });
      },
      onResume: () => {
        tui.start();
        tui.requestRender(true);
      },
    });

    const onSigint = (): void => {
      if (suspendControl.isSuspended()) {
        return;
      }
      close();
    };

    const teardown = (): boolean => {
      if (closed) {
        return false;
      }
      closed = true;
      refreshProbe = undefined;
      suspendControl.dispose();
      process.off("SIGINT", onSigint);
      for (const signal of closeSignals) {
        process.off(signal, close);
      }
      schedule.cancel();
      dirWatch.close();
      screen?.dispose();
      store.dispose();
      if (started) {
        try {
          tui.stop();
        } catch {
          // A disconnected terminal can fail while restoring mode or writing exit sequences.
        }
      }
      return true;
    };

    const close = (): void => {
      if (teardown()) {
        resolve();
      }
    };

    const mount = (): void => {
      const mountedScreen = new ObserverScreen({
        data: {
          inventory: () => store.inventory(),
          allRows: () => store.allRows(),
          totalCount: () => store.totalCount(),
          checking: () => store.checking(),
          inventoryFailed: () => store.inventoryFailed,
          row: (id) => store.row(id),
          error: () => store.error(),
          watch: (id) => store.watch(id),
          requestRow: (id) => store.requestRow(id),
          details: (id) => store.details(id),
        },
        tui,
        theme,
        keys,
        done: close,
        selected: selectInitialRun(store, runId),
        ...timelineSettings(settings),
      });
      screen = mountedScreen;
      const host: Component = {
        capturesViewportInput: true,
        render: (width) => mountedScreen.render(width),
        handleInput: (data) => mountedScreen.handleInput(data),
        handleMouse: (event) => mountedScreen.handleMouse(event),
        invalidate: () => mountedScreen.invalidate(),
      };
      tui.addChild(host);
      tui.setFocus(host);
      tui.addInputListener((data) => {
        const capturing = screen?.isCapturingText() === true;
        if (data === "\x03" || (data === "q" && !capturing)) {
          close();
          return { consume: true };
        }
        if (data === "\x1a" && process.platform !== "win32") {
          suspendControl.suspend();
          return { consume: true };
        }
        return;
      });
      process.on("SIGINT", onSigint);
      for (const signal of closeSignals) {
        process.on(signal, close);
      }
      started = true;
      tui.start();
      tui.requestRender(true);
    };

    // The initial scan already covers anything published before the watch was armed.
    ensureWatch(dirWatch);
    store
      .scanNow()
      .then(mount)
      .catch((error: unknown) => {
        teardown();
        reject(error instanceof Error ? error : new Error(errorMessage(error)));
      });
  });
}

function usageText(): string {
  return [
    "Usage: observe-cli [--owner <peer-id> | --conversation <id> | --pane <%id>] [--wait-on-empty] [run-id]",
    "",
    "Read-only live split workbench for Pi subagents dispatched by Antigravity (agy), Claude Code, or Codex sessions.",
    "--owner <peer-id> selects an external owner directly (agy-<conversation>, claude-<session>, or codex-<thread>).",
    "--conversation <id> without --owner resolves active harness status files first, then falls back to agy.",
    "--pane <%id> (or implicit TMUX_PANE) resolves an agy pane from PocketMux; explicit panes must resolve.",
    "Keys: ↑↓/jk select or scroll, ←→ or [] switch agent, Tab switch pane, Shift+Tab/1-3 filter, / or Ctrl+F search,",
    "      i/Ctrl+P details, z zoom/split, a next issue, Ctrl+T thinking, Enter/Ctrl+O expand, End live, Esc back/close, q/Ctrl+C quit.",
  ].join("\n");
}

export async function runAgyObserveCli(
  argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
  const args = parseObserveCliArgs(argv);
  if (args.help) {
    process.stdout.write(`${usageText()}\n`);
    return 0;
  }
  const target = resolveAgyObserverTarget(args);
  if (target === undefined) {
    const message =
      "No active external session with Pi subagents found.\n" +
      "Run from an agy tmux pane, wait for a Pi subagent to start, or pass --owner <peer-id> / --conversation <id>.";
    if (args.waitOnEmpty && process.stdin.isTTY) {
      process.stdout.write(`${message}\n\nPress any key to close…`);
      await waitForKeypress();
      return 0;
    }
    process.stderr.write(`${message}\n`);
    return 1;
  }
  await openObserverScreen(target.owner ?? agyPeerId(target.conversationId), args.runId);
  return 0;
}

if (import.meta.main) {
  try {
    process.exitCode = await runAgyObserveCli();
  } catch (error: unknown) {
    process.stderr.write(`pi-subagents agy observer failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
