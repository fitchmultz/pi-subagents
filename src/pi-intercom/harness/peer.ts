import * as fs from "node:fs";
import { basename, join, resolve } from "node:path";
import type { Completion } from "../../agent/notifications.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import type { WakeResult } from "../../shared/parking.ts";
import { getPiAgentDir } from "../agent-dir.ts";
import { IntercomClient } from "../broker/client.ts";
import type { NativeReadQuery } from "../broker/last.ts";
import { spawnBrokerIfNeeded } from "../broker/spawn.ts";
import type { IntercomConfig } from "../config.ts";
import { RemoteDevices } from "../devices.ts";
import { readLastMessage } from "../last-message.ts";
import { normalizeLine, previewText } from "../message-format.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import {
  formatSessionTarget,
  resolveSessionGitContext,
  type SessionGitContext,
} from "../session-targets.ts";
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
  formatExternalAgentNotice,
  formatExternalInboundMessage,
  formatExternalInboundTitle,
  sliceLastPage,
} from "./delivery.ts";
import { InboundQueue, type PendingInboundBatch } from "./inbound-queue.ts";
import { executeExternalIntercomTool, type ExternalToolPeer } from "./peer-tools.ts";
import {
  externalPeerId,
  harnessDisplayLabel,
  type HarnessKind,
  type WakeDeliveryResult,
} from "./types.ts";

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;
const MAX_NAME_LENGTH = 64;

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
  ) => LastMessageResult;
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

function defaultFormatModel(harness: HarnessKind, modelName: string | undefined): string {
  const normalized = normalizeLine(modelName);
  if (normalized === undefined || normalized.toLowerCase() === "auto") {
    return harness;
  }
  return `${harness} (${normalized})`;
}

function defaultPeerName(harness: HarnessKind, cwd: string): string {
  const base = normalizeLine(basename(cwd.replace(/\/+$/, "")));
  if (base === undefined) {
    return harness;
  }
  return `${harness}-${base}`.slice(0, MAX_NAME_LENGTH);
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
  private closed = false;
  private cwd: string;
  private transcriptPath?: string | undefined;
  private modelName?: string | undefined;
  private title?: string | undefined;
  private status: string;
  private workingOn?: string | undefined;
  private workingOnUpdatedAt?: number | undefined;
  private lastIntercomActivity?: number | undefined;
  private lastTurnError?: string | undefined;
  private cachedReply?: { readonly entryId: string; readonly text: string } | undefined;
  private cachedError?: { readonly entryId: string; readonly error: string } | undefined;
  private replyCounter = 0;
  private gitContext?: SessionGitContext | undefined;
  private gitRefresh: AbortController | null = null;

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
    this.title = normalizeLine(initial.title)?.slice(0, MAX_NAME_LENGTH);
    this.status = initial.initialStatus ?? "idle";
    this.devices = new RemoteDevices(config, false);
    this.agentBaseDir = join(resolve(getPiAgentDir()), "sessions", "agent-runs", this.peerId);
  }

  private ensureAgents(): Promise<ExternalAgentOwner> {
    if (this.agents !== null) {
      return Promise.resolve(this.agents);
    }
    this.agentsLoading ??= import("./agent-runs.ts")
      .then(({ ExternalAgentOwner: Owner }) => {
        const owner = new Owner({
          harness: this.harness,
          sessionId: this.sessionId,
          owner: this.peerId,
          cwd: () => this.cwd,
          deliverNotice: (notice, callbacks) => this.deliverAgentNotice(notice, callbacks),
        });
        if (this.closed) {
          void owner.close().catch(() => {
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

  get isIdle(): boolean {
    return this.status === "idle";
  }

  get queue(): InboundQueue {
    return this.inboundQueue;
  }

  get canRetireWhenIdle(): boolean {
    return (
      this.isIdle &&
      this.inboundQueue.length === 0 &&
      this.pendingInbound === 0 &&
      this.agentsLoading === null &&
      this.agents?.hasActiveWork() !== true
    );
  }

  private isClosed(): boolean {
    return this.closed;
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
      : defaultPeerName(this.harness, this.cwd);
  }

  private formattedModel(): string {
    return this.adapter.formatModel
      ? this.adapter.formatModel(this.modelName)
      : defaultFormatModel(this.harness, this.modelName);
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
      ...(this.lastTurnError !== undefined ? { lastTurnError: this.lastTurnError } : {}),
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

  private gitPresence() {
    const git = this.gitContext?.cwd === this.cwd ? this.gitContext : undefined;
    if (git === undefined) {
      return {};
    }
    return {
      cwd: git.cwd,
      projectId: git.projectId,
      gitRepo: git.gitRepo ?? null,
      gitBranch: git.gitBranch ?? null,
    };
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
      lastTurnError: this.lastTurnError ?? null,
      ...this.gitPresence(),
    };
    if (this.presence.recordIfChanged(patch)) {
      this.client.updatePresence(patch);
    }
  }

  private refreshGitContext(): void {
    if (this.closed) {
      return;
    }
    const cwd = this.cwd;
    this.gitRefresh?.abort();
    const controller = new AbortController();
    this.gitRefresh = controller;
    void resolveSessionGitContext(cwd, controller.signal)
      .then((git) => {
        if (this.closed || this.gitRefresh !== controller) {
          return;
        }
        const prev = this.gitContext;
        const changed =
          git.cwd !== prev?.cwd ||
          git.projectId !== prev.projectId ||
          git.gitRepo !== prev.gitRepo ||
          git.gitBranch !== prev.gitBranch;
        this.gitContext = git;
        if (changed) {
          this.syncPresence();
        }
      })
      .catch(() => {
        // Git context is best-effort.
      })
      .finally(() => {
        if (this.gitRefresh === controller) {
          this.gitRefresh = null;
        }
      });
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
    const next = new IntercomClient({
      sendTimeoutMs: this.config.sendTimeoutMs,
      listTimeoutMs: this.config.listTimeoutMs,
    });
    next.on("message", (from: SessionInfo, message: Message) => {
      void this.handleIncomingMessage(from, message).catch(() => {
        // Inbound delivery handles its own fallback queue.
      });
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
    if (this.client !== next) {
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
    this.clearReconnectTimer();
    const attempt = this.connectOnce();
    this.connecting = attempt;
    try {
      return await attempt;
    } finally {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
    }
  }

  private async connectOnce(): Promise<IntercomTransport> {
    const next = this.createClient();
    try {
      await spawnBrokerIfNeeded(this.config.brokerCommand, this.config.brokerArgs);
      this.gitContext = await resolveSessionGitContext(this.cwd);
      const registration = this.registration();
      await next.connect(registration, this.peerId);
      if (this.closed) {
        await next.disconnect();
        throw new Error(`${this.label} intercom peer is closed.`);
      }
      this.client = next;
      this.presence.seed(registration);
      this.reconnectAttempt = 0;
      this.syncPresence();
      return next;
    } catch (error) {
      await next.disconnect().catch(() => {
        // Ignore cleanup failures for a failed connection attempt.
      });
      throw asError(error);
    }
  }

  private async resolveReplyTargetLabel(from: SessionInfo): Promise<string> {
    const name = nonEmpty(from.name);
    if (from.model === REMOTE_CLI_MODEL && from.nativeSender === true && name !== undefined) {
      return name;
    }
    if (!this.client || !this.client.isConnected()) {
      return from.id;
    }
    try {
      const sessions = await this.client.listSessions();
      return formatSessionTarget(from, sessions);
    } catch {
      return from.id;
    }
  }

  private async handleIncomingMessage(from: SessionInfo, message: Message): Promise<void> {
    if (this.closed) {
      return;
    }
    if (!this.inboundQueue.remember(message.id)) {
      return;
    }
    this.pendingInbound += 1;
    try {
      this.markActivity();
      const replyTarget = await this.resolveReplyTargetLabel(from);
      const formatted = formatExternalInboundMessage(from, message, { replyTarget });
      const title = formatExternalInboundTitle(from);
      const delivery = await this.adapter.deliverWake(this.sessionId, title, formatted, {
        isIdle: this.isIdle,
        isAgentNotice: false,
      });
      if (delivery.ok) {
        return;
      }
      if (!this.isClosed()) {
        this.inboundQueue.enqueue(message.id, formatted);
      }
    } finally {
      this.pendingInbound -= 1;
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
    if (!this.inboundQueue.remember(key)) {
      callbacks.release();
      return;
    }
    this.pendingInbound += 1;
    try {
      const formatted = formatExternalAgentNotice(notice);
      if (notice.wake !== false) {
        const delivery = await this.adapter.deliverWake(
          this.sessionId,
          formatted.title,
          formatted.text,
          { isIdle: this.isIdle, isAgentNotice: true },
        );
        if (delivery.ok) {
          callbacks.commit();
          return;
        }
      }
      if (this.isClosed()) {
        this.inboundQueue.forget(key);
        callbacks.release();
        return;
      }
      this.inboundQueue.enqueue(key, formatted.text, {
        wake: notice.wake !== false,
        onDrain: callbacks.commit,
        onEvict: callbacks.release,
      });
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
      });
  }

  private readCachedLastMessage(
    session: SessionInfo,
    query: LastMessageQuery,
  ): LastMessageResult | undefined {
    const offset = query.offset ?? 0;
    const limit = query.limit ?? LAST_MESSAGE_PAGE_LIMIT;
    if (!isLastMessageQuery({ offset, limit })) {
      return {
        error: "Invalid last response page: offset must be non-negative and limit must be 1–16384.",
      };
    }
    const cached = this.cachedReply;
    if (cached === undefined) {
      return undefined;
    }
    if (query.entryId !== undefined && query.entryId !== cached.entryId) {
      return undefined;
    }
    return sliceLastPage({
      session,
      entryId: cached.entryId,
      fullText: cached.text,
      offset,
      limit,
      latestTurnError: query.entryId === undefined ? this.cachedError : undefined,
    });
  }

  private attachCachedError(
    result: Exclude<LastMessageResult, { readonly error: string }>,
    query: LastMessageQuery,
  ): LastMessageResult {
    if (
      query.entryId === undefined &&
      result.latestTurnError === undefined &&
      this.cachedError !== undefined
    ) {
      return { ...result, latestTurnError: this.cachedError };
    }
    return result;
  }

  private resolveLastResponse(session: SessionInfo, query: LastMessageQuery): LastMessageResult {
    const readAdapter = (): LastMessageResult =>
      this.adapter.readLastMessage(this.sessionId, this.transcriptPath, session, query);
    if (query.entryId !== undefined && this.cachedReply?.entryId === query.entryId) {
      return this.readCachedLastMessage(session, query) ?? readAdapter();
    }
    const result = readAdapter();
    if ("error" in result) {
      return result;
    }
    if (result.entryId !== null) {
      return this.attachCachedError(result, query);
    }
    return this.readCachedLastMessage(session, query) ?? this.attachCachedError(result, query);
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
    if (request.parked) {
      this.respondParkedLast(active, request.requestId, request.parked, request.query);
      return;
    }
    try {
      active.respondLast(
        request.requestId,
        this.resolveLastResponse(this.sessionSnapshot(), request.query),
      );
    } catch (error) {
      active.respondLast(request.requestId, { error: asError(error).message });
    }
  }

  updateTitle(title: string | undefined, cwd?: string): void {
    const nextCwd = nonEmpty(cwd);
    if (nextCwd !== undefined && nextCwd !== this.cwd) {
      this.cwd = nextCwd;
      this.refreshGitContext();
    }
    const normalized = normalizeLine(title)?.slice(0, MAX_NAME_LENGTH);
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
      this.refreshGitContext();
      changed = true;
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
    const nextTitle = normalizeLine(update.title)?.slice(0, MAX_NAME_LENGTH);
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
    const hadError = this.lastTurnError !== undefined || this.cachedError !== undefined;
    this.lastTurnError = undefined;
    this.cachedError = undefined;
    if (text !== undefined && text.trim() !== "") {
      this.replyCounter += 1;
      this.cachedReply = {
        entryId: entryId ?? `stop-${this.replyCounter}`,
        text,
      };
    }
    if (hadError) {
      this.syncPresence();
    }
  }

  recordTurnError(error: string | undefined, entryId?: string): void {
    const sanitized = previewText(error, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed";
    this.replyCounter += 1;
    this.lastTurnError = sanitized;
    this.cachedError = {
      entryId: entryId ?? `error-${this.replyCounter}`,
      error: sanitized,
    };
    this.syncPresence();
  }

  takeQueuedInbound(options?: {
    readonly requireWake?: boolean | undefined;
  }): PendingInboundBatch | undefined {
    return this.inboundQueue.take(options);
  }

  drainQueuedInbound(options?: { readonly requireWake?: boolean | undefined }): string | undefined {
    return this.inboundQueue.drain(options);
  }

  async executeTool(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const toolPeer: ExternalToolPeer = {
      ensureConnected: () => this.ensureConnected(),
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
    };
    return await executeExternalIntercomTool(toolPeer, params, signal);
  }

  async executeDelegate(
    params: DelegateInput,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const agents = await this.ensureAgents();
    return await agents.delegate(params, signal);
  }

  async executeAgentRuns(params: RunsInput, signal?: AbortSignal): Promise<ToolResultLike> {
    const agents = await this.ensureAgents();
    return await agents.runs(params, signal);
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.clearReconnectTimer();
    this.cancelWakes();
    this.inboundQueue.clear();
    this.gitRefresh?.abort();
    this.gitRefresh = null;
    const connecting = this.connecting;
    this.connecting = null;
    const agentsLoading = this.agentsLoading;
    await Promise.allSettled([connecting, agentsLoading, this.agents?.close()]);
    if (this.client) {
      await this.client.disconnect().catch(() => {
        // Ignore broker disconnect errors on shutdown.
      });
      this.client = null;
      this.presence.reset();
    }
  }
}
