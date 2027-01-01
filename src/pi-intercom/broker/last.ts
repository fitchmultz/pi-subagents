import type net from "node:net";
import { randomUUID } from "node:crypto";
import { isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import { isSurrogatePairAt } from "../../shared/utf16-page.ts";
import { loadConfig } from "../config.ts";
import {
  isDeliveryGuard,
  isPublicationReplyHint,
  isLastMessageQuery,
  isReceiptQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  normalizeSessionInfo,
  type LastMessageQuery,
  type LastMessageResult,
  type SessionInfo,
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
import { frameSizeError, reachable, serializeFrame, writeFrame } from "./framing.ts";
import { findSessions, parseBrokerTarget, type BrokerTarget } from "./targets.ts";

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
interface LastPeer {
  readonly socket: net.Socket | undefined;
  readonly info: SessionInfo;
  readonly lastMessages: boolean;
  readonly receiptReads: boolean;
  readonly parked?: { readonly kind: "fenced" | "parked" } | undefined;
}
interface PendingLast {
  readonly fromId: string;
  readonly toId: string;
  /** A parked child's main answers from the child's captured native history. */
  readonly via?: string | undefined;
  readonly requestId: string;
  readonly query: NativeReadQuery;
  readonly timer: NodeJS.Timeout;
}
/** An exited parked child answers nothing itself; only its main holds the captured history. */
function exitedRefusal(
  target: LastPeer,
  query: NativeReadQuery,
  via?: LastPeer,
): string | undefined {
  if (target.parked?.kind !== "parked") {
    return undefined;
  }
  // No loaded journal owner answers receipts, with or without its main.
  if (isReceiptQuery(query)) {
    return "publication_unavailable";
  }
  return via === undefined ? "Parked session history is unavailable." : undefined;
}
function unavailable(
  targets: readonly LastPeer[],
  name: string,
  pending: number,
  { query, via }: { readonly query: NativeReadQuery; readonly via?: LastPeer | undefined },
): string | undefined {
  const [target] = targets;
  if (target === undefined) {
    return "Session not found";
  }
  if (targets.length > 1) {
    return `Multiple sessions named "${name}" are connected. Use the session ID instead.`;
  }
  const exited = exitedRefusal(target, query, via);
  if (exited !== undefined) {
    return exited;
  }
  if (!(via ?? target).lastMessages) {
    return "Recipient does not support last-message reads; reload its extension.";
  }
  if (
    isReceiptQuery(query) &&
    (!target.receiptReads || target.info.rootSessionId !== query.rootSessionId)
  ) {
    return "publication_unavailable";
  }
  if (pending >= MAX_PENDING_LAST_READS) {
    return "Too many pending last-message reads; retry after they settle.";
  }
  return undefined;
}
function matchesPage(result: NativeReadResult, pending: PendingLast, fromId: string): boolean {
  if ("error" in result) {
    return true;
  }
  if (isReceiptQuery(pending.query)) {
    return (
      "receipt" in result &&
      result.receipt.messageId === pending.query.messageId &&
      result.receipt.rootSessionId === pending.query.rootSessionId
    );
  }
  if ("receipt" in result) {
    return false;
  }
  return matchesLastPage(result, pending.query, fromId);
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

function lastRequest(message: UnknownRecord): {
  readonly requestId: string;
  readonly target: BrokerTarget;
  readonly query: NativeReadQuery;
} {
  const { requestId, query } = message;
  const target = parseBrokerTarget(message);
  if (
    !safeLabel(requestId) ||
    requestId.length > 256 ||
    target === undefined ||
    !isNativeReadQuery(query)
  ) {
    throw new Error("Invalid last message request");
  }
  return { requestId, target, query };
}

function respondLast(socket: net.Socket, requestId: string, result: NativeReadResult): void {
  const frame = { type: "last_response", requestId, result };
  let serialized = serializeFrame(frame);
  const invalid = frameSizeError(serialized.size);
  if (invalid !== null) {
    serialized = serializeFrame({ ...frame, result: { error: invalid.message } });
  }
  if (frameSizeError(serialized.size) === null) {
    writeFrame(socket, serialized);
  } else {
    socket.destroy();
  }
}
/** Correlation belongs to the broker, not the requester or the recipient's model queue. */
export class LastMessageRelay {
  private readonly pending = new Map<string, PendingLast>();
  private readonly sessions: ReadonlyMap<string, LastPeer>;
  constructor(sessions: ReadonlyMap<string, LastPeer>) {
    this.sessions = sessions;
  }

  /** `reader` names another peer that answers for an exited target from its captured history. */
  request(
    fromId: string,
    input: UnknownRecord,
    reader: (id: string) => LastPeer | undefined,
    candidates = this.sessions,
    refuse?: (
      from: SessionInfo,
      target: BrokerTarget,
      candidates: readonly LastPeer[],
    ) => string | undefined,
  ): void {
    const message = lastRequest(input);
    const { to, exact } = message.target;
    const targets = findSessions(candidates, to, fromId, exact);
    const from = this.sessions.get(fromId);
    if (!reachable(from)) {
      return;
    }
    const [recipient] = targets;
    const via = targets.length === 1 && recipient ? reader(recipient.info.id) : undefined;
    const error =
      refuse?.(from.info, message.target, targets) ??
      unavailable(targets, to, this.pending.size, { query: message.query, via }) ??
      (recipient && this.forward(from.info, message, recipient, via));
    if (error !== undefined) {
      respondLast(from.socket, message.requestId, { error });
    }
  }

  /** Register the correlated wait, then forward the read to the reader or the recipient. */
  private forward(
    from: SessionInfo,
    { requestId, query }: ReturnType<typeof lastRequest>,
    recipient: LastPeer,
    via: LastPeer | undefined,
  ): string | undefined {
    const reader = via ?? recipient;
    if (!reachable(reader)) {
      return "Recipient disconnected before last-message read";
    }
    const token = randomUUID();
    const frame = serializeFrame({
      type: "last_request",
      requestId: token,
      from,
      query,
      parked: via && recipient.info,
    });
    const invalid = frameSizeError(frame.size);
    if (invalid) {
      return invalid.message;
    }
    const timer = setTimeout(
      () => this.finish(token, { error: LAST_MESSAGE_TIMEOUT_ERROR }),
      loadConfig().listTimeoutMs,
    );
    timer.unref();
    this.pending.set(token, {
      fromId: from.id,
      toId: recipient.info.id,
      via: via?.info.id,
      requestId,
      query,
      timer,
    });
    try {
      writeFrame(reader.socket, frame);
    } catch {
      clearTimeout(timer);
      this.pending.delete(token);
      return "Recipient disconnected before last-message read";
    }
    return undefined;
  }

  respond(fromId: string, message: UnknownRecord): void {
    if (typeof message["requestId"] !== "string") {
      throw new Error("Invalid last message response");
    }
    const pending = this.pending.get(message["requestId"]);
    if (!pending || (pending.via ?? pending.toId) !== fromId) {
      return;
    }
    const result = message["result"];
    this.finish(
      message["requestId"],
      isNativeReadResult(result) && matchesPage(result, pending, pending.toId)
        ? result
        : { error: "Recipient returned an invalid last-message page" },
    );
  }

  cancel(fromId: string, message: UnknownRecord): void {
    const { requestId } = message;
    if (!safeLabel(requestId) || requestId.length > 256) {
      throw new Error("Invalid last message cancellation");
    }
    for (const [token, pending] of this.pending) {
      if (pending.fromId === fromId && pending.requestId === requestId) {
        this.take(token);
      }
    }
  }

  disconnected(sessionId: string): void {
    for (const [token, pending] of this.pending) {
      if ([pending.fromId, pending.toId, pending.via].includes(sessionId)) {
        this.finish(token, { error: "Peer disconnected during last-message read" });
      }
    }
  }

  private take(token: string): PendingLast | undefined {
    const pending = this.pending.get(token);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(token);
    return pending;
  }

  private finish(token: string, result: NativeReadResult): void {
    const pending = this.take(token);
    if (!pending) {
      return;
    }
    const from = this.sessions.get(pending.fromId);
    if (!reachable(from)) {
      return;
    }
    respondLast(from.socket, pending.requestId, result);
  }
}
