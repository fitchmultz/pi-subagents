import type net from "node:net";
import { addAbortListener } from "node:events";
import { randomUUID } from "node:crypto";
import { errorMessage, type UnknownRecord } from "../../shared/unknown.ts";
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
        return new Error(LAST_MESSAGE_TIMEOUT_ERROR);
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
