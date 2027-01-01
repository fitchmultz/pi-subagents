import { readFileSync } from "node:fs";
import {
  arr,
  bool,
  compile,
  int,
  obj,
  opt,
  str,
  union,
  type Validator,
} from "@earendil-works/pi-schema";
import { THINKING_LEVELS } from "../../agent/contracts.ts";
import {
  childToolHelp,
  INSPECT_MAX_BYTES,
  intercomFirstMatchHelp,
  intercomFirstReplyHelp,
  intercomToolHelp,
} from "../../agent/tool-help.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { stringEnum } from "../../shared/schema.ts";
import { hasErrorCode } from "../../shared/unknown.ts";
import { isLastMessageResult } from "../broker/last.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import type { ReportToolProgress } from "./peer-tools.ts";
import { errorMessage, isRecord, isUnknownArray } from "../validation.ts";
import { BoundedLineBuffer } from "./line-buffer.ts";

const SUPPORTED_MCP_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_MCP_PROTOCOL = SUPPORTED_MCP_PROTOCOLS[0];
const SERVER_NAME = "pi-intercom";
const MAX_MCP_LINE_BYTES = 16 * 1024 * 1024;
const STDOUT_FLUSH_TIMEOUT_MS = 500;
const INTERCOM_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const DELEGATE_REQUIRED_KEYS: ReadonlySet<string> = new Set(["prompt"]);
const DELEGATE_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["model", "thinking"]);
const AGENT_RUNS_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const AGENT_RUNS_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["model", "thinking"]);

export const EXTERNAL_INTERCOM_INPUT_SCHEMA = obj({
  action: stringEnum(["list", "send", "status", "last", "claim"] as const),
  scope: opt(
    stringEnum(["project", "all"] as const, {
      description: "list/status: all (default) or project",
    }),
  ),
  children: opt(bool({ description: "list: print child rows" })),
  device: opt(str({ description: "list: remote alias or all; omit children" })),
  firstMatch: opt(bool({ description: intercomFirstMatchHelp })),
  firstReply: opt(bool({ description: intercomFirstReplyHelp })),
  to: opt(
    union([str({ minLength: 1 }), arr(str({ minLength: 1 }), { minItems: 1 })], {
      description: "send/last: target or targets; list: a single filter",
    }),
  ),
  exact: opt(bool({ description: "send/last: match only case-sensitive full peer IDs" })),
  message: opt(str({ description: "send text, or claim note (≤256 chars; empty clears)" })),
  attachments: opt(
    arr(
      obj({
        type: stringEnum(["file", "snippet", "context"] as const),
        name: str(),
        content: str(),
        language: opt(str()),
      }),
    ),
  ),
  entryId: opt(
    str({ minLength: 1, description: "last: response ID for one target (prefer a string)" }),
  ),
  offset: opt(int({ minimum: 0, description: "last: UTF-16 offset" })),
  limit: opt(
    int({ minimum: 1, maximum: 16384, description: "last: UTF-16 page size (max 16384)" }),
  ),
});

export const EXTERNAL_DELEGATE_INPUT_SCHEMA = obj({
  prompt: str({
    minLength: 1,
    description: childToolHelp.assignment,
  }),
  name: opt(str({ minLength: 1, description: childToolHelp.name })),
  cwd: opt(str({ minLength: 1 })),
  model: opt(
    str({
      minLength: 1,
      description: "Exact provider/model. Omit for Pi’s default model.",
    }),
  ),
  thinking: opt(
    stringEnum(THINKING_LEVELS, {
      description: "Omit for Pi’s default effort.",
    }),
  ),
  persistent: opt(bool({ description: childToolHelp.persistent })),
  context: opt(
    stringEnum(["fresh", "fork"] as const, {
      description:
        'External sessions have no native Pi journal to fork; pass "fresh" or omit context.',
    }),
  ),
  readOnly: opt(
    bool({
      description: childToolHelp.readOnly,
    }),
  ),
});

export const EXTERNAL_AGENT_RUNS_INPUT_SCHEMA = obj({
  action: stringEnum(["list", "inspect", "continue", "stop"] as const),
  id: opt(str({ description: childToolHelp.runId })),
  prompt: opt(
    str({
      minLength: 1,
      description: childToolHelp.prompt,
    }),
  ),
  cwd: opt(
    str({
      minLength: 1,
      description: childToolHelp.cwd,
    }),
  ),
  model: opt(
    str({
      minLength: 1,
      description: childToolHelp.resumeModel,
    }),
  ),
  readOnly: opt(
    bool({
      description: childToolHelp.editing,
    }),
  ),
  thinking: opt(
    stringEnum(THINKING_LEVELS, {
      description: childToolHelp.thinking,
    }),
  ),
  persistent: opt(bool({ description: childToolHelp.resumePersistent })),
  offset: opt(int({ minimum: 0 })),
  endOffset: opt(int({ minimum: 1, description: childToolHelp.endOffset })),
  length: opt(int({ minimum: 4, maximum: INSPECT_MAX_BYTES, description: childToolHelp.length })),
});

const intercomValidator = compile(EXTERNAL_INTERCOM_INPUT_SCHEMA);
const delegateValidator = compile(EXTERNAL_DELEGATE_INPUT_SCHEMA);
const agentRunsValidator = compile(EXTERNAL_AGENT_RUNS_INPUT_SCHEMA);

export const EXTERNAL_TOOL_DEFINITIONS = [
  {
    name: "intercom",
    description: intercomToolHelp,
    inputSchema: EXTERNAL_INTERCOM_INPUT_SCHEMA,
  },
  {
    name: "delegate",
    description: childToolHelp.delegate,
    inputSchema: EXTERNAL_DELEGATE_INPUT_SCHEMA,
  },
  {
    name: "agent_runs",
    description: childToolHelp.runs,
    inputSchema: EXTERNAL_AGENT_RUNS_INPUT_SCHEMA,
  },
] as const;

type JsonRpcId = string | number | null;

export type ParsedExternalToolCall =
  | { readonly ok: true; readonly tool: "intercom"; readonly value: IntercomToolParams }
  | { readonly ok: true; readonly tool: "delegate"; readonly value: DelegateInput }
  | { readonly ok: true; readonly tool: "agent_runs"; readonly value: RunsInput }
  | { readonly ok: false; readonly kind: "unknown"; readonly name: string }
  | { readonly ok: false; readonly kind: "invalid"; readonly message: string };

export type ValidExternalToolCall = Extract<ParsedExternalToolCall, { readonly ok: true }>;

export interface ExternalMcpDispatcher<TContext> {
  readonly extractContext: (params: Readonly<Record<string, unknown>>) => TContext;
  readonly execute: (
    call: ValidExternalToolCall,
    context: TContext,
    signal: AbortSignal,
    onProgress?: ReportToolProgress,
  ) => Promise<ToolResultLike>;
}

function packageVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed["version"] === "string" ? parsed["version"] : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function negotiateProtocolVersion(params: Readonly<Record<string, unknown>>) {
  return (
    SUPPORTED_MCP_PROTOCOLS.find((version) => version === params["protocolVersion"]) ??
    DEFAULT_MCP_PROTOCOL
  );
}

function stripNullOptionals(
  raw: unknown,
  requiredKeys: ReadonlySet<string>,
  stripStringNullKeys?: ReadonlySet<string>,
): unknown {
  if (!isRecord(raw)) {
    return raw;
  }
  let copied: Record<string, unknown> | undefined;
  for (const [key, value] of Object.entries(raw)) {
    if (requiredKeys.has(key)) {
      continue;
    }
    if (value === null || (stripStringNullKeys?.has(key) === true && value === "null")) {
      copied ??= { ...raw };
      delete copied[key];
    }
  }
  return copied ?? raw;
}

function validateWith<T>(
  toolName: string,
  validator: Validator<T>,
  raw: unknown,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string } {
  const validated = validator.validate(raw);
  if (!validated.ok) {
    const detail = validated.errors.map((error) => `${error.path}: ${error.message}`).join("; ");
    return { ok: false, message: `Invalid ${toolName} tool arguments: ${detail}` };
  }
  return { ok: true, value: validated.value };
}

function parseIntercomCall(raw: unknown): ParsedExternalToolCall {
  const checked = validateWith(
    "intercom",
    intercomValidator,
    stripNullOptionals(raw, INTERCOM_REQUIRED_KEYS),
  );
  if (!checked.ok) {
    return { ok: false, kind: "invalid", message: checked.message };
  }
  const { exact, firstReply, ...rest } = checked.value;
  if (exact === true && rest.action !== "send" && rest.action !== "last") {
    return {
      ok: false,
      kind: "invalid",
      message: "'exact' is only valid for 'send' or 'last'.",
    };
  }
  if (firstReply !== undefined && (rest.action !== "last" || !Array.isArray(rest.to))) {
    return {
      ok: false,
      kind: "invalid",
      message: "'firstReply' requires action='last' and a target array for 'to'.",
    };
  }
  const value = {
    ...rest,
    ...(exact === true ? { exact: true as const } : {}),
    ...(firstReply !== undefined ? { firstReply } : {}),
  };
  return { ok: true, tool: "intercom", value };
}

export function parseExternalToolCall(
  params: Readonly<Record<string, unknown>>,
): ParsedExternalToolCall {
  const name = typeof params["name"] === "string" ? params["name"] : "";
  switch (name) {
    case "intercom":
      return parseIntercomCall(params["arguments"]);
    case "delegate": {
      const checked = validateWith(
        "delegate",
        delegateValidator,
        stripNullOptionals(params["arguments"], DELEGATE_REQUIRED_KEYS, DELEGATE_STRING_NULL_KEYS),
      );
      return checked.ok
        ? { ok: true, tool: "delegate", value: checked.value }
        : { ok: false, kind: "invalid", message: checked.message };
    }
    case "agent_runs": {
      const checked = validateWith(
        "agent_runs",
        agentRunsValidator,
        stripNullOptionals(
          params["arguments"],
          AGENT_RUNS_REQUIRED_KEYS,
          AGENT_RUNS_STRING_NULL_KEYS,
        ),
      );
      return checked.ok
        ? { ok: true, tool: "agent_runs", value: checked.value }
        : { ok: false, kind: "invalid", message: checked.message };
    }
    default:
      return { ok: false, kind: "unknown", name };
  }
}

function writeJsonRpc(message: Readonly<Record<string, unknown>>): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function writeResult(id: JsonRpcId, result: unknown): void {
  writeJsonRpc({ jsonrpc: "2.0", id, result });
}

function writeError(id: JsonRpcId, code: number, message: string): void {
  writeJsonRpc({ jsonrpc: "2.0", id, error: { code, message } });
}

function parseJsonRpcId(value: unknown): JsonRpcId | undefined {
  if (
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    value === null
  ) {
    return value;
  }
  return;
}

function lastMcpDetails(details: Readonly<Record<string, unknown>>) {
  if (details["skipped"] === true) {
    return { skipped: true as const };
  }
  const { error, reasonCode, recipient } = details;
  if (!isLastMessageResult(details) || "error" in details) {
    return {
      error: error === true ? true : undefined,
      reasonCode: typeof reasonCode === "string" ? reasonCode : undefined,
    };
  }
  const { session, entryId, text, offset, totalLength, nextOffset, latestTurnError } = details;
  return {
    // History displays the reader's identity and status, not its full presence metadata.
    session: { id: session.id, name: session.name, status: session.status },
    recipient: typeof recipient === "string" ? recipient : undefined,
    entryId,
    text,
    offset,
    totalLength,
    nextOffset,
    latestTurnError:
      latestTurnError === undefined
        ? undefined
        : { entryId: latestTurnError.entryId, error: latestTurnError.error },
  };
}

function rowNeedsSummary(row: Readonly<Record<string, unknown>>): boolean {
  return (
    row["isError"] === true || (isRecord(row["details"]) && row["details"]["skipped"] === true)
  );
}

function rosterMcpContent(result: ToolResultLike, details: Readonly<Record<string, unknown>>) {
  const { recovery, recoveringDevices, idleDevices, skippedDevices, sessionCount } = details;
  if (
    [recovery, recoveringDevices, idleDevices, skippedDevices].some((value) => value !== undefined)
  ) {
    return {
      recovery,
      recoveringDevices,
      idleDevices,
      skippedDevices,
      sessionCount,
      summary: result.content.map(({ text }) => text).join("\n"),
    };
  }
  return;
}

function intercomMcpContent(call: ValidExternalToolCall, result: ToolResultLike) {
  if (call.tool !== "intercom" || result.details === undefined) {
    return;
  }
  const { action } = call.value;
  const { details } = result;
  if (action === "list" || action === "status") {
    return rosterMcpContent(result, details);
  }
  if (action !== "send" && action !== "last") {
    return;
  }
  const rows =
    typeof call.value.to !== "string" && isUnknownArray(details["results"])
      ? details["results"].filter(isRecord)
      : undefined;
  // Clients that prefer structured results still need recovery guidance, row errors, and skip notices.
  const summary =
    action === "send" || result.isError === true || rows?.some(rowNeedsSummary) === true
      ? result.content.map(({ text }) => text).join("\n")
      : undefined;
  if (action === "send") {
    return { ...details, summary };
  }
  if (rows === undefined) {
    return { ...lastMcpDetails(details), summary };
  }
  return {
    results: rows.map(({ to, isError, details: row }) => ({
      to,
      isError,
      details: isRecord(row) ? lastMcpDetails(row) : {},
    })),
    summary,
  };
}

export class ExternalMcpServer<TContext> {
  private readonly dispatcher: ExternalMcpDispatcher<TContext>;
  private readonly version = packageVersion();
  private readonly inflight = new Map<string | number, AbortController>();
  private readonly progressTokens = new Map<string | number, AbortSignal>();
  private protocolVersion: (typeof SUPPORTED_MCP_PROTOCOLS)[number] = DEFAULT_MCP_PROTOCOL;

  constructor(dispatcher: ExternalMcpDispatcher<TContext>) {
    this.dispatcher = dispatcher;
  }

  private cancelRequest(params: unknown): void {
    if (!isRecord(params)) {
      return;
    }
    const id = parseJsonRpcId(params["requestId"]);
    if (id === undefined || id === null) {
      return;
    }
    this.inflight.get(id)?.abort();
  }

  private beginProgress(
    call: ValidExternalToolCall,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ) {
    if (call.tool !== "intercom" || call.value.action !== "last" || !Array.isArray(call.value.to)) {
      return;
    }
    const metadata = params["_meta"];
    const token = isRecord(metadata) ? metadata["progressToken"] : undefined;
    if (typeof token !== "string" && !(typeof token === "number" && Number.isInteger(token))) {
      return;
    }
    if (this.progressTokens.get(token)?.aborted === false) {
      return;
    }
    this.progressTokens.set(token, signal);
    let completed = 0;
    const report: ReportToolProgress = ({ progress, message }) => {
      if (!signal.aborted && this.progressTokens.get(token) === signal && progress > completed) {
        completed = progress;
        writeJsonRpc({
          jsonrpc: "2.0",
          method: "notifications/progress",
          params: { progressToken: token, progress, message },
        });
      }
    };
    return {
      report,
      finish: () => {
        if (this.progressTokens.get(token) === signal) {
          this.progressTokens.delete(token);
        }
      },
    };
  }

  private async handleToolCall(
    id: JsonRpcId,
    params: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const parsed = parseExternalToolCall(params);
    if (!parsed.ok) {
      if (parsed.kind === "unknown") {
        writeError(id, -32602, `Unknown tool: ${parsed.name}`);
        return;
      }
      writeResult(id, {
        content: [{ type: "text", text: parsed.message }],
        isError: true,
      });
      return;
    }
    const controller = new AbortController();
    const key = id === null ? null : id;
    if (key !== null) {
      this.inflight.set(key, controller);
    }
    const progress = this.beginProgress(parsed, params, controller.signal);
    try {
      const context = this.dispatcher.extractContext(params);
      const result = await this.dispatcher.execute(
        parsed,
        context,
        controller.signal,
        progress?.report,
      );
      if (!controller.signal.aborted) {
        writeResult(id, {
          content: result.content,
          ...(this.protocolVersion >= "2025-06-18"
            ? { structuredContent: intercomMcpContent(parsed, result) }
            : {}),
          ...(result.isError === true ? { isError: true } : {}),
        });
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        writeResult(id, {
          content: [{ type: "text", text: `${parsed.tool} tool failed: ${errorMessage(error)}` }],
          isError: true,
        });
      }
    } finally {
      progress?.finish();
      if (key !== null && this.inflight.get(key) === controller) {
        this.inflight.delete(key);
      }
    }
  }

  private async dispatchRequest(
    id: JsonRpcId,
    method: string,
    params: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    switch (method) {
      case "initialize":
        this.protocolVersion = negotiateProtocolVersion(params);
        writeResult(id, {
          protocolVersion: this.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: this.version },
        });
        return;
      case "ping":
        writeResult(id, {});
        return;
      case "tools/list":
        writeResult(id, { tools: EXTERNAL_TOOL_DEFINITIONS });
        return;
      case "tools/call":
        await this.handleToolCall(id, params);
        return;
      default:
        writeError(id, -32601, `Method not found: ${method}`);
    }
  }

  async handleLine(line: string): Promise<void> {
    if (line.trim() === "") {
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeError(null, -32700, "Parse error");
      return;
    }
    if (!isRecord(parsed)) {
      writeError(null, -32600, "Invalid Request");
      return;
    }
    const id = parseJsonRpcId(parsed["id"]);
    if (
      parsed["jsonrpc"] !== "2.0" ||
      typeof parsed["method"] !== "string" ||
      (Object.hasOwn(parsed, "id") && id === undefined) ||
      (Object.hasOwn(parsed, "params") && !isRecord(parsed["params"]))
    ) {
      writeError(id ?? null, -32600, "Invalid Request");
      return;
    }
    const params = isRecord(parsed["params"]) ? parsed["params"] : {};
    if (id === undefined && parsed["method"] === "notifications/cancelled") {
      this.cancelRequest(params);
    }
    if (id !== undefined) {
      await this.dispatchRequest(id, parsed["method"], params);
    }
  }

  abortAll(): void {
    for (const controller of this.inflight.values()) {
      controller.abort();
    }
    this.inflight.clear();
    this.progressTokens.clear();
  }
}

function createStdioLineReader(onLine: (line: string | undefined) => void) {
  const buffer = new BoundedLineBuffer(MAX_MCP_LINE_BYTES);
  return {
    push(chunk: Buffer) {
      let start = 0;
      while (start < chunk.length) {
        const end = chunk.indexOf(10, start);
        buffer.append(chunk.subarray(start, end === -1 ? chunk.length : end));
        if (end === -1) {
          return;
        }
        onLine(buffer.take());
        start = end + 1;
      }
    },
    end() {
      onLine(buffer.take());
    },
  };
}

function flushStdout(): Promise<void> {
  const output = process.stdout;
  if (!output.writable || output.writableLength === 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, STDOUT_FLUSH_TIMEOUT_MS);
    output.write("", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

export async function runExternalStdioMcpServer<TContext>(options: {
  readonly dispatcher: ExternalMcpDispatcher<TContext>;
  readonly onShutdown: () => Promise<void>;
}): Promise<void> {
  const server = new ExternalMcpServer(options.dispatcher);
  const stopped = Promise.withResolvers<undefined>();
  let shutdownPromise: Promise<void> | undefined;
  const finishShutdown = async () => {
    server.abortAll();
    try {
      await options.onShutdown();
    } finally {
      await flushStdout();
    }
  };
  const shutdown = () => {
    shutdownPromise ??= Promise.resolve().then(finishShutdown);
    return shutdownPromise;
  };
  const stop = () => {
    shutdownPromise ??= shutdown();
    stopped.resolve(undefined);
  };
  const onOutputError = (error: Error) => {
    if (!hasErrorCode(error, "EPIPE") && !hasErrorCode(error, "ERR_STREAM_DESTROYED")) {
      process.exitCode = 1;
    }
    stop();
  };

  const reader = createStdioLineReader((line) => {
    if (line === undefined) {
      writeError(null, -32600, `Request exceeds the ${MAX_MCP_LINE_BYTES}-byte line limit`);
      return;
    }
    void server.handleLine(line).catch(() => {
      // Tool execution failures are serialized by the dispatcher.
    });
  });
  const onEnd = () => {
    if (shutdownPromise === undefined) {
      reader.end();
    }
    stop();
  };
  const onData = (chunk: Buffer) => {
    if (shutdownPromise === undefined) {
      reader.push(chunk);
    }
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  process.stdout.on("error", onOutputError);
  const input = process.stdin;
  input.once("end", onEnd);
  input.once("close", stop);
  input.on("error", stop);
  input.on("data", onData);
  try {
    await stopped.promise;
    await shutdown();
  } finally {
    input.off("data", onData);
    input.off("end", onEnd);
    input.off("close", stop);
    input.off("error", stop);
    input.pause();
    process.stdout.off("error", onOutputError);
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}
