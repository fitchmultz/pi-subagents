import {
  parseHubToolResult,
  sendHubRequest,
  type ClaudeToolContext,
} from "../harness/daemon-protocol.ts";
import { runExternalStdioMcpServer, type ValidExternalToolCall } from "../harness/mcp-server.ts";
import { resolveHarnessOwnerPid } from "../harness/process-owner.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { errorMessage, isRecord } from "../validation.ts";

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function extractClaudeToolContext(
  params: Readonly<Record<string, unknown>>,
  env: NodeJS.ProcessEnv = process.env,
  ownerPid?: number,
): ClaudeToolContext {
  const meta = isRecord(params._meta) ? params._meta : undefined;
  return {
    toolUseId: optionalString(meta?.["claudecode/toolUseId"]),
    sessionId:
      optionalString(meta?.["claudecode/sessionId"]) ?? optionalString(env.CLAUDE_CODE_SESSION_ID),
    agentId: optionalString(meta?.["claudecode/agentId"]),
    cwd: optionalString(env.CLAUDE_PROJECT_DIR) ?? process.cwd(),
    ...(ownerPid !== undefined ? { ownerPid } : {}),
  };
}

async function dispatchClaudeTool(
  call: ValidExternalToolCall,
  context: ClaudeToolContext,
  signal: AbortSignal,
): Promise<ToolResultLike> {
  const response = await sendHubRequest(
    {
      type: "tool",
      harness: "claude",
      tool: call.tool,
      args: call.value,
      context,
    },
    { spawn: true, timeoutMs: 120_000, signal },
  );
  return parseHubToolResult(response);
}

export async function runClaudeMcpServer(): Promise<void> {
  const ownerPid = resolveHarnessOwnerPid("claude");
  const spawnSessionId = optionalString(process.env.CLAUDE_CODE_SESSION_ID);
  await runExternalStdioMcpServer<ClaudeToolContext>({
    dispatcher: {
      extractContext: (params) => extractClaudeToolContext(params, process.env, ownerPid),
      execute: dispatchClaudeTool,
    },
    onShutdown: async () => {
      await sendHubRequest(
        {
          type: "mcp_detach",
          harness: "claude",
          ...(spawnSessionId !== undefined ? { sessionId: spawnSessionId } : {}),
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
  try {
    await runClaudeMcpServer();
  } catch (error: unknown) {
    process.stderr.write(`pi-intercom claude MCP server failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
  process.exit(process.exitCode ?? 0);
}
