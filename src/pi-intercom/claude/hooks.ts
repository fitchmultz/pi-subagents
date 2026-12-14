import type { PendingInboundBatch } from "../harness/inbound-queue.ts";
import type { ExternalPeer } from "../harness/peer.ts";
import { normalizeLine } from "../message-format.ts";
import { isRecord } from "../validation.ts";
import { readClaudeTranscriptTitle } from "./transcript.ts";

export interface ClaudeHookInput {
  readonly hookEventName?: string | undefined;
  readonly sessionId?: string | undefined;
  readonly transcriptPath?: string | undefined;
  readonly cwd?: string | undefined;
  readonly newCwd?: string | undefined;
  readonly modelName?: string | undefined;
  readonly toModel?: string | undefined;
  readonly sessionTitle?: string | undefined;
  readonly agentId?: string | undefined;
  readonly toolName?: string | undefined;
  readonly toolUseId?: string | undefined;
  readonly lastAssistantMessage?: string | undefined;
  readonly error?: string | undefined;
  readonly errorDetails?: string | undefined;
  readonly source?: string | undefined;
  readonly reason?: string | undefined;
}

export type ClaudeHookResponse =
  | {
      readonly hookSpecificOutput: {
        readonly hookEventName: string;
        readonly additionalContext: string;
      };
    }
  | { readonly decision: "block"; readonly reason: string }
  | Readonly<Record<string, never>>;

export interface ClaudeToolCorrelation {
  readonly toolUseId: string;
  readonly sessionId: string;
  readonly agentId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly transcriptPath?: string | undefined;
  readonly modelName?: string | undefined;
}

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

function errorDetailText(record: Readonly<Record<string, unknown>>): string | undefined {
  const direct = optionalString(record, "error");
  if (direct !== undefined) {
    return direct;
  }
  const details = record.error_details;
  if (typeof details === "string" && details !== "") {
    return details;
  }
  if (isRecord(details) && typeof details.message === "string" && details.message !== "") {
    return details.message;
  }
  return undefined;
}

export function parseClaudeHookInput(raw: unknown): ClaudeHookInput {
  if (!isRecord(raw)) {
    return {};
  }
  return {
    hookEventName: optionalString(raw, "hook_event_name"),
    sessionId: optionalString(raw, "session_id"),
    transcriptPath: optionalString(raw, "transcript_path"),
    cwd: optionalString(raw, "cwd"),
    newCwd: optionalString(raw, "new_cwd"),
    modelName: optionalString(raw, "model"),
    toModel: optionalString(raw, "to_model"),
    sessionTitle: optionalString(raw, "session_title"),
    agentId: optionalString(raw, "agent_id"),
    toolName: optionalString(raw, "tool_name"),
    toolUseId: optionalString(raw, "tool_use_id"),
    lastAssistantMessage: optionalString(raw, "last_assistant_message"),
    error: errorDetailText(raw),
    errorDetails: optionalString(raw, "error_details"),
    source: optionalString(raw, "source"),
    reason: optionalString(raw, "reason"),
  };
}

function additionalContextResponse(
  hookEventName: string,
  queued: string | undefined,
): ClaudeHookResponse {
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

export interface ClaudeHookCallbacks {
  readonly cancelWaiter: () => void;
  readonly closePeer: () => void;
  readonly deferCommit?:
    | ((batch: PendingInboundBatch, rollbackStatus?: string) => void)
    | undefined;
}

function takeOrDrain(
  peer: ExternalPeer,
  callbacks: ClaudeHookCallbacks,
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

function syncBaseMetadata(peer: ExternalPeer, input: ClaudeHookInput): void {
  peer.updateMetadata({
    cwd: input.newCwd ?? input.cwd,
    transcriptPath: input.transcriptPath,
    modelName: input.toModel ?? input.modelName,
    title: input.sessionTitle,
  });
}

function handleStopEvent(
  peer: ExternalPeer,
  input: ClaudeHookInput,
  callbacks: ClaudeHookCallbacks,
): ClaudeHookResponse {
  peer.recordCompletedReply(input.lastAssistantMessage);
  const title = input.sessionTitle ?? readClaudeTranscriptTitle(input.transcriptPath);
  if (title !== undefined) {
    peer.updateTitle(title);
  }
  const queued = takeOrDrain(peer, callbacks, { requireWake: true, rollbackStatus: "idle" });
  if (queued !== undefined) {
    callbacks.cancelWaiter();
    peer.setStatus("working");
    return { decision: "block", reason: queued };
  }
  peer.setStatus("idle");
  return {};
}

export function applyClaudeHookEvent(
  peer: ExternalPeer,
  input: ClaudeHookInput,
  callbacks: ClaudeHookCallbacks,
): ClaudeHookResponse {
  syncBaseMetadata(peer, input);
  const event = input.hookEventName ?? "";
  switch (event) {
    case "SessionStart":
      if (input.source === "clear") {
        peer.clearWorkingOn();
      }
      if (input.sessionTitle === undefined) {
        peer.updateTitle(readClaudeTranscriptTitle(input.transcriptPath));
      }
      peer.setStatus("idle");
      return {};
    case "UserPromptSubmit":
      callbacks.cancelWaiter();
      peer.setStatus("working");
      return additionalContextResponse("UserPromptSubmit", takeOrDrain(peer, callbacks));
    case "PreToolUse": {
      const toolName = normalizeLine(input.toolName);
      peer.setStatus(toolName === undefined ? "working" : `tool: ${toolName}`);
      return {};
    }
    case "PostToolBatch":
    case "PostToolUse":
    case "PostToolUseFailure":
      peer.setStatus("working");
      return additionalContextResponse(event, takeOrDrain(peer, callbacks));
    case "Stop":
      return handleStopEvent(peer, input, callbacks);
    case "StopFailure":
      peer.recordTurnError(input.error ?? input.errorDetails);
      peer.setStatus("idle");
      return {};
    case "Interrupt":
      peer.setStatus("idle");
      return {};
    case "CwdChanged":
    case "PostModelSwitch":
      return {};
    case "SessionEnd":
      callbacks.cancelWaiter();
      callbacks.closePeer();
      return {};
    default:
      return {};
  }
}
