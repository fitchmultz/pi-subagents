import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  obj,
  opt,
  str,
  union,
  type Validator,
} from "@earendil-works/pi-schema";
import { THINKING_LEVELS } from "../../agent/contracts.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { stringEnum } from "../../shared/schema.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { errorMessage, isRecord } from "../validation.ts";
import { AgyBridgeHub, type AgyToolCallContext } from "./hub.ts";

const SUPPORTED_MCP_PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"] as const;
const DEFAULT_MCP_PROTOCOL = SUPPORTED_MCP_PROTOCOLS[0];
const SERVER_NAME = "pi-intercom";
const INTERCOM_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const DELEGATE_REQUIRED_KEYS: ReadonlySet<string> = new Set(["prompt"]);
const DELEGATE_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["model", "thinking"]);
const AGENT_RUNS_REQUIRED_KEYS: ReadonlySet<string> = new Set(["action"]);
const AGENT_RUNS_STRING_NULL_KEYS: ReadonlySet<string> = new Set(["thinking"]);

const AGY_INTERCOM_INPUT_SCHEMA = obj({
  action: union([lit("list"), lit("send"), lit("status"), lit("last"), lit("claim")]),
  scope: opt(
    union([lit("project"), lit("all")], {
      description: "all (default) or project (repo and worktrees)",
    }),
  ),
  children: opt(bool({ description: "list: print child rows instead of a count" })),
  device: opt(str({ description: "list: mains on another device (alias) or all" })),
  to: opt(str({ description: "Session name or ID" })),
  message: opt(
    str({
      description:
        "Text for send, or workingOn note for claim (one line, max 256 UTF-16 code units after normalization; empty clears)",
    }),
  ),
  attachments: opt(
    arr(
      obj({
        type: union([lit("file"), lit("snippet"), lit("context")]),
        name: str(),
        content: str(),
        language: opt(str()),
      }),
    ),
  ),
  entryId: opt(str()),
  offset: opt(int({ minimum: 0, description: "UTF-16 characters" })),
  limit: opt(int({ minimum: 1, maximum: 16384 })),
});

const AGY_DELEGATE_INPUT_SCHEMA = obj({
  prompt: str({
    minLength: 1,
    description:
      "Required complete assignment for the child: what to accomplish, settled product decisions, non-goals, and stop boundary so the child does not invent design choices or extra scope. For recon-then-implement lanes, start readOnly: true with lower thinking and later promote the same warm child via agent_runs continue.",
  }),
  name: opt(str({ minLength: 1 })),
  cwd: opt(str({ minLength: 1 })),
  model: opt(
    str({
      minLength: 1,
      description:
        "Exact provider/model ID (:thinking and any case need host support); no fuzzy match or fallback. Omit to inherit the default model for parallel lane reuse.",
    }),
  ),
  thinking: opt(
    stringEnum(THINKING_LEVELS, {
      description:
        'Effort level override (for example "low" for initial recon before promoting the same warm child via agent_runs continue). Omit to inherit default effort.',
    }),
  ),
  context: opt(
    stringEnum(["fresh", "fork"] as const, {
      description:
        'Antigravity sessions have no native Pi journal to fork; pass "fresh" or omit context.',
    }),
  ),
  readOnly: opt(
    bool({
      description:
        "When true, disable file-editing tools and limit notes to list, read, and search (use for research, audits, review, or the recon phase of a lane before promoting the same child with readOnly: false on continue; shell commands are not OS-sandboxed).",
    }),
  ),
});

const AGY_AGENT_RUNS_INPUT_SCHEMA = obj({
  action: stringEnum(["list", "inspect", "continue", "stop"] as const),
  id: opt(str()),
  prompt: opt(
    str({
      minLength: 1,
      description:
        "Complete prompt for continue. Omit when approving a paused overseer checkpoint without extra steering; include to steer a live/paused child, resume a settled conversation, or promote a settled readOnly recon child into implementation.",
    }),
  ),
  cwd: opt(
    str({
      minLength: 1,
      description:
        'Optional working directory override for action: "continue" when resuming a settled run (for example moving a warm recon child into a new worktree or after its original worktree was deleted).',
    }),
  ),
  readOnly: opt(
    bool({
      description:
        'Optional read-only override for action: "continue" on a settled run (pass readOnly: false to promote a readOnly: true recon child into implementation, or readOnly: true to lock down editing).',
    }),
  ),
  thinking: opt(
    stringEnum(THINKING_LEVELS, {
      description:
        'Optional thinking effort override for action: "continue" on a settled run (for example promoting a "low" recon child to "high" for implementation).',
    }),
  ),
  offset: opt(int({ minimum: 0 })),
  length: opt(int({ minimum: 4, maximum: 262144 })),
});

const intercomValidator = compile(AGY_INTERCOM_INPUT_SCHEMA);
const delegateValidator = compile(AGY_DELEGATE_INPUT_SCHEMA);
const agentRunsValidator = compile(AGY_AGENT_RUNS_INPUT_SCHEMA);

const INTERCOM_TOOL_DEFINITION = {
  name: "intercom",
  description:
    "Communicate with other local or cross-device Pi and Antigravity (agy) agent sessions on pi-intercom. Actions: list, status, send (immediate steering message; wakes idle peers, do not send acknowledgements), last (read a peer's latest completed response without waking it), claim (publish or clear your workingOn summary).",
  inputSchema: AGY_INTERCOM_INPUT_SCHEMA,
} as const;

const DELEGATE_TOOL_DEFINITION = {
  name: "delegate",
  description:
    'Spawn a native Pi child run on this complete assignment; main Antigravity sessions only. Prefer N parallel lane children (omit model to inherit default): if a lane needs recon first, launch readOnly: true with lower thinking and promote that same warm child via agent_runs continue (readOnly: false, higher thinking, optional cwd) instead of spawning a second cold agent. Antigravity has no native Pi journal to fork, so pass context: "fresh" or omit context. Returns a launch receipt immediately; completion and overseer checkpoints wake or steer this session automatically—do other work or end the turn instead of polling.',
  inputSchema: AGY_DELEGATE_INPUT_SCHEMA,
} as const;

const AGENT_RUNS_TOOL_DEFINITION = {
  name: "agent_runs",
  description:
    "Manage this Antigravity session's native Pi child runs without waiting; completions and overseer checkpoints wake or steer this session automatically. Inspect pages output by byte offset without interrupting. Continue steers a live/paused child, approves a paused overseer checkpoint when prompt is omitted, or resumes a settled conversation as a successor—optionally promoting readOnly, thinking, and cwd to reuse a warm recon child for implementation. Stop requests termination and releases any active checkpoint pause.",
  inputSchema: AGY_AGENT_RUNS_INPUT_SCHEMA,
} as const;

const AGY_TOOL_DEFINITIONS = [
  INTERCOM_TOOL_DEFINITION,
  DELEGATE_TOOL_DEFINITION,
  AGENT_RUNS_TOOL_DEFINITION,
] as const;

type JsonRpcId = string | number | null;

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

function parseMetaContext(params: Readonly<Record<string, unknown>>): AgyToolCallContext {
  const meta = isRecord(params._meta) ? params._meta : undefined;
  if (!meta) {
    return {};
  }
  return {
    conversationId:
      typeof meta["antigravity.google/conversation_id"] === "string"
        ? meta["antigravity.google/conversation_id"]
        : undefined,
    rootConversationId:
      typeof meta["antigravity.google/root_conversation_id"] === "string"
        ? meta["antigravity.google/root_conversation_id"]
        : undefined,
    artifactsDir:
      typeof meta["antigravity.google/artifacts_dir"] === "string"
        ? meta["antigravity.google/artifacts_dir"]
        : undefined,
  };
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

type ParsedAgyToolCall =
  | { readonly ok: true; readonly tool: "intercom"; readonly value: IntercomToolParams }
  | { readonly ok: true; readonly tool: "delegate"; readonly value: DelegateInput }
  | { readonly ok: true; readonly tool: "agent_runs"; readonly value: RunsInput }
  | { readonly ok: false; readonly kind: "unknown"; readonly name: string }
  | { readonly ok: false; readonly kind: "invalid"; readonly message: string };

function parseAgyToolCall(params: Readonly<Record<string, unknown>>): ParsedAgyToolCall {
  const name = typeof params.name === "string" ? params.name : "";
  switch (name) {
    case "intercom": {
      const checked = validateWith(
        "intercom",
        intercomValidator,
        stripNullOptionals(params.arguments, INTERCOM_REQUIRED_KEYS),
      );
      return checked.ok
        ? { ok: true, tool: "intercom", value: checked.value }
        : { ok: false, kind: "invalid", message: checked.message };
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

export class AgyMcpServer {
  private readonly hub: AgyBridgeHub;
  private readonly version = packageVersion();
  private readonly inflight = new Map<string, AbortController>();

  constructor(hub: AgyBridgeHub) {
    this.hub = hub;
  }

  private cancelRequest(params: unknown): void {
    if (!isRecord(params)) {
      return;
    }
    const id = parseJsonRpcId(params.requestId);
    if (id === undefined || id === null) {
      return;
    }
    this.inflight.get(String(id))?.abort();
  }

  private executeParsedTool(
    parsed: Extract<ParsedAgyToolCall, { readonly ok: true }>,
    context: AgyToolCallContext,
    signal: AbortSignal,
  ): Promise<ToolResultLike> {
    switch (parsed.tool) {
      case "intercom":
        return this.hub.executeTool(parsed.value, context, signal);
      case "delegate":
        return this.hub.executeDelegate(parsed.value, context, signal);
      case "agent_runs":
        return this.hub.executeAgentRuns(parsed.value, context);
    }
  }

  private async handleToolCall(
    id: JsonRpcId,
    params: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const parsed = parseAgyToolCall(params);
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
    const key = id === null ? null : String(id);
    if (key !== null) {
      this.inflight.set(key, controller);
    }
    try {
      const result = await this.executeParsedTool(
        parsed,
        parseMetaContext(params),
        controller.signal,
      );
      writeResult(id, {
        content: result.content,
        ...(result.isError === true ? { isError: true } : {}),
      });
    } catch (error) {
      writeResult(id, {
        content: [{ type: "text", text: `${parsed.tool} tool failed: ${errorMessage(error)}` }],
        isError: true,
      });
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
        writeResult(id, { tools: AGY_TOOL_DEFINITIONS });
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

export async function runAgyMcpServer(): Promise<void> {
  const hub = new AgyBridgeHub(process.ppid);
  await hub.start();
  const server = new AgyMcpServer(hub);
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    server.abortAll();
    await hub.close();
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
  rl.on("line", (line) => {
    void server.handleLine(line).catch(() => {
      // Errors are serialized per JSON-RPC request inside handleLine.
    });
  });
  await new Promise<void>((resolve) => {
    rl.once("close", resolve);
  });
  await shutdown();
}

const isMain =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  try {
    await runAgyMcpServer();
  } catch (error: unknown) {
    process.stderr.write(`pi-intercom agy MCP server failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
  // Hub and child owner disposal have completed; retained SDK handles do not own MCP stdio lifetime.
  process.exit(process.exitCode ?? 0);
}
