import type { Socket } from "node:net";
import { isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import { normalizeSessionInfo, type SessionInfo } from "../types.ts";
import { nonNegativeInteger, optionalLabel, safeLabel } from "../validation.ts";
import { BROKER_DISCONNECT_TIMEOUT_MS } from "./connection.ts";
import { writableSocket, writeMessage } from "./framing.ts";
import type { ActiveLead } from "./parked.ts";
import { publishedProjectLead } from "./project-leads.ts";
import { registeredSessionInfo } from "./server-connection.ts";
import type { SessionScope } from "./targets.ts";

export type StandbyIdentity = SessionScope & Pick<SessionInfo, "incarnation">;
export type StandbyProof = { readonly ticket: string; readonly generation: string };
type Register = (
  socket: Socket,
  message: UnknownRecord,
  setId: (id: string) => void,
  proof: StandbyProof,
  lead: ActiveLead | undefined,
) => void;

interface Standby {
  readonly identity: StandbyIdentity;
  attached?: {
    readonly socket: Socket;
    readonly registration: UnknownRecord;
    readonly setId: (id: string) => void;
  };
  selected?: {
    readonly info: SessionInfo;
    readonly hookWindow: number | undefined;
    lead?: ActiveLead;
  };
  cutover?: true;
}

function identity(value: unknown): value is StandbyIdentity {
  return (
    isRecord(value) &&
    safeLabel(value["id"]) &&
    ["rootSessionId", "parentSessionId", "incarnation"].every((key) => optionalLabel(value[key]))
  );
}

function matches(expected: StandbyIdentity, registration: Omit<StandbyIdentity, "id">): boolean {
  return (
    expected.rootSessionId === registration.rootSessionId &&
    expected.parentSessionId === registration.parentSessionId &&
    expected.incarnation === registration.incarnation
  );
}

/** Standby sockets have no registered identity until publication and the old socket cutoff. */
export class StandbyCandidate {
  private readonly entries = new Map<string, Standby>();
  private readonly sockets = new WeakMap<Socket, string>();
  private readonly registrations = new Map<Socket, () => void>();
  private readonly promoted = Promise.withResolvers<undefined>();
  private readonly generation: string;
  private readonly register: Register;
  private owner: Socket | undefined;
  private leadTicket: string | undefined;
  private active = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(generation: string, register: Register) {
    this.generation = generation;
    this.register = register;
  }

  control(socket: Socket, frame: UnknownRecord): boolean {
    if (this.leadTicket !== undefined) {
      this.receiveLead(this.leadTicket, frame);
      this.leadTicket = undefined;
      return true;
    }
    const { type, ticket } = frame;
    if (type === "upgrade_standby_ticket") {
      const info = frame["identity"];
      if (!safeLabel(ticket) || !identity(info) || this.entries.has(ticket)) {
        throw new Error("Invalid broker standby ticket");
      }
      this.entries.set(ticket, { identity: info });
    } else if (type === "upgrade_standby_open") {
      this.owner = socket;
      writeMessage(socket, { type: "upgrade_standby_opened" });
    } else if (type === "upgrade_standby_select" && safeLabel(ticket)) {
      this.select(ticket, frame);
    } else {
      return false;
    }
    return true;
  }

  private select(ticket: string, frame: UnknownRecord): void {
    this.leadTicket = frame["lead"] === 1 ? ticket : undefined;
    const entry = this.entries.get(ticket);
    if (entry === undefined) {
      return; // Candidate socket already closed.
    }
    const { info, hookWindow } = frame;
    const peer = normalizeSessionInfo(info);
    if (
      !peer ||
      peer.id !== entry.identity.id ||
      !matches(entry.identity, peer) ||
      (hookWindow !== undefined && !nonNegativeInteger(hookWindow))
    ) {
      throw new Error("Invalid broker standby selection");
    }
    entry.selected = { info: peer, hookWindow };
  }

  private receiveLead(ticket: string, frame: UnknownRecord): void {
    if (frame["type"] !== "presence") {
      throw new Error("Expected broker standby lead presence");
    }
    const selection = this.entries.get(ticket)?.selected;
    if (selection !== undefined) {
      const lead = publishedProjectLead(selection.info, frame);
      if (lead === undefined) {
        throw new Error("Invalid broker standby lead presence");
      }
      selection.lead = lead;
    }
  }

  receive(socket: Socket, frame: UnknownRecord, setId: (id: string) => void): boolean {
    const { type, ticket } = frame;
    if (type === "standby_attach") {
      this.attach(socket, frame, setId);
    } else if (type === "standby_cutover" && typeof ticket === "string") {
      const standby = this.entries.get(ticket);
      if (
        standby?.selected === undefined ||
        standby.attached?.socket !== socket ||
        standby.cutover
      ) {
        throw new Error("Invalid broker standby cutover");
      }
      standby.cutover = true;
      this.settle();
    } else if (this.sockets.has(socket)) {
      throw new Error("Unexpected frame before broker standby promotion");
    } else {
      return false;
    }
    return true;
  }

  private attach(socket: Socket, frame: UnknownRecord, setId: (id: string) => void): void {
    const { ticket, generation, registration } = frame;
    const entry = typeof ticket === "string" ? this.entries.get(ticket) : undefined;
    if (
      typeof ticket !== "string" ||
      generation !== this.generation ||
      entry === undefined ||
      entry.attached !== undefined ||
      this.active ||
      this.sockets.has(socket) ||
      !isRecord(registration) ||
      registration["type"] !== "register" ||
      registration["requestedId"] !== entry.identity.id ||
      !matches(entry.identity, registeredSessionInfo(registration))
    ) {
      throw new Error("Invalid broker standby attach");
    }
    entry.attached = { socket, registration, setId };
    this.sockets.set(socket, ticket);
    socket.setTimeout(0);
    socket.once("close", () => {
      if (this.entries.delete(ticket) && this.owner && writableSocket(this.owner)) {
        writeMessage(this.owner, { type: "upgrade_standby_lost", ticket });
      }
      this.settle();
    });
    writeMessage(socket, { type: "standby_ready", ticket, generation });
    if (this.owner && writableSocket(this.owner)) {
      writeMessage(this.owner, { type: "upgrade_standby_ready", ticket });
    }
  }

  reserved(id: unknown): boolean {
    return (
      this.entries.size !== 0 &&
      typeof id === "string" &&
      [...this.entries.values()].some((entry) => entry.selected?.info.id === id)
    );
  }

  deferRegistration(socket: Socket, admit: () => void): boolean {
    if (!this.active || this.entries.size === 0) {
      return false;
    }
    socket.pause();
    this.registrations.set(socket, admit);
    return true;
  }

  discardRegistration(socket: Socket): void {
    this.registrations.delete(socket);
  }

  start(): Promise<void> {
    this.active = true;
    this.settle();
    if (this.entries.size > 0) {
      // A failed old cutoff must not retain other staged routes until registration expiry.
      this.timer = setTimeout(() => this.settle(true), BROKER_DISCONNECT_TIMEOUT_MS).unref();
    }
    return this.promoted.promise;
  }

  private settle(expired = false): void {
    if (
      !this.active ||
      (!expired &&
        [...this.entries.values()].some(
          (entry) => entry.selected !== undefined && entry.cutover !== true,
        ))
    ) {
      return;
    }
    const entries = [...this.entries];
    this.entries.clear();
    clearTimeout(this.timer);
    // Admissions run in one event-loop turn. Peer sockets cannot issue an
    // operation on `registered` until every surviving route is installed.
    for (const [ticket, { attached, selected, cutover }] of entries) {
      if (attached === undefined) {
        continue;
      }
      this.sockets.delete(attached.socket);
      if (!cutover || selected === undefined || !writableSocket(attached.socket)) {
        attached.socket.destroy();
        continue;
      }
      try {
        this.register(
          attached.socket,
          {
            ...attached.registration,
            session: selected.info,
            requestedId: selected.info.id,
            hookWindow: selected.hookWindow,
          },
          attached.setId,
          { ticket, generation: this.generation },
          selected.lead,
        );
      } catch (error) {
        attached.socket.destroy(error instanceof Error ? error : undefined);
      }
    }
    this.admitRegistrations();
    this.promoted.resolve(undefined);
  }

  private admitRegistrations(): void {
    for (const [socket, admit] of this.registrations) {
      if (!writableSocket(socket)) {
        continue;
      }
      try {
        admit();
        socket.resume();
      } catch (error) {
        socket.destroy(error instanceof Error ? error : undefined);
      }
    }
    this.registrations.clear();
  }
}
