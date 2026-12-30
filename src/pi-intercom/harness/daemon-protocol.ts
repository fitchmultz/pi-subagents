import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { resolveRuntimeModulePath } from "../../shared/runtime-module-path.ts";
import { harnessControlSocketPath } from "../broker/paths.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { toolError } from "../tool-arguments.ts";
import { isRecord } from "../validation.ts";
import type { PendingInboundBatch } from "./inbound-queue.ts";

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
const SPAWN_WAIT_MS = 5000;
const SPAWN_RETRY_MS = 50;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function combineTimeoutSignal(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

export async function readLineFromSocket(
  socketPath: string,
  payload: string,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ readonly connected: boolean; readonly line?: string | undefined }> {
  const combined = combineTimeoutSignal(timeoutMs, signal);
  if (combined.aborted) {
    return { connected: false };
  }
  const socket = net.createConnection({ path: socketPath, signal: combined });
  socket.on("error", () => {
    // Errors surface through once()/async iteration; ignore late errors during destroy.
  });
  socket.setEncoding("utf8");
  let connected = false;
  let buffer = "";
  try {
    await once(socket, "connect", { signal: combined });
    connected = true;
    socket.write(`${payload}\n`);
    for await (const chunk of socket) {
      buffer += String(chunk);
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        return { connected: true, line: buffer.slice(0, newline) };
      }
    }
    return { connected: true, line: buffer.trim() === "" ? undefined : buffer.trim() };
  } catch {
    return { connected };
  } finally {
    socket.destroy();
  }
}

function spawnDaemonDetached(onSpawnError: (error: Error) => void): void {
  const entry = resolveRuntimeModulePath(import.meta.url, "./daemon");
  const child = spawn(process.execPath, [entry], {
    detached: true,
    stdio: "ignore",
    env: process.env,
  });
  child.once("error", onSpawnError);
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
  spawnDaemonDetached((error) => {
    spawnError = error;
    stop.abort(error);
  });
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
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString("utf8");
}

export function parseJsonRecord(raw: string): Readonly<Record<string, unknown>> | undefined {
  return parseResponseLine(raw);
}

export function parseHubToolResult(
  response: Readonly<Record<string, unknown>> | undefined,
): ToolResultLike {
  if (!response || !isRecord(response.result) || !Array.isArray(response.result.content)) {
    return toolError("pi-intercom harness hub daemon did not return a valid tool response.");
  }
  const content = response.result.content
    .filter(
      (item): item is Readonly<Record<string, unknown>> =>
        isRecord(item) && item.type === "text" && typeof item.text === "string",
    )
    .map((item) => ({ type: "text" as const, text: String(item.text) }));
  return {
    content: content.length > 0 ? content : [{ type: "text", text: "" }],
    ...(response.result.isError === true ? { isError: true } : {}),
  };
}

export async function sendHubRequest(
  request: HubRequest,
  options: {
    readonly spawn?: boolean | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  } = {},
): Promise<Readonly<Record<string, unknown>> | undefined> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  const serialized = JSON.stringify(request);
  let attempt = await readLineFromSocket(
    harnessControlSocketPath(),
    serialized,
    timeoutMs,
    options.signal,
  );
  if (!attempt.connected && options.spawn === true && options.signal?.aborted !== true) {
    const socketPath = await ensureHarnessDaemonRunning();
    attempt = await readLineFromSocket(socketPath, serialized, timeoutMs, options.signal);
  }
  return parseResponseLine(attempt.line);
}

export async function waitHubInbound(options: {
  readonly sessionId: string;
  readonly ownerPid?: number | undefined;
}): Promise<WaitInboundResponse> {
  const socketPath = await ensureHarnessDaemonRunning();
  return await new Promise<WaitInboundResponse>((resolve) => {
    let settled = false;
    let buffer = "";
    const socket = net.createConnection(socketPath);
    socket.setEncoding("utf8");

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
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      try {
        const parsed: unknown = JSON.parse(buffer.slice(0, newline));
        if (isRecord(parsed) && parsed.wake === true && typeof parsed.text === "string") {
          finish({ wake: true, text: parsed.text });
          return;
        }
      } catch {
        // Malformed wake response fails quietly without waking.
      }
      finish({ wake: false });
    });
    socket.on("error", () => finish({ wake: false }));
    socket.on("close", () => finish({ wake: false }));
  });
}
