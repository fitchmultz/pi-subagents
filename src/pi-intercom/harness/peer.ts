import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { join } from "node:path";
import type { Completion } from "../../agent/notifications.ts";
import { resolveAgentDir } from "../agent-dir.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import type { WakeResult } from "../../shared/parking.ts";
import { IntercomClient } from "../broker/client.ts";
import type { NativeReadQuery } from "../broker/last.ts";
import { connectOrSpawnBroker } from "../broker/spawn.ts";
import type { IntercomConfig } from "../config.ts";
import { RemoteDevices } from "../devices.ts";
import { readLastMessage } from "../last-message.ts";
import { normalizeLine, previewText } from "../message-format.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { projectPresence, ProjectGitRefresh } from "../project-presence.ts";
import type { SessionGitContext } from "../session-targets.ts";
import { PresenceDeduper, type IntercomTransport, type PresencePatch } from "../transport.ts";
import {
  isLastMessageQuery,
  LAST_MESSAGE_PAGE_LIMIT,
  type LastMessageQuery,
  type LastMessageResult,
  type Message,
  type SessionInfo,
} from "../types.ts";
import { asError, MAX_TURN_ERROR_LENGTH } from "../validation.ts";
import type { ExternalAgentOwner, ExternalNoticeCallbacks } from "./agent-runs.ts";
import {
  defaultExternalModelLabel,
  defaultExternalPeerName,
  formatExternalAgentNotice,
  formatExternalInboundMessage,
  formatExternalInboundTitle,
  hasVisibleText,
  MAX_EXTERNAL_PEER_NAME_LENGTH,
  sliceLastPage,
} from "./delivery.ts";
import { InboundQueue, MAX_QUEUED_INBOUND } from "./inbound-queue.ts";
import {
  executeExternalIntercomTool,
  type ExternalToolPeer,
  type ReportToolProgress,
} from "./peer-tools.ts";
import {
  externalPeerId,
  harnessDisplayLabel,
  type HarnessKind,
  type WakeDeliveryResult,
} from "./types.ts";

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;

interface LastRequest {
  readonly requestId: string;
  readonly query: NativeReadQuery;
  readonly parked?: SessionInfo | undefined;
}

export interface ExternalPeerWakeContext {
  readonly isIdle: boolean;
  readonly isAgentNotice: boolean;
}

export interface ExternalPeerAdapter {
  readonly harness: HarnessKind;
  readonly formatModel?: ((modelName: string | undefined) => string) | undefined;
  readonly defaultName?: ((cwd: string) => string) | undefined;
  readonly wakeStatusNote: (sessionId: string) => string;
  readonly deliverWake: (
    sessionId: string,
    title: string,
    text: string,
    context: ExternalPeerWakeContext,
  ) => Promise<WakeDeliveryResult>;
  readonly readLastMessage: (
    sessionId: string,
    transcriptPath: string | undefined,
    session: SessionInfo,
    query: LastMessageQuery,
  ) => LastMessageResult | Promise<LastMessageResult>;
}

export interface ExternalPeerInit {
  readonly cwd: string;
  readonly transcriptPath?: string | undefined;
  readonly modelName?: string | undefined;
  readonly title?: string | undefined;
  readonly initialStatus?: string | undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

export class ExternalPeer {
  readonly harness: HarnessKind;
  readonly sessionId: string;
  readonly peerId: string;
  private readonly label: string;
  private readonly adapter: ExternalPeerAdapter;
  private readonly agentBaseDir: string;
  private readonly config: IntercomConfig;
  private readonly devices: RemoteDevices;
  private readonly inboundQueue = new InboundQueue();
  private readonly unrecordedNotices = new Set<string>();
  private agents: ExternalAgentOwner | null = null;
  private agentsLoading: Promise<ExternalAgentOwner> | null = null;
  private readonly wakes = new Map<string, AbortController>();
  private readonly startedAt = Date.now();
  private client: IntercomClient | null = null;
  private readonly presence = new PresenceDeduper();
  private connecting: Promise<IntercomTransport> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private pendingInbound = 0;
  private readonly pendingMail = new Set<string>();
  private inboundDelivery = Promise.resolve();
  private activeOperations = 0;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private cwd: string;
  private transcriptPath?: string | undefined;
  private modelName?: string | undefined;
  private title?: string | undefined;
  private status: string;
  private workingOn?: string | undefined;
  private workingOnUpdatedAt?: number | undefined;
  private lastIntercomActivity?: number | undefined;
  private cachedReply?:
    | { readonly entryId: string; readonly text: string; latest: boolean }
    | undefined;
  private cachedError?: { readonly entryId: string; readonly error: string } | undefined;

  private gitContext?: SessionGitContext | undefined;
  private readonly gitRefresh = new ProjectGitRefresh({
    cwd: () => (this.closed ? undefined : this.cwd),
    context: () => this.gitContext,
    publish: (git) => {
      this.gitContext = git;
      this.syncPresence();
    },
  });

  constructor(
    sessionId: string,
    config: IntercomConfig,
    adapter: ExternalPeerAdapter,
    initial: ExternalPeerInit,
  ) {
    this.harness = adapter.harness;
    this.label = harnessDisplayLabel(adapter.harness);
    this.sessionId = sessionId;
    this.peerId = externalPeerId(adapter.harness, sessionId);
    this.config = config;
    this.adapter = adapter;
    this.cwd = initial.cwd;
    this.transcriptPath = initial.transcriptPath;
    this.modelName = initial.modelName;
    this.title = normalizeLine(initial.title)?.slice(0, MAX_EXTERNAL_PEER_NAME_LENGTH);
    this.status = initial.initialStatus ?? "idle";
    this.devices = new RemoteDevices(config, false);
    const agentDir = resolveAgentDir();
    this.agentBaseDir = join(agentDir, "sessions", "agent-runs", this.peerId);
  }

  private ensureAgents(): Promise<ExternalAgentOwner> {
    if (this.closed) {
      return Promise.reject(new Error(`${this.label} intercom peer is closed.`));
    }
    if (this.agents !== null) {
      return Promise.resolve(this.agents);
    }
    this.agentsLoading ??= import("./agent-runs.ts")
      .then(async ({ ExternalAgentOwner: Owner }) => {
        const owner = new Owner({
          harness: this.harness,
          sessionId: this.sessionId,
          owner: this.peerId,
          cwd: () => this.cwd,
          deliverNotice: (notice, callbacks) => this.deliverAgentNotice(notice, callbacks),
        });
        if (this.isClosed()) {
          await owner.close().catch(() => {
            // Ignore cleanup errors when peer closed while loading agent-runs.
          });
          throw new Error(`${this.label} intercom peer is closed.`);
        }
        this.agents = owner;
        return owner;
      })
      .finally(() => {
        this.agentsLoading = null;
      });
    return this.agentsLoading;
  }

  get currentStatus(): string {
    return this.status;
  }

  get currentCwd(): string {
    return this.cwd;
  }

  isClosed(): boolean {
    return this.closed;
  }

  get isIdle(): boolean {
    return this.status === "idle";
  }

  get hasTitle(): boolean {
    return this.title !== undefined;
  }

  get queue(): InboundQueue {
    return this.inboundQueue;
  }

  get canRetireWhenIdle(): boolean {
    return (
      this.isIdle &&
      !this.inboundQueue.hasPending &&
      this.pendingInbound === 0 &&
      this.unrecordedNotices.size === 0 &&
      this.activeOperations === 0 &&
      this.wakes.size === 0 &&
      this.agentsLoading === null &&
      this.agents?.hasActiveWork() !== true
    );
  }

  start(): void {
    if (this.closed) {
      return;
    }
    if (fs.existsSync(this.agentBaseDir)) {
      void this.ensureAgents()
        .then((agents) => agents.resumeIfPresent())
        .catch(() => {
          // Best-effort resume; tool calls report errors directly.
        });
    }
    void this.ensureConnected().catch(() => {
      this.scheduleReconnect();
    });
  }

  private displayName(): string {
    if (this.title !== undefined) {
      return this.title;
    }
    return this.adapter.defaultName
      ? this.adapter.defaultName(this.cwd)
      : defaultExternalPeerName(this.harness, this.cwd);
  }

  private formattedModel(): string {
    return this.adapter.formatModel
      ? this.adapter.formatModel(this.modelName)
      : defaultExternalModelLabel(this.harness, this.modelName);
  }

  private registration(): Omit<SessionInfo, "id"> {
    const git = this.gitContext?.cwd === this.cwd ? this.gitContext : undefined;
    return {
      name: this.displayName(),
      rootSessionId: this.peerId,
      cwd: this.cwd,
      model: this.formattedModel(),
      ...(git !== undefined ? git : {}),
      ...(this.workingOn !== undefined ? { workingOn: this.workingOn } : {}),
      ...(this.workingOn !== undefined && this.workingOnUpdatedAt !== undefined
        ? { workingOnUpdatedAt: this.workingOnUpdatedAt }
        : {}),
      status: this.status,
      startedAt: this.startedAt,
      ...(this.lastIntercomActivity !== undefined
        ? { lastIntercomActivity: this.lastIntercomActivity }
        : {}),
      ...(this.cachedError !== undefined ? { lastTurnError: this.cachedError.error } : {}),
    };
  }

  private sessionSnapshot(): SessionInfo {
    return {
      id: this.client?.sessionId ?? this.peerId,
      ...this.registration(),
    };
  }

  private markActivity(): void {
    this.lastIntercomActivity = Date.now();
  }

  syncPresence(): void {
    if (this.closed || !this.client || !this.client.isConnected()) {
      return;
    }
    const patch: PresencePatch = {
      name: this.displayName(),
      model: this.formattedModel(),
      status: this.status,
      startedAt: this.startedAt,
      ...(this.lastIntercomActivity !== undefined
        ? { lastIntercomActivity: this.lastIntercomActivity }
        : {}),
      workingOn: this.workingOn ?? null,
      workingOnUpdatedAt: this.workingOnUpdatedAt ?? null,
      lastTurnError: this.cachedError?.error ?? null,
      ...projectPresence(this.cwd, this.gitContext),
    };
    const delta = this.presence.delta(patch);
    if (delta !== null) {
      this.client.updatePresence(delta);
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private scheduleReconnect(immediate = false): void {
    if (this.closed || this.reconnectTimer !== null || this.connecting !== null) {
      return;
    }
    if (immediate) {
      this.reconnectAttempt = 0;
    }
    const delayMs = immediate
      ? 0
      : (RECONNECT_DELAYS_MS[Math.min(this.reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ??
        30000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) {
        return;
      }
      this.reconnectAttempt += 1;
      void this.ensureConnected().catch(() => {
        this.scheduleReconnect();
      });
    }, delayMs);
    this.reconnectTimer.unref();
  }

  private createClient(): IntercomClient {
    const next = new IntercomClient(
      {
        sendTimeoutMs: this.config.sendTimeoutMs,
        listTimeoutMs: this.config.listTimeoutMs,
      },
      () => MAX_QUEUED_INBOUND - this.pendingMail.size,
    );
    next.on("message", (from: SessionInfo, message: Message) => {
      this.handleIncomingMessage(from, message);
    });
    next.on("last_request", (request: LastRequest) => this.handleLastRequest(next, request));
    next.on("wake", (peer: string) => {
      if (this.client === next && (this.agents !== null || fs.existsSync(this.agentBaseDir))) {
        void this.ensureAgents()
          .then((agents) => agents.wakeParked(peer))
          .catch(() => {
            // Old brokers cannot receive wake outcomes.
          });
      }
    });
    next.on("wake_request", (peer: string, requestId: string) => {
      this.handleWakeRequest(next, peer, requestId);
    });
    next.on("wake_registered", (requestId: string) => {
      if (this.client === next) {
        this.wakes.get(requestId)?.abort();
      }
    });
    next.on("wakes_interrupted", () => {
      if (this.client === next) {
        this.cancelWakes();
      }
    });
    next.on("disconnected", (_error: Error, planned: boolean) => {
      if (this.client !== next) {
        return;
      }
      this.cancelWakes();
      this.client = null;
      this.presence.reset();
      this.scheduleReconnect(planned);
    });
    next.on("error", () => {
      // Disconnected event owns reconnect recovery.
    });
    return next;
  }

  private cancelWakes(): void {
    for (const wake of this.wakes.values()) {
      wake.abort();
    }
    this.wakes.clear();
  }

  private handleWakeRequest(next: IntercomClient, peer: string, requestId: string): void {
    if (this.closed || this.client !== next) {
      return;
    }
    if (this.agents === null && !fs.existsSync(this.agentBaseDir)) {
      next.respondWake(requestId, {
        status: "failed",
        reason: "No active agent runtime owns this parked child.",
      });
      return;
    }
    const registered = new AbortController();
    this.wakes.set(requestId, registered);
    void this.ensureAgents()
      .then((agents) => agents.wakeParked(peer, registered.signal))
      .catch((error: unknown): WakeResult => ({
        status: "failed",
        reason: asError(error).message,
      }))
      .then((result) => {
        if (this.client === next && !registered.signal.aborted) {
          next.respondWake(requestId, result);
        }
      })
      .finally(() => {
        if (this.wakes.get(requestId) === registered) {
          this.wakes.delete(requestId);
        }
      })
      .catch(() => {
        // A lost broker transport retains the input for the next registration.
      });
  }

  async ensureConnected(): Promise<IntercomTransport> {
    if (this.closed) {
      throw new Error(`${this.label} intercom peer is closed.`);
    }
    if (this.client?.isConnected() === true) {
      return this.client;
    }
    if (this.connecting) {
      return await this.connecting;
    }
    const attempt = this.connectOnce();
    this.connecting = attempt;
    let connected: IntercomTransport;
    try {
      connected = await attempt;
    } catch (error) {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
      if (!this.isClosed()) {
        this.scheduleReconnect();
      }
      throw error;
    }
    if (this.connecting === attempt) {
      this.connecting = null;
    }
    this.clearReconnectTimer();
    return connected;
  }

  private async discardClient(client: IntercomClient): Promise<void> {
    if (this.client === client) {
      this.cancelWakes();
      this.client = null;
      this.presence.reset();
    }
    await client.disconnect().catch(() => {
      // Ignore cleanup failures for a failed connection attempt.
    });
  }

  private async connectOrSpawn(registration: Omit<SessionInfo, "id">): Promise<IntercomClient> {
    return await connectOrSpawnBroker(this.config.brokerCommand, this.config.brokerArgs, {
      create: () => {
        const client = this.createClient();
        // A parked wake can follow registered in the very same socket read.
        this.client = client;
        return client;
      },
      connect: (client) => client.connect(registration, this.peerId),
      discard: (client) => this.discardClient(client),
      isCurrent: (client) => this.client === client,
    });
  }

  private async connectOnce(): Promise<IntercomTransport> {
    await this.gitRefresh.refresh();
    if (this.isClosed()) {
      throw new Error(`${this.label} intercom peer is closed.`);
    }
    const registration = this.registration();
    const next = await this.connectOrSpawn(registration);
    try {
      if (this.isClosed()) {
        throw new Error(`${this.label} intercom peer is closed.`);
      }
      if (this.client !== next || !next.isConnected()) {
        throw new Error("Intercom disconnected during registration.");
      }
      this.presence.seed(registration);
      this.reconnectAttempt = 0;
      this.syncPresence();
      return next;
    } catch (error) {
      await this.discardClient(next);
      throw asError(error);
    }
  }

  private handleIncomingMessage(from: SessionInfo, message: Message): void {
    if (this.closed) {
      return;
    }
    if (this.pendingMail.has(message.id) || !this.inboundQueue.remember(message.id)) {
      this.client?.releaseMessageSlots(1);
      return;
    }
    this.pendingMail.add(message.id);
    this.pendingInbound += 1;
    this.inboundDelivery = this.inboundDelivery
      .then(() => this.deliverIncomingMessage(from, message))
      .catch(() => {
        // Malformed messages cannot strand later deliveries or their pending count.
        this.inboundQueue.forget(message.id);
        this.releaseMail(message.id);
      })
      .finally(() => {
        this.pendingInbound -= 1;
      });
  }

  private releaseMail(id: string): void {
    if (this.pendingMail.delete(id) && !this.closed) {
      this.client?.releaseMessageSlots(1);
    }
  }

  private async deliverIncomingMessage(from: SessionInfo, message: Message): Promise<void> {
    if (this.isClosed()) {
      return;
    }
    this.markActivity();
    const formatted = formatExternalInboundMessage(from, message);
    const title = formatExternalInboundTitle(from);
    try {
      const delivery = await this.adapter.deliverWake(this.sessionId, title, formatted, {
        isIdle: this.isIdle,
        isAgentNotice: false,
      });
      if (delivery.ok) {
        this.releaseMail(message.id);
        return;
      }
    } catch {
      // The hook queue is the fallback when the native wake transport rejects.
    }
    // Keep ownership in the serialized delivery until the hook queue accepts it.
    const callbacks = { onDrain: () => this.releaseMail(message.id) };
    while (
      !this.isClosed() &&
      this.inboundQueue.enqueue(message.id, formatted, callbacks) === "full"
    ) {
      await this.inboundQueue.waitForCapacity();
    }
  }

  private commitAgentNotice(key: string, callbacks: ExternalNoticeCallbacks): void {
    if (callbacks.commit()) {
      this.unrecordedNotices.delete(key);
    } else {
      this.unrecordedNotices.add(key);
    }
  }

  private async deliverAgentNotice(
    notice: Completion,
    callbacks: ExternalNoticeCallbacks,
  ): Promise<void> {
    if (this.isClosed()) {
      callbacks.release();
      return;
    }
    const key = `agent-notice:${notice.id}`;
    if (this.unrecordedNotices.has(key)) {
      this.commitAgentNotice(key, callbacks);
      return;
    }
    if (!this.inboundQueue.remember(key)) {
      callbacks.release();
      return;
    }
    this.pendingInbound += 1;
    try {
      const formatted = formatExternalAgentNotice(notice);
      let delivery: WakeDeliveryResult;
      try {
        delivery = await this.adapter.deliverWake(this.sessionId, formatted.title, formatted.text, {
          isIdle: this.isIdle,
          isAgentNotice: true,
        });
      } catch (error) {
        this.inboundQueue.forget(key);
        callbacks.release();
        throw error;
      }
      if (delivery.ok) {
        if (!this.isClosed()) {
          this.commitAgentNotice(key, callbacks);
        } else {
          callbacks.release();
        }
        return;
      }
      if (this.isClosed()) {
        this.inboundQueue.forget(key);
        callbacks.release();
        return;
      }
      const result = this.inboundQueue.enqueue(key, formatted.text, {
        onDrain: () => this.commitAgentNotice(key, callbacks),
        onEvict: callbacks.release,
      });
      if (result === "full") {
        // The completion scanner owns retries for notices that have not been admitted.
        this.inboundQueue.forget(key);
        callbacks.release();
      }
    } finally {
      this.pendingInbound -= 1;
    }
  }

  private respondParkedLast(
    active: IntercomClient,
    requestId: string,
    parked: SessionInfo,
    query: Exclude<NativeReadQuery, { readonly messageId: string }>,
  ): void {
    if (this.agents === null && !fs.existsSync(this.agentBaseDir)) {
      active.respondLast(requestId, { error: "Parked session history is unavailable." });
      return;
    }
    this.activeOperations += 1;
    void this.ensureAgents()
      .then((agents) => agents.parkedHistory(parked))
      .then((history) =>
        history
          ? readLastMessage(history, parked, query)
          : { error: "Parked session history is unavailable." },
      )
      .catch((error: unknown) => ({ error: asError(error).message }))
      .then((result) => {
        active.respondLast(requestId, result);
      })
      .catch(() => {
        // The requester's broker timeout reports a lost transport.
      })
      .finally(() => {
        this.activeOperations -= 1;
      });
  }

  private async resolveLastResponse(
    session: SessionInfo,
    query: LastMessageQuery,
  ): Promise<LastMessageResult> {
    const cached = this.cachedReply;
    const latestTurnError = query.entryId === undefined ? this.cachedError : undefined;
    if (
      cached &&
      (query.entryId === undefined ? cached.latest : query.entryId === cached.entryId)
    ) {
      return sliceLastPage({
        session,
        entryId: cached.entryId,
        fullText: cached.text,
        offset: query.offset ?? 0,
        limit: query.limit ?? LAST_MESSAGE_PAGE_LIMIT,
        latestTurnError,
      });
    }
    const result = await this.adapter.readLastMessage(
      this.sessionId,
      this.transcriptPath,
      session,
      query,
    );
    if (latestTurnError && !("error" in result) && !result.latestTurnError) {
      return { ...result, latestTurnError };
    }
    return result;
  }

  private handleLastRequest(active: IntercomClient, request: LastRequest): void {
    if (this.closed || this.client !== active) {
      active.respondLast(request.requestId, { error: "Intercom runtime no longer active" });
      return;
    }
    if ("messageId" in request.query) {
      active.respondLast(request.requestId, { error: "publication_unavailable" });
      return;
    }
    if (!isLastMessageQuery(request.query)) {
      active.respondLast(request.requestId, {
        error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
      });
      return;
    }
    if (request.parked) {
      this.respondParkedLast(active, request.requestId, request.parked, request.query);
      return;
    }
    this.activeOperations += 1;
    void this.resolveLastResponse(this.sessionSnapshot(), request.query)
      .then((result) => {
        if (this.client === active) {
          active.respondLast(request.requestId, result);
        }
      })
      .catch((error: unknown) => {
        if (this.client === active) {
          active.respondLast(request.requestId, { error: asError(error).message });
        }
      })
      .finally(() => {
        this.activeOperations -= 1;
      });
  }

  updateTitle(title: string | undefined): void {
    const normalized = normalizeLine(title)?.slice(0, MAX_EXTERNAL_PEER_NAME_LENGTH);
    if (normalized === undefined || normalized === this.title) {
      return;
    }
    this.title = normalized;
    this.syncPresence();
  }

  updateMetadata(update: {
    readonly cwd?: string | undefined;
    readonly transcriptPath?: string | undefined;
    readonly modelName?: string | undefined;
    readonly title?: string | undefined;
  }): void {
    let changed = false;
    const nextCwd = nonEmpty(update.cwd);
    if (nextCwd !== undefined && nextCwd !== this.cwd) {
      this.cwd = nextCwd;
      this.gitContext = undefined;
      changed = true;
    }
    if (nextCwd !== undefined) {
      this.gitRefresh.refresh().catch(() => {
        // Metadata updates do not wait on Git.
      });
    }
    const nextTranscript = nonEmpty(update.transcriptPath);
    if (nextTranscript !== undefined) {
      this.transcriptPath = nextTranscript;
    }
    const nextModel = nonEmpty(update.modelName);
    if (nextModel !== undefined && nextModel !== this.modelName) {
      this.modelName = nextModel;
      changed = true;
    }
    const nextTitle = normalizeLine(update.title)?.slice(0, MAX_EXTERNAL_PEER_NAME_LENGTH);
    if (nextTitle !== undefined && nextTitle !== this.title) {
      this.title = nextTitle;
      changed = true;
    }
    if (changed) {
      this.syncPresence();
    }
  }

  setStatus(status: string): void {
    if (status === this.status) {
      return;
    }
    this.status = status;
    this.syncPresence();
  }

  clearWorkingOn(): void {
    if (this.workingOn === undefined && this.workingOnUpdatedAt === undefined) {
      return;
    }
    this.workingOn = undefined;
    this.workingOnUpdatedAt = undefined;
    this.syncPresence();
  }

  recordCompletedReply(text: string | undefined, entryId?: string): void {
    const hadError = this.cachedError !== undefined;
    this.cachedError = undefined;
    if (text !== undefined && hasVisibleText(text)) {
      this.cachedReply = {
        entryId: entryId ?? `stop-${randomUUID()}`,
        text,
        latest: true,
      };
    } else if (this.harness === "codex" && this.cachedReply !== undefined) {
      // Still answer explicit pins, but only live history knows the new reply.
      this.cachedReply.latest = false;
    }
    if (hadError) {
      this.syncPresence();
    }
  }

  recordTurnError(error: string | undefined, entryId?: string): void {
    const sanitized = previewText(error, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed";
    this.cachedError = {
      entryId: entryId ?? `error-${randomUUID()}`,
      error: sanitized,
    };
    this.syncPresence();
  }

  clearTurnError(): void {
    if (this.cachedError === undefined) {
      return;
    }
    this.cachedError = undefined;
    this.syncPresence();
  }

  deliverQueuedWake(): void {
    if (this.closed) {
      return;
    }
    const batch = this.inboundQueue.take();
    if (!batch) {
      return;
    }
    void this.adapter
      .deliverWake(this.sessionId, "Intercom", batch.text, {
        isIdle: this.isIdle,
        isAgentNotice: false,
      })
      .then((delivery) => {
        if (delivery.ok) {
          batch.commit();
        } else {
          batch.rollback();
        }
      })
      .catch(batch.rollback);
  }

  async executeTool(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
    onProgress?: ReportToolProgress,
  ): Promise<ToolResultLike> {
    this.activeOperations += 1;
    try {
      const toolPeer: ExternalToolPeer = {
        ensureConnected: async () => {
          const active = await this.ensureConnected();
          if (params.action === "list" || params.action === "status") {
            await this.gitRefresh.wait(signal);
          }
          return active;
        },
        devices: this.devices,
        wakeStatusNote: () => this.adapter.wakeStatusNote(this.sessionId),
        queuedInboundCount: () => this.inboundQueue.length,
        setWorkingOn: (value) => {
          this.workingOn = value;
          this.workingOnUpdatedAt = value === undefined ? undefined : Date.now();
          this.syncPresence();
        },
        markActivity: () => this.markActivity(),
        syncPresence: () => this.syncPresence(),
        senderInfo: () => this.sessionSnapshot(),
      };
      return await executeExternalIntercomTool(toolPeer, params, signal, onProgress);
    } finally {
      this.activeOperations -= 1;
    }
  }

  async executeDelegate(
    params: DelegateInput,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    this.activeOperations += 1;
    try {
      const agents = await this.ensureAgents();
      return await agents.delegate(params, signal);
    } finally {
      this.activeOperations -= 1;
    }
  }

  async executeAgentRuns(params: RunsInput, signal?: AbortSignal): Promise<ToolResultLike> {
    this.activeOperations += 1;
    try {
      const agents = await this.ensureAgents();
      return await agents.runs(params, signal);
    } finally {
      this.activeOperations -= 1;
    }
  }

  close(): Promise<void> {
    this.closePromise ??= this.shutdown();
    return this.closePromise;
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    this.clearReconnectTimer();
    this.cancelWakes();
    this.inboundQueue.clear();
    this.pendingMail.clear();
    this.unrecordedNotices.clear();
    this.gitRefresh.reset();
    const connecting = this.connecting;
    this.connecting = null;
    const agentsLoading = this.agentsLoading;
    await Promise.allSettled([
      connecting,
      agentsLoading,
      this.agents?.close(),
      this.inboundDelivery,
    ]);
    if (this.client) {
      await this.client.disconnect().catch(() => {
        // Ignore broker disconnect errors on shutdown.
      });
      this.client = null;
      this.presence.reset();
    }
  }
}
