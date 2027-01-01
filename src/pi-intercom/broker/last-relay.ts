import type net from "node:net";
import { randomUUID } from "node:crypto";
import type { UnknownRecord } from "../../shared/unknown.ts";
import { loadConfig } from "../config.ts";
import { BROKER_RECOVERING } from "../roster.ts";
import { isReceiptQuery, type SessionInfo } from "../types.ts";
import { safeLabel } from "../validation.ts";
import { frameSizeError, reachable, serializeFrame, writeFrame } from "./framing.ts";
import {
  isNativeReadQuery,
  isNativeReadResult,
  LAST_MESSAGE_TIMEOUT_ERROR,
  matchesLastPage,
  MAX_PENDING_LAST_READS,
  type NativeReadQuery,
  type NativeReadResult,
} from "./last.ts";
import type { RecoveryRoster } from "./recovery.ts";
import { findSessions, parseBrokerTarget, type BrokerTarget } from "./targets.ts";

const PARKED_HISTORY_UNAVAILABLE = "Parked session history is unavailable.";
const TOO_MANY_LAST_READS = "Too many pending last-message reads; retry after they settle.";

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
  return via === undefined ? PARKED_HISTORY_UNAVAILABLE : undefined;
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
    return TOO_MANY_LAST_READS;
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
type ReadRequest = ReturnType<typeof lastRequest>;
interface WaitingLast {
  readonly fromId: string;
  readonly message: ReadRequest;
  readonly deadline: number;
  readonly owner: string | undefined;
  readonly timer: NodeJS.Timeout;
}
interface LastRoutes {
  readonly recovery: RecoveryRoster;
  readonly reader: (id: string, owner?: string) => LastPeer | undefined;
  readonly visible: (id: string) => ReadonlyMap<string, LastPeer>;
}

/** Correlation belongs to the broker, not the requester or the recipient's model queue. */
export class LastMessageRelay {
  private readonly pending = new Map<string, PendingLast>();
  private readonly waiting = new Map<string, Set<WaitingLast>>();
  private waitingCount = 0;
  private readonly sessions: ReadonlyMap<string, LastPeer>;
  private readonly routes: LastRoutes;
  constructor(sessions: ReadonlyMap<string, LastPeer>, routes: LastRoutes) {
    this.sessions = sessions;
    this.routes = routes;
  }

  request(fromId: string, input: UnknownRecord): void {
    this.route(fromId, lastRequest(input));
  }

  private route(
    fromId: string,
    message: ReadRequest,
    deadline?: number,
    parkedOwner?: string,
  ): void {
    const { to, exact } = message.target;
    const from = this.sessions.get(fromId);
    if (!reachable(from)) {
      return;
    }
    const { recovery, reader, visible } = this.routes;
    recovery.expire();
    const targets = findSessions(visible(fromId), to, fromId, exact);
    const [recipient] = targets;
    const via =
      targets.length === 1 && recipient ? reader(recipient.info.id, parkedOwner) : undefined;
    const hold = this.recoveringTarget(from.info, message, recipient, via, parkedOwner);
    const remaining = deadline === undefined ? undefined : Math.ceil(deadline - performance.now());
    let error: string | undefined;
    if (remaining !== undefined && remaining <= 0) {
      error = LAST_MESSAGE_TIMEOUT_ERROR;
    } else if (hold !== undefined) {
      error = this.defer(
        hold.id,
        fromId,
        message,
        deadline ?? performance.now() + loadConfig().listTimeoutMs,
        hold.owner,
      );
    } else {
      error = this.dispatch(from.info, message, targets, via, remaining);
    }
    if (error !== undefined) {
      respondLast(from.socket, message.requestId, { error });
    }
  }

  private recoveringTarget(
    from: SessionInfo,
    { target, query }: ReadRequest,
    recipient: LastPeer | undefined,
    via: LastPeer | undefined,
    parkedOwner: string | undefined,
  ): { readonly id: string; readonly owner?: string } | undefined {
    if (target.exact !== true || isReceiptQuery(query)) {
      return;
    }
    const { recovery } = this.routes;
    if (recipient === undefined) {
      return recovery.hasExact(from, target.to) ? { id: target.to } : undefined;
    }
    if (recipient.parked?.kind === "parked" && !reachable(via)) {
      const owner = parkedOwner ?? recovery.expectedParkedMain(from, recipient.info);
      if (owner !== undefined && recovery.hasExact(from, owner)) {
        return { id: owner, owner };
      }
    }
    return;
  }

  private defer(
    key: string,
    fromId: string,
    message: ReadRequest,
    deadline: number,
    owner: string | undefined,
  ): string | undefined {
    // Recovery waits must not consume the existing capacity for reachable readers.
    if (this.waitingCount >= MAX_PENDING_LAST_READS) {
      return TOO_MANY_LAST_READS;
    }
    const group = this.waiting.get(key) ?? new Set<WaitingLast>();
    const timer = setTimeout(
      () => {
        this.removeWaiting(key, group, read);
        const from = this.sessions.get(fromId);
        if (reachable(from)) {
          respondLast(from.socket, message.requestId, { error: LAST_MESSAGE_TIMEOUT_ERROR });
        }
      },
      Math.max(0, Math.ceil(deadline - performance.now())),
    ).unref();
    const read = { fromId, message, deadline, owner, timer };
    group.add(read);
    this.waiting.set(key, group);
    this.waitingCount++;
    return undefined;
  }

  private removeWaiting(key: string, group: Set<WaitingLast>, read: WaitingLast): void {
    clearTimeout(read.timer);
    group.delete(read);
    this.waitingCount--;
    if (group.size === 0) {
      this.waiting.delete(key);
    }
  }

  registered(id: string, recovered: boolean, resumed: boolean): void {
    this.resume(id, recovered);
    if (resumed) {
      // The child itself can return while a read is waiting on its captured history.
      for (const [key, group] of this.waiting) {
        for (const read of group) {
          if (read.message.target.to === id) {
            this.removeWaiting(key, group, read);
            this.route(read.fromId, read.message, read.deadline, read.owner);
          }
        }
      }
    }
  }

  recoveryExpired(): void {
    const affected = [...this.waiting.keys()];
    for (const key of affected) {
      this.resume(key);
    }
  }

  private resume(key: string, recovered = true): void {
    const group = this.waiting.get(key);
    if (group === undefined) {
      return;
    }
    const released = [...group];
    for (const read of released) {
      this.removeWaiting(key, group, read);
      if (recovered) {
        this.route(read.fromId, read.message, read.deadline, read.owner);
      } else {
        // A late claimant no longer protected by the expected identity cannot answer this read.
        const from = this.sessions.get(read.fromId);
        if (reachable(from)) {
          const error = read.owner === undefined ? "Session not found" : PARKED_HISTORY_UNAVAILABLE;
          respondLast(from.socket, read.message.requestId, { error });
        }
      }
    }
  }

  private dispatch(
    from: SessionInfo,
    message: ReadRequest,
    targets: readonly LastPeer[],
    via: LastPeer | undefined,
    remaining: number | undefined,
  ): string | undefined {
    if (this.routes.recovery.refuses(from, message.target, targets)) {
      return BROKER_RECOVERING;
    }
    const [recipient] = targets;
    return (
      unavailable(targets, message.target.to, this.pending.size, { query: message.query, via }) ??
      (recipient &&
        this.forward(from, message, recipient, via, remaining ?? loadConfig().listTimeoutMs))
    );
  }

  /** Register the correlated wait, then forward the read to the reader or the recipient. */
  private forward(
    from: SessionInfo,
    { requestId, query }: ReadRequest,
    recipient: LastPeer,
    via: LastPeer | undefined,
    remaining: number,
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
      remaining,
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
    this.cancelWaiting((read) => read.fromId === fromId && read.message.requestId === requestId);
    for (const [token, pending] of this.pending) {
      if (pending.fromId === fromId && pending.requestId === requestId) {
        this.take(token);
      }
    }
  }

  disconnected(sessionId: string): void {
    this.cancelWaiting((read) => {
      if (read.fromId === sessionId) {
        return true;
      }
      if (read.message.target.to === sessionId) {
        const from = this.sessions.get(read.fromId);
        if (reachable(from)) {
          respondLast(from.socket, read.message.requestId, {
            error: "Peer disconnected during last-message read",
          });
        }
        return true;
      }
      return false;
    });
    for (const [token, pending] of this.pending) {
      if ([pending.fromId, pending.toId, pending.via].includes(sessionId)) {
        this.finish(token, { error: "Peer disconnected during last-message read" });
      }
    }
  }

  private cancelWaiting(matches: (read: WaitingLast) => boolean): void {
    for (const [key, group] of this.waiting) {
      for (const read of group) {
        if (matches(read)) {
          this.removeWaiting(key, group, read);
        }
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
