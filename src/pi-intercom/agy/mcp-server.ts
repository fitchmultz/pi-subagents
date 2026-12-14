import {
  ExternalMcpServer,
  runExternalStdioMcpServer,
  type ValidExternalToolCall,
} from "../harness/mcp-server.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { errorMessage, isRecord } from "../validation.ts";
import { AgyBridgeHub, type AgyToolCallContext } from "./hub.ts";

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

function executeAgyCall(
  hub: AgyBridgeHub,
  call: ValidExternalToolCall,
  context: AgyToolCallContext,
  signal: AbortSignal,
): Promise<ToolResultLike> {
  switch (call.tool) {
    case "intercom":
      return hub.executeTool(call.value, context, signal);
    case "delegate":
      return hub.executeDelegate(call.value, context, signal);
    case "agent_runs":
      return hub.executeAgentRuns(call.value, context, signal);
  }
}

export class AgyMcpServer extends ExternalMcpServer<AgyToolCallContext> {
  constructor(hub: AgyBridgeHub) {
    super({
      extractContext: parseMetaContext,
      execute: (call, context, signal) => executeAgyCall(hub, call, context, signal),
    });
  }
}

export async function runAgyMcpServer(): Promise<void> {
  const hub = new AgyBridgeHub(process.ppid);
  await hub.start();
  await runExternalStdioMcpServer({
    dispatcher: {
      extractContext: parseMetaContext,
      execute: (call, context, signal) => executeAgyCall(hub, call, context, signal),
    },
    onShutdown: () => hub.close(),
  });
}

if (import.meta.main) {
  try {
    await runAgyMcpServer();
  } catch (error: unknown) {
    process.stderr.write(`pi-intercom agy MCP server failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
  // Hub and child owner disposal have completed; retained SDK handles do not own MCP stdio lifetime.
  process.exit(process.exitCode ?? 0);
}
