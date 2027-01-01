import type net from "node:net";
import type { LeadSignals } from "../lead-signals.ts";
import { randomUUID } from "node:crypto";
import type { BrokerMessage, Message, SessionInfo } from "../types.ts";
import { nativePeerId } from "../session-targets.ts";
import { matchesParkedMain } from "./targets.ts";
import { isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import type { WakeResult } from "../../shared/parking.ts";
import {
  frameSizeError,
  reachable,
  serializeFrame,
  writableSocket,
  writeFrame,
  writeMessage,
} from "./framing.ts";
export { reachable, writableSocket };

type Retained = Array<{
  readonly from: SessionInfo;
  readonly sender: net.Socket | undefined;
  readonly message: Message;
  readonly size: number;
}>;
interface WakeAttempt {
  readonly id: string;
  readonly owner: net.Socket;
  readonly count: number;
  retry: boolean;
}
type WakeState =
  | { readonly kind: "idle" }
  | { readonly kind: "waking"; readonly attempt: WakeAttempt };
const ORPHAN_PARKED_TTL_MS = 10 * 60_000;
const MAX_RETAINED_MESSAGES = 64;
const MAX_RETAINED_BYTES = 8 * 1024 * 1024;

type Parked = {
  readonly retained: Retained;
  lastFailure?: string | undefined;
} & (
  | { readonly kind: "fenced" }
  | { readonly kind: "parked"; wake: WakeState; orphanedAt?: number | undefined }
);

function wakeAttempt(parked: Parked | undefined): WakeAttempt | undefined {
  return parked?.kind === "parked" && parked.wake.kind === "waking"
    ? parked.wake.attempt
    : undefined;
}
export interface ActiveLead {
  readonly paths: readonly string[] | "pending";
  readonly request?: LeadSignals | undefined;
  readonly signals?: LeadSignals | undefined;
  readonly devices: readonly string[];
}

export interface ParkablePeer {
  /** Only bounded hook consumers opt in. Private to the current connection. */
  messageSlots?: number;
  /** Private to active lead queries, never ordinary presence or mail. */
  lead?: ActiveLead | undefined;
  readonly lastMessages: boolean;
  readonly receiptReads: boolean;
  socket: net.Socket | undefined;
  info: SessionInfo;
  /** This client can park itself, or wake and answer for its parked children. */
  readonly parking: boolean;
  readonly wakeResults: boolean;
  readonly wakeNotices: boolean;
  parked?: Parked | undefined;
}
type Deliver = (id: string, from: SessionInfo, message: Message) => string | null;
function requested(id: unknown): string | undefined {
  return typeof id === "string" && /^[a-zA-Z0-9_-]{8,80}$/.test(id) ? id : undefined;
}
function wakeResponse(msg: UnknownRecord): { id: string; result: WakeResult } {
  if (typeof msg["requestId"] === "string" && isRecord(msg["result"])) {
    if (msg["result"]["status"] === "requested") {
      return { id: msg["requestId"], result: { status: "requested" } };
    }
    if (msg["result"]["status"] === "failed" && typeof msg["result"]["reason"] === "string") {
      return {
        id: msg["requestId"],
        result: { status: "failed", reason: msg["result"]["reason"] },
      };
    }
  }
  throw new Error("Invalid wake response");
}

/** A fenced child keeps its identity and queued input; it never departs while parked. */
export class ParkedSessions<T extends ParkablePeer> {
  private readonly sessions: ReadonlyMap<string, T>;
  private readonly parked = new Map<string, T>();
  private readonly mains = new Map<string, Set<string>>();
  private readonly sequence = new Map<string, number>();
  private nextSequence = 0;
  private readonly deliver: Deliver;
  constructor(sessions: ReadonlyMap<string, T>, deliver: Deliver) {
    this.sessions = sessions;
    this.deliver = deliver;
  }

  index(peer: T): void {
    const { id, parentSessionId, rootSessionId } = peer.info;
    if (!this.sequence.has(id)) {
      this.sequence.set(id, this.nextSequence++);
      if (parentSessionId === undefined) {
        for (const key of [id, rootSessionId ?? id]) {
          let mains = this.mains.get(key);
          if (mains === undefined) {
            mains = new Set();
            this.mains.set(key, mains);
          }
          mains.add(id);
        }
      }
    }
    if (peer.parked?.kind === "parked") {
      this.parked.set(id, peer);
    } else {
      this.parked.delete(id);
    }
  }

  delete({ info: { id, parentSessionId, rootSessionId } }: T): void {
    this.sequence.delete(id);
    this.parked.delete(id);
    if (parentSessionId === undefined) {
      for (const key of [id, rootSessionId ?? id]) {
        const mains = this.mains.get(key);
        if (mains?.delete(id) === true && mains.size === 0) {
          this.mains.delete(key);
        }
      }
    }
  }

  clear(): void {
    this.sequence.clear();
    this.parked.clear();
    this.mains.clear();
  }

  /** Wakes and expiry notices keep registration order even when children park out of order. */
  private inRegistrationOrder(peers: T[]): T[] {
    return peers.sort(
      (a, b) => (this.sequence.get(a.info.id) ?? 0) - (this.sequence.get(b.info.id) ?? 0),
    );
  }

  handle(socket: net.Socket, id: string, msg: UnknownRecord): boolean {
    if (msg["type"] === "park" || msg["type"] === "unpark") {
      this.park(socket, id, msg["type"] === "park");
      return true;
    }
    if (msg["type"] === "wake_result") {
      const owner = this.sessions.get(id);
      if (owner) {
        this.respond(owner, msg);
      }
      return true;
    }
    return false;
  }
  private park(socket: net.Socket, id: string, on: boolean): void {
    const session = this.sessions.get(id);
    if (on && session?.parking === true) {
      session.parked ??= { kind: "fenced", retained: [] };
      // Frames already written to this socket precede the acknowledgement.
      writeMessage(socket, { type: "parked" });
    } else if (!on && session?.parked?.kind === "fenced") {
      const { retained } = session.parked;
      session.parked = undefined;
      this.flush(id, retained);
    }
  }
  /**
   * Delivers retained input in order. A transport that fails mid-flush keeps the rest for its
   * next generation; delivery refusals on a live transport follow resident delivery.
   */
  private flush(id: string, retained: Retained): void {
    for (const [index, { from, message }] of retained.entries()) {
      const session = this.sessions.get(id);
      if (
        this.deliver(id, from, message) !== null &&
        session !== undefined &&
        !reachable(session)
      ) {
        session.parked = { kind: "fenced", retained: retained.slice(index) };
        return;
      }
    }
  }
  /** A free requested identity, or a parked one resumed by the same child lineage. */
  claim(
    requestedId: unknown,
    next: Omit<SessionInfo, "id">,
  ): { id: string; resumed?: T | undefined } {
    const id = requested(requestedId);
    const previous = id === undefined ? undefined : this.sessions.get(id);
    const resumes =
      previous?.parked !== undefined &&
      previous.info.rootSessionId === next.rootSessionId &&
      previous.info.parentSessionId === next.parentSessionId;
    if (id === undefined || (previous && !resumes)) {
      return { id: randomUUID() };
    }
    return { id, resumed: previous };
  }
  /** Flushes a restored child's input and re-sends wakes owed to a (re)registered main. */
  registered(id: string, previous?: T): void {
    this.registeredWake(previous);
    this.flush(id, previous?.parked?.retained ?? []);
    const current = this.sessions.get(id);
    if (!current || current.info.parentSessionId !== undefined) {
      return;
    }
    const children = [...this.parked.values()].filter((child) => this.main(child) === current);
    for (const child of this.inRegistrationOrder(children)) {
      if (child.parked?.kind === "parked") {
        child.parked.orphanedAt = undefined;
      }
      this.wake(child);
    }
  }
  private registeredWake(previous?: T): void {
    const main = previous && this.main(previous);
    const attempt = wakeAttempt(previous?.parked);
    if (reachable(main) && attempt?.owner === main.socket) {
      writeMessage(main.socket, { type: "wake_registered", requestId: attempt.id });
    }
  }
  capabilities(msg: UnknownRecord): { wakeResults?: 1; wakeNotices?: 1 } {
    return {
      ...(msg["wakeResults"] === 1 ? { wakeResults: 1 } : {}),
      ...(msg["wakeNotices"] === 1 ? { wakeNotices: 1 } : {}),
    };
  }
  features(msg: UnknownRecord): Pick<ParkablePeer, "parking" | "wakeResults" | "wakeNotices"> {
    return {
      parking: msg["parking"] === true,
      wakeResults: msg["wakeResults"] === 1,
      wakeNotices: msg["wakeNotices"] === 1,
    };
  }
  /** A transport handoff, not a departure: no session_left and queued input stays. */
  closed(id: string): boolean {
    const session = this.sessions.get(id);
    const parked = session?.parked;
    if (session && parked) {
      if (parked.kind === "fenced") {
        const orphanedAt =
          session.info.parentSessionId !== undefined &&
          parked.retained.length === 0 &&
          !this.hasLiveMain(session)
            ? Date.now()
            : undefined;
        session.parked = { ...parked, kind: "parked", wake: { kind: "idle" }, orphanedAt };
        session.socket = undefined;
        this.parked.set(id, session);
      }
      this.wake(session);
    }
    return parked !== undefined;
  }
  private belongsToMain(entry: T, departedMain: SessionInfo, rootId: string): boolean {
    if (entry.info.parentSessionId === undefined) {
      return false;
    }
    return (
      entry.info.rootSessionId === rootId ||
      entry.info.parentSessionId === departedMain.id ||
      entry.info.parentSessionId === rootId
    );
  }
  private shouldReassignWake(
    entry: T,
    departedMain: SessionInfo,
    departedSocket: net.Socket,
    rootId: string,
  ): boolean {
    if (entry.parked?.kind !== "parked" || entry.parked.retained.length === 0) {
      return false;
    }
    const attempt = wakeAttempt(entry.parked);
    return attempt
      ? attempt.owner === departedSocket
      : this.belongsToMain(entry, departedMain, rootId);
  }
  private isEmptyOrphan(entry: T, departedMain: SessionInfo, rootId: string): boolean {
    return (
      entry.parked?.kind === "parked" &&
      entry.parked.retained.length === 0 &&
      this.belongsToMain(entry, departedMain, rootId) &&
      !this.hasLiveMain(entry)
    );
  }
  /** Mark empty orphaned parked children for TTL expiry and reassign pending wakes. */
  mainDisconnected(departedMain: SessionInfo, departedSocket: net.Socket): void {
    if (departedMain.parentSessionId !== undefined) {
      return;
    }
    const rootId = departedMain.rootSessionId ?? departedMain.id;
    const now = Date.now();
    const waking: T[] = [];
    for (const entry of this.parked.values()) {
      if (this.isEmptyOrphan(entry, departedMain, rootId) && entry.parked?.kind === "parked") {
        entry.parked.orphanedAt ??= now;
      } else if (this.shouldReassignWake(entry, departedMain, departedSocket, rootId)) {
        waking.push(entry);
      }
    }
    for (const entry of this.inRegistrationOrder(waking)) {
      this.wake(entry);
    }
  }
  /** Backfill missing orphan deadlines when taking over from an older incumbent. */
  backfillOrphans(now = Date.now()): void {
    for (const entry of this.parked.values()) {
      const parked = entry.parked;
      if (
        parked?.kind === "parked" &&
        entry.info.parentSessionId !== undefined &&
        parked.retained.length === 0 &&
        parked.orphanedAt === undefined &&
        !this.hasLiveMain(entry)
      ) {
        parked.orphanedAt = now;
      }
    }
  }
  /** Earliest orphan expiry timestamp (ms), or undefined when no empty parked child is orphaned. */
  nextOrphanExpiryAt(): number | undefined {
    let earliest: number | undefined;
    for (const entry of this.parked.values()) {
      const parked = entry.parked;
      if (
        parked?.kind === "parked" &&
        parked.retained.length === 0 &&
        parked.orphanedAt !== undefined &&
        !this.hasLiveMain(entry)
      ) {
        const deadline = parked.orphanedAt + ORPHAN_PARKED_TTL_MS;
        if (earliest === undefined || deadline < earliest) {
          earliest = deadline;
        }
      }
    }
    return earliest;
  }
  /** Return empty orphaned parked children whose grace period has expired. */
  evictExpiredOrphans(now = Date.now()): readonly T[] {
    const expired: T[] = [];
    for (const entry of this.parked.values()) {
      const parked = entry.parked;
      if (
        parked?.kind === "parked" &&
        parked.retained.length === 0 &&
        parked.orphanedAt !== undefined &&
        now - parked.orphanedAt >= ORPHAN_PARKED_TTL_MS &&
        !this.hasLiveMain(entry)
      ) {
        expired.push(entry);
      }
    }
    return this.inRegistrationOrder(expired);
  }
  /**
   * Exited parked children keep identities while some live session remains. Input already
   * admitted for one keeps the broker until a returning main wakes it.
   */
  get exited(): boolean {
    return (
      this.sessions.size === this.parked.size &&
      this.parked
        .values()
        .every(({ parked }) => parked?.kind === "parked" && parked.retained.length === 0)
    );
  }
  retain(target: T, from: SessionInfo, message: Message, size: number): string | null {
    const parked = target.parked;
    if (parked === undefined) {
      return "Recipient is no longer parked";
    }
    if (
      parked.retained.length >= MAX_RETAINED_MESSAGES ||
      parked.retained.reduce((bytes, delivery) => bytes + delivery.size, size) > MAX_RETAINED_BYTES
    ) {
      // Refusing new input must not strand the mail already admitted.
      if (parked.kind === "parked" && parked.wake.kind === "idle") {
        this.wake(target);
      }
      return "Parked recipient's message queue is full; retry after it returns.";
    }
    if (parked.kind === "parked") {
      parked.orphanedAt = undefined;
    }
    parked.retained.push({ from, message, sender: this.sessions.get(from.id)?.socket, size });
    this.wake(target);
    return null;
  }
  queueAcknowledgement(target: T, messageId: string): ReturnType<typeof serializeFrame> {
    const last = target.parked?.lastFailure;
    const reason =
      last === undefined
        ? "Queued for a parked child; delivery awaits its return."
        : `Queued for a parked child; the last wake failed: ${last} The message may still arrive after a later wake.`;
    const receipt = { type: "delivery_queued", messageId, reason } satisfies BrokerMessage;
    const resolved = { ...receipt, recipient: target.info.id } satisfies BrokerMessage;
    const frame = serializeFrame(resolved);
    if (frameSizeError(frame.size) === null) {
      return frame;
    }
    // The mail is already retained. Keep the positive receipt even if the recipient will not fit.
    if (last === undefined) {
      return serializeFrame(receipt);
    }
    const fallback =
      "Queued for a parked child; its last wake failed. Inspect the agent run for details.";
    const compact = serializeFrame({ ...resolved, reason: fallback });
    if (frameSizeError(compact.size) === null) {
      return compact;
    }
    const legacy = serializeFrame(receipt);
    return frameSizeError(legacy.size) === null
      ? legacy
      : serializeFrame({ ...receipt, reason: fallback });
  }
  /** Reads of an exited parked child go to its main, which answers from captured history. */
  reader(id: string, owner?: string): T | undefined {
    const child = this.sessions.get(id);
    if (child?.parked?.kind !== "parked") {
      return undefined;
    }
    return owner === undefined
      ? this.main(child)
      : this.historyMain(this.sessions.get(owner), child);
  }
  private wake(child: T): void {
    const main = this.main(child);
    const parked = child.parked;
    if (!reachable(main) || parked?.kind !== "parked" || parked.retained.length === 0) {
      return;
    }
    if (!main.wakeResults) {
      writeMessage(main.socket, { type: "wake", sessionId: child.info.id });
      return;
    }
    const current = wakeAttempt(parked);
    if (current?.owner === main.socket) {
      current.retry = true;
      return;
    }
    const attempt = {
      id: randomUUID(),
      owner: main.socket,
      count: parked.retained.length,
      retry: false,
    };
    parked.wake = { kind: "waking", attempt };
    writeMessage(main.socket, { type: "wake", sessionId: child.info.id, requestId: attempt.id });
  }
  /** Only the main sent this request can report it, and only while that child stays parked. */
  private respond(owner: T, msg: UnknownRecord): void {
    const { id, result } = wakeResponse(msg);
    const child = this.parked.values().find((peer) => {
      const attempt = wakeAttempt(peer.parked);
      return attempt?.id === id && attempt.owner === owner.socket && this.main(peer) === owner;
    });
    const parked = child?.parked;
    const attempt = wakeAttempt(parked);
    if (!child || parked?.kind !== "parked" || !attempt) {
      return;
    }
    parked.wake = { kind: "idle" };
    if (result.status === "failed") {
      parked.lastFailure = result.reason;
      for (const retained of parked.retained.slice(0, attempt.count)) {
        this.notify(child, retained, result.reason);
      }
    } else {
      parked.lastFailure = undefined;
    }
    if (attempt.retry) {
      this.wake(child);
    }
  }
  private notify(child: T, { from, sender, message }: Retained[number], reason: string): void {
    const origin = this.sessions.get(from.id);
    if (origin?.wakeNotices !== true || origin.socket !== sender || !reachable(origin)) {
      return;
    }
    const frame = {
      type: "wake_failed",
      sessionId: child.info.id,
      messageId: message.id,
      reason,
    };
    const serialized = serializeFrame(frame);
    if (frameSizeError(serialized.size)) {
      writeMessage(origin.socket, {
        ...frame,
        reason: "Wake failed; inspect the agent run for details.",
      });
    } else {
      writeFrame(origin.socket, serialized);
    }
  }
  private *matchingMains(child: T): IterableIterator<T> {
    // Registration and handoff both validate that a child's root equals its parent.
    const key = child.info.rootSessionId ?? child.info.parentSessionId;
    for (const id of (key === undefined ? undefined : this.mains.get(key)) ?? []) {
      const candidate = this.sessions.get(id);
      if (
        candidate &&
        candidate.parked === undefined &&
        matchesParkedMain(candidate.info, child.info)
      ) {
        yield candidate;
      }
    }
  }
  private hasLiveMain(child: T): boolean {
    return this.matchingMains(child).next().done === false;
  }
  private directMain(key: string | undefined, child: T): T | undefined {
    if (key === undefined || key === "") {
      return undefined;
    }
    const direct = this.sessions.get(nativePeerId(key)) ?? this.sessions.get(key);
    return this.historyMain(direct, child);
  }
  private historyMain(candidate: T | undefined, child: T): T | undefined {
    return candidate?.parking === true &&
      candidate.parked === undefined &&
      matchesParkedMain(candidate.info, child.info)
      ? candidate
      : undefined;
  }
  private main(child: T): T | undefined {
    const direct = this.directMain(child.info.rootSessionId ?? child.info.parentSessionId, child);
    if (direct !== undefined) {
      return direct;
    }
    for (const candidate of this.matchingMains(child)) {
      if (candidate.parking) {
        return candidate;
      }
    }
    return undefined;
  }
}
