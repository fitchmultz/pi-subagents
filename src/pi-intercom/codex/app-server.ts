import { spawn, type ChildProcessByStdio } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface, type Interface as ReadlineInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import { wait } from "../bridge-protocol.ts";
import { emptyExternalLastResult, sliceLastPage } from "../harness/delivery.ts";
import { normalizeLine, previewText } from "../message-format.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
} from "../types.ts";
import { errorMessage, isRecord, isUnknownArray, MAX_TURN_ERROR_LENGTH } from "../validation.ts";
import { hasTrustedSteeringHooks } from "./hook-state.ts";
import { resolveCodexExecutable } from "./wake.ts";

const RPC_TIMEOUT_MS = 10_000;
const DESKTOP_CODEX =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex";
export const CODEX_INITIALIZE = {
  clientInfo: { name: "pi-intercom", version: "1.0" },
  capabilities: { experimentalApi: true },
};
// Leave time for the response to cross the broker's five-second last relay.
const HISTORY_TIMEOUT_MS = 4_000;
const IDLE_CLOSE_MS = 60_000;
const MISSING_CODEX_ENTRY_ERROR =
  "Requested completed assistant response is not in the Codex thread history.";

export function defaultCodexHome(): string {
  const configured = process.env.CODEX_HOME;
  return configured !== undefined && configured !== "" ? configured : join(homedir(), ".codex");
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function extractTurnError(errorValue: unknown): string {
  if (typeof errorValue === "string" && errorValue.trim() !== "") {
    return previewText(errorValue, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed";
  }
  if (isRecord(errorValue)) {
    const candidate =
      nonEmptyString(errorValue.message) ??
      nonEmptyString(errorValue.error) ??
      nonEmptyString(errorValue.codexErrorInfo);
    if (candidate !== undefined) {
      return previewText(candidate, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed";
    }
  }
  return "assistant turn failed";
}

function extractAgentMessageFromItems(items: unknown): string | undefined {
  if (!isUnknownArray(items)) {
    return undefined;
  }
  let unphased: string | undefined;
  for (let index = items.length - 1; index >= 0; index -= 1) {
    const item = items[index];
    if (!isRecord(item) || item.type !== "agentMessage" || item.phase === "commentary") {
      continue;
    }
    const text = nonEmptyString(item.text);
    if (text === undefined) {
      continue;
    }
    if (item.phase === "final_answer") {
      return text;
    }
    unphased ??= text;
  }
  return unphased;
}

export interface CodexTurnScanState {
  readonly sawCompleted: boolean;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
}

export interface CodexTurnScanResult extends CodexTurnScanState {
  readonly matched?: { readonly entryId: string; readonly text: string } | undefined;
}

type ClassifiedCodexTurn =
  | { readonly kind: "failed"; readonly entryId: string; readonly error: string }
  | { readonly kind: "completed"; readonly entryId: string; readonly text: string };

function classifyCodexTurn(turn: unknown): ClassifiedCodexTurn | undefined {
  if (!isRecord(turn)) {
    return undefined;
  }
  const turnId = nonEmptyString(turn.id);
  if (turnId === undefined) {
    return undefined;
  }
  if (turn.status === "failed") {
    return { kind: "failed", entryId: turnId, error: extractTurnError(turn.error) };
  }
  if (turn.status !== "completed") {
    return undefined;
  }
  const text = extractAgentMessageFromItems(turn.items);
  return text === undefined ? undefined : { kind: "completed", entryId: turnId, text };
}

/**
 * Inspects a newest-first page of Codex `thread/turns/list` records, skipping commentary items and
 * surfacing a newer failed turn's error when no requested `entryId` is pinned.
 */
export function scanCodexTurnPage(
  turns: readonly unknown[],
  requestedEntryId: string | undefined,
  previous: CodexTurnScanState = { sawCompleted: false },
): CodexTurnScanResult {
  let sawCompleted = previous.sawCompleted;
  let latestTurnError = previous.latestTurnError;
  for (const raw of turns) {
    const turn = classifyCodexTurn(raw);
    if (!turn) {
      continue;
    }
    if (turn.kind === "failed") {
      if (requestedEntryId === undefined && !sawCompleted && latestTurnError === undefined) {
        latestTurnError = { entryId: turn.entryId, error: turn.error };
      }
      continue;
    }
    sawCompleted = true;
    if (requestedEntryId === undefined || turn.entryId === requestedEntryId) {
      return { matched: { entryId: turn.entryId, text: turn.text }, sawCompleted, latestTurnError };
    }
  }
  return { sawCompleted, latestTurnError };
}

interface PendingRpc {
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
  readonly cleanup: () => void;
}

class CodexAppServerConnection {
  private readonly proc: ChildProcessByStdio<Writable, Readable, null>;
  private readonly rl: ReadlineInterface;
  private readonly pending = new Map<number, PendingRpc>();
  private nextId = 1;
  private closed = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly onClose: () => void;

  constructor(codexHome: string, onClose: () => void, executable = resolveCodexExecutable()) {
    this.onClose = onClose;
    this.proc = spawn(executable, ["app-server"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        ...process.env,
        ...(codexHome !== "" ? { CODEX_HOME: codexHome } : {}),
      },
    });
    this.proc.stdin.on("error", (error) => this.close(error));
    this.proc.stdout.on("error", (error) => this.close(error));
    this.rl = createInterface({ input: this.proc.stdout });
    this.rl.on("line", (line) => this.handleLine(line));
    this.proc.once("error", (error) => this.close(error));
    // close follows spawn errors (including ENOENT) and the final stdout read.
    this.proc.once("close", () => this.failAll(new Error("codex app-server exited")));
  }

  async initialize(): Promise<this> {
    try {
      await this.request("initialize", CODEX_INITIALIZE);
      this.notify("initialized");
      return this;
    } catch (error) {
      this.close();
      throw error;
    }
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleClose(): void {
    this.clearIdleTimer();
    if (this.closed || this.pending.size > 0) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) {
        this.close();
      }
    }, IDLE_CLOSE_MS);
    this.idleTimer.unref();
  }

  private handleLine(line: string): void {
    if (line.trim() === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "number") {
      return;
    }
    const entry = this.pending.get(parsed.id);
    if (!entry) {
      return;
    }
    this.pending.delete(parsed.id);
    entry.cleanup();
    this.scheduleIdleClose();
    if (isRecord(parsed.error)) {
      entry.reject(new Error(nonEmptyString(parsed.error.message) ?? "codex app-server RPC error"));
      return;
    }
    entry.resolve(parsed.result);
  }

  private failAll(error: Error): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.clearIdleTimer();
    this.rl.close();
    for (const entry of this.pending.values()) {
      entry.cleanup();
      entry.reject(error);
    }
    this.pending.clear();
    this.onClose();
  }

  request(
    method: string,
    params: Readonly<Record<string, unknown>>,
    signal = AbortSignal.timeout(RPC_TIMEOUT_MS),
  ): Promise<unknown> {
    signal.throwIfAborted();
    if (this.closed) {
      return Promise.reject(new Error("codex app-server connection is closed"));
    }
    this.clearIdleTimer();
    const id = this.nextId;
    this.nextId += 1;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        if (!this.pending.delete(id)) {
          return;
        }
        this.scheduleIdleClose();
        reject(new Error(`codex app-server ${method} timed out`));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(id, {
        resolve,
        reject,
        cleanup: () => signal.removeEventListener("abort", onAbort),
      });
      try {
        this.proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      } catch (error) {
        this.pending.delete(id);
        signal.removeEventListener("abort", onAbort);
        this.scheduleIdleClose();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  notify(method: string, params?: Readonly<Record<string, unknown>>): void {
    if (this.closed) {
      return;
    }
    try {
      const payload =
        params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params };
      this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // Ignore write failures on shutting down child.
    }
  }

  close(error?: Error): void {
    this.failAll(error ?? new Error("codex app-server connection closed"));
    this.proc.stdin.destroy();
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      this.proc.kill("SIGTERM");
    }
  }
}

export type CodexRequest = (
  method: string,
  params: Readonly<Record<string, unknown>>,
) => Promise<unknown>;

export async function withCodexAppServer<T>(
  codexHome: string,
  executable: string | undefined,
  fn: (request: CodexRequest) => Promise<T>,
): Promise<T> {
  const open = (exe: string) =>
    new CodexAppServerConnection(codexHome, () => undefined, exe).initialize();
  let conn: CodexAppServerConnection;
  try {
    conn = await open(resolveCodexExecutable(executable));
  } catch (error) {
    if (
      executable !== undefined ||
      process.platform !== "darwin" ||
      !isRecord(error) ||
      error.code !== "ENOENT" ||
      !existsSync(DESKTOP_CODEX)
    ) {
      throw error;
    }
    conn = await open(DESKTOP_CODEX);
  }
  try {
    return await fn((method, params) => conn.request(method, params));
  } finally {
    conn.close();
  }
}

export function latestTurnParams(threadId: string): Readonly<Record<string, unknown>> {
  return { threadId, sortDirection: "desc", limit: 1, itemsView: "summary" };
}

export function activeTurnSummary(result: unknown): Readonly<Record<string, unknown>> | undefined {
  const latest = isRecord(result) && isUnknownArray(result.data) ? result.data[0] : undefined;
  return isRecord(latest) && latest.status === "inProgress" ? latest : undefined;
}

interface CodexThreadInfo {
  readonly title?: string | undefined;
  readonly createdAtMs?: number | undefined;
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return value < 1e12 ? value * 1000 : value;
}

/**
 * Lazy pool of documented `codex app-server` stdio clients keyed by `CODEX_HOME`, used for
 * `thread/read` (titles) and `thread/turns/list` (zero-turn `last` replies) without touching
 * Codex's private SQLite or rollout files.
 */
export class CodexAppServerPool {
  private readonly connections = new Map<string, Promise<CodexAppServerConnection>>();
  private readonly active = new Map<string, CodexAppServerConnection>();

  private getConnection(codexHome: string): Promise<CodexAppServerConnection> {
    const existing = this.connections.get(codexHome);
    if (existing !== undefined) {
      return existing;
    }
    const conn = new CodexAppServerConnection(codexHome, () => {
      if (this.active.get(codexHome) === conn) {
        this.active.delete(codexHome);
        this.connections.delete(codexHome);
      }
    });
    this.active.set(codexHome, conn);
    const ready = conn.initialize();
    this.connections.set(codexHome, ready);
    return ready;
  }

  async readThreadTitle(
    threadId: string,
    codexHome: string = defaultCodexHome(),
  ): Promise<string | undefined> {
    return (await this.readThreadInfo(threadId, codexHome)).title;
  }

  async readThreadInfo(
    threadId: string,
    codexHome: string = defaultCodexHome(),
  ): Promise<CodexThreadInfo> {
    try {
      const conn = await this.getConnection(codexHome);
      const result = await conn.request("thread/read", { threadId });
      if (!isRecord(result) || !isRecord(result.thread)) {
        return {};
      }
      const raw = nonEmptyString(result.thread.name) ?? nonEmptyString(result.thread.preview);
      return { title: normalizeLine(raw), createdAtMs: timestampMs(result.thread.createdAt) };
    } catch {
      return {};
    }
  }

  async trustedCodexHooksMtimeMs(codexHome = defaultCodexHome()): Promise<number | undefined> {
    const path = join(codexHome, "hooks.json");
    if (!existsSync(path)) {
      return undefined;
    }
    try {
      const deadline = AbortSignal.timeout(1500);
      const conn = await wait(this.getConnection(codexHome), deadline);
      const result = await conn.request("hooks/list", { cwds: [codexHome] }, deadline);
      return hasTrustedSteeringHooks(result) ? statSync(path).mtimeMs : undefined;
    } catch {
      return undefined;
    }
  }

  async hasActiveTurn(threadId: string, codexHome = defaultCodexHome()): Promise<boolean> {
    try {
      const deadline = AbortSignal.timeout(1500);
      const conn = await wait(this.getConnection(codexHome), deadline);
      const result = await conn.request("thread/turns/list", latestTurnParams(threadId), deadline);
      return activeTurnSummary(result) !== undefined;
    } catch {
      return false;
    }
  }

  private async scanTurns(
    codexHome: string,
    threadId: string,
    requestedEntryId: string | undefined,
  ): Promise<
    | { readonly kind: "ok"; readonly scan: CodexTurnScanResult }
    | { readonly kind: "incomplete"; readonly error: string }
  > {
    let scan: CodexTurnScanResult = { sawCompleted: false };
    let cursor: string | undefined;
    const seenCursors = new Set<string>();
    const deadline = AbortSignal.timeout(HISTORY_TIMEOUT_MS);
    // Initialization belongs to the pool. Only this reader stops waiting for it.
    const conn = await wait(this.getConnection(codexHome), deadline);
    for (;;) {
      const result = await conn.request(
        "thread/turns/list",
        {
          threadId,
          sortDirection: "desc",
          itemsView: "full",
          ...(cursor !== undefined ? { cursor } : {}),
        },
        deadline,
      );
      if (!isRecord(result) || !isUnknownArray(result.data)) {
        return { kind: "incomplete", error: "Codex app-server returned an unexpected turn list." };
      }
      scan = scanCodexTurnPage(result.data, requestedEntryId, scan);
      if (scan.matched !== undefined) {
        return { kind: "ok", scan };
      }
      cursor = nonEmptyString(result.nextCursor);
      if (cursor === undefined) {
        return { kind: "ok", scan };
      }
      if (seenCursors.has(cursor)) {
        return {
          kind: "incomplete",
          error: "Codex app-server repeated a turn-list pagination cursor.",
        };
      }
      seenCursors.add(cursor);
    }
  }

  async readLastMessage(options: {
    readonly threadId: string;
    readonly codexHome?: string | undefined;
    readonly session: SessionInfo;
    readonly query: LastMessageQuery;
  }): Promise<LastMessageResult> {
    if (!isLastMessageQuery(options.query)) {
      return { error: "Invalid last-message query." };
    }
    let outcome: Awaited<ReturnType<CodexAppServerPool["scanTurns"]>>;
    try {
      outcome = await this.scanTurns(
        options.codexHome ?? defaultCodexHome(),
        options.threadId,
        options.query.entryId,
      );
    } catch (error) {
      return { error: `Could not read Codex thread history: ${errorMessage(error)}` };
    }
    if (outcome.kind === "incomplete") {
      return { error: outcome.error };
    }
    const { scan } = outcome;
    if (scan.matched !== undefined) {
      return sliceLastPage({
        session: options.session,
        entryId: scan.matched.entryId,
        fullText: scan.matched.text,
        offset: options.query.offset ?? 0,
        limit: options.query.limit ?? LAST_MESSAGE_PAGE_LIMIT,
        latestTurnError: scan.latestTurnError,
      });
    }
    return emptyExternalLastResult({
      session: options.session,
      entryId: options.query.entryId,
      missingError: MISSING_CODEX_ENTRY_ERROR,
      latestTurnError: scan.latestTurnError,
    });
  }

  closeAll(): void {
    const active = Array.from(this.active.values());
    this.active.clear();
    this.connections.clear();
    for (const conn of active) {
      conn.close();
    }
  }
}
