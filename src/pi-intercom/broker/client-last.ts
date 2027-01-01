import type net from "node:net";
import { addAbortListener } from "node:events";
import { randomUUID } from "node:crypto";
import { errorMessage, hasErrorCode, type UnknownRecord } from "../../shared/unknown.ts";
import {
  LAST_MESSAGE_TIMEOUT_ERROR,
  isNativeReadQuery,
  isNativeReadResult,
  isLastMessageResult,
  isReceiptResult,
  type NativeReadQuery,
  type NativeReadResult,
} from "./last.ts";
import {
  isReceiptQuery,
  normalizeSessionInfo,
  type LastMessageQuery,
  type LastMessageResult,
  type ReceiptQuery,
  type ReceiptResult,
  type SessionInfo,
} from "../types.ts";
import { writableSocket, writeMessage } from "./framing.ts";
import { PendingRequests } from "./connection.ts";
import type { BrokerTarget } from "./targets.ts";

export const BROKER_RECONNECT_CODE = "broker_reconnect";
export function brokerUpgradeError(): Error {
  return Object.assign(new Error("Broker upgraded before the request was confirmed"), {
    code: BROKER_RECONNECT_CODE,
  });
}
export function lastTimeoutError(): Error {
  return new Error(LAST_MESSAGE_TIMEOUT_ERROR);
}
type LastRead = (signal?: AbortSignal) => Promise<LastMessageResult>;

/** Only a transport that confirmed a warm takeover can renew an exact read. */
export async function readThroughUpgrade(
  read: LastRead,
  rejoin: (signal: AbortSignal) => Promise<LastRead | undefined>,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<LastMessageResult> {
  const deadline = performance.now() + timeoutMs;
  try {
    return await read(signal);
  } catch (error) {
    if (!hasErrorCode(error, BROKER_RECONNECT_CODE)) {
      throw error;
    }
  }
  signal?.throwIfAborted();
  const remaining = Math.ceil(deadline - performance.now());
  if (remaining <= 0) {
    throw lastTimeoutError();
  }
  const budget = AbortSignal.timeout(remaining);
  const attempt = signal === undefined ? budget : AbortSignal.any([signal, budget]);
  try {
    const next = await rejoin(attempt);
    if (next === undefined) {
      throw brokerUpgradeError();
    }
    attempt.throwIfAborted();
    return await next(attempt);
  } catch (recoveryError) {
    if (attempt.aborted && attempt.reason === budget.reason) {
      throw lastTimeoutError();
    }
    throw recoveryError;
  }
}

/** A peer's read of this session or, for a main, of its exited `parked` child. */
export function lastRequest(msg: UnknownRecord): {
  readonly requestId: string;
  readonly from: SessionInfo;
  readonly query: NativeReadQuery;
  readonly parked?: SessionInfo | undefined;
} {
  const from = normalizeSessionInfo(msg["from"]);
  const parked = msg["parked"] === undefined ? undefined : normalizeSessionInfo(msg["parked"]);
  if (
    typeof msg["requestId"] !== "string" ||
    !from ||
    parked === null ||
    !isNativeReadQuery(msg["query"])
  ) {
    throw new Error("Invalid last-message request");
  }
  return {
    requestId: msg["requestId"],
    from,
    query: msg["query"],
    parked,
  };
}

export class LastMessageRequests {
  private readonly timeoutMs: number;
  constructor(timeoutMs: number) {
    this.timeoutMs = timeoutMs;
  }
  private readonly pending = new PendingRequests<{
    readonly resolve: (result: NativeReadResult) => void;
    readonly reject: (error: Readonly<Error>) => void;
  }>();

  fail(error: Readonly<Error>): void {
    this.pending.fail(error);
  }

  receive(message: UnknownRecord): void {
    if (typeof message["requestId"] !== "string" || !isNativeReadResult(message["result"])) {
      throw new Error("Invalid last-message response");
    }
    const pending = this.pending.take(message["requestId"]);
    if (!pending) {
      return;
    }
    pending.resolve(message["result"]);
  }

  async last(
    socket: net.Socket,
    target: string | BrokerTarget,
    query: LastMessageQuery,
    supported: ReadCapabilities,
    signal?: AbortSignal,
    timeoutMs = this.timeoutMs,
  ): Promise<LastMessageResult> {
    const result = await this.request(socket, target, query, supported, timeoutMs, signal);
    return isLastMessageResult(result) ? result : { error: "Invalid last-message response" };
  }
  async receipt(
    socket: net.Socket,
    to: string,
    query: ReceiptQuery,
    supported: ReadCapabilities,
    timeoutMs = this.timeoutMs,
  ): Promise<ReceiptResult> {
    const result = await this.request(socket, to, query, supported, timeoutMs);
    return isReceiptResult(result) ? result : { error: "Invalid receipt response" };
  }
  private async request(
    socket: net.Socket,
    target: string | BrokerTarget,
    query: unknown,
    supported: ReadCapabilities,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<NativeReadResult> {
    signal?.throwIfAborted();
    if (!supported.lastMessages) {
      return Promise.reject(
        new Error("This broker does not support last-message reads; reload after it exits."),
      );
    }
    if (!isNativeReadQuery(query)) {
      return Promise.reject(new Error("Invalid last-message query"));
    }
    if (isReceiptQuery(query) && !supported.receiptReads) {
      return Promise.reject(new Error("publication_unavailable"));
    }
    const { to, exact } = typeof target === "string" ? { to: target } : target;
    // The cancellation capability shipped with exact-ID read frames.
    if (exact === true && supported.lastCancel !== true) {
      throw new Error(
        "This broker does not support exact-ID last-message reads; reload after it exits.",
      );
    }
    let abort: Disposable | undefined;
    return await new Promise<NativeReadResult>((resolve, reject) => {
      const requestId = randomUUID();
      const cancel = () => {
        if (supported.lastCancel === true && writableSocket(socket)) {
          try {
            writeMessage(socket, { type: "last_cancel", requestId });
          } catch {
            // A closed socket releases this request at the broker.
          }
        }
      };
      this.pending.set(requestId, { resolve, reject }, timeoutMs, () => {
        cancel();
        return lastTimeoutError();
      });
      try {
        writeMessage(socket, {
          type: "last_request",
          requestId,
          ...(exact ? { toId: to } : { to }),
          query,
        });
        if (signal !== undefined) {
          abort = addAbortListener(signal, () => {
            const pending = this.pending.take(requestId);
            if (!pending) {
              return;
            }
            cancel();
            pending.reject(new Error("Last-message read cancelled"));
          });
        }
      } catch (error) {
        this.pending
          .take(requestId)
          ?.reject(error instanceof Error ? error : new Error(errorMessage(error)));
      }
    }).finally(() => abort?.[Symbol.dispose]());
  }
}
/** What a broker advertised in its registration for read-only history. */
export interface ReadCapabilities {
  readonly lastMessages: boolean;
  readonly lastCancel?: boolean;
  readonly receiptReads: boolean;
}
