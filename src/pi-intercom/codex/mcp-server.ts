import {
  sendHubRequest,
  sendHubToolRequest,
  type CodexToolContext,
} from "../harness/daemon-protocol.ts";
import { runExternalStdioMcpServer, type ValidExternalToolCall } from "../harness/mcp-server.ts";
import type { ReportToolProgress } from "../harness/peer-tools.ts";
import { resolveHarnessOwnerPid } from "../harness/process-owner.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { errorMessage, isRecord } from "../validation.ts";

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function readTurnMetadata(
  meta: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> | undefined {
  return meta !== undefined && isRecord(meta["x-codex-turn-metadata"])
    ? meta["x-codex-turn-metadata"]
    : undefined;
}

function firstString(...values: readonly unknown[]): string | undefined {
  for (const value of values) {
    const parsed = optionalString(value);
    if (parsed !== undefined) {
      return parsed;
    }
  }
  return undefined;
}

function recordField(record: Readonly<Record<string, unknown>> | undefined, key: string): unknown {
  return record ? record[key] : undefined;
}

export function extractCodexToolContext(
  params: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
  ownerPid?: number,
): CodexToolContext {
  const meta = isRecord(params["_meta"]) ? params["_meta"] : undefined;
  const turnMeta = readTurnMetadata(meta);
  return {
    threadId: firstString(recordField(meta, "threadId"), recordField(turnMeta, "thread_id")),
    sessionId: firstString(recordField(meta, "sessionId"), recordField(turnMeta, "session_id")),
    parentThreadId: optionalString(recordField(turnMeta, "parent_thread_id")),
    subagentKind: optionalString(recordField(turnMeta, "subagent_kind")),
    model: optionalString(recordField(turnMeta, "model")),
    cwd: process.cwd(),
    codexHome: optionalString(env["CODEX_HOME"]),
    ...(ownerPid !== undefined ? { ownerPid } : {}),
  };
}

async function dispatchCodexTool(
  call: ValidExternalToolCall,
  context: CodexToolContext,
  signal: AbortSignal,
  onProgress?: ReportToolProgress,
): Promise<ToolResultLike> {
  return await sendHubToolRequest(
    {
      type: "tool",
      harness: "codex",
      tool: call.tool,
      args: call.value,
      context,
    },
    signal,
    onProgress,
  );
}

async function runCodexMcpServer(): Promise<void> {
  const ownerPid = resolveHarnessOwnerPid("codex");
  await runExternalStdioMcpServer<CodexToolContext>({
    dispatcher: {
      extractContext: (params) => extractCodexToolContext(params, process.env, ownerPid),
      execute: dispatchCodexTool,
    },
    onShutdown: async () => {
      await sendHubRequest(
        {
          type: "mcp_detach",
          harness: "codex",
          ...(ownerPid !== undefined ? { ownerPid } : {}),
        },
        { spawn: false, timeoutMs: 500 },
      ).catch(() => {
        // Ignore detach errors during shutdown.
      });
    },
  });
}

if (import.meta.main) {
  process.stderr.on("error", () => {
    // The MCP client may close its diagnostic pipe first.
  });
  try {
    await runCodexMcpServer();
  } catch (error: unknown) {
    process.stderr.write(`pi-intercom codex MCP server failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
