import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { arr, bool, compile, int, obj, opt, str, type Validator } from "@earendil-works/pi-schema";
import { THINKING_LEVELS } from "../../agent/contracts.ts";
import { childToolHelp, INSPECT_MAX_BYTES, intercomToolHelp } from "../../agent/tool-help.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { stringEnum } from "../../shared/schema.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { errorMessage, isRecord } from "../validation.ts";

const SUPPORTED_MCP_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_MCP_PROTOCOL = SUPPORTED_MCP_PROTOCOLS[0];
const SERVER_NAME = "pi-intercom";
const INTERCOM_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const DELEGATE_REQUIRED_KEYS: ReadonlySet<string> = new Set(["prompt"]);
const DELEGATE_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["model", "thinking"]);
const AGENT_RUNS_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const AGENT_RUNS_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["model", "thinking"]);

export const EXTERNAL_INTERCOM_INPUT_SCHEMA = obj({
  action: stringEnum(["list", "send", "status", "last", "claim"] as const),
  scope: opt(
    stringEnum(["project", "all"] as const, {
      description: "list/status: all (default) or project; omit with device",
    }),
  ),
  children: opt(bool({ description: "list: print child rows" })),
  device: opt(str({ description: "list: remote alias or all; omit scope and children" })),
  to: opt(str({ description: "send/last: target; list: filter" })),
  exact: opt(bool({ description: "send: match only the supplied peer ID" })),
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
  entryId: opt(str({ description: "last: response ID" })),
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
  ) => Promise<ToolResultLike>;
}

function packageVersion(): string {
  try {
    const raw = readFileSync(new URL("../../../package.json", import.meta.url), "utf8");
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) && typeof parsed.version === "string" ? parsed.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function negotiateProtocolVersion(params: Readonly<Record<string, unknown>>): string {
  const requested = params.protocolVersion;
  if (
    typeof requested === "string" &&
    SUPPORTED_MCP_PROTOCOLS.some((version) => version === requested)
  ) {
    return requested;
  }
  return DEFAULT_MCP_PROTOCOL;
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

export function parseExternalToolCall(
  params: Readonly<Record<string, unknown>>,
): ParsedExternalToolCall {
  const name = typeof params.name === "string" ? params.name : "";
  switch (name) {
    case "intercom": {
      const checked = validateWith(
        "intercom",
        intercomValidator,
        stripNullOptionals(params.arguments, INTERCOM_REQUIRED_KEYS),
      );
      if (!checked.ok) {
        return { ok: false, kind: "invalid", message: checked.message };
      }
      const { exact, ...rest } = checked.value;
      if (exact === true && rest.action !== "send") {
        return { ok: false, kind: "invalid", message: "'exact' is only valid for action='send'." };
      }
      return {
        ok: true,
        tool: "intercom",
        value: exact === true ? { ...rest, exact: true } : rest,
      };
    }
    case "delegate": {
      const checked = validateWith(
        "delegate",
        delegateValidator,
        stripNullOptionals(params.arguments, DELEGATE_REQUIRED_KEYS, DELEGATE_STRING_NULL_KEYS),
      );
      return checked.ok
        ? { ok: true, tool: "delegate", value: checked.value }
        : { ok: false, kind: "invalid", message: checked.message };
    }
    case "agent_runs": {
      const checked = validateWith(
        "agent_runs",
        agentRunsValidator,
        stripNullOptionals(params.arguments, AGENT_RUNS_REQUIRED_KEYS, AGENT_RUNS_STRING_NULL_KEYS),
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
  if (typeof value === "string" || typeof value === "number" || value === null) {
    return value;
  }
  return;
}

export class ExternalMcpServer<TContext> {
  private readonly dispatcher: ExternalMcpDispatcher<TContext>;
  private readonly version = packageVersion();
  private readonly inflight = new Map<string | number, AbortController>();

  constructor(dispatcher: ExternalMcpDispatcher<TContext>) {
    this.dispatcher = dispatcher;
  }

  private cancelRequest(params: unknown): void {
    if (!isRecord(params)) {
      return;
    }
    const id = parseJsonRpcId(params.requestId);
    if (id === undefined || id === null) {
      return;
    }
    this.inflight.get(id)?.abort();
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
    try {
      const context = this.dispatcher.extractContext(params);
      const result = await this.dispatcher.execute(parsed, context, controller.signal);
      if (!controller.signal.aborted) {
        writeResult(id, {
          content: result.content,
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
        writeResult(id, {
          protocolVersion: negotiateProtocolVersion(params),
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
    if (!isRecord(parsed) || typeof parsed.method !== "string") {
      return;
    }
    const params = isRecord(parsed.params) ? parsed.params : {};
    if (parsed.method === "notifications/cancelled") {
      this.cancelRequest(params);
      return;
    }
    const id = parseJsonRpcId(parsed.id);
    if (id !== undefined) {
      await this.dispatchRequest(id, parsed.method, params);
    }
  }

  abortAll(): void {
    for (const controller of this.inflight.values()) {
      controller.abort();
    }
    this.inflight.clear();
  }
}

export async function runExternalStdioMcpServer<TContext>(options: {
  readonly dispatcher: ExternalMcpDispatcher<TContext>;
  readonly onShutdown: () => Promise<void>;
}): Promise<void> {
  const server = new ExternalMcpServer(options.dispatcher);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.abortAll();
    await options.onShutdown();
  };

  const handleSignal = () => {
    void shutdown()
      .catch(() => {
        // Ignore shutdown errors when exiting on signal.
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGTERM", handleSignal);
  process.on("SIGINT", handleSignal);

  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
  try {
    rl.on("line", (line) => {
      void server.handleLine(line).catch(() => {
        // Errors are serialized per JSON-RPC request inside handleLine.
      });
    });
    await new Promise<void>((resolve) => {
      rl.once("close", resolve);
    });
    await shutdown();
  } finally {
    process.off("SIGTERM", handleSignal);
    process.off("SIGINT", handleSignal);
  }
}
