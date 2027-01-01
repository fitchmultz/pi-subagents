import { addAbortListener, EventEmitter, once } from "node:events";
import type net from "node:net";
import { randomUUID } from "node:crypto";
import { parseRosterRecovery, type SessionRoster } from "../roster.ts";
import { writableSocket, writeFrame, writeMessage } from "./framing.ts";
import { ParkRequests } from "./client-parking.ts";
import {
  assertValidCount,
  DeferredPresence,
  presenceFrame,
  type PresencePatch,
} from "./client-presence.ts";
import { ClientStandby } from "./client-standby.ts";
import { SendError, prepareSend } from "./client-send.ts";
import type { BrokerTarget } from "./targets.ts";
import {
  BROKER_REGISTRATION_TIMEOUT_MS,
  BrokerConnection,
  connectOwnedBrokerSocket,
  PendingRequests,
} from "./connection.ts";
import {
  BROKER_RECONNECT_CODE,
  brokerUpgradeError,
  LastMessageRequests,
  lastRequest,
  lastTimeoutError,
  readThroughUpgrade,
  type ReadCapabilities,
} from "./client-last.ts";
import { WakeMessages } from "./client-wake.ts";
import { isNativeReadResult } from "./last.ts";
import { getBrokerSocketPath } from "./paths.ts";
import { parseRegistration, registrationFrame, type Registration } from "./client-registration.ts";
import { appendSessions, ClientRosters, parseSessionsFrame } from "./client-rosters.ts";
import { errorMessage, isRecord, type UnknownRecord } from "../../shared/unknown.ts";
import {
  messageSender,
  normalizeMessage,
  normalizeSessionInfo,
  sessionBusyState,
  type SessionInfo,
  type SendResult,
  type LastMessageQuery,
  type LastMessageResult,
  type SendOptions,
  type ReceiptQuery,
  type ReceiptResult,
} from "../types.ts";
export type { SendResult } from "../types.ts";
export { BROKER_RECONNECT_CODE, SendError };

/** Default delivery-ack timeout for `send` (broker acknowledges quickly). */
const DEFAULT_SEND_TIMEOUT_MS = 8000;
/** Default timeout for `listSessions` responses. */
const DEFAULT_LIST_TIMEOUT_MS = 5000;

export interface IntercomClientOptions {
  /** Timeout (ms) for the broker to acknowledge message delivery. */
  readonly sendTimeoutMs?: number;
  /** Timeout (ms) for a session list response. */
  readonly listTimeoutMs?: number;
  /** @internal Pi's connection uses roster notices instead of raw departure events. */
  readonly sessionLeft?: false;
}

interface ListOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

function listTimeoutError(): Error {
  return Object.assign(new Error("List sessions timeout"), { code: "list_timeout" });
}

function sendTimeoutError(): Error {
  return new Error("Send timeout");
}

type ClientPhase =
  | { readonly kind: "idle" | "connected" }
  | { readonly kind: "connecting" | "closing"; readonly task: Promise<void> };

export class IntercomClient extends EventEmitter {
  private connection: BrokerConnection | null = null;
  private registration?: Registration | undefined;
  private responseScope = "";
  private reconnectRequested = false;
  private readonly parking = new ParkRequests();
  private readonly deferredPresence = new DeferredPresence();
  readonly wakes = new WakeMessages(this, () => this.requireActiveSocket());
  private readonly standby = new ClientStandby({
    message: (connection, message) => {
      if (this.connection === connection) {
        this.handleBrokerMessage(message);
      }
    },
    error: (connection, error) => {
      if (this.connection === connection && !this.standby.drained) {
        this.emit("error", error);
      }
    },
    closed: (connection, error, expected, recover) =>
      this.connectionClosed(connection, error, expected, recover),
    drained: () => {
      this.parking.settle(false);
      this.failPending(brokerUpgradeError());
      this.emit("wakes_interrupted");
    },
    resume: () => this.flushPresence(),
    promote: (old, candidate, message, ticket) => {
      this.connection = candidate;
      this.registration = undefined;
      this.responseScope = `${ticket}/`;
      this.receiveRegistration(message, true);
      old.socket.destroy();
      this.flushPresence();
      this.emit("project_changed");
    },
  });
  private readonly lastRequests: LastMessageRequests;
  private readonly pendingSends = new PendingRequests<{
    readonly resolve: (r: SendResult) => void;
    readonly reject: (e: Readonly<Error>) => void;
  }>();
  private readonly abandonedSends = new Map<string, number>();
  private readonly rosters = new ClientRosters();
  private activeSiblingRequest: Promise<SessionInfo[]> | undefined;
  private readonly pendingLists = new PendingRequests<{
    readonly resolve: (roster: SessionRoster) => void;
    readonly reject: (e: Readonly<Error>) => void;
    readonly sessions: SessionInfo[];
    readonly siblings: false | "conditional" | "active";
    readonly recovery: 1 | undefined;
    readonly roster: ReturnType<ClientRosters["begin"]> | undefined;
  }>();
  private phase: ClientPhase = { kind: "idle" };
  private readonly sendTimeoutMs: number;
  private readonly listTimeoutMs: number;
  private readonly sessionLeft: false | undefined;

  private readonly availableSlots: (() => number) | undefined;

  constructor(options: IntercomClientOptions = {}, availableSlots?: () => number) {
    super();
    this.availableSlots = availableSlots;
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.listTimeoutMs = options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
    this.sessionLeft = options.sessionLeft;
    this.lastRequests = new LastMessageRequests(this.listTimeoutMs);
    // Readers may also be attached or removed after registration.
    this.on("newListener", (event: string | symbol) => {
      if (event === "last_request" && this.listenerCount(event) === 0) {
        this.updatePresence({ lastReader: true });
      }
    });
    this.on("removeListener", (event: string | symbol) => {
      if (event === "last_request" && this.listenerCount(event) === 0) {
        this.updatePresence({ lastReader: false });
      }
    });
  }

  private failPending(error: Readonly<Error>): void {
    this.lastRequests.fail(error);
    this.pendingSends.fail(error);
    this.abandonedSends.clear();
    this.pendingLists.fail(error);
  }

  get brokerVersion(): string | null {
    return this.registration?.brokerVersion ?? null;
  }

  get brokerCommit(): string | undefined {
    return this.registration?.brokerCommit;
  }

  get brokerRoot(): string | undefined {
    return this.registration?.brokerRoot;
  }

  get sessionId(): string | null {
    return this.registration?.sessionId ?? null;
  }

  get supportsGuardedDelivery(): boolean {
    return this.isConnected() && this.registration?.guardedDelivery === true;
  }
  isConnected(): boolean {
    return (
      this.registration !== undefined &&
      !this.reconnectRequested &&
      this.phase.kind !== "closing" &&
      (this.standby.drained ? this.standby.awaitingPromotion : this.connection?.isActive() === true)
    );
  }

  private requireActiveSocket(): net.Socket {
    if (this.phase.kind === "closing") {
      throw new Error("Client disconnecting");
    }
    const connection = this.connection;
    if (!connection || this.registration === undefined) {
      throw new Error("Not connected");
    }
    if (this.reconnectRequested || !connection.isActive()) {
      throw new Error("Client disconnected");
    }
    return connection.socket;
  }

  private requireRequestSocket(): net.Socket {
    const socket = this.requireActiveSocket();
    if (this.availableSlots !== undefined && socket.isPaused()) {
      throw new Error("Local hook queue is full. Retry after pending messages drain.");
    }
    return socket;
  }

  private connectionClosed(
    connection: BrokerConnection,
    error: Readonly<Error>,
    expected: boolean,
    recover = false,
  ): void {
    if (
      this.connection !== connection ||
      (!expected && this.standby.retainAfterOldClose(connection))
    ) {
      return;
    }
    const established = this.registration !== undefined;
    const notifyFallback = !this.reconnectRequested && (recover || this.standby.drained);
    const planned = this.reconnectRequested || notifyFallback;
    this.reconnectRequested = planned;
    this.connection = null;
    this.registration = undefined;
    this.responseScope = `${randomUUID()}/`;
    this.rosters.reset();
    this.standby.cancel();
    this.standby.incumbent = undefined;
    this.deferredPresence.clear();
    this.parking.settle(false);
    if (this.phase.kind === "connected") {
      this.phase = { kind: "idle" };
    }
    this.failPending(error);
    this.emit("project_changed");
    if (established && !expected) {
      if (notifyFallback) {
        this.emit("reconnect");
      }
      this.emit("disconnected", error, planned);
    }
  }

  async connect(
    session: Omit<SessionInfo, "id">,
    requestedId?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    assertValidCount("activeSubagents", session.activeSubagents);
    assertValidCount("activeBackgroundJobs", session.activeBackgroundJobs);
    if (this.connection || this.phase.kind !== "idle") {
      throw new Error("Already connected");
    }
    this.reconnectRequested = false;
    const task = this.establish(session, requestedId, signal);
    this.phase = { kind: "connecting", task };
    try {
      await task;
    } finally {
      if (this.phase.kind === "connecting" && this.phase.task === task) {
        this.phase = { kind: this.isConnected() ? "connected" : "idle" };
      }
    }
  }

  private async establish(
    session: Omit<SessionInfo, "id">,
    requestedId: string | undefined,
    signal: AbortSignal | undefined,
    remainingRedirects = 8,
    deadline = Date.now() + BROKER_REGISTRATION_TIMEOUT_MS,
  ): Promise<void> {
    signal?.throwIfAborted();
    const path = getBrokerSocketPath();
    const socket = await connectOwnedBrokerSocket(path, signal);
    const connection = new BrokerConnection(socket, {
      message: (message) => {
        if (this.connection === connection) {
          this.handleBrokerMessage(message);
        }
      },
      error: (error) => {
        if (this.connection === connection && !this.standby.drained) {
          this.emit("error", error);
        }
      },
      closed: (error, expected) => this.connectionClosed(connection, error, expected),
    });
    this.connection = connection;
    if (this.phase.kind === "closing") {
      await connection.disconnect();
      throw new Error("Client disconnecting");
    }
    try {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("Connection timeout");
      }
      const registration = registrationFrame(
        session,
        requestedId,
        this.listenerCount("last_request") > 0,
        this.availableSlots?.(),
        this.wakes.registration(),
        this.sessionLeft,
      );
      this.standby.incumbent = { path, registration };
      const result = await connection.start(registration, remaining, signal);
      signal?.throwIfAborted();
      if (this.registrationSettled(result, connection)) {
        this.syncInitialCounts(session);
        return;
      }
      if (result === "reconnect" || this.reconnectRequested) {
        await connection.disconnect();
        if (
          remainingRedirects === 0 ||
          Date.now() >= deadline ||
          this.phase.kind !== "connecting"
        ) {
          throw new Error("Broker registration interrupted during upgrade");
        }
        this.reconnectRequested = false;
        await this.establish(session, requestedId, signal, remainingRedirects - 1, deadline);
        return;
      }
      await connection.disconnect();
      throw new Error("Connection closed before registration");
    } catch (error) {
      await connection.disconnect();
      throw error;
    }
  }

  private syncInitialCounts(
    session: Pick<SessionInfo, "activeSubagents" | "activeBackgroundJobs">,
  ): void {
    const { activeSubagents, activeBackgroundJobs } = session;
    if (activeSubagents !== undefined || activeBackgroundJobs !== undefined) {
      this.updatePresence({
        ...(activeSubagents !== undefined ? { activeSubagents } : {}),
        ...(activeBackgroundJobs !== undefined ? { activeBackgroundJobs } : {}),
      });
    }
  }

  private registrationSettled(
    result: "registered" | "reconnect",
    connection: BrokerConnection,
  ): boolean {
    if (result !== "registered") {
      return false;
    }
    if (this.reconnectRequested) {
      return this.phase.kind !== "connecting";
    }
    return (
      this.connection === connection && this.registration !== undefined && connection.isActive()
    );
  }

  private handleBrokerMessage(msg: unknown): void {
    if (!isRecord(msg) || typeof msg["type"] !== "string") {
      throw new Error("Invalid broker message");
    }

    if (this.registration === undefined) {
      if (msg["type"] === "reconnect") {
        this.connection?.redirectRegistration();
        return;
      }
      if (msg["type"] !== "registered") {
        throw new Error(`Received ${msg["type"]} before registered`);
      }
    }

    switch (msg["type"]) {
      case "reconnect":
        this.reconnectRequested = true;
        this.standby.cancel();
        this.rosters.reset();
        this.parking.settle(false);
        this.emit("project_changed");
        this.emit("reconnect");
        // The old broker has frozen admissions. All completed sends and lists on
        // this socket were acknowledged before this frame.
        this.failPending(brokerUpgradeError());
        break;
      case "registered":
        this.receiveRegistration(msg);
        break;
      case "standby_offer":
      case "standby_fence":
      case "standby_abort":
      case "standby_commit":
        if (this.connection && this.registration && this.phase.kind !== "closing") {
          this.standby.receive(this.connection, msg, this.registration.sessionId);
        }
        break;
      case "sessions":
        this.receiveSessions(msg);
        break;
      case "project_changed":
        this.projectChanged = true;
        this.emit("project_changed");
        break;
      case "siblings_changed":
        this.rosters.active = undefined;
        break;
      case "last_request":
        this.receiveLastRequest(msg);
        break;
      case "last_response":
        this.lastRequests.receive(msg);
        break;
      case "message":
        this.receiveMessage(msg);
        break;
      case "delivered":
      case "delivery_queued":
      case "delivery_failed":
      case "delivery_unknown":
        this.receiveDelivery(msg);
        break;
      case "parked":
        this.parking.settle(true);
        break;
      case "session_left":
        if (typeof msg["sessionId"] !== "string") {
          throw new Error(`Invalid ${msg["type"]} message`);
        }
        this.emit(msg["type"], msg["sessionId"]);
        break;
      case "wake":
      case "wake_failed":
      case "wake_registered":
        this.wakes.receive(
          typeof msg["requestId"] === "string"
            ? { ...msg, requestId: this.responseScope + msg["requestId"] }
            : msg,
          this.registration?.wakeResults === true,
        );
        break;
      default:
        throw new Error(`Unknown broker message type: ${msg["type"]}`);
    }
  }

  private receiveRegistration(msg: UnknownRecord, promoted = false): void {
    if (this.registration !== undefined) {
      throw new Error("Received duplicate registered message");
    }
    this.rosters.reset();
    this.projectChanged = true;
    this.registration = parseRegistration(msg);
    this.connection?.confirmRegistration();
    if (!promoted && this.availableSlots !== undefined) {
      // A hook from the old connection may have committed during registration.
      const available = this.availableSlots();
      const granted = msg["hookWindow"];
      if (typeof granted === "number") {
        if (available > granted) {
          this.releaseMessageSlots(available - granted);
        }
      } else if (available === 0) {
        this.connection?.socket.pause();
      }
    }
  }

  /** Hook peers return capacity only after native wake or a committed hook response. */
  releaseMessageSlots(count: number): void {
    if (this.registration?.hookWindow === true) {
      this.updatePresence({ messageSlots: count });
    } else if (this.registration?.hookWindow === false) {
      this.connection?.resumeMessages();
    }
  }

  private receiveLastRequest(msg: UnknownRecord): void {
    const request = lastRequest(msg);
    const requestId = this.responseScope + request.requestId;
    if (!this.emit("last_request", { ...request, requestId })) {
      this.respondLast(requestId, { error: "Recipient has no last-message reader." });
    }
  }

  private receiveMessage(msg: UnknownRecord): void {
    const message = normalizeMessage(msg["message"]);
    const from = normalizeSessionInfo(msg["from"]);
    if (!from || !message) {
      throw new Error("Invalid message event");
    }
    // A running older broker passes the relay registration through unchanged.
    this.emit("message", messageSender(from), message);
    if (this.registration?.hookWindow === false && this.availableSlots?.() === 0) {
      // Older brokers cannot refuse a send. Backpressure their socket instead.
      this.connection?.socket.pause();
    }
  }

  private receiveDelivery(msg: UnknownRecord): void {
    const { messageId, reason, type } = msg;
    if (typeof messageId !== "string") {
      throw new Error(`Invalid ${errorMessage(type)} message`);
    }
    if (type !== "delivered" && typeof reason !== "string") {
      throw new Error(`Invalid ${errorMessage(type)} message`);
    }
    // The broker replies in write order. A same-ID retry cannot own an earlier receipt.
    const abandoned = this.abandonedSends.get(messageId);
    if (abandoned !== undefined) {
      if (abandoned === 1) {
        this.abandonedSends.delete(messageId);
      } else {
        this.abandonedSends.set(messageId, abandoned - 1);
      }
      return;
    }
    const pending = this.pendingSends.take(messageId);
    if (!pending) {
      return;
    }
    if (type === "delivery_unknown" && typeof reason === "string") {
      pending.reject(new Error(reason));
      return;
    }
    pending.resolve({
      id: messageId,
      accepted: type !== "delivery_failed",
      delivered: type === "delivered",
      ...(type === "delivery_queued" ? { queued: true } : {}),
      ...(typeof reason === "string" && type !== "delivered" ? { reason } : {}),
    });
  }

  private receiveSessions(brokerMessage: UnknownRecord): void {
    const { requestId, sessions, more, error, roster } = parseSessionsFrame(brokerMessage);
    const pending = this.pendingLists.get(requestId);
    if (!pending) {
      return;
    }
    if (error !== undefined) {
      this.pendingLists.take(requestId);
      pending.reject(new Error(error));
      return;
    }
    const recovery = parseRosterRecovery(brokerMessage["recovery"]);
    if (
      brokerMessage["recovery"] !== undefined &&
      (pending.recovery !== 1 || brokerMessage["more"] !== false || recovery === undefined)
    ) {
      this.pendingLists.take(requestId);
      pending.reject(new Error("Invalid roster recovery frame"));
      return;
    }
    if (pending.roster !== undefined) {
      pending.roster.append(sessions);
    } else {
      appendSessions(pending.sessions, sessions, roster);
    }
    if (!more) {
      const rows =
        pending.roster?.finish(roster) ??
        (pending.siblings === "conditional"
          ? this.rosters.conditionalRows(pending.sessions, brokerMessage["siblingRevision"])
          : pending.sessions);
      // Commit before decoding the next frame: it can invalidate this very snapshot.
      if (pending.siblings === "active") {
        this.rosters.active = rows;
      }
      this.pendingLists.take(requestId);
      pending.resolve({ sessions: rows, ...(recovery === undefined ? {} : { recovery }) });
    }
  }

  async park(on = true): Promise<boolean> {
    const timeout = this.standby.fencing
      ? await this.standby.wait(this.sendTimeoutMs, undefined, () => new Error("Parking timeout"))
      : this.sendTimeoutMs;
    return this.parking.request(
      () => this.requireRequestSocket(),
      on,
      this.registration?.parking === true,
      timeout,
    );
  }

  disconnect(): Promise<void> {
    const phase = this.phase;
    if (phase.kind === "closing") {
      return phase.task;
    }
    const connecting = phase.kind === "connecting" ? phase.task : undefined;
    const task = Promise.resolve().then(() => this.close(connecting));
    this.phase = { kind: "closing", task };
    this.standby.cancel();
    return task;
  }

  private async close(connecting: Promise<void> | undefined): Promise<void> {
    const connection = this.connection;
    this.failPending(new Error("Client disconnected"));
    try {
      await this.connection?.disconnect();
      try {
        await connecting;
      } catch {
        // The connect caller owns acquisition failure; close still joins any acquired socket.
      }
      await this.connection?.disconnect();
    } finally {
      if (connection) {
        this.connectionClosed(connection, new Error("Client disconnected"), true);
      }
      this.phase = { kind: "idle" };
    }
  }

  /** A resolution hint lets the broker omit unrelated rows on a unique match. */
  async listSessions(resolveTarget?: string, options?: ListOptions): Promise<SessionInfo[]> {
    return (await this.requestSessions(resolveTarget, undefined, false, options)).sessions;
  }

  /** Explicit discovery may show confirmed rows before the rest of the roster recovers. */
  discoverSessions(options?: ListOptions): Promise<SessionRoster> {
    return this.requestSessions(undefined, undefined, false, options, 1);
  }

  async listSiblings(): Promise<readonly SessionInfo[]> {
    return (await this.requestSessions(undefined, undefined, "conditional")).sessions;
  }

  async activeSiblings(): Promise<readonly SessionInfo[] | undefined> {
    if (!this.isConnected()) {
      return;
    }
    const registration = this.registration;
    if (registration?.siblingChanges !== true) {
      const rows = await this.listSiblings();
      if (registration !== this.registration || !this.isConnected()) {
        return;
      }
      const self = rows.find((row) => row.id === registration?.sessionId);
      if (self?.parentSessionId !== undefined) {
        return rows.filter(
          (row) =>
            row.id !== self.id &&
            row.parentSessionId === self.parentSessionId &&
            sessionBusyState(row) === "busy",
        );
      }
      return;
    }
    if (this.rosters.active !== undefined) {
      return this.rosters.active;
    }
    this.activeSiblingRequest ??= this.requestSessions(undefined, undefined, "active")
      .then(({ sessions }) => sessions)
      .finally(() => {
        this.activeSiblingRequest = undefined;
      });
    const rows = await this.activeSiblingRequest;
    return registration === this.registration && this.isConnected() ? rows : undefined;
  }

  private projectChanged = true;

  get supportsProjectLeads(): boolean {
    return this.isConnected() && this.registration?.projectLeads === true;
  }

  get hasProjectLeadChanges(): boolean {
    return this.projectChanged;
  }

  async waitForProjectChange(signal: AbortSignal): Promise<void> {
    if (!this.projectChanged && this.isConnected()) {
      await once(this, "project_changed", { signal }).catch(() => undefined);
    }
  }

  async projectLeads(
    force: boolean,
    publishTo?: string,
    options?: ListOptions,
  ): Promise<SessionInfo[] | undefined> {
    if (!this.supportsProjectLeads || !(force || this.projectChanged)) {
      return;
    }
    this.projectChanged = false;
    try {
      return (await this.requestSessions(undefined, { publishTo }, false, options)).sessions;
    } catch {
      // Keep the change for the next natural boundary, without polling here.
      this.projectChanged = true;
      return;
    }
  }

  /** A failed path lookup waits for the next change without consuming the cue for the prompt. */
  async rearmProjectWatch(): Promise<void> {
    if (this.supportsProjectLeads && this.projectChanged) {
      await this.requestSessions(undefined, { publishTo: undefined }).catch(() => undefined);
    }
  }

  private readCapabilities(): ReadCapabilities {
    return {
      lastMessages: this.registration?.lastMessages === true,
      lastCancel: this.registration?.lastCancel === true,
      receiptReads: this.registration?.receiptReads === true,
    };
  }

  async last(
    target: string | BrokerTarget,
    query: LastMessageQuery = {},
    signal?: AbortSignal,
    rejoin?: (signal: AbortSignal) => Promise<IntercomClient | undefined>,
  ): Promise<LastMessageResult> {
    if (typeof target === "string" || target.exact !== true) {
      return await this.requestLast(target, query, signal);
    }
    const incumbent = this.standby.incumbent;
    return await readThroughUpgrade(
      (attempt) =>
        this.reconnectRequested && rejoin !== undefined
          ? Promise.reject(brokerUpgradeError())
          : this.requestLast(target, query, attempt),
      async (attempt) => {
        if (this.standby.fencing) {
          await this.standby.wait(this.listTimeoutMs, attempt, lastTimeoutError);
        }
        const client =
          this.standby.incumbent === incumbent && this.isConnected()
            ? this
            : await rejoin?.(attempt);
        return client && ((readSignal) => client.requestLast(target, query, readSignal));
      },
      this.listTimeoutMs,
      signal,
    );
  }

  private async requestLast(
    target: string | BrokerTarget,
    query: LastMessageQuery,
    signal?: AbortSignal,
  ): Promise<LastMessageResult> {
    const timeout = this.standby.fencing
      ? await this.standby.wait(this.listTimeoutMs, signal, lastTimeoutError)
      : this.listTimeoutMs;
    return await this.lastRequests.last(
      this.requireRequestSocket(),
      target,
      query,
      this.readCapabilities(),
      signal,
      timeout,
    );
  }
  async receipt(to: string, query: ReceiptQuery): Promise<ReceiptResult> {
    const timeout = this.standby.fencing
      ? await this.standby.wait(this.listTimeoutMs, undefined, lastTimeoutError)
      : this.listTimeoutMs;
    return await this.lastRequests.receipt(
      this.requireRequestSocket(),
      to,
      query,
      this.readCapabilities(),
      timeout,
    );
  }
  respondWake(requestId: string, result: Parameters<WakeMessages["respond"]>[1]): void {
    const id = this.responseId(requestId);
    if (id !== undefined) {
      this.wakes.respond(id, result, this.registration?.wakeResults === true);
    }
  }

  private responseId(requestId: string): string | undefined {
    // An application callback started on the old connection cannot answer on the new one.
    return !this.standby.drained && requestId.startsWith(this.responseScope)
      ? requestId.slice(this.responseScope.length)
      : undefined;
  }

  respondLast(requestId: string, result: unknown): void {
    if (!isNativeReadResult(result)) {
      throw new Error("Invalid last-message result");
    }
    const id = this.responseId(requestId);
    if (id !== undefined) {
      writeMessage(this.requireActiveSocket(), { type: "last_response", requestId: id, result });
    }
  }

  private async requestSessions(
    resolveTarget?: string,
    leads?: { readonly publishTo: string | undefined },
    siblings: false | "conditional" | "active" = false,
    { timeoutMs = this.listTimeoutMs, signal }: ListOptions = {},
    recovery?: 1,
  ): Promise<SessionRoster> {
    signal?.throwIfAborted();
    const timeout = this.standby.fencing
      ? await this.standby.wait(timeoutMs, signal, listTimeoutError)
      : timeoutMs;
    const socket = this.requireRequestSocket();
    const requestId = randomUUID();
    const roster =
      siblings === "active"
        ? this.rosters.begin("sibling")
        : leads && this.rosters.begin("project");
    const abort =
      signal &&
      addAbortListener(signal, () => {
        this.pendingLists.take(requestId)?.reject(toError(signal.reason));
      });
    try {
      return await new Promise((resolve, reject) => {
        this.pendingLists.set(
          requestId,
          {
            resolve,
            reject,
            sessions: [],
            siblings,
            recovery,
            roster,
          },
          timeout,
          listTimeoutError,
        );
        try {
          writeMessage(socket, {
            type: "list",
            requestId,
            stream: true,
            resolveTarget,
            ...(roster && { roster: 1, rosterRevision: roster.revision }),
            ...(recovery === 1 && { recovery }),
            ...(leads && { projectLeads: true, publishTo: leads.publishTo }),
            ...(siblings === "active" && { siblings: true, siblingChanges: 1 }),
            ...(siblings === "conditional" && {
              siblings: true,
              siblingRevision: this.rosters.siblingRevision,
            }),
          });
        } catch (error) {
          this.pendingLists.take(requestId)?.reject(toError(error));
        }
      });
    } finally {
      abort?.[Symbol.dispose]();
    }
  }

  private requireSendSocket(options: SendOptions): net.Socket {
    const socket = this.requireRequestSocket();
    if (options.guard && this.registration?.guardedDelivery !== true) {
      throw new Error("This broker does not support guarded delivery; no message sent.");
    }
    return socket;
  }

  private abandonSend(messageId: string): void {
    this.abandonedSends.set(messageId, (this.abandonedSends.get(messageId) ?? 0) + 1);
  }

  async send(
    target: string | BrokerTarget,
    options: SendOptions,
    signal?: AbortSignal,
  ): Promise<SendResult> {
    signal?.throwIfAborted();
    const messageId = options.messageId ?? (options.guard ? "" : randomUUID());
    const duplicate = () =>
      new SendError(
        { kind: "unconfirmed", messageId },
        new Error("Message ID already has a pending send"),
      );
    const fenced = this.standby.fencing;
    if (fenced && this.pendingSends.get(messageId)) {
      throw duplicate();
    }
    const address = typeof target === "string" ? { to: target } : target;
    const prepare = () => prepareSend({ ...address, messageId, options });
    const prepared = fenced ? prepare() : undefined;
    let timeout = this.sendTimeoutMs;
    let socket: net.Socket;
    try {
      if (fenced) {
        timeout = await this.standby.wait(timeout, signal, sendTimeoutError);
      }
      socket = this.requireSendSocket(options);
    } catch (error) {
      throw new SendError({ kind: "not-sent", messageId }, toError(error));
    }

    if (this.pendingSends.get(messageId)) {
      throw duplicate();
    }
    return await this.dispatchSend(socket, messageId, prepared ?? prepare(), timeout, signal);
  }

  private async dispatchSend(
    socket: net.Socket,
    messageId: string,
    { packet, frame }: ReturnType<typeof prepareSend>,
    timeout: number,
    signal: AbortSignal | undefined,
  ): Promise<SendResult> {
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<SendResult>();
    const pending = {
      resolve,
      reject: (error: Readonly<Error>) =>
        reject(new SendError({ kind: "unconfirmed", messageId }, error)),
    };
    this.pendingSends.set(messageId, pending, timeout, () => {
      this.abandonSend(messageId);
      return sendTimeoutError();
    });
    try {
      writeFrame(socket, frame);
    } catch (error) {
      this.pendingSends.take(messageId)?.reject(toError(error));
      return await promise;
    }
    const abort =
      signal &&
      addAbortListener(signal, () => {
        if (this.pendingSends.get(messageId) === pending) {
          this.pendingSends.take(messageId);
          this.abandonSend(messageId);
          pending.reject(toError(signal.reason));
        }
      });
    const result = await promise.finally(() => abort?.[Symbol.dispose]());
    if ("toId" in packet && !result.accepted && result.reason === "Invalid message format") {
      return {
        ...result,
        reason: "Exact-ID format rejected. Upgrade the local Intercom broker before retrying.",
      };
    }
    return result;
  }

  updatePresence(updates: PresencePatch): void {
    if (updates.activeSubagents !== null) {
      assertValidCount("activeSubagents", updates.activeSubagents);
    }
    if (updates.activeBackgroundJobs !== null) {
      assertValidCount("activeBackgroundJobs", updates.activeBackgroundJobs);
    }
    if (this.phase.kind === "closing" || this.reconnectRequested) {
      return;
    }

    if (this.standby.fencing) {
      this.deferredPresence.add(updates);
      return;
    }
    const socket = this.connection?.socket;
    if (!socket || this.registration === undefined || !writableSocket(socket)) {
      return;
    }

    writeFrame(socket, presenceFrame(updates));
  }

  private flushPresence(): void {
    const socket = this.connection?.socket;
    this.deferredPresence.flush((frame) => {
      if (socket && writableSocket(socket)) {
        writeFrame(socket, frame);
      }
    });
  }
}
