import * as fs from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { CompletionSchedule } from "../../agent/completion-schedule.ts";
import { successorSchema, type Launch } from "../../agent/contracts.ts";
import { ObserverStore } from "../../agent/observe-store.ts";
import { inspectActorClaim } from "../../agent/process.ts";
import { launchAt, ownerDirectory, read, runDirectory } from "../../agent/storage.ts";
import { readCanonicalResult } from "../../agent/usage.ts";
import { DirectoryWatch, type WatchState } from "../../agent/wake.ts";
import { isRecord } from "../../shared/unknown.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { listAllHarnessSubagentsStatuses } from "../harness/paths.ts";
import {
  externalPeerId,
  parseExternalPeerId,
  type ExternalSubagentsStatus,
} from "../harness/types.ts";
import { errorMessage } from "../validation.ts";
import { agyPeerId, isValidConversationId } from "./paths.ts";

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
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(parsed)) {
      return;
    }
    const id = typeof parsed.conversation_id === "string" ? parsed.conversation_id.trim() : "";
    return isValidConversationId(id) ? id : undefined;
  } catch {
    return;
  }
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
    throw new Error(`Invalid Antigravity conversation ID: ${String(conversationId)}`);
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
  const fromPane = resolvePaneTarget(
    args.paneId ?? (options.env ?? process.env).TMUX_PANE,
    options.home ?? homedir(),
  );
  if (fromPane !== undefined) {
    return fromPane;
  }
  return findActiveStatusTarget();
}

function waitForKeypress(): Promise<void> {
  if (!process.stdin.isTTY) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const stdin = process.stdin;
    const wasRaw = stdin.isRaw;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.once("data", () => {
      stdin.setRawMode(wasRaw);
      stdin.pause();
      resolve();
    });
  });
}

function selectInitialRun(store: ObserverStore, explicitRunId: string | undefined): string {
  if (explicitRunId !== undefined && explicitRunId !== "") {
    return explicitRunId;
  }
  const live = store.inventory().filter((row) => row.live);
  return live.length === 1 ? (live[0]?.id ?? "") : "";
}

function createStandaloneTheme(heading: (text: string) => string): {
  readonly fg: (color: ThemeColor, text: string) => string;
} {
  return {
    fg(color: ThemeColor, text: string): string {
      if (color === "accent") {
        return heading(text);
      }
      if (color === "warning") {
        return `\x1b[33m${text}\x1b[39m`;
      }
      if (color === "dim" || color === "muted") {
        return `\x1b[90m${text}\x1b[39m`;
      }
      return text;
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
  const [layout, { ObserverScreen }] = await Promise.all([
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
    onActivity: () => screen?.update(),
  });
  await store.scanNow();

  const keys = new layout.KeybindingsManager({
    ...layout.TUI_KEYBINDINGS,
    "app.session.togglePath": { defaultKeys: "ctrl+p" },
    "app.tools.expand": { defaultKeys: "ctrl+o" },
  });
  const terminal = new layout.ProcessTerminal();
  const tui = new layout.TuiAltScreen(terminal, false, undefined, { mouse: true });
  const theme = createStandaloneTheme(layout.getMarkdownTheme().heading);

  await new Promise<void>((resolve) => {
    let closed = false;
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
    refreshProbe();

    const close = (): void => {
      if (closed) {
        return;
      }
      closed = true;
      refreshProbe = undefined;
      process.off("SIGINT", close);
      process.off("SIGTERM", close);
      schedule.cancel();
      dirWatch.close();
      screen?.dispose();
      store.dispose();
      tui.stop();
      resolve();
    };

    screen = new ObserverScreen({
      data: {
        inventory: () => store.inventory(),
        checking: () => store.checking(),
        row: (id) => store.row(id),
        status: () => store.status(),
        error: () => store.error(),
        watch: (id) => store.watch(id),
      },
      tui,
      theme,
      keys,
      done: close,
      selected: selectInitialRun(store, runId),
      hideThinking: settings.getHideThinkingBlock(),
    });
    tui.setLayoutRoot(screen);
    tui.setFocus(screen);
    tui.addInputListener((data) => {
      if (data === "\x03" || data === "q") {
        close();
        return { consume: true };
      }
      return;
    });
    process.on("SIGINT", close);
    process.on("SIGTERM", close);
    tui.start();
  });
}

function usageText(): string {
  return [
    "Usage: observe-cli [--owner <peer-id> | --conversation <id> | --pane <%id>] [--wait-on-empty] [run-id]",
    "",
    "Read-only live viewer for Pi subagents dispatched by Antigravity (agy), Claude Code, or Codex sessions.",
    "Keys: arrows select, Enter open/expand, Tab switch pane, Ctrl+P details, Esc back/close, q/Ctrl+C quit.",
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
