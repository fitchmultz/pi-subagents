import { addAbortListener, EventEmitter, once } from "node:events";
import type net from "node:net";
import { randomUUID } from "node:crypto";
import { fitLeadSignals, type LeadSignals } from "../lead-signals.ts";
import { parseRosterRecovery, type SessionRoster } from "../roster.ts";
import { nonNegativeInteger } from "../validation.ts";
import { MAX_FRAME_SIZE_BYTES, serializeFrame, writeFrame, writeMessage } from "./framing.ts";
import { SendError, prepareSend } from "./client-send.ts";
import type { BrokerTarget } from "./targets.ts";
import {
  BROKER_REGISTRATION_TIMEOUT_MS,
  BrokerConnection,
  connectBrokerSocket,
  PendingRequests,
} from "./connection.ts";
import { LastMessageRequests, lastRequest, type ReadCapabilities } from "./client-last.ts";
import { WakeMessages } from "./client-wake.ts";
import { isNativeReadResult } from "./last.ts";
import { isBrokerCommit, isBrokerVersion } from "./version.ts";
import {
  errorMessage,
  isRecord,
  isUnknownArray,
  type UnknownRecord,
} from "../../shared/unknown.ts";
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
export { SendError };

/** Default delivery-ack timeout for `send` (broker acknowledges quickly). */
const DEFAULT_SEND_TIMEOUT_MS = 8000;
/** Default timeout for `listSessions` responses. */
const DEFAULT_LIST_TIMEOUT_MS = 5000;
export const BROKER_RECONNECT_CODE = "broker_reconnect";

export interface IntercomClientOptions {
  /** Timeout (ms) for the broker to acknowledge message delivery. */
  readonly sendTimeoutMs?: number;
  /** Timeout (ms) for a session list response. */
  readonly listTimeoutMs?: number;
}

interface ListOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

type ClientPhase =
  | { readonly kind: "idle" | "connected" }
  | { readonly kind: "connecting" | "closing"; readonly task: Promise<void> };
/** Everything one accepted registration negotiated; absent until `registered` arrives. */
interface Registration {
  readonly hookWindow: boolean;
  readonly projectLeads: boolean;
  readonly siblingChanges: boolean;
  readonly brokerVersion: string | null;
  readonly brokerCommit: string | undefined;
  readonly brokerRoot: string | undefined;
  readonly sessionId: string;
  readonly guardedDelivery: boolean;
  readonly lastMessages: boolean;
  readonly lastCancel: boolean;
  readonly receiptReads: boolean;
  readonly parking: boolean;
  readonly wakeResults: boolean;
}

/** Parking negotiation and its single outstanding broker acknowledgement. */
class ParkRequests {
  private state:
    | { readonly kind: "idle" }
    | {
        readonly kind: "pending";
        readonly promise: Promise<boolean>;
        readonly resolve: (parked: boolean) => void;
        readonly timer: NodeJS.Timeout;
      } = { kind: "idle" };
  settle(parked: boolean): void {
    const state = this.state;
    this.state = { kind: "idle" };
    if (state.kind === "pending") {
      clearTimeout(state.timer);
      state.resolve(parked);
    }
  }
  /** True once the broker retains later input; false when it cannot or the socket closed. */
  request(
    socket: () => net.Socket,
    on: boolean,
    supported: boolean,
    timeout: number,
  ): Promise<boolean> {
    if (on && this.state.kind === "pending") {
      return this.state.promise;
    }
    const { promise, resolve, reject } = Promise.withResolvers<boolean>();
    this.settle(false);
    if (on && supported) {
      const timer = setTimeout(() => this.settle(false), timeout);
      timer.unref();
      this.state = { kind: "pending", promise, resolve, timer };
    }
    try {
      if (supported) {
        writeMessage(socket(), { type: on ? "park" : "unpark" });
      }
      if (this.state.kind === "idle") {
        resolve(false);
      }
    } catch (error) {
      reject(error);
      this.settle(false);
    }
    return promise;
  }
}

function parseSessionsFrame(brokerMessage: UnknownRecord): {
  readonly requestId: string;
  readonly sessions: readonly unknown[];
  readonly more: boolean;
  readonly error: string | undefined;
} {
  const { requestId, sessions, more, error } = brokerMessage;
  if (
    typeof requestId !== "string" ||
    !isUnknownArray(sessions) ||
    (more !== undefined && typeof more !== "boolean") ||
    (error !== undefined && typeof error !== "string")
  ) {
    throw new Error("Invalid sessions message");
  }
  return { requestId, sessions, more: more === true, error };
}

export class IntercomClient extends EventEmitter {
  private connection: BrokerConnection | null = null;
  private registration?: Registration | undefined;
  private reconnectRequested = false;
  private readonly parking = new ParkRequests();
  readonly wakes = new WakeMessages(this, () => this.requireActiveSocket());
  private readonly lastRequests: LastMessageRequests;
  private readonly pendingSends = new PendingRequests<{
    readonly resolve: (r: SendResult) => void;
    readonly reject: (e: Readonly<Error>) => void;
  }>();
  private readonly abandonedSends = new Map<string, number>();
  private siblingSnapshot: { revision: string; rows: SessionInfo[] } | undefined;
  private activeSiblingSnapshot: SessionInfo[] | undefined;
  private activeSiblingRequest: Promise<SessionInfo[]> | undefined;
  private readonly pendingLists = new PendingRequests<{
    readonly resolve: (roster: SessionRoster) => void;
    readonly reject: (e: Readonly<Error>) => void;
    readonly sessions: SessionInfo[];
    readonly siblings: false | "conditional" | "active";
    readonly recovery: 1 | undefined;
  }>();
  private phase: ClientPhase = { kind: "idle" };
  private readonly sendTimeoutMs: number;
  private readonly listTimeoutMs: number;

  private readonly availableSlots: (() => number) | undefined;

  constructor(options: IntercomClientOptions = {}, availableSlots?: () => number) {
    super();
    this.availableSlots = availableSlots;
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.listTimeoutMs = options.listTimeoutMs ?? DEFAULT_LIST_TIMEOUT_MS;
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
      this.connection?.isActive() === true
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
    const socket = await connectBrokerSocket(signal);
    const connection = new BrokerConnection(socket, {
      message: (message) => this.handleBrokerMessage(message),
      error: (error) => {
        this.emit("error", error);
      },
      closed: (error, expected) => {
        if (this.connection !== connection) {
          return;
        }
        const established = this.registration !== undefined;
        this.connection = null;
        this.registration = undefined;
        this.activeSiblingSnapshot = undefined;
        this.parking.settle(false);
        if (this.phase.kind === "connected") {
          this.phase = { kind: "idle" };
        }
        this.failPending(error);
        this.emit("project_changed");
        if (established && !expected) {
          this.emit("disconnected", error, this.reconnectRequested);
        }
      },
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
      const {
        activeSubagents: _activeSubagents,
        activeBackgroundJobs: _activeBackgroundJobs,
        ...registerSession
      } = session;
      const result = await connection.start(
        {
          type: "register",
          session: { ...registerSession, lastReader: this.listenerCount("last_request") > 0 },
          hookWindow: this.availableSlots?.(),
          requestedId,
          lastMessages: true,
          placementUncertainty: 1,
          parking: true,
          receiptReads: 1,
          guardedDelivery: 1,
          ...(session.parentSessionId !== undefined ? { siblingChanges: 1 } : {}),
          ...this.wakes.registration(),
        },
        remaining,
        signal,
      );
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
        this.activeSiblingSnapshot = undefined;
        this.parking.settle(false);
        this.emit("project_changed");
        this.emit("reconnect");
        // The old broker has frozen admissions. All completed sends and lists on
        // this socket were acknowledged before this frame.
        this.failPending(
          Object.assign(new Error("Broker upgraded before accepting the request"), {
            code: BROKER_RECONNECT_CODE,
          }),
        );
        break;
      case "registered":
        this.receiveRegistration(msg);
        break;
      case "sessions":
        this.receiveSessions(msg);
        break;
      case "project_changed":
        this.projectChanged = true;
        this.emit("project_changed");
        break;
      case "siblings_changed":
        this.activeSiblingSnapshot = undefined;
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
        this.wakes.receive(msg, this.registration?.wakeResults === true);
        break;
      default:
        throw new Error(`Unknown broker message type: ${msg["type"]}`);
    }
  }

  private receiveRegistration(msg: UnknownRecord): void {
    if (typeof msg["sessionId"] !== "string") {
      throw new Error("Invalid registered message");
    }
    if (this.registration !== undefined) {
      throw new Error("Received duplicate registered message");
    }
    this.siblingSnapshot = undefined;
    this.projectChanged = true;
    this.registration = {
      hookWindow: typeof msg["hookWindow"] === "number",
      projectLeads: msg["projectLeads"] === 1,
      siblingChanges: msg["siblingChanges"] === 1,
      brokerVersion: isBrokerVersion(msg["brokerVersion"]) ? msg["brokerVersion"] : null,
      brokerCommit: isBrokerCommit(msg["brokerCommit"]) ? msg["brokerCommit"] : undefined,
      brokerRoot: typeof msg["brokerRoot"] === "string" ? msg["brokerRoot"] : undefined,
      sessionId: msg["sessionId"],
      guardedDelivery: msg["guardedDelivery"] === 1,
      lastMessages: msg["lastMessages"] === true,
      receiptReads: msg["receiptReads"] === 1,
      lastCancel: msg["lastCancel"] === 1,
      parking: msg["parking"] === true,
      wakeResults: msg["wakeResults"] === 1,
    };
    this.connection?.confirmRegistration();
    if (this.availableSlots !== undefined) {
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
    if (!this.emit("last_request", request)) {
      this.respondLast(request.requestId, { error: "Recipient has no last-message reader." });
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
    const { requestId, sessions, more, error } = parseSessionsFrame(brokerMessage);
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
    for (const row of sessions) {
      const info = normalizeSessionInfo(row);
      if (!info) {
        throw new Error("Invalid session snapshot");
      }
      pending.sessions.push(info);
    }
    if (!more) {
      const rows =
        pending.siblings === "conditional"
          ? this.siblingRows(pending.sessions, brokerMessage["siblingRevision"])
          : pending.sessions;
      // Commit before decoding the next frame: it can invalidate this very snapshot.
      if (pending.siblings === "active") {
        this.activeSiblingSnapshot = rows;
      }
      this.pendingLists.take(requestId);
      pending.resolve({ sessions: rows, ...(recovery === undefined ? {} : { recovery }) });
    }
  }

  private siblingRows(rows: SessionInfo[], revision: unknown): SessionInfo[] {
    if (typeof revision === "string") {
      if (this.siblingSnapshot?.revision === revision && rows.length === 0) {
        return this.siblingSnapshot.rows;
      }
      this.siblingSnapshot = { revision, rows };
    }
    return rows;
  }

  park(on = true): Promise<boolean> {
    return this.parking.request(
      () => this.requireRequestSocket(),
      on,
      this.registration?.parking === true,
      this.sendTimeoutMs,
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
    return task;
  }

  private async close(connecting: Promise<void> | undefined): Promise<void> {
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
    if (this.activeSiblingSnapshot !== undefined) {
      return this.activeSiblingSnapshot;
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
  ): Promise<LastMessageResult> {
    return await this.lastRequests.last(
      this.requireRequestSocket(),
      target,
      query,
      this.readCapabilities(),
      signal,
    );
  }
  async receipt(to: string, query: ReceiptQuery): Promise<ReceiptResult> {
    return await this.lastRequests.receipt(
      this.requireRequestSocket(),
      to,
      query,
      this.readCapabilities(),
    );
  }
  respondWake(requestId: string, result: Parameters<WakeMessages["respond"]>[1]): void {
    this.wakes.respond(requestId, result, this.registration?.wakeResults === true);
  }

  respondLast(requestId: string, result: unknown): void {
    if (!isNativeReadResult(result)) {
      throw new Error("Invalid last-message result");
    }
    writeMessage(this.requireActiveSocket(), { type: "last_response", requestId, result });
  }

  private async requestSessions(
    resolveTarget?: string,
    leads?: { readonly publishTo: string | undefined },
    siblings: false | "conditional" | "active" = false,
    { timeoutMs = this.listTimeoutMs, signal }: ListOptions = {},
    recovery?: 1,
  ): Promise<SessionRoster> {
    signal?.throwIfAborted();
    const socket = this.requireRequestSocket();
    const requestId = randomUUID();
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
          },
          timeoutMs,
          () => Object.assign(new Error("List sessions timeout"), { code: "list_timeout" }),
        );
        try {
          writeMessage(socket, {
            type: "list",
            requestId,
            stream: true,
            resolveTarget,
            ...(recovery === 1 && { recovery }),
            ...(leads && { projectLeads: true, publishTo: leads.publishTo }),
            ...(siblings === "active" && { siblings: true, siblingChanges: 1 }),
            ...(siblings === "conditional" && {
              siblings: true,
              siblingRevision: this.siblingSnapshot?.revision,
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
    let socket: net.Socket;
    try {
      socket = this.requireSendSocket(options);
    } catch (error) {
      throw new SendError({ kind: "not-sent", messageId }, toError(error));
    }

    if (this.pendingSends.get(messageId)) {
      throw new SendError(
        { kind: "unconfirmed", messageId },
        new Error("Message ID already has a pending send"),
      );
    }
    const address = typeof target === "string" ? { to: target } : target;
    const { packet, frame } = prepareSend({ ...address, messageId, options });
    signal?.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers<SendResult>();
    const pending = {
      resolve,
      reject: (error: Readonly<Error>) =>
        reject(new SendError({ kind: "unconfirmed", messageId }, error)),
    };
    this.pendingSends.set(messageId, pending, this.sendTimeoutMs, () => {
      this.abandonSend(messageId);
      return new Error("Send timeout");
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

  updatePresence(updates: {
    readonly messageSlots?: number;
    readonly leadPaths?: readonly string[] | "pending" | null;
    readonly leadSignals?: LeadSignals;
    readonly leadDevices?: readonly string[];
    readonly lastReader?: boolean;
    readonly applicationGuard?: string | null | undefined;
    readonly name?: string | undefined;
    readonly cwd?: string | undefined;
    readonly status?: string | undefined;
    readonly model?: string | undefined;
    readonly projectId?: string | null | undefined;
    readonly machineKey?: string | null | undefined;
    readonly repoKey?: string | null | undefined;
    readonly startedAt?: number | undefined;
    readonly lastIntercomActivity?: number | undefined;
    readonly lastTurnError?: string | null | undefined;
    readonly gitRepo?: string | null | undefined;
    readonly gitBranch?: string | null | undefined;
    readonly workingOn?: string | null | undefined;
    readonly workingOnUpdatedAt?: number | null | undefined;
    readonly activeSubagents?: number | null | undefined;
    readonly activeBackgroundJobs?: number | null | undefined;
  }): void {
    if (updates.activeSubagents !== null) {
      assertValidCount("activeSubagents", updates.activeSubagents);
    }
    if (updates.activeBackgroundJobs !== null) {
      assertValidCount("activeBackgroundJobs", updates.activeBackgroundJobs);
    }
    if (this.phase.kind === "closing" || this.reconnectRequested) {
      return;
    }

    const socket = this.connection?.socket;
    if (
      !socket ||
      this.registration === undefined ||
      socket.destroyed ||
      socket.writableEnded ||
      !socket.writable
    ) {
      return;
    }

    writeFrame(socket, presenceFrame(updates));
  }
}

function assertValidCount(field: string, value: unknown): void {
  if (value !== undefined && !nonNegativeInteger(value)) {
    throw new Error(`Invalid ${field}: expected a non-negative safe integer`);
  }
}

/** Keep whole list items and leave room for identity and matching signals. */
function boundedPresenceList(values: readonly string[], budget: number): readonly string[] {
  const fitted: string[] = [];
  let bytes = 2;
  for (const value of values) {
    const next = bytes + Buffer.byteLength(JSON.stringify(value)) + (fitted.length > 0 ? 1 : 0);
    if (next <= budget) {
      fitted.push(value);
      bytes = next;
    }
  }
  return fitted;
}

// Pasted inventories can expand into many fingerprints. Check each publication,
// including the one that replaces pending paths with verified Git paths.
function presenceFrame(updates: Parameters<IntercomClient["updatePresence"]>[0]) {
  const frame = { type: "presence", ...updates };
  if (frame.leadPaths !== undefined && frame.leadPaths !== null && frame.leadPaths !== "pending") {
    frame.leadPaths = boundedPresenceList(frame.leadPaths, MAX_FRAME_SIZE_BYTES / 2);
  }
  if (frame.leadDevices !== undefined) {
    frame.leadDevices = boundedPresenceList(frame.leadDevices, MAX_FRAME_SIZE_BYTES / 8);
  }
  const serialized = serializeFrame(frame);
  if (!frame.leadSignals) {
    return serialized;
  }
  const fitted = fitLeadSignals(frame.leadSignals, serialized.size);
  if (fitted === frame.leadSignals) {
    return serialized;
  }
  if (fitted) {
    frame.leadSignals = fitted;
  } else {
    delete frame.leadSignals;
    delete frame.leadDevices;
  }
  return serializeFrame(frame);
}
