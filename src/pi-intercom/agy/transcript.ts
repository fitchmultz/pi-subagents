import { dirname, join } from "node:path";
import {
  emptyExternalLastResult,
  hasVisibleText,
  scanLinesFromTail,
  sliceLastPage,
} from "../harness/delivery.ts";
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
    hasVisibleText(step.content)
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

function resolveResponseText(transcriptPath: string, response: TranscriptStep): string {
  if (!response.truncatedContent) {
    return response.content;
  }
  return readFullStepContent(transcriptPath, response.stepIndex) ?? response.content;
}

const MISSING_AGY_ENTRY_ERROR =
  "Requested completed assistant response is not in the agy transcript.";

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
    return emptyExternalLastResult({
      session,
      entryId: query.entryId,
      missingError: MISSING_AGY_ENTRY_ERROR,
    });
  }
  const { response, latestPlanner } = scanTranscriptTail(transcriptPath, query.entryId);
  const latestTurnError = latestTurnFailure(latestPlanner, query.entryId, response?.stepIndex);
  if (!response) {
    return emptyExternalLastResult({
      session,
      entryId: query.entryId,
      missingError: MISSING_AGY_ENTRY_ERROR,
      latestTurnError,
    });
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
