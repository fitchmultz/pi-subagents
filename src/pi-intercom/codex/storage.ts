import * as fs from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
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

const MISSING_CODEX_ENTRY_ERROR =
  "Requested completed assistant response is not in the Codex thread history.";

export function defaultCodexHome(): string {
  const configured = process.env.CODEX_HOME;
  return configured !== undefined && configured !== "" ? configured : join(homedir(), ".codex");
}

export function inferCodexHomeFromTranscript(
  transcriptPath: string | undefined,
): string | undefined {
  if (transcriptPath === undefined || transcriptPath === "") {
    return undefined;
  }
  const normalized = transcriptPath.replaceAll("\\", "/");
  for (const marker of ["/sessions/", "/archived_sessions/"]) {
    const index = normalized.lastIndexOf(marker);
    if (index > 0) {
      return transcriptPath.slice(0, index);
    }
  }
  return undefined;
}

function openReadOnlyDb(dbPath: string): DatabaseSync | undefined {
  if (!fs.existsSync(dbPath)) {
    return undefined;
  }
  try {
    return new DatabaseSync(dbPath, { readOnly: true });
  } catch {
    return undefined;
  }
}

function readTitleFromStateDb(threadId: string, codexHome: string): string | undefined {
  const db = openReadOnlyDb(join(codexHome, "state_5.sqlite"));
  if (!db) {
    return undefined;
  }
  try {
    const row = db.prepare("SELECT name, title FROM threads WHERE id = ? LIMIT 1").get(threadId);
    if (!isRecord(row)) {
      return undefined;
    }
    const name = typeof row.name === "string" ? normalizeLine(row.name) : undefined;
    const title = typeof row.title === "string" ? normalizeLine(row.title) : undefined;
    return name ?? title;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function readTitleFromSessionIndex(threadId: string, codexHome: string): string | undefined {
  let found: string | undefined;
  scanLinesFromTail(join(codexHome, "session_index.jsonl"), (line) => {
    if (line.trim() === "") {
      return false;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (isRecord(parsed) && parsed.id === threadId && typeof parsed.thread_name === "string") {
        found = normalizeLine(parsed.thread_name);
        return found !== undefined;
      }
    } catch {
      // Ignore malformed lines in session index.
    }
    return false;
  });
  return found;
}

export function readCodexThreadTitle(
  threadId: string,
  codexHome = defaultCodexHome(),
): string | undefined {
  return (
    readTitleFromStateDb(threadId, codexHome) ?? readTitleFromSessionIndex(threadId, codexHome)
  );
}

export function readCodexRolloutPath(
  threadId: string,
  codexHome = defaultCodexHome(),
): string | undefined {
  const db = openReadOnlyDb(join(codexHome, "state_5.sqlite"));
  if (!db) {
    return undefined;
  }
  try {
    const row = db.prepare("SELECT rollout_path FROM threads WHERE id = ? LIMIT 1").get(threadId);
    if (!isRecord(row) || typeof row.rollout_path !== "string" || row.rollout_path === "") {
      return undefined;
    }
    return row.rollout_path;
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function parseErrorJson(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isRecord(parsed) && typeof parsed.message === "string") {
      return previewText(parsed.message, MAX_TURN_ERROR_LENGTH);
    }
  } catch {
    // Fall back to plain preview of raw error string.
  }
  return previewText(raw, MAX_TURN_ERROR_LENGTH);
}

function extractAgentMessageText(itemJson: unknown): string | undefined {
  if (typeof itemJson !== "string") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(itemJson);
    return isRecord(parsed) && typeof parsed.text === "string" && parsed.text.trim() !== ""
      ? parsed.text
      : undefined;
  } catch {
    return undefined;
  }
}

interface CodexHistoryMatch {
  readonly entryId?: string | undefined;
  readonly text?: string | undefined;
  readonly latestTurnError?: { readonly entryId: string; readonly error: string } | undefined;
}

function readLatestTurnError(
  db: DatabaseSync,
  threadId: string,
): { readonly entryId: string; readonly error: string } | undefined {
  const row = db
    .prepare(
      "SELECT turn_id, status, error_json FROM thread_turns WHERE thread_id = ? ORDER BY rollout_ordinal DESC LIMIT 1",
    )
    .get(threadId);
  if (!isRecord(row) || typeof row.turn_id !== "string") {
    return undefined;
  }
  const failed =
    row.status === "failed" || (typeof row.error_json === "string" && row.error_json.trim() !== "");
  if (!failed) {
    return undefined;
  }
  return {
    entryId: row.turn_id,
    error: parseErrorJson(row.error_json) ?? "assistant turn failed",
  };
}

const LATEST_TURN_SQL = `SELECT t.turn_id, i.item_json
  FROM thread_turns t
  JOIN thread_items i
    ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id AND i.item_id = t.final_agent_item_id
  WHERE t.thread_id = ? AND t.status = 'completed' AND i.item_type = 'agentMessage'
  ORDER BY t.rollout_ordinal DESC
  LIMIT 1`;

const EXACT_TURN_SQL = `SELECT t.turn_id, i.item_json
  FROM thread_turns t
  JOIN thread_items i
    ON i.thread_id = t.thread_id AND i.turn_id = t.turn_id AND i.item_id = t.final_agent_item_id
  WHERE t.thread_id = ? AND t.turn_id = ? AND t.status = 'completed' AND i.item_type = 'agentMessage'
  LIMIT 1`;

function queryFinalTurnRow(
  db: DatabaseSync,
  threadId: string,
  requestedEntryId: string | undefined,
): unknown {
  return requestedEntryId === undefined
    ? db.prepare(LATEST_TURN_SQL).get(threadId)
    : db.prepare(EXACT_TURN_SQL).get(threadId, requestedEntryId);
}

function buildDbHistoryMatch(
  row: unknown,
  latestTurnError: { readonly entryId: string; readonly error: string } | undefined,
): CodexHistoryMatch | undefined {
  const text = isRecord(row) ? extractAgentMessageText(row.item_json) : undefined;
  if (!isRecord(row) || typeof row.turn_id !== "string" || text === undefined) {
    return latestTurnError !== undefined ? { latestTurnError } : undefined;
  }
  const attachError = latestTurnError !== undefined && latestTurnError.entryId !== row.turn_id;
  return {
    entryId: row.turn_id,
    text,
    ...(attachError ? { latestTurnError } : {}),
  };
}

function readFromThreadHistoryDb(
  threadId: string,
  codexHome: string,
  requestedEntryId: string | undefined,
): CodexHistoryMatch | undefined {
  const db = openReadOnlyDb(join(codexHome, "thread_history_1.sqlite"));
  if (!db) {
    return undefined;
  }
  try {
    const latestTurnError =
      requestedEntryId === undefined ? readLatestTurnError(db, threadId) : undefined;
    return buildDbHistoryMatch(queryFinalTurnRow(db, threadId, requestedEntryId), latestTurnError);
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function extractOutputText(content: unknown): string {
  if (!isUnknownArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === "output_text" && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("\n");
}

function rolloutOrdinalId(
  parsed: Readonly<Record<string, unknown>>,
  prefix: string,
  byteOffset: number,
): string {
  return typeof parsed.ordinal === "number"
    ? `rollout-${parsed.ordinal}`
    : `${prefix}-b${byteOffset}`;
}

function parseTaskCompleteReply(
  parsed: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
  byteOffset: number,
): { readonly entryId: string; readonly text: string; readonly final: boolean } | undefined {
  if (
    payload.type !== "task_complete" ||
    typeof payload.last_agent_message !== "string" ||
    payload.last_agent_message.trim() === ""
  ) {
    return undefined;
  }
  const entryId =
    typeof payload.turn_id === "string" && payload.turn_id !== ""
      ? payload.turn_id
      : rolloutOrdinalId(parsed, "rollout-final", byteOffset);
  return { entryId, text: payload.last_agent_message, final: true };
}

function parseAssistantMessageReply(
  parsed: Readonly<Record<string, unknown>>,
  payload: Readonly<Record<string, unknown>>,
  byteOffset: number,
): { readonly entryId: string; readonly text: string; readonly final: boolean } | undefined {
  if (payload.type !== "message" || payload.role !== "assistant") {
    return undefined;
  }
  if (payload.phase === "commentary") {
    return undefined;
  }
  const text = extractOutputText(payload.content);
  if (text.trim() === "") {
    return undefined;
  }
  return {
    entryId: rolloutOrdinalId(parsed, "rollout-message", byteOffset),
    text,
    final: payload.phase === "final_answer",
  };
}

function parseRolloutReply(
  line: string,
  byteOffset: number,
): { readonly entryId: string; readonly text: string; readonly final: boolean } | undefined {
  if (line.trim() === "") {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || !isRecord(parsed.payload)) {
    return undefined;
  }
  if (parsed.type === "event_msg") {
    return parseTaskCompleteReply(parsed, parsed.payload, byteOffset);
  }
  if (parsed.type === "response_item") {
    return parseAssistantMessageReply(parsed, parsed.payload, byteOffset);
  }
  return undefined;
}

function readFromRolloutFile(
  rolloutPath: string | undefined,
  requestedEntryId: string | undefined,
): CodexHistoryMatch | undefined {
  if (rolloutPath === undefined || rolloutPath === "") {
    return undefined;
  }
  let fallback: { readonly entryId: string; readonly text: string } | undefined;
  let exact: { readonly entryId: string; readonly text: string } | undefined;
  scanLinesFromTail(rolloutPath, (line, byteOffset) => {
    const reply = parseRolloutReply(line, byteOffset);
    if (!reply) {
      return false;
    }
    if (requestedEntryId !== undefined) {
      if (reply.entryId === requestedEntryId) {
        exact = { entryId: reply.entryId, text: reply.text };
        return true;
      }
      return false;
    }
    if (reply.final) {
      exact = { entryId: reply.entryId, text: reply.text };
      return true;
    }
    fallback ??= { entryId: reply.entryId, text: reply.text };
    return false;
  });
  return exact ?? fallback;
}

function resolveCodexHistoryMatch(
  threadId: string,
  transcriptPath: string | undefined,
  codexHome: string,
  requestedEntryId: string | undefined,
): CodexHistoryMatch | undefined {
  const fromDb = readFromThreadHistoryDb(threadId, codexHome, requestedEntryId);
  if (fromDb?.entryId !== undefined && fromDb.text !== undefined) {
    return fromDb;
  }
  const rolloutPath = transcriptPath ?? readCodexRolloutPath(threadId, codexHome);
  const fromRollout = readFromRolloutFile(rolloutPath, requestedEntryId);
  if (fromRollout?.entryId !== undefined && fromRollout.text !== undefined) {
    return { ...fromRollout, latestTurnError: fromDb?.latestTurnError };
  }
  return fromDb;
}

/** Reads finalized Codex thread replies without invoking the model. */
export function readCodexLastMessage(options: {
  readonly threadId: string;
  readonly transcriptPath?: string | undefined;
  readonly codexHome?: string | undefined;
  readonly session: SessionInfo;
  readonly query: LastMessageQuery;
}): LastMessageResult {
  const { threadId, transcriptPath, session, query } = options;
  const offset = query.offset ?? 0;
  const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  if (!isLastMessageQuery({ offset, limit })) {
    return {
      error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
    };
  }
  const codexHome =
    options.codexHome ?? inferCodexHomeFromTranscript(transcriptPath) ?? defaultCodexHome();
  const match = resolveCodexHistoryMatch(threadId, transcriptPath, codexHome, query.entryId);
  if (match?.entryId !== undefined && match.text !== undefined) {
    return sliceLastPage({
      session,
      entryId: match.entryId,
      fullText: match.text,
      offset,
      limit,
      latestTurnError: match.latestTurnError,
    });
  }
  return emptyExternalLastResult({
    session,
    entryId: query.entryId,
    missingError: MISSING_CODEX_ENTRY_ERROR,
    latestTurnError: match?.latestTurnError,
  });
}

export function codexHomeFromPath(filePath: string): string {
  return inferCodexHomeFromTranscript(filePath) ?? dirname(filePath);
}
