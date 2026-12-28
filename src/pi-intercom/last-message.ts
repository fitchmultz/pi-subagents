import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { hasVisibleText } from "./harness/delivery.ts";
import { getSanitizedAssistantError } from "./message-format.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
} from "./types.ts";
import { safeLabel } from "./validation.ts";

export type NativeHistory = Pick<ExtensionContext["sessionManager"], "getBranch">;
type BranchEntry = ReturnType<NativeHistory["getBranch"]>[number];
type LiveHistory = Pick<ExtensionContext["sessionManager"], "getLeafId"> & {
  readonly getEntry: (id: string, options?: { images: "defer" }) => BranchEntry | undefined;
};

function* newestFirst(manager: NativeHistory | LiveHistory): Generator<BranchEntry> {
  if (!("getLeafId" in manager)) {
    // The parked child owner supplies only its captured branch.
    yield* getDeferredBranch(manager).toReversed();
    return;
  }
  let id = manager.getLeafId();
  while (id !== null) {
    const entry = manager.getEntry(id, { images: "defer" });
    if (!entry) {
      return;
    }
    yield entry;
    id = entry.parentId;
  }
}

function latestTurnFailure(entry: BranchEntry | undefined, pinnedId?: string) {
  if (pinnedId !== undefined || entry?.type !== "message" || !safeLabel(entry.id)) {
    return;
  }
  const error = getSanitizedAssistantError(entry.message);
  return error === undefined ? undefined : { entryId: entry.id, error };
}

function lastResponse(manager: NativeHistory | LiveHistory, entryId?: string) {
  let latest: BranchEntry | undefined;
  let response: { id: string; text: string } | undefined;
  for (const entry of newestFirst(manager)) {
    if (entry.type !== "message" || entry.message.role !== "assistant") {
      continue;
    }
    latest ??= entry;
    if (
      ["stop", "length"].includes(entry.message.stopReason) &&
      (entryId === undefined || entry.id === entryId)
    ) {
      const text = entry.message.content
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n");
      if (entryId === undefined && !hasVisibleText(text)) {
        continue;
      }
      response = { id: entry.id, text };
      break;
    }
  }
  return { response, latestTurnError: latestTurnFailure(latest, entryId) };
}
/** Reads finalized native history only; no model invocation or synthesized response. */
export interface Utf16Page {
  readonly text: string;
  readonly offset: number;
  readonly endOffset: number;
}

/** Slice a UTF-16 page without splitting surrogate pairs; returned offsets are the ones used. */
export function sliceUtf16Page(text: string, offset: number, limit: number): Utf16Page {
  const total = text.length;
  let start = Math.max(0, Math.min(offset, total));
  if (
    start > 0 &&
    start < total &&
    isLowSurrogate(text.charCodeAt(start)) &&
    isHighSurrogate(text.charCodeAt(start - 1))
  ) {
    start -= 1;
  }
  let end = Math.min(total, start + limit);
  if (
    end > start &&
    end < total &&
    isLowSurrogate(text.charCodeAt(end)) &&
    isHighSurrogate(text.charCodeAt(end - 1))
  ) {
    end -= 1;
  }
  if (end === start && start < total) {
    // A limit smaller than one surrogate pair still advances one complete code point.
    const pair =
      isHighSurrogate(text.charCodeAt(start)) && isLowSurrogate(text.charCodeAt(start + 1));
    end = Math.min(total, start + (pair ? 2 : 1));
  }
  return { text: text.slice(start, end), offset: start, endOffset: end };
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

export function readLastMessage(
  manager: NativeHistory | LiveHistory,
  session: SessionInfo,
  query: LastMessageQuery,
): LastMessageResult {
  const requested = query.offset ?? 0;
  const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  if (!isLastMessageQuery({ offset: requested, limit })) {
    return {
      error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
    };
  }
  const { response, latestTurnError } = lastResponse(manager, query.entryId);
  const errorMeta = latestTurnError ? { latestTurnError } : {};
  if (!response) {
    return query.entryId !== undefined
      ? { error: "Requested completed assistant response is not on the active session branch." }
      : { session, entryId: null, text: "", offset: 0, totalLength: 0, ...errorMeta };
  }
  const page = sliceUtf16Page(response.text, requested, limit);
  return {
    session,
    entryId: response.id,
    text: page.text,
    offset: page.offset,
    totalLength: response.text.length,
    ...(page.endOffset < response.text.length ? { nextOffset: page.endOffset } : {}),
    ...errorMeta,
  };
}
