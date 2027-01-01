import { isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import { isSurrogatePairAt } from "../../shared/utf16-page.ts";
import {
  isDeliveryGuard,
  isPublicationReplyHint,
  isLastMessageQuery,
  isReceiptQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  normalizeSessionInfo,
  type LastMessageQuery,
  type LastMessageResult,
  type NativeReceipt,
  type ReceiptQuery,
  type ReceiptResult,
} from "../types.ts";
import {
  finiteNumber,
  isLatestTurnError,
  nonNegativeInteger,
  optionalLabel,
  safeLabel,
} from "../validation.ts";

export type NativeReadQuery = LastMessageQuery | ReceiptQuery;
export type NativeReadResult = LastMessageResult | ReceiptResult;
export const LAST_MESSAGE_TIMEOUT_ERROR = "Last-message read timed out";
export const MAX_PENDING_LAST_READS = 128;
export function isNativeReadQuery(value: unknown): value is NativeReadQuery {
  return isReceiptQuery(value) || isLastMessageQuery(value);
}
function isNativeReceipt(value: unknown): value is NativeReceipt {
  if (!isReceiptQuery(value) || !isRecord(value) || !isRecord(value["sender"])) {
    return false;
  }
  return (
    value["version"] === 1 &&
    safeLabel(value["sender"]["peerId"]) &&
    [value["sender"]["rootSessionId"], value["sender"]["incarnation"]].every(optionalLabel) &&
    typeof value["textSha256"] === "string" &&
    /^[a-f0-9]{64}$/.test(value["textSha256"]) &&
    receiptPublication(value) &&
    receiptFacts(value)
  );
}
function receiptPublication(value: UnknownRecord): boolean {
  return (
    (value["guard"] === undefined || isDeliveryGuard(value["guard"])) &&
    (value["replyHint"] === undefined || isPublicationReplyHint(value["replyHint"]))
  );
}
function receiptFacts(value: UnknownRecord): boolean {
  return (
    safeLabel(value["checkpointEntryId"]) &&
    finiteNumber(value["receivedAt"]) &&
    [value["queued"], value["nativeHandoff"], value["discarded"]].every(
      (field) => typeof field === "boolean",
    ) &&
    (value["placementEntryId"] === null || safeLabel(value["placementEntryId"]))
  );
}
export function isReceiptResult(value: unknown): value is ReceiptResult {
  return (
    isRecord(value) && (typeof value["error"] === "string" || isNativeReceipt(value["receipt"]))
  );
}
export function isNativeReadResult(value: unknown): value is NativeReadResult {
  return isReceiptResult(value) || isLastMessageResult(value);
}
function pageIdentity(value: UnknownRecord): boolean {
  return (
    normalizeSessionInfo(value["session"]) !== null &&
    (value["entryId"] === null ||
      (typeof value["entryId"] === "string" && value["entryId"].length > 0)) &&
    (value["latestTurnError"] === undefined || isLatestTurnError(value["latestTurnError"])) &&
    typeof value["text"] === "string" &&
    value["text"].length <= LAST_MESSAGE_PAGE_LIMIT
  );
}
function pageOffsets(value: UnknownRecord): boolean {
  if (
    !nonNegativeInteger(value["offset"]) ||
    !nonNegativeInteger(value["totalLength"]) ||
    typeof value["text"] !== "string"
  ) {
    return false;
  }
  const end = value["offset"] + value["text"].length;
  if (value["entryId"] === null) {
    return end === 0 && value["totalLength"] === 0 && value["nextOffset"] === undefined;
  }
  if (value["nextOffset"] === undefined) {
    return end === value["totalLength"];
  }
  return value["nextOffset"] === end && end < value["totalLength"] && value["text"].length > 0;
}
export function isLastMessageResult(value: unknown): value is LastMessageResult {
  return (
    isRecord(value) &&
    (typeof value["error"] === "string" || (pageIdentity(value) && pageOffsets(value)))
  );
}

export function matchesLastPage(
  result: Exclude<LastMessageResult, { readonly error: string }>,
  query: LastMessageQuery,
  fromId: string | undefined,
): boolean {
  const expected = Math.min(query.offset ?? 0, result.totalLength);
  const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  const offsetMatches =
    result.offset === expected ||
    (expected > 0 &&
      expected < result.totalLength &&
      result.offset === expected - 1 &&
      isSurrogatePairAt(result.text, 0));
  const extended = limit === 1 && result.text.length === 2 && isSurrogatePairAt(result.text, 0);
  return (
    (fromId === undefined || result.session.id === fromId) &&
    offsetMatches &&
    (query.entryId === undefined || result.entryId === query.entryId) &&
    result.text.length <= limit + (extended ? 1 : 0)
  );
}
