import { emptyExternalLastResult, scanLinesFromTail, sliceLastPage } from "../harness/delivery.ts";
import { normalizeLine, previewText } from "../message-format.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
} from "../types.ts";
import { isRecord, isUnknownArray, MAX_TURN_ERROR_LENGTH } from "../validation.ts";

interface ClaudeAssistantRecord {
  readonly entryId: string;
  readonly text: string;
  readonly isError: boolean;
  readonly hasToolUse: boolean;
  readonly stopReason?: string | undefined;
  readonly errorText?: string | undefined;
}

const MISSING_CLAUDE_ENTRY_ERROR =
  "Requested completed assistant response is not in the Claude Code transcript.";
const UNFINISHED_STOP_REASONS: ReadonlySet<string> = new Set(["tool_use", "pause_turn", "refusal"]);

function extractContentSummary(content: unknown): {
  readonly text: string;
  readonly hasToolUse: boolean;
} {
  if (typeof content === "string") {
    return { text: content, hasToolUse: false };
  }
  if (!isUnknownArray(content)) {
    return { text: "", hasToolUse: false };
  }
  const parts: string[] = [];
  let hasToolUse = false;
  for (const item of content) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.type === "text" && typeof item.text === "string") {
      parts.push(item.text);
    } else if (item.type === "tool_use" || item.type === "server_tool_use") {
      hasToolUse = true;
    }
  }
  return { text: parts.join("\n"), hasToolUse };
}

function nonEmptyStr(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

function parseJsonLine(line: string): Readonly<Record<string, unknown>> | undefined {
  if (line.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function assistantMessageFrom(
  parsed: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> | undefined {
  if (parsed.type !== "assistant" || parsed.isSidechain === true) {
    return undefined;
  }
  const message = isRecord(parsed.message) ? parsed.message : undefined;
  return message?.role === "assistant" ? message : undefined;
}

function parseAssistantRecord(line: string): ClaudeAssistantRecord | undefined {
  const parsed = parseJsonLine(line);
  const message = parsed ? assistantMessageFrom(parsed) : undefined;
  if (!parsed || !message) {
    return undefined;
  }
  const entryId = nonEmptyStr(message.id) ?? nonEmptyStr(parsed.uuid);
  if (entryId === undefined) {
    return undefined;
  }
  const { text, hasToolUse } = extractContentSummary(message.content);
  const isError = parsed.isApiErrorMessage === true;
  return {
    entryId,
    text,
    isError,
    hasToolUse,
    stopReason: nonEmptyStr(message.stop_reason),
    errorText: isError ? (nonEmptyStr(parsed.error) ?? text) : undefined,
  };
}

interface PendingClaudeGroup {
  readonly entryId: string;
  readonly chunks: string[];
  hasToolUse: boolean;
  stopReason?: string | undefined;
}

class ClaudeTranscriptScanner {
  private readonly requestedEntryId: string | undefined;
  private current: PendingClaudeGroup | undefined;
  private matched: { readonly entryId: string; readonly text: string } | undefined;
  private latestError: { readonly entryId: string; readonly error: string } | undefined;
  private sawCompleted = false;

  constructor(requestedEntryId: string | undefined) {
    this.requestedEntryId = requestedEntryId;
  }

  consume(record: ClaudeAssistantRecord): boolean {
    if (record.isError) {
      this.recordError(record);
      return false;
    }
    if (this.current !== undefined && this.current.entryId !== record.entryId) {
      if (this.finalizeCurrent()) {
        return true;
      }
    }
    if (this.current === undefined) {
      this.current = {
        entryId: record.entryId,
        chunks: [],
        hasToolUse: record.hasToolUse,
        stopReason: record.stopReason,
      };
    } else {
      this.current.hasToolUse ||= record.hasToolUse;
      this.current.stopReason ??= record.stopReason;
    }
    if (record.text !== "") {
      this.current.chunks.push(record.text);
    }
    return false;
  }

  private recordError(record: ClaudeAssistantRecord): void {
    if (
      this.requestedEntryId !== undefined ||
      this.sawCompleted ||
      this.latestError !== undefined
    ) {
      return;
    }
    this.latestError = {
      entryId: record.entryId,
      error: previewText(record.errorText, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed",
    };
  }

  private isCompletedGroup(group: PendingClaudeGroup): boolean {
    if (group.hasToolUse) {
      return false;
    }
    if (group.stopReason !== undefined && UNFINISHED_STOP_REASONS.has(group.stopReason)) {
      return false;
    }
    return group.chunks.some((chunk) => chunk.trim() !== "");
  }

  private finalizeCurrent(): boolean {
    const group = this.current;
    this.current = undefined;
    if (!group || !this.isCompletedGroup(group)) {
      return false;
    }
    this.sawCompleted = true;
    if (this.requestedEntryId !== undefined && group.entryId !== this.requestedEntryId) {
      return false;
    }
    this.matched = {
      entryId: group.entryId,
      text: [...group.chunks].reverse().join("\n"),
    };
    return true;
  }

  result(): {
    readonly entryId?: string | undefined;
    readonly text?: string | undefined;
    readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
  } {
    if (this.matched === undefined) {
      this.finalizeCurrent();
    }
    return {
      entryId: this.matched?.entryId,
      text: this.matched?.text,
      latestTurnError: this.latestError,
    };
  }
}

function scanClaudeTranscript(
  transcriptPath: string,
  requestedEntryId: string | undefined,
): {
  readonly entryId?: string | undefined;
  readonly text?: string | undefined;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
} {
  const scanner = new ClaudeTranscriptScanner(requestedEntryId);
  scanLinesFromTail(transcriptPath, (line) => {
    const record = parseAssistantRecord(line);
    return record === undefined ? false : scanner.consume(record);
  });
  return scanner.result();
}

/** Reads finalized Claude Code transcript entries without invoking the model. */
export function readClaudeLastMessage(
  transcriptPath: string | undefined,
  session: SessionInfo,
  query: LastMessageQuery,
): LastMessageResult {
  const offset = query.offset ?? 0;
  const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  if (!isLastMessageQuery({ offset, limit })) {
    return {
      error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
    };
  }
  if (transcriptPath === undefined || transcriptPath === "") {
    return emptyExternalLastResult({
      session,
      entryId: query.entryId,
      missingError: MISSING_CLAUDE_ENTRY_ERROR,
    });
  }
  const found = scanClaudeTranscript(transcriptPath, query.entryId);
  if (found.entryId === undefined || found.text === undefined) {
    return emptyExternalLastResult({
      session,
      entryId: query.entryId,
      missingError: MISSING_CLAUDE_ENTRY_ERROR,
      latestTurnError: query.entryId === undefined ? found.latestTurnError : undefined,
    });
  }
  return sliceLastPage({
    session,
    entryId: found.entryId,
    fullText: found.text,
    offset,
    limit,
    latestTurnError: query.entryId === undefined ? found.latestTurnError : undefined,
  });
}

function parseTitleRecord(
  line: string,
): { readonly kind: "custom" | "ai"; readonly title: string } | undefined {
  if (line.trim() === "") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) {
    return undefined;
  }
  if (parsed.type === "custom-title" && typeof parsed.customTitle === "string") {
    const title = normalizeLine(parsed.customTitle);
    return title === undefined ? undefined : { kind: "custom", title };
  }
  if (parsed.type === "ai-title" && typeof parsed.aiTitle === "string") {
    const title = normalizeLine(parsed.aiTitle);
    return title === undefined ? undefined : { kind: "ai", title };
  }
  return undefined;
}

/** Reads the latest custom or AI-generated title from a Claude Code JSONL transcript. */
export function readClaudeTranscriptTitle(transcriptPath: string | undefined): string | undefined {
  if (transcriptPath === undefined || transcriptPath === "") {
    return undefined;
  }
  let custom: string | undefined;
  let ai: string | undefined;
  scanLinesFromTail(transcriptPath, (line) => {
    const record = parseTitleRecord(line);
    if (!record) {
      return false;
    }
    if (record.kind === "custom") {
      custom = record.title;
      return true;
    }
    ai ??= record.title;
    return false;
  });
  return custom ?? ai;
}
