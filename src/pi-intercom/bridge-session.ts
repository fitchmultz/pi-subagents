import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { BROKER_RECONNECT_CODE, IntercomClient, SendError } from "./broker/client.ts";
import type { BrokerTarget } from "./broker/targets.ts";
import { projectPresence, ProjectGitRefresh } from "./project-presence.ts";
import type { SessionGitContext } from "./session-targets.ts";
import { PresenceDeduper } from "./transport.ts";
import { loadConfig as loadIntercomConfig, type IntercomConfig } from "./config.ts";
import { LAST_MESSAGE_TIMEOUT_ERROR } from "./broker/last.ts";
import { withoutMachineKey, type Message, type SendResult, type SessionInfo } from "./types.ts";
import { REMOTE_BRIDGE_MODEL } from "./remote-metadata.ts";
import type { Identity } from "./bridge-config.ts";
import { Fault, cancelled, log, wait } from "./bridge-protocol.ts";
import { Mailbox, type MailboxLease } from "./bridge-mailbox.ts";
import { errorMessage, hasErrorCode, type UnknownRecord } from "../shared/unknown.ts";
import type { Operation } from "./bridge-routes.ts";
import type { RequestContext } from "./bridge-http.ts";
import { resolveBridgeTarget, bridgeSessionList } from "./bridge-target.ts";
const MAX_REQUESTS = 8;
const IDLE_TIMEOUT = 5 * 60 * 1000;

interface SendOptions {
  readonly messageId?: string | undefined;
}

function unconfirmed(fault: Readonly<Fault>, id: string): Fault {
  return new Fault(fault.status, fault.code, fault.message, { id, deliveryUnknown: true });
}

export interface SessionOwner {
  readonly intercom?: Pick<IntercomConfig, "sendTimeoutMs" | "listTimeoutMs">;
  readonly stateDir?: string | undefined;
  readonly notifications?: boolean | undefined;
  readonly acquireMailbox?:
    | ((fingerprint: string, notifications: boolean) => MailboxLease)
    | undefined;
  readonly mailboxChanged?: (() => void) | undefined;
  readonly allowed: (identity: Identity) => boolean;
  readonly lost: (fp: string, count?: number) => void;
  readonly retired: (fp: string, generation: string) => void;
  readonly losses: (fp: string) => number;
}

type RetirementOutcome = { readonly kind: "open" | "retired" | "failed" };
type SessionPhase =
  | { readonly kind: "new" | "active" }
  | { readonly kind: "connecting"; readonly task: Promise<void> }
  | {
      readonly kind: "retiring";
      readonly reason: Fault;
      readonly task: Promise<RetirementOutcome>;
    }
  | { readonly kind: "retired" | "retirement-failed"; readonly reason: Fault };

export class Session {
  readonly generation = randomUUID();
  readonly identity: Identity;
  private readonly selfId: string;
  private readonly owner: SessionOwner;
  private readonly expires: number;
  private client: IntercomClient;
  private gitContext?: SessionGitContext;
  private readonly gitPresence = new PresenceDeduper();
  private readonly gitRefresh = new ProjectGitRefresh({
    cwd: () => (this.closeReason === undefined ? this.identity.cwd : undefined),
    context: () => this.gitContext,
    publish: (git) => {
      this.gitContext = git;
      this.syncGitPresence();
    },
  });
  private readonly retiringClients = new Set<Promise<void>>();
  private readonly requests = new Set<AbortController>();
  private readonly inbox: Mailbox;
  private readonly releaseInbox: () => number;
  private inboxChanged = new AbortController();
  private phase: SessionPhase = { kind: "new" };
  private lease?: NodeJS.Timeout;
  private emptyPolls = 0;
  private summaryTimer?: NodeJS.Timeout | undefined;

  constructor(owner: SessionOwner, identity: Identity, expires: number) {
    this.owner = owner;
    this.identity = identity;
    this.selfId = `remote-${identity.fingerprint256.toLowerCase()}`;
    this.expires = expires;
    if (owner.acquireMailbox !== undefined) {
      const lease = owner.acquireMailbox(identity.fingerprint256, owner.notifications === true);
      this.inbox = lease.mailbox;
      this.releaseInbox = lease.release;
    } else {
      this.inbox = new Mailbox(owner.stateDir, identity.fingerprint256, owner.notifications);
      this.releaseInbox = () => this.inbox.close();
    }
    this.client = this.createClient();
    this.touch();
  }

  private createClient(): IntercomClient {
    const { sendTimeoutMs, listTimeoutMs } = this.owner.intercom ?? loadIntercomConfig();
    const client = new IntercomClient({ sendTimeoutMs, listTimeoutMs });
    client.on("error", () => {
      if (this.client === client) {
        this.close(new Fault(503, "broker_unavailable", "Broker connection failed."));
      }
    });
    client.on("disconnected", () => {
      if (this.client === client) {
        this.close(new Fault(503, "broker_disconnected", "Broker disconnected."));
      }
    });
    client.on("reconnect", () => {
      if (this.client !== client || this.closeReason) {
        return;
      }
      this.client = this.createClient();
      const closing = client.disconnect();
      this.retiringClients.add(closing);
      void closing.then(
        () => this.retiringClients.delete(closing),
        () => this.close(new Fault(503, "broker_disconnected", "Broker disconnect failed.")),
      );
      if (this.phase.kind === "connecting") {
        return;
      }
      this.phase = { kind: "new" };
      void this.connect(undefined, true).catch(() => {
        /* connect owns retirement on failure. */
      });
    });
    client.on("message", (from: SessionInfo, message: Message) => this.receive(from, message));
    return client;
  }

  guard(signal?: AbortSignal, acceptedSendId?: string): void {
    try {
      signal?.throwIfAborted();
      const reason = this.closeReason;
      if (reason) {
        throw reason;
      }
      this.authorize();
    } catch (error) {
      if (acceptedSendId !== undefined && error instanceof Fault) {
        throw unconfirmed(error, acceptedSendId);
      }
      throw error instanceof Error ? error : new Error(errorMessage(error));
    }
  }
  private get closeReason(): Fault | undefined {
    switch (this.phase.kind) {
      case "retiring":
      case "retired":
      case "retirement-failed":
        return this.phase.reason;
      case "new":
      case "connecting":
      case "active":
        return undefined;
    }
  }
  authorize(): void {
    if (!this.owner.allowed(this.identity)) {
      throw new Fault(403, "revoked", "Identity is no longer authorized.");
    }
    if (this.expires <= Date.now()) {
      const error = new Fault(403, "certificate_expired", "Client certificate expired.");
      this.close(error);
      throw error;
    }
  }
  private touch(): void {
    clearTimeout(this.lease);
    this.armLease(this.inbox.persistent ? Infinity : IDLE_TIMEOUT);
  }
  private armLease(idle: number): void {
    const due = Math.max(1, Math.min(0x7fffffff, idle, this.expires - Date.now()));
    this.lease = setTimeout(() => {
      if (this.expires <= Date.now()) {
        this.close(new Fault(403, "certificate_expired", "Client certificate expired."));
      } else if (due < idle) {
        // Long certificate lifetimes exceed Node's timer range. Recheck expiry at each slice.
        this.armLease(idle - due);
      } else {
        this.close(new Fault(410, "lease_expired", "Bridge session idle lease expired."));
      }
    }, due);
  }
  begin(): AbortController {
    this.guard();
    if (this.requests.size >= MAX_REQUESTS) {
      throw new Fault(429, "too_many_requests", "Too many concurrent requests for this identity.");
    }
    const controller = new AbortController();
    this.requests.add(controller);
    if (!this.inbox.persistent) {
      this.touch();
    }
    return controller;
  }
  end(controller: AbortController): void {
    this.requests.delete(controller);
  }
  fields(): UnknownRecord {
    return { name: this.identity.name, fingerprint: this.identity.fingerprint256 };
  }

  private async establish(client: IntercomClient): Promise<void> {
    await this.gitRefresh.refresh();
    this.guard();
    const { gitPending: _gitPending, ...gitPresence } = { ...this.gitContext };
    const registration: Omit<SessionInfo, "id"> = {
      name: this.identity.name,
      model: REMOTE_BRIDGE_MODEL,
      ...(this.inbox.persistent ? { durableMailbox: true } : {}),
      cwd: this.identity.cwd,
      ...gitPresence,
      status: "idle",
    };
    await client.connect(registration, this.selfId);
    this.guard();
    if (this.client !== client) {
      await this.establish(this.client);
      return;
    }
    if (client.sessionId !== this.selfId) {
      const fault = new Fault(
        409,
        "identity_in_use",
        "This remote identity is already registered by another connection.",
      );
      this.close(fault);
      throw fault;
    }
    this.gitPresence.seed(registration);
    this.syncGitPresence();
    this.presence();
    log("registered", this.fields());
  }
  get needsConnection(): boolean {
    return this.phase.kind === "new";
  }
  get closing(): boolean {
    return this.closeReason !== undefined;
  }
  async connect(signal?: AbortSignal, handoff = false): Promise<void> {
    this.guard(signal);
    if (this.phase.kind === "new") {
      const task = Promise.resolve()
        .then(() => this.establish(this.client))
        .then(() => {
          if (this.phase.kind === "connecting" && this.phase.task === task) {
            this.phase = { kind: "active" };
          }
          return;
        })
        .catch((error: unknown) => {
          if (this.phase.kind === "connecting" && this.phase.task === task) {
            const failure = handoff
              ? new Fault(503, "broker_disconnected", "Broker disconnected.")
              : error;
            this.close(
              failure instanceof Fault
                ? failure
                : new Fault(
                    503,
                    "broker_unavailable",
                    "Local broker is unavailable; bridge does not start it.",
                  ),
            );
          }
          throw error;
        });
      this.phase = { kind: "connecting", task };
    }
    if (this.phase.kind === "connecting") {
      await (signal === undefined ? this.phase.task : wait(this.phase.task, signal));
    }
    this.guard(signal);
  }
  private cleanupFailed(): void {
    // Never log caught broker details or remove an unsuccessfully retired generation.
    log("session_cleanup", { ...this.fields(), result: "failed" });
  }
  private async retire(
    connecting: Promise<void> | undefined,
    reason: Readonly<Fault>,
  ): Promise<void> {
    // The transport owns late socket acquisition; join it once alongside bridge setup.
    const [, ...disconnected] = await Promise.allSettled([
      connecting,
      this.client.disconnect(),
      ...this.retiringClients,
    ]);
    const disconnectFailed = disconnected.some((result) => result.status === "rejected");
    this.owner.lost(this.identity.fingerprint256, this.releaseInbox());
    if (disconnectFailed) {
      throw new Error("Broker disconnect failed.");
    }
    this.owner.retired(this.identity.fingerprint256, this.generation);
    log("session_closed", { ...this.fields(), result: reason.code });
  }
  close(fault: Readonly<Fault>): void {
    if (this.closeReason) {
      return;
    }
    const connecting = this.phase.kind === "connecting" ? this.phase.task : undefined;
    const task = Promise.resolve().then(async (): Promise<RetirementOutcome> => {
      try {
        await this.retire(connecting, fault);
        this.phase = { kind: "retired", reason: fault };
        return { kind: "retired" };
      } catch {
        this.phase = { kind: "retirement-failed", reason: fault };
        this.cleanupFailed();
        return { kind: "failed" };
      }
    });
    this.phase = { kind: "retiring", reason: fault, task };
    this.gitRefresh.reset();
    clearTimeout(this.lease);
    this.flushEmptyPolls();
    for (const controller of this.requests) {
      controller.abort(fault);
    }
  }
  settled(): Promise<RetirementOutcome> {
    switch (this.phase.kind) {
      case "retiring":
        return this.phase.task;
      case "retired":
        return Promise.resolve({ kind: "retired" });
      case "retirement-failed":
        return Promise.resolve({ kind: "failed" });
      case "new":
      case "connecting":
      case "active":
        return Promise.resolve({ kind: "open" });
    }
  }

  private receive(from: SessionInfo, message: Message): void {
    if (this.closeReason) {
      return;
    }
    try {
      this.guard();
    } catch (error) {
      this.close(
        error instanceof Fault
          ? error
          : new Fault(403, "revoked", "Identity is no longer authorized."),
      );
      return;
    }
    this.storeReceive(from, message);
  }
  private storeReceive(from: SessionInfo, message: Message): void {
    let result: "stored" | "duplicate" | "lost";
    try {
      result = this.inbox.add({ from: withoutMachineKey(from), message });
    } catch {
      log("inbox_overflow", {
        ...this.fields(),
        peer: from.id,
        messageId: message.id,
        result: "storage_failed",
        lossRecorded: false,
      });
      this.close(
        new Fault(
          507,
          "mailbox_storage_failed",
          "Mailbox storage failed; inspect the metadata audit for unrecorded losses.",
        ),
      );
      return;
    }
    if (result !== "duplicate" || !this.inbox.persistent) {
      if (result !== "stored") {
        this.owner.lost(this.identity.fingerprint256);
      }
      this.inboxChanged.abort();
      this.inboxChanged = new AbortController();
    }
    log(result === "lost" ? "inbox_overflow" : "received", {
      ...this.fields(),
      peer: from.id,
      messageId: message.id,
      result: result === "lost" && this.inbox.persistent ? "storage_failed" : result,
    });
    if (result !== "lost") {
      this.owner.mailboxChanged?.();
    }
    this.presence();
  }
  private presence(): void {
    if (this.closeReason) {
      return;
    }
    this.client.updatePresence(this.inbox.presence());
  }
  private syncGitPresence(): void {
    const git = this.gitContext;
    if (git === undefined || this.closeReason || !this.client.isConnected()) {
      return;
    }
    const delta = this.gitPresence.delta(projectPresence(git.cwd, git));
    if (delta !== null) {
      this.client.updatePresence(delta);
    }
  }
  private async brokerRequest<T>(
    signal: AbortSignal,
    request: (client: IntercomClient) => Promise<T>,
  ): Promise<T> {
    await this.connect(signal);
    const client = this.client;
    try {
      return await request(client);
    } catch (error) {
      // Only the ordered reconnect frame replaces this client. All accepted sends
      // precede that barrier; a socket failure with unknown delivery never retries.
      if (
        this.client === client ||
        signal.aborted ||
        (error instanceof SendError &&
          error.outcome.kind === "unconfirmed" &&
          !hasErrorCode(error.cause, BROKER_RECONNECT_CODE))
      ) {
        throw error;
      }
      await this.connect(signal);
      return await request(this.client);
    }
  }
  private async requestRoster<T>(
    signal: AbortSignal,
    request: (client: IntercomClient) => Promise<T>,
  ): Promise<T> {
    this.guard(signal);
    let roster: T;
    try {
      roster = await this.brokerRequest(signal, request);
    } catch (error) {
      cancelled(signal);
      if (hasErrorCode(error, "list_timeout")) {
        throw new Fault(504, "list_timeout", "Broker session list deadline exceeded.");
      }
      throw new Fault(503, "broker_unavailable", "Broker session list failed.");
    }
    this.guard(signal);
    return roster;
  }
  private async target(address: BrokerTarget, signal: AbortSignal): Promise<BrokerTarget> {
    const peers = await this.requestRoster(signal, (client) =>
      client.listSessions(address.exact === true ? address.to : undefined, { signal }),
    );
    const peer = resolveBridgeTarget(peers, address.to, this.selfId, address.exact);
    // Even a scalar alias is pinned once resolved. A second lookup could reach
    // a replacement peer and make the receipt name the wrong recipient.
    return { to: peer.id, exact: true };
  }
  private async readLast(
    operation: Extract<Operation, { readonly route: "POST /v1/last" }>,
    context: RequestContext,
  ): Promise<UnknownRecord> {
    const { signal } = context;
    await this.connect(signal);
    const target = await this.target(operation, signal);
    context.onPeer(target.to);
    this.guard(signal);
    const timedOut = () => new Fault(504, "list_timeout", "Broker history read deadline exceeded.");
    const result = await this.brokerRequest(signal, (client) =>
      wait(client.last(target, operation.query, signal), signal),
    ).catch((error: unknown) => {
      cancelled(signal);
      if (
        hasErrorCode(error, "list_timeout") ||
        (error instanceof Error && error.message === LAST_MESSAGE_TIMEOUT_ERROR)
      ) {
        throw timedOut();
      }
      throw new Fault(503, "broker_unavailable", "Broker history read failed.");
    });
    this.guard(signal);
    if ("error" in result && result.error === LAST_MESSAGE_TIMEOUT_ERROR) {
      throw timedOut();
    }
    return "error" in result
      ? { ...result }
      : { ...result, session: withoutMachineKey(result.session) };
  }
  async send(
    target: string | BrokerTarget,
    message: string,
    context: RequestContext,
    options: SendOptions = {},
  ): Promise<SendResult> {
    await this.connect(context.signal);
    const { signal, requestId } = context;
    const peer = typeof target === "string" ? target : target.to;
    context.onPeer(peer);
    this.guard(signal);
    const id = options.messageId ?? randomUUID();
    log("send", { ...this.fields(), requestId, peer, messageId: id, result: "attempt" });
    let result: SendResult;
    try {
      result = await this.brokerRequest(signal, (client) => {
        this.guard(signal);
        return client.send(target, { text: message, ...options, messageId: id }, signal);
      });
    } catch (error) {
      if (!(error instanceof SendError)) {
        cancelled(signal);
        throw error;
      }
      if (error.outcome.kind === "not-sent") {
        cancelled(signal);
        const fault = new Fault(
          503,
          "broker_unavailable",
          "Local broker was unavailable; message was not sent.",
          { id, deliveryUnknown: false, accepted: false, delivered: false },
        );
        if (!this.client.isConnected()) {
          this.close(fault);
        }
        throw fault;
      }
      const reason: unknown = signal.reason;
      const fault =
        reason instanceof Fault
          ? reason
          : new Fault(
              504,
              "send_unconfirmed",
              "Broker acknowledgement was not received; delivery is unknown. Do not automatically retry.",
            );
      // An expired acknowledgement only leaves this send unconfirmed. The
      // socket's error/disconnect handlers own transport-wide retirement.
      throw unconfirmed(fault, id);
    }
    this.guard(signal, result.accepted ? id : undefined);
    log("send_result", {
      ...this.fields(),
      requestId,
      peer,
      messageId: id,
      result: result.accepted ? "accepted" : "rejected",
    });
    if (!result.accepted) {
      throw new Fault(409, "delivery_failed", result.reason ?? "Broker rejected delivery.", {
        id,
        accepted: false,
        delivered: false,
      });
    }
    return result;
  }
  private async readInbox(
    operation: Extract<Operation, { readonly route: "GET /v1/inbox" }>,
    context: RequestContext,
  ): Promise<UnknownRecord> {
    const read = (): ReturnType<Mailbox["page"]> & UnknownRecord => ({
      ...this.inbox.page(operation.after, operation.limit),
      ...this.inbox.status(this.owner.losses(this.identity.fingerprint256)),
    });
    const deadline = performance.now() + operation.waitMs;
    let initialLosses: unknown;
    for (;;) {
      // Subscribe to the post-commit signal before rereading the authoritative cursor page.
      const signal = AbortSignal.any([this.inboxChanged.signal, context.signal]);
      const page = read();
      if (initialLosses === undefined) {
        initialLosses = page["lostMessages"];
      }
      const remaining = deadline - performance.now();
      if (page.messages.length > 0 || page["lostMessages"] !== initialLosses) {
        return page;
      }
      if (remaining <= 0) {
        if (operation.waitMs > 0) {
          context.onEmptyInboxTimeout();
        }
        return page;
      }
      try {
        // A nonmatching commit must rearm the same cursor, not start parallel readers.
        await delay(remaining, undefined, { signal });
      } catch (error) {
        if (!signal.aborted) {
          throw error;
        }
      }
      this.guard(context.signal);
    }
  }
  countEmptyPoll(): void {
    this.emptyPolls++;
    this.summaryTimer ??= setTimeout(() => this.flushEmptyPolls(), 15 * 60 * 1000);
  }
  private flushEmptyPolls(): void {
    clearTimeout(this.summaryTimer);
    this.summaryTimer = undefined;
    if (this.emptyPolls > 0) {
      log("inbox_wait_summary", { ...this.fields(), count: this.emptyPolls });
      this.emptyPolls = 0;
    }
  }
  async execute(operation: Operation, context: RequestContext): Promise<UnknownRecord> {
    this.guard(context.signal);
    if (operation.route === "POST /v1/last") {
      try {
        return await this.readLast(operation, context);
      } catch (error) {
        if (hasErrorCode(error, "broker_disconnected")) {
          throw new Fault(503, "broker_unavailable", "Broker history read failed.");
        }
        throw error;
      }
    }
    if (operation.route === "GET /v1/inbox" || operation.route === "POST /v1/ack") {
      // Durable reads/acks remain available while the local broker is down.
      if (!this.inbox.persistent) {
        await this.connect(context.signal);
      }
      if (operation.route === "POST /v1/ack") {
        const result = this.inbox.ack(operation.ids);
        this.owner.mailboxChanged?.();
        this.presence();
        return result;
      }
      return this.readInbox(operation, context);
    }
    await this.connect(context.signal);
    switch (operation.route) {
      case "POST /v1/register":
        return { sessionId: this.client.sessionId, name: this.identity.name };
      case "GET /v1/list": {
        await this.gitRefresh.wait(context.signal);
        const { signal } = context;
        const { sessions, recovery } = await this.requestRoster(signal, async (client) =>
          operation.recovery === 1
            ? await client.discoverSessions({ signal })
            : { sessions: await client.listSessions(undefined, { signal }), recovery: undefined },
        );
        return {
          sessionId: this.client.sessionId,
          sessions: bridgeSessionList(sessions, recovery !== undefined),
          ...(recovery === undefined ? {} : { recovery }),
        };
      }
      case "POST /v1/send": {
        const target = await this.target(operation, context.signal);
        const receipt = await this.send(target, operation.message, context, {
          messageId: operation.messageId,
        });
        return { ...receipt, recipient: target.to };
      }
    }
  }
}
