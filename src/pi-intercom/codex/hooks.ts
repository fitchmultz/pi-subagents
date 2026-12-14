import type { PendingInboundBatch } from "../harness/inbound-queue.ts";
import type { ExternalPeer } from "../harness/peer.ts";
import { normalizeLine } from "../message-format.ts";
import { isRecord } from "../validation.ts";

export interface CodexHookInput {
  readonly hookEventName?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly threadId?: string | undefined;
  readonly transcriptPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly workspaceCwd?: string | undefined;
  readonly modelName?: string | undefined;
  readonly turnId?: string | undefined;
  readonly agentId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolUseId?: string | undefined;
  readonly lastAssistantMessage?: string | undefined;
  readonly status?: string | undefined;
  readonly error?: string | undefined;
  readonly source?: string | undefined;
  readonly reason?: string | undefined;
}

export type CodexHookResponse =
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: string;
        readonly additionalContext: string;
      };
    }
  | { readonly decision: "block"; readonly reason: string }
  | Readonly<Record<string, never>>;

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

export function parseCodexHookInput(raw: unknown): CodexHookInput {
  if (!isRecord(raw)) {
    return {};
  }
  return {
    hookEventName: optionalString(raw, "hook_event_name"),
    sessionId: optionalString(raw, "session_id"),
    threadId: optionalString(raw, "thread_id"),
    transcriptPath: optionalString(raw, "transcript_path"),
    cwd: optionalString(raw, "cwd"),
    workspaceCwd: optionalString(raw, "workspace_cwd"),
    modelName: optionalString(raw, "model"),
    turnId: optionalString(raw, "turn_id"),
    agentId: optionalString(raw, "agent_id"),
    toolName: optionalString(raw, "tool_name"),
    toolUseId: optionalString(raw, "tool_use_id"),
    lastAssistantMessage: optionalString(raw, "last_assistant_message"),
    status: optionalString(raw, "status"),
    error: optionalString(raw, "error"),
    source: optionalString(raw, "source"),
    reason: optionalString(raw, "reason"),
  };
}

function additionalContextResponse(
  hookEventName: string,
  queued: string | undefined,
): CodexHookResponse {
  if (queued === undefined) {
    return {};
  }
  return {
    hookSpecificOutput: {
      hookEventName,
      additionalContext: queued,
    },
  };
}

export interface CodexHookCallbacks {
  readonly closePeer: () => void;
  readonly resolveTitle?: (() => string | undefined) | undefined;
  readonly deferCommit?:
    | ((batch: PendingInboundBatch, rollbackStatus?: string) => void)
    | undefined;
}

function takeOrDrain(
  peer: ExternalPeer,
  callbacks: CodexHookCallbacks,
  options?: {
    readonly requireWake?: boolean | undefined;
    readonly rollbackStatus?: string | undefined;
  },
): string | undefined {
  const batch = peer.takeQueuedInbound(
    options?.requireWake === true ? { requireWake: true } : undefined,
  );
  if (!batch) {
    return undefined;
  }
  if (callbacks.deferCommit) {
    callbacks.deferCommit(batch, options?.rollbackStatus);
  } else {
    batch.commit();
  }
  return batch.text;
}

function syncMetadata(peer: ExternalPeer, input: CodexHookInput, title: string | undefined): void {
  peer.updateMetadata({
    cwd: input.workspaceCwd ?? input.cwd,
    transcriptPath: input.transcriptPath,
    modelName: input.modelName,
    title,
  });
}

function handleStopEvent(
  peer: ExternalPeer,
  input: CodexHookInput,
  callbacks: CodexHookCallbacks,
): CodexHookResponse {
  peer.recordCompletedReply(input.lastAssistantMessage, input.turnId);
  const title = callbacks.resolveTitle?.();
  if (title !== undefined) {
    peer.updateTitle(title);
  }
  const queued = takeOrDrain(peer, callbacks, { requireWake: true, rollbackStatus: "idle" });
  if (queued !== undefined) {
    peer.setStatus("working");
    return { decision: "block", reason: queued };
  }
  peer.setStatus("idle");
  return {};
}

export function applyCodexHookEvent(
  peer: ExternalPeer,
  input: CodexHookInput,
  callbacks: CodexHookCallbacks,
): CodexHookResponse {
  const event = input.hookEventName ?? "";
  switch (event) {
    case "SessionStart":
      if (input.source === "clear") {
        peer.clearWorkingOn();
      }
      syncMetadata(peer, input, callbacks.resolveTitle?.());
      peer.setStatus("idle");
      return {};
    case "UserPromptSubmit":
      syncMetadata(peer, input, callbacks.resolveTitle?.());
      peer.setStatus("working");
      return additionalContextResponse("UserPromptSubmit", takeOrDrain(peer, callbacks));
    case "PreToolUse": {
      syncMetadata(peer, input, undefined);
      const toolName = normalizeLine(input.toolName);
      peer.setStatus(toolName === undefined ? "working" : `tool: ${toolName}`);
      return {};
    }
    case "PostToolUse":
      syncMetadata(peer, input, undefined);
      peer.setStatus("working");
      return additionalContextResponse("PostToolUse", takeOrDrain(peer, callbacks));
    case "PreModelRequest":
      syncMetadata(peer, input, undefined);
      peer.setStatus("thinking");
      return {};
    case "PostModelRequest":
      syncMetadata(peer, input, undefined);
      if (input.status === "failed" || input.error !== undefined) {
        peer.recordTurnError(input.error ?? "model request failed");
        peer.setStatus("idle");
      }
      return {};
    case "Stop":
      syncMetadata(peer, input, undefined);
      return handleStopEvent(peer, input, callbacks);
    case "Interrupt":
      peer.setStatus("idle");
      return {};
    case "SessionEnd":
      callbacks.closePeer();
      return {};
    default:
      return {};
  }
}
