import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { UnknownRecord } from "../../shared/unknown.ts";
import { loadConfig } from "../config.ts";
import type { BrokerMessage } from "../types.ts";
import { writableSocket, writeMessage } from "./framing.ts";

interface PendingPlacement {
  readonly sender: Socket;
  readonly receiver: Socket;
  readonly messageId: string;
  readonly deliver: () => void;
  readonly timer: NodeJS.Timeout;
}

/** Await a receiver's commit without changing delivery for peers that have no staging protocol. */
export class PlacementReceipts {
  private readonly enabled = new WeakMap<Socket, number>();
  private readonly placements = new Map<string, PendingPlacement>();
  private readonly sends = new WeakMap<Socket, Map<string, string>>();

  register(socket: Socket, capability: unknown): void {
    if (capability === 1) {
      this.enabled.set(socket, loadConfig().sendTimeoutMs);
    }
  }

  supersede(sender: Socket, messageId: string): void {
    const token = this.sends.get(sender)?.get(messageId);
    if (token !== undefined) {
      // Existing senders match receipts by message ID and discard abandoned receipts in order.
      this.finish(token, false);
    }
  }

  begin(
    sender: Socket,
    receiver: Socket,
    messageId: string,
    deliver: () => void,
  ): string | undefined {
    const timeout = this.enabled.get(receiver);
    if (timeout === undefined) {
      return;
    }
    const token = randomUUID();
    const timer = setTimeout(() => this.finish(token, false), timeout);
    timer.unref();
    this.placements.set(token, { sender, receiver, messageId, deliver, timer });
    const sends = this.sends.get(sender) ?? new Map<string, string>();
    sends.set(messageId, token);
    this.sends.set(sender, sends);
    return token;
  }

  respond(socket: Socket, msg: UnknownRecord): void {
    const token = msg["placementToken"];
    const staged = msg["staged"];
    if (
      typeof token === "string" &&
      typeof staged === "boolean" &&
      this.placements.get(token)?.receiver === socket
    ) {
      this.finish(token, staged);
    }
  }

  disconnected(socket: Socket): void {
    this.enabled.delete(socket);
    for (const [token, pending] of this.placements) {
      if (pending.sender === socket) {
        this.cancel(token);
      } else if (pending.receiver === socket) {
        this.finish(token, false);
      }
    }
  }

  cancel(token: string): PendingPlacement | undefined {
    const pending = this.placements.get(token);
    if (pending !== undefined) {
      clearTimeout(pending.timer);
      this.placements.delete(token);
      this.sends.get(pending.sender)?.delete(pending.messageId);
    }
    return pending;
  }

  private finish(token: string, staged: boolean): void {
    const pending = this.cancel(token);
    if (pending === undefined || !writableSocket(pending.sender)) {
      return;
    }
    if (staged) {
      pending.deliver();
    } else {
      writeMessage(pending.sender, {
        type: "delivery_failed",
        messageId: pending.messageId,
        deliveryUnknown: true,
        reason: "Recipient did not confirm durable delivery. The message may still arrive.",
      } satisfies BrokerMessage);
    }
  }
}
