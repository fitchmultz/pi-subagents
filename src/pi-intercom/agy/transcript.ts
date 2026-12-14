import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { previewText } from "../message-format.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
} from "../types.ts";
import { isRecord, isUnknownArray, MAX_TURN_ERROR_LENGTH } from "../validation.ts";

interface TranscriptStep {
  readonly stepIndex: number;
  readonly source: string;
  readonly type: string;
  readonly status: string;
  readonly content: string;
  readonly error?: string | undefined;
  readonly truncatedContent: boolean;
}

function strField(record: Readonly<Record<string, unknown>>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function parseStep(line: string): TranscriptStep | undefined {
  if (line.trim() === "") {
    return;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (
      !isRecord(parsed) ||
      typeof parsed.step_index !== "number" ||
      !Number.isInteger(parsed.step_index)
    ) {
      return;
    }
    const truncatedContent =
      isUnknownArray(parsed.truncated_fields) && parsed.truncated_fields.includes("content");
    return {
      stepIndex: parsed.step_index,
      source: strField(parsed, "source"),
      type: strField(parsed, "type"),
      status: strField(parsed, "status"),
      content: strField(parsed, "content"),
      error: typeof parsed.error === "string" ? parsed.error : undefined,
      truncatedContent,
    };
  } catch {
    return;
  }
}

const TAIL_CHUNK_BYTES = 64 * 1024;

function emitBufferLinesFromEnd(
  combined: Buffer,
  onLine: (line: string) => boolean,
): { readonly stopped: boolean; readonly carry: Buffer } {
  let end = combined.length;
  let newline = combined.lastIndexOf(0x0a, end - 1);
  while (newline !== -1) {
    const lineEnd = end > newline + 1 && combined[end - 1] === 0x0d ? end - 1 : end;
    if (onLine(combined.subarray(newline + 1, lineEnd).toString("utf8"))) {
      return { stopped: true, carry: Buffer.alloc(0) };
    }
    end = newline;
    newline = end > 0 ? combined.lastIndexOf(0x0a, end - 1) : -1;
  }
  return { stopped: false, carry: Buffer.from(combined.subarray(0, end)) };
}

/**
 * Scans newline-delimited lines from the end of a file in bounded chunks without reading the full
 * file into memory. Keeps raw byte carry across chunk boundaries so multi-byte UTF-8 sequences are
 * never split. Stops early when `onLine` returns `true`.
 */
function scanLinesFromTail(filePath: string, onLine: (line: string) => boolean): void {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return;
  }
  try {
    let position = fs.fstatSync(fd).size;
    let carry: Buffer = Buffer.alloc(0);
    const chunkBuf = Buffer.allocUnsafe(TAIL_CHUNK_BYTES);
    while (position > 0) {
      const readSize = Math.min(TAIL_CHUNK_BYTES, position);
      position -= readSize;
      const bytesRead = fs.readSync(fd, chunkBuf, 0, readSize, position);
      if (bytesRead <= 0) {
        break;
      }
      const slice = chunkBuf.subarray(0, bytesRead);
      const result = emitBufferLinesFromEnd(
        carry.length > 0 ? Buffer.concat([slice, carry]) : slice,
        onLine,
      );
      if (result.stopped) {
        return;
      }
      carry = result.carry;
    }
    if (carry.length > 0) {
      const lineEnd = carry[carry.length - 1] === 0x0d ? carry.length - 1 : carry.length;
      onLine(carry.subarray(0, lineEnd).toString("utf8"));
    }
  } finally {
    fs.closeSync(fd);
  }
}

function readFullStepContent(transcriptPath: string, stepIndex: number): string | undefined {
  const fullPath = join(dirname(transcriptPath), "transcript_full.jsonl");
  let found: string | undefined;
  scanLinesFromTail(fullPath, (line) => {
    const step = parseStep(line);
    if (step && step.stepIndex === stepIndex) {
      found = step.content;
      return true;
    }
    return false;
  });
  return found;
}

function entryIdFor(stepIndex: number): string {
  return `step-${stepIndex}`;
}

function isCompletedResponse(step: TranscriptStep): boolean {
  return (
    step.source === "MODEL" &&
    step.type === "PLANNER_RESPONSE" &&
    step.status === "DONE" &&
    step.content.trim() !== ""
  );
}

function isPlannerStep(step: TranscriptStep): boolean {
  return step.source === "MODEL" && step.type === "PLANNER_RESPONSE";
}

function scanTranscriptTail(
  transcriptPath: string,
  requestedEntryId?: string,
): {
  readonly response?: TranscriptStep | undefined;
  readonly latestPlanner?: TranscriptStep | undefined;
} {
  let response: TranscriptStep | undefined;
  let latestPlanner: TranscriptStep | undefined;
  scanLinesFromTail(transcriptPath, (line) => {
    const step = parseStep(line);
    if (!step) {
      return false;
    }
    if (latestPlanner === undefined && isPlannerStep(step)) {
      latestPlanner = step;
    }
    if (
      isCompletedResponse(step) &&
      (requestedEntryId === undefined || entryIdFor(step.stepIndex) === requestedEntryId)
    ) {
      response = step;
      return true;
    }
    return false;
  });
  return { response, latestPlanner };
}

function latestTurnFailure(
  latest: TranscriptStep | undefined,
  requestedEntryId?: string,
  afterStepIndex?: number,
): { readonly entryId: string; readonly error: string } | undefined {
  if (requestedEntryId !== undefined) {
    return;
  }
  if (
    !latest ||
    (afterStepIndex !== undefined && latest.stepIndex <= afterStepIndex) ||
    latest.status !== "ERROR"
  ) {
    return;
  }
  const detail = previewText(latest.error ?? latest.content, MAX_TURN_ERROR_LENGTH);
  return {
    entryId: entryIdFor(latest.stepIndex),
    error: detail ?? "assistant turn failed",
  };
}

function emptyLastResult(
  session: SessionInfo,
  entryId: string | undefined,
  latestTurnError?: { readonly entryId: string; readonly error: string },
): LastMessageResult {
  if (entryId !== undefined) {
    return { error: "Requested completed assistant response is not in the agy transcript." };
  }
  return {
    session,
    entryId: null,
    text: "",
    offset: 0,
    totalLength: 0,
    ...(latestTurnError ? { latestTurnError } : {}),
  };
}

function resolveResponseText(transcriptPath: string, response: TranscriptStep): string {
  if (!response.truncatedContent) {
    return response.content;
  }
  return readFullStepContent(transcriptPath, response.stepIndex) ?? response.content;
}

function sliceLastPage(options: {
  readonly session: SessionInfo;
  readonly entryId: string;
  readonly fullText: string;
  readonly offset: number;
  readonly limit: number;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
}): LastMessageResult {
  const { session, entryId, fullText, offset, limit, latestTurnError } = options;
  if (offset > fullText.length) {
    return { error: "Last response offset exceeds its length." };
  }
  const end = Math.min(fullText.length, offset + limit);
  return {
    session,
    entryId,
    text: fullText.slice(offset, end),
    offset,
    totalLength: fullText.length,
    ...(end < fullText.length ? { nextOffset: end } : {}),
    ...(latestTurnError ? { latestTurnError } : {}),
  };
}

/** Reads finalized Antigravity transcript entries without invoking the model. */
export function readAgyLastMessage(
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
    return emptyLastResult(session, query.entryId);
  }
  const { response, latestPlanner } = scanTranscriptTail(transcriptPath, query.entryId);
  const latestTurnError = latestTurnFailure(latestPlanner, query.entryId, response?.stepIndex);
  if (!response) {
    return emptyLastResult(session, query.entryId, latestTurnError);
  }
  return sliceLastPage({
    session,
    entryId: entryIdFor(response.stepIndex),
    fullText: resolveResponseText(transcriptPath, response),
    offset,
    limit,
    latestTurnError,
  });
}
