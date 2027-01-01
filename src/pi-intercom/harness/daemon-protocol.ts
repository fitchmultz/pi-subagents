import { spawn } from "node:child_process";
import { addAbortListener, once } from "node:events";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { resolveRuntimeModulePath } from "../../shared/runtime-module-path.ts";
import { BROKER_REGISTRATION_TIMEOUT_MS } from "../broker/connection.ts";
import { MAX_FRAME_SIZE_BYTES } from "../broker/framing.ts";
import { harnessControlSocketPath } from "../broker/paths.ts";
import { MAX_TIMER_MS } from "../config.ts";
import { sendFailure } from "../outbound-results.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { toolError } from "../tool-arguments.ts";
import { isRecord } from "../validation.ts";
import type { PendingInboundBatch } from "./inbound-queue.ts";
import { BoundedLineBuffer } from "./line-buffer.ts";
import type { ReportToolProgress } from "./peer-tools.ts";

export type DaemonHarness = "claude" | "codex";

export interface ClaudeToolContext {
  readonly sessionId?: string | undefined;
  readonly toolUseId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly ownerPid?: number | undefined;
}

export interface CodexToolContext {
  readonly threadId?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly parentThreadId?: string | undefined;
  readonly subagentKind?: string | undefined;
  readonly model?: string | undefined;
  readonly cwd?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly ownerPid?: number | undefined;
}

export type HubRequest =
  | { readonly type: "ping" }
  | {
      readonly type: "hook";
      readonly harness: DaemonHarness;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly ownerPid?: number | undefined;
      readonly codexHome?: string | undefined;
    }
  | {
      readonly type: "title";
      readonly harness: DaemonHarness;
      readonly sessionId: string;
      readonly title?: string | undefined;
      readonly cwd?: string | undefined;
      readonly modelName?: string | undefined;
      readonly transcriptPath?: string | undefined;
    }
  | {
      readonly type: "wait_inbound";
      readonly harness: "claude";
      readonly sessionId: string;
      readonly ownerPid?: number | undefined;
    }
  | {
      readonly type: "tool";
      readonly harness: "claude";
      readonly tool: "intercom" | "delegate" | "agent_runs";
      readonly args: unknown;
      readonly context: ClaudeToolContext;
    }
  | {
      readonly type: "tool";
      readonly harness: "codex";
      readonly tool: "intercom" | "delegate" | "agent_runs";
      readonly args: unknown;
      readonly context: CodexToolContext;
    }
  | {
      readonly type: "mcp_detach";
      readonly harness: DaemonHarness;
      readonly ownerPid?: number | undefined;
    };

export interface WaitInboundResponse {
  readonly wake: boolean;
  readonly text?: string | undefined;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 8000;
export const MCP_TOOL_TIMEOUT_MS = 120_000;
const SPAWN_WAIT_MS = 5000;
const SPAWN_RETRY_MS = 50;
const MAX_HUB_REPLY_BYTES = 16 * 1024 * 1024;
const HOOK_STDIN_TIMEOUT_MS = 2000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function readHubReply(
  socket: net.Socket,
  acceptBudget?: (line: string) => boolean,
  acceptProgress?: (line: string) => boolean,
): Promise<string | undefined> {
  let budgetFrame = acceptBudget;
  const buffer = new BoundedLineBuffer(MAX_HUB_REPLY_BYTES);
  for await (const chunk of socket) {
    if (!Buffer.isBuffer(chunk)) {
      return;
    }
    let start = 0;
    while (start < chunk.length) {
      const newline = chunk.indexOf(10, start);
      if (!buffer.append(chunk.subarray(start, newline === -1 ? chunk.length : newline))) {
        return;
      }
      if (newline === -1) {
        break;
      }
      const line = buffer.take();
      if (line === undefined) {
        return;
      }
      if (budgetFrame?.(line) === true) {
        budgetFrame = undefined;
      } else if (acceptProgress?.(line) !== true) {
        return line;
      }
      start = newline + 1;
    }
  }
  const line = buffer.take()?.trim();
  return line === "" ? undefined : line;
}

function readToolBudget(line: string): number | undefined {
  const budget = line.startsWith('{"toolTimeoutMs":')
    ? parseResponseLine(line)?.["toolTimeoutMs"]
    : undefined;
  return typeof budget === "number" && Number.isInteger(budget) && budget > 0
    ? Math.min(budget, MAX_TIMER_MS)
    : undefined;
}

function progressReader(signal: AbortSignal, report: ReportToolProgress) {
  return (line: string): boolean => {
    if (!line.startsWith('{"toolProgress":')) {
      return false;
    }
    const update = parseResponseLine(line)?.["toolProgress"];
    if (!signal.aborted && isRecord(update)) {
      const { progress, message } = update;
      if (
        typeof progress === "number" &&
        Number.isInteger(progress) &&
        progress > 0 &&
        typeof message === "string"
      ) {
        report({ progress, message });
      }
    }
    return true;
  };
}

export async function readLineFromSocket(
  socketPath: string,
  payload: string,
  timeoutMs: number,
  signal?: AbortSignal,
  acceptToolBudget = false,
  onProgress?: ReportToolProgress,
): Promise<{ readonly connected: boolean; readonly line?: string | undefined }> {
  if (signal?.aborted === true) {
    return { connected: false };
  }
  const startedAt = performance.now();
  const initial = AbortSignal.timeout(timeoutMs);
  const timeout = acceptToolBudget ? new AbortController() : undefined;
  let deadline = timeout && addAbortListener(initial, () => timeout.abort());
  const timer = timeout?.signal ?? initial;
  const combined = signal ? AbortSignal.any([signal, timer]) : timer;
  const acceptBudget =
    timeout &&
    ((line: string) => {
      const budget = readToolBudget(line);
      if (budget === undefined) {
        return false;
      }
      if (budget > timeoutMs) {
        deadline?.[Symbol.dispose]();
        const remaining = Math.max(1, budget - Math.floor(performance.now() - startedAt));
        deadline = addAbortListener(AbortSignal.timeout(remaining), () => timeout.abort());
      }
      return true;
    });
  const socket = net.createConnection({ path: socketPath, signal: combined });
  socket.on("error", () => {
    // Errors surface through once()/async iteration; ignore late errors during destroy.
  });
  let connected = false;
  try {
    await once(socket, "connect", { signal: combined });
    connected = true;
    socket.write(`${payload}\n`);
    const line = await readHubReply(
      socket,
      acceptBudget,
      onProgress === undefined ? undefined : progressReader(combined, onProgress),
    );
    return line === undefined ? { connected } : { connected, line };
  } catch {
    return { connected };
  } finally {
    deadline?.[Symbol.dispose]();
    socket.destroy();
  }
}

function spawnDaemonDetached(
  onSpawnError: (error: Error) => void,
  onFailedExit: (error: Error) => void,
): void {
  const entry = resolveRuntimeModulePath(import.meta.url, "./daemon");
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.once("error", onSpawnError);
  child.once("exit", (code, signal) => {
    if (code !== 0 || signal !== null) {
      onFailedExit(new Error(`daemon exited with ${signal ?? `status ${String(code)}`}`));
    }
  });
  child.unref();
}

export async function ensureHarnessDaemonRunning(): Promise<string> {
  const socketPath = harnessControlSocketPath();
  const initial = await readLineFromSocket(socketPath, '{"type":"ping"}', 300);
  if (initial.connected && initial.line !== undefined) {
    return socketPath;
  }
  const stop = new AbortController();
  let spawnError: Error | undefined;
  let exitError: Error | undefined;
  spawnDaemonDetached(
    (error) => {
      spawnError = error;
      stop.abort(error);
    },
    (error) => {
      exitError = error;
      stop.abort(error);
    },
  );
  const timeout = setTimeout(() => stop.abort(), SPAWN_WAIT_MS);
  timeout.unref();
  try {
    while (!stop.signal.aborted) {
      try {
        await delay(SPAWN_RETRY_MS, undefined, { signal: stop.signal });
      } catch {
        break;
      }
      const probe = await readLineFromSocket(socketPath, '{"type":"ping"}', 300, stop.signal);
      if (probe.connected && probe.line !== undefined) {
        return socketPath;
      }
    }
  } finally {
    clearTimeout(timeout);
  }
  if (spawnError !== undefined) {
    throw new Error(`Failed to spawn pi-intercom harness hub daemon: ${spawnError.message}`, {
      cause: spawnError,
    });
  }
  if (exitError !== undefined) {
    const probe = await readLineFromSocket(socketPath, '{"type":"ping"}', 300);
    if (probe.connected && probe.line !== undefined) {
      return socketPath;
    }
    throw new Error(`Failed to start pi-intercom harness hub: ${exitError.message}`, {
      cause: exitError,
    });
  }
  throw new Error("Timed out waiting for pi-intercom harness hub daemon.");
}

export function optionalNonEmptyString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function optionalPositivePid(
  record: Readonly<Record<string, unknown>>,
  key: string,
): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export async function isSocketLive(socketPath: string, timeoutMs = 250): Promise<boolean> {
  const signal = AbortSignal.timeout(timeoutMs);
  const socket = net.createConnection({ path: socketPath, signal });
  socket.on("error", () => {
    // Errors surface through once(); ignore late errors during destroy.
  });
  try {
    await once(socket, "connect", { signal });
    return true;
  } catch (error) {
    return isAbortError(error);
  } finally {
    socket.destroy();
  }
}

export function writeJsonLineAndEnd(socket: net.Socket, payload: unknown): boolean {
  if (socket.destroyed || !socket.writable) {
    return false;
  }
  try {
    socket.end(`${JSON.stringify(payload)}\n`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes a JSON line and finishes the socket, resolving `true` only once the kernel accepts the
 * write without error or premature socket close.
 */
export function writeJsonLineAndEndAsync(socket: net.Socket, payload: unknown): Promise<boolean> {
  if (socket.destroyed || !socket.writable) {
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    const onFail = () => resolve(false);
    socket.once("error", onFail);
    socket.once("close", () => {
      socket.off("error", onFail);
      resolve(false);
    });
    try {
      // Writable calls the end callback with the write error before emitting "error".
      // Keep the listener through close even when that callback settles the promise first.
      socket.end(`${JSON.stringify(payload)}\n`, (error?: Error | null) =>
        resolve(error === undefined || error === null),
      );
    } catch {
      socket.destroy();
      resolve(false);
    }
  });
}

/** A hook response carrying queued text must also carry the batch that owns its receipts. */
export type HookDispatchOutcome =
  | {
      readonly response: Readonly<Record<string, never>> | { readonly decision: "allow" };
      readonly batch?: never;
      readonly onRollback?: never;
    }
  | {
      readonly response:
        | {
            readonly hookSpecificOutput: {
              readonly hookEventName: string;
              readonly additionalContext: string;
            };
          }
        | { readonly decision: "block" | "continue"; readonly reason: string }
        | {
            readonly injectSteps: readonly {
              readonly systemMessage: { readonly systemMessage: string };
            }[];
            readonly terminationBehavior?: "force_continue" | undefined;
          }
        | { readonly wake: true; readonly text: string };
      readonly batch: PendingInboundBatch;
      readonly onRollback?: () => void;
    };

export async function writeHookResponse(
  socket: net.Socket,
  { response, batch, onRollback }: HookDispatchOutcome,
): Promise<boolean> {
  const delivered = await writeJsonLineAndEndAsync(socket, response);
  if (delivered) {
    batch?.commit();
  } else {
    batch?.rollback();
    onRollback?.();
  }
  return delivered;
}

function parseResponseLine(
  line: string | undefined,
): Readonly<Record<string, unknown>> | undefined {
  if (line === undefined || line.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function readStdinText(): Promise<string> {
  const input = process.stdin;
  const buffer = new BoundedLineBuffer(MAX_FRAME_SIZE_BYTES);
  const timer = setTimeout(
    () => input.destroy(new Error("Timed out reading hook stdin.")),
    HOOK_STDIN_TIMEOUT_MS,
  );
  try {
    for await (const chunk of input) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
      if (!buffer.append(bytes)) {
        throw new Error(`Hook stdin exceeds the ${MAX_FRAME_SIZE_BYTES}-byte limit.`);
      }
    }
    return buffer.take() ?? "";
  } finally {
    clearTimeout(timer);
    input.destroy();
    if (input instanceof net.Socket) {
      input.unref();
    }
  }
}

export function parseJsonRecord(raw: string): Readonly<Record<string, unknown>> | undefined {
  return parseResponseLine(raw);
}

function hubToolResult(
  response: Readonly<Record<string, unknown>> | undefined,
): ToolResultLike | undefined {
  const result = response?.["result"];
  if (!isRecord(result) || !Array.isArray(result["content"])) {
    return;
  }
  const content = result["content"]
    .filter(
      (item): item is Readonly<Record<string, unknown>> =>
        isRecord(item) && item["type"] === "text" && typeof item["text"] === "string",
    )
    .map((item) => ({ type: "text" as const, text: String(item["text"]) }));
  if (content.length === 0) {
    return;
  }
  return {
    content,
    ...(result["isError"] === true ? { isError: true } : {}),
    ...(isRecord(result["details"]) ? { details: result["details"] } : {}),
  };
}

const INVALID_TOOL_RESPONSE =
  "pi-intercom harness hub daemon did not return a valid tool response.";

export function parseHubToolResult(
  response: Readonly<Record<string, unknown>> | undefined,
): ToolResultLike {
  return hubToolResult(response) ?? toolError(INVALID_TOOL_RESPONSE);
}

async function exchangeHubRequest(
  request: HubRequest,
  options: {
    readonly spawn?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly onProgress?: ReportToolProgress | undefined;
  } = {},
  acceptToolBudget = false,
): Promise<{
  readonly connected: boolean;
  readonly response?: Readonly<Record<string, unknown>> | undefined;
}> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const serialized = JSON.stringify({
    ...request,
    ...(acceptToolBudget ? { reportToolBudget: true } : {}),
    ...(options.onProgress !== undefined ? { reportToolProgress: true } : {}),
  });
  if (Buffer.byteLength(serialized) > MAX_FRAME_SIZE_BYTES) {
    const message = `Harness hub request exceeds the ${MAX_FRAME_SIZE_BYTES}-byte limit.`;
    if (request.type === "tool") {
      return { connected: false, response: { result: toolError(message) } };
    }
    throw new Error(message);
  }
  let attempt = await readLineFromSocket(
    harnessControlSocketPath(),
    serialized,
    timeoutMs,
    options.signal,
    acceptToolBudget,
    options.onProgress,
  );
  if (!attempt.connected && options.spawn === true && options.signal?.aborted !== true) {
    const socketPath = await ensureHarnessDaemonRunning();
    attempt = await readLineFromSocket(
      socketPath,
      serialized,
      timeoutMs,
      options.signal,
      acceptToolBudget,
      options.onProgress,
    );
  }
  return { connected: attempt.connected, response: parseResponseLine(attempt.line) };
}

export async function sendHubRequest(
  request: HubRequest,
  options?: Parameters<typeof exchangeHubRequest>[1],
): Promise<Readonly<Record<string, unknown>> | undefined> {
  return (await exchangeHubRequest(request, options)).response;
}

async function allDeviceListTimeout(signal: AbortSignal): Promise<number> {
  // A retained hub uses its configured per-device budget but may predate budget frames.
  const hub = await sendHubRequest({ type: "ping" }, { spawn: true, signal });
  const listTimeoutMs = hub?.["listTimeoutMs"];
  if (typeof listTimeoutMs !== "number" || !Number.isInteger(listTimeoutMs) || listTimeoutMs < 1) {
    return MCP_TOOL_TIMEOUT_MS;
  }
  return Math.min(
    MAX_TIMER_MS,
    Math.max(MCP_TOOL_TIMEOUT_MS, listTimeoutMs + SPAWN_WAIT_MS + BROKER_REGISTRATION_TIMEOUT_MS),
  );
}

export async function sendHubToolRequest(
  request: Extract<HubRequest, { type: "tool" }>,
  signal: AbortSignal,
  onProgress?: ReportToolProgress,
): Promise<ToolResultLike> {
  const args = request.tool === "intercom" && isRecord(request.args) ? request.args : undefined;
  const timeoutMs =
    !signal.aborted && args?.["action"] === "list" && args["device"] === "all"
      ? await allDeviceListTimeout(signal)
      : MCP_TOOL_TIMEOUT_MS;
  const { connected, response } = await exchangeHubRequest(
    request,
    { spawn: true, timeoutMs, signal, onProgress },
    request.tool === "intercom",
  );
  const result = hubToolResult(response);
  if (result === undefined && connected && args?.["action"] === "send") {
    return sendFailure(new Error(INVALID_TOOL_RESPONSE), { kind: "unconfirmed" });
  }
  return result ?? toolError(INVALID_TOOL_RESPONSE);
}

export async function waitHubInbound(options: {
  readonly sessionId: string;
  readonly ownerPid?: number | undefined;
}): Promise<WaitInboundResponse> {
  const socketPath = await ensureHarnessDaemonRunning();
  return await new Promise<WaitInboundResponse>((resolve) => {
    let settled = false;
    const buffer = new BoundedLineBuffer(MAX_HUB_REPLY_BYTES);
    const socket = net.createConnection(socketPath);

    const finish = (response: WaitInboundResponse) => {
      if (settled) {
        return;
      }
      settled = true;
      socket.destroy();
      resolve(response);
    };

    socket.on("connect", () => {
      const request: HubRequest = {
        type: "wait_inbound",
        harness: "claude",
        sessionId: options.sessionId,
        ...(options.ownerPid !== undefined ? { ownerPid: options.ownerPid } : {}),
      };
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on("data", (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      if (!buffer.append(newline === -1 ? chunk : chunk.subarray(0, newline))) {
        finish({ wake: false });
        return;
      }
      if (newline === -1) {
        return;
      }
      const parsed = parseResponseLine(buffer.take());
      finish(
        parsed?.["wake"] === true && typeof parsed["text"] === "string"
          ? { wake: true, text: parsed["text"] }
          : { wake: false },
      );
    });
    socket.on("error", () => finish({ wake: false }));
    socket.on("close", () => finish({ wake: false }));
  });
}
