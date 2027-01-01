import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import type { UnknownRecord } from "../../shared/unknown.ts";
import { BROKER_CONNECT_TIMEOUT_MS, BROKER_REGISTRATION_TIMEOUT_MS } from "./connection.ts";
import {
  frameSizeError,
  reachable,
  serializeFrame,
  writableSocket,
  writeFrame,
  writeMessage,
} from "./framing.ts";
import type { ParkablePeer } from "./parked.ts";

interface Offer {
  readonly ticket: string;
  readonly peer: ParkablePeer;
  readonly socket: Socket;
  phase: "ticketed" | "offered" | "ready" | "fence" | "fenced" | "selected";
}

interface StandbyOptions {
  readonly socket: Socket;
  readonly socketPath: string;
  readonly generation: string;
  readonly leads: boolean;
  readonly peers: Iterable<ParkablePeer>;
  readonly capable: (peer: ParkablePeer) => boolean;
  readonly prepare: () => void;
}

/** No peer is fenced until the candidate has independently acknowledged its standby. */
export class StandbyIncumbent {
  private readonly options: StandbyOptions;
  private readonly offers = new Map<string, Offer>();
  private readonly sockets = new Map<Socket, Offer>();
  private timer: NodeJS.Timeout | undefined;
  private phase: "opening" | "offering" | "fencing" | "prepared" = "opening";

  constructor(options: StandbyOptions) {
    this.options = options;
  }

  open(): boolean {
    for (const peer of this.options.peers) {
      if (!this.eligible(peer)) {
        continue;
      }
      const ticket = randomUUID();
      const offer: Offer = { ticket, peer, socket: peer.socket, phase: "ticketed" };
      this.offers.set(ticket, offer);
      this.sockets.set(peer.socket, offer);
      const { id, rootSessionId, parentSessionId, incarnation } = peer.info;
      writeMessage(this.options.socket, {
        type: "upgrade_standby_ticket",
        ticket,
        identity: { id, rootSessionId, parentSessionId, incarnation },
      });
    }
    if (this.offers.size === 0) {
      return false;
    }
    writeMessage(this.options.socket, { type: "upgrade_standby_open" });
    return true;
  }

  private eligible(peer: ParkablePeer): peer is ParkablePeer & { readonly socket: Socket } {
    return peer.parked === undefined && reachable(peer) && this.options.capable(peer);
  }

  control(frame: UnknownRecord): boolean {
    const { type, ticket } = frame;
    if (type === "upgrade_standby_opened" && this.phase === "opening") {
      this.offer();
      return true;
    }
    if (type !== "upgrade_standby_ready" && type !== "upgrade_standby_lost") {
      return false;
    }
    const offer = typeof ticket === "string" ? this.offers.get(ticket) : undefined;
    if (offer) {
      if (type === "upgrade_standby_lost" && this.phase !== "prepared") {
        this.release(offer);
      } else if (
        type === "upgrade_standby_ready" &&
        this.phase === "offering" &&
        offer.phase === "offered"
      ) {
        offer.phase = "ready";
      }
      this.advanceIfReady();
    }
    return true;
  }

  private offer(): void {
    this.phase = "offering";
    const { socketPath, generation } = this.options;
    for (const offer of this.offers.values()) {
      if (offer.peer.socket !== offer.socket || !this.eligible(offer.peer)) {
        this.release(offer);
        continue;
      }
      offer.phase = "offered";
      writeMessage(offer.socket, {
        type: "standby_offer",
        socketPath,
        generation,
        ticket: offer.ticket,
        sessionId: offer.peer.info.id,
        timeoutMs: BROKER_REGISTRATION_TIMEOUT_MS,
      });
    }
    this.timer = setTimeout(() => this.fence(), 2 * BROKER_CONNECT_TIMEOUT_MS).unref();
    this.advanceIfReady();
  }

  private fence(): void {
    clearTimeout(this.timer);
    this.phase = "fencing";
    for (const offer of this.offers.values()) {
      if (
        offer.phase !== "ready" ||
        offer.peer.socket !== offer.socket ||
        !this.eligible(offer.peer)
      ) {
        this.release(offer);
        continue;
      }
      offer.phase = "fence";
      writeMessage(offer.socket, { type: "standby_fence", ticket: offer.ticket });
    }
    this.timer = setTimeout(() => this.prepare(), BROKER_CONNECT_TIMEOUT_MS).unref();
    this.advanceIfReady();
  }

  acknowledge(socket: Socket, ticket: unknown): void {
    const offer = this.sockets.get(socket);
    if (offer?.ticket !== ticket || offer?.phase !== "fence") {
      // A client may receive its fence before the candidate closes.
      return;
    }
    offer.phase = "fenced";
    this.advanceIfReady();
  }

  disconnected(socket: Socket): void {
    const offer = this.sockets.get(socket);
    if (offer && this.phase !== "prepared") {
      this.release(offer);
      this.advanceIfReady();
    }
  }

  private advanceIfReady(): void {
    if (
      this.phase === "offering" &&
      [...this.offers.values()].every((entry) => entry.phase === "ready")
    ) {
      this.fence();
    } else if (
      this.phase === "fencing" &&
      [...this.offers.values()].every((entry) => entry.phase === "fenced")
    ) {
      this.prepare();
    }
  }

  private prepare(): void {
    clearTimeout(this.timer);
    this.phase = "prepared";
    for (const offer of this.offers.values()) {
      if (
        offer.phase !== "fenced" ||
        offer.peer.socket !== offer.socket ||
        !this.eligible(offer.peer)
      ) {
        this.release(offer);
        continue;
      }
      const lead = this.options.leads ? offer.peer.lead : undefined;
      const frame = serializeFrame({
        type: "upgrade_standby_select",
        ticket: offer.ticket,
        info: offer.peer.info,
        hookWindow: offer.peer.messageSlots,
        ...(lead !== undefined && { lead: 1 }),
      });
      if (frameSizeError(frame.size) !== null) {
        this.release(offer);
        continue;
      }
      offer.phase = "selected";
      writeFrame(this.options.socket, frame);
      if (lead !== undefined) {
        // Send the admitted presence fields by themselves to retain their original frame bound.
        writeMessage(this.options.socket, {
          type: "presence",
          leadPaths: lead.paths,
          leadSignals: lead.request,
          ...(lead.devices.length > 0 && { leadDevices: lead.devices }),
        });
      }
    }
    if (this.offers.size === 0) {
      this.options.socket.destroy();
      return;
    }
    try {
      this.options.prepare();
    } catch (error) {
      this.options.socket.destroy(error instanceof Error ? error : undefined);
    }
  }

  /** Commit is the final old broker frame on this connection. */
  commit(socket: Socket): boolean {
    const offer = this.sockets.get(socket);
    if (offer?.phase !== "selected") {
      return false;
    }
    writeMessage(socket, { type: "standby_commit", ticket: offer.ticket });
    return true;
  }

  stop(): void {
    clearTimeout(this.timer);
    for (const offer of this.offers.values()) {
      this.release(offer);
    }
  }

  private release(offer: Offer): void {
    const { ticket, socket } = offer;
    this.offers.delete(ticket);
    this.sockets.delete(socket);
    if (offer.phase !== "ticketed" && writableSocket(socket)) {
      writeMessage(socket, { type: "standby_abort", ticket });
    }
  }
}
