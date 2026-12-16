import { additionalContextResponse, stopResponse } from "../harness/daemon-peers.ts";
import type { HookDispatchOutcome } from "../harness/daemon-protocol.ts";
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
  readonly reviewOnly?: boolean | undefined;
  readonly toolUseId?: string | undefined;
  readonly lastAssistantMessage?: string | undefined;
  readonly status?: string | undefined;
  readonly error?: string | undefined;
  readonly source?: string | undefined;
  readonly reason?: string | undefined;
}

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
    reviewOnly: raw.review_only === true,
    toolUseId: optionalString(raw, "tool_use_id"),
    lastAssistantMessage: optionalString(raw, "last_assistant_message"),
    status: optionalString(raw, "status"),
    error: optionalString(raw, "error"),
    source: optionalString(raw, "source"),
    reason: optionalString(raw, "reason"),
  };
}

export interface CodexHookCallbacks {
  readonly closePeer: () => void;
  readonly resolveTitle?: (() => string | undefined) | undefined;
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
): HookDispatchOutcome {
  peer.recordCompletedReply(input.lastAssistantMessage, input.turnId);
  const title = callbacks.resolveTitle?.();
  if (title !== undefined) {
    peer.updateTitle(title);
  }
  return stopResponse(peer, () => peer.deliverQueuedWake());
}

function finishModelRequest(peer: ExternalPeer, input: CodexHookInput): void {
  if (
    input.status === "cancelled" ||
    input.status === "canceled" ||
    input.status === "interrupted"
  ) {
    peer.setStatus("idle");
  } else if (input.status === "failed" || input.error !== undefined) {
    peer.recordTurnError(input.error ?? "model request failed", input.turnId);
    peer.setStatus("idle");
    // Native queue delivery may outlive the short hook response deadline.
    peer.deliverQueuedWake();
  }
}

export function applyCodexHookEvent(
  peer: ExternalPeer,
  input: CodexHookInput,
  callbacks: CodexHookCallbacks,
): HookDispatchOutcome {
  const event = input.hookEventName ?? "";
  switch (event) {
    case "SessionStart":
      if (input.source === "clear") {
        peer.clearWorkingOn();
      }
      syncMetadata(peer, input, callbacks.resolveTitle?.());
      peer.setStatus("idle");
      return additionalContextResponse(peer, event);
    case "UserPromptSubmit":
      syncMetadata(peer, input, callbacks.resolveTitle?.());
      peer.setStatus("working");
      return additionalContextResponse(peer, "UserPromptSubmit");
    case "PreToolUse": {
      if (input.reviewOnly === true) {
        return { response: {} };
      }
      syncMetadata(peer, input, undefined);
      const toolName = normalizeLine(input.toolName);
      peer.setStatus(toolName === undefined ? "working" : `tool: ${toolName}`);
      return additionalContextResponse(peer, event);
    }
    case "PostToolUse":
      syncMetadata(peer, input, undefined);
      peer.setStatus("working");
      return additionalContextResponse(peer, "PostToolUse");
    case "PreModelRequest":
      syncMetadata(peer, input, undefined);
      peer.setStatus("thinking");
      return { response: {} };
    case "PostModelRequest":
      syncMetadata(peer, input, undefined);
      finishModelRequest(peer, input);
      return { response: {} };
    case "Stop":
      syncMetadata(peer, input, undefined);
      return handleStopEvent(peer, input, callbacks);
    case "Interrupt":
      peer.setStatus("idle");
      return { response: {} };
    case "SessionEnd":
      callbacks.closePeer();
      return { response: {} };
    default:
      return { response: {} };
  }
}
