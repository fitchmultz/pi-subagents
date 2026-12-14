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
import { normalizeLine } from "../message-format.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import {
  formatSessionTarget,
  resolveSessionGitContext,
  type SessionGitContext,
} from "../session-targets.ts";
import type { IntercomTransport } from "../transport.ts";
import type { Message, SessionInfo } from "../types.ts";
import { asError } from "../validation.ts";
import type { AgyAgentOwner, AgyNoticeCallbacks } from "./agent-runs.ts";
import {
  formatAgyAgentNotice,
  formatAgyInboundMessage,
  formatAgyInboundTitle,
  sendViaAgentApi,
} from "./delivery.ts";
import {
  AgyInboundQueue,
  applyHookTransition,
  type AgyHookInput,
  type AgyHookResponse,
} from "./inbound-queue.ts";
import { agyPeerId, readWakeCredentials } from "./paths.ts";
import { executeAgyIntercomTool, type AgyToolPeer } from "./peer-tools.ts";
import { readAgyLastMessage } from "./transcript.ts";

export type { AgyHookInput, AgyHookResponse } from "./inbound-queue.ts";

const RECONNECT_DELAYS_MS = [1000, 2000, 5000, 10000, 30000] as const;
const MAX_NAME_LENGTH = 64;

interface LastRequest {
  readonly requestId: string;
  readonly query: NativeReadQuery;
  readonly parked?: SessionInfo | undefined;
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value !== "" ? value : undefined;
}

function formatModelLabel(modelName: string | undefined): string {
  const normalized = normalizeLine(modelName);
  if (normalized === undefined || normalized.toLowerCase() === "auto") {
    return "agy";
  }
  return `agy (${normalized})`;
}

function defaultSessionName(cwd: string): string {
  const base = normalizeLine(basename(cwd.replace(/\/+$/, "")));
  if (base === undefined) {
    return "agy";
  }
  return `agy-${base}`.slice(0, MAX_NAME_LENGTH);
}

type PresencePatch = Parameters<IntercomClient["updatePresence"]>[0];
type PresenceValue = string | number | null;

function seedAgyPresence(registration: Omit<SessionInfo, "id">): Map<string, PresenceValue> {
  const sent = new Map<string, PresenceValue>();
  const record = (key: string, value: PresenceValue | undefined): void => {
    if (value !== undefined) {
      sent.set(key, value);
    }
  };
  record("name", registration.name);
  record("cwd", registration.cwd);
  record("model", registration.model);
  record("status", registration.status);
  record("startedAt", registration.startedAt);
  record("lastIntercomActivity", registration.lastIntercomActivity);
  record("workingOn", registration.workingOn ?? null);
  record("workingOnUpdatedAt", registration.workingOnUpdatedAt ?? null);
  record("projectId", registration.projectId ?? null);
  record("gitRepo", registration.gitRepo ?? null);
  record("gitBranch", registration.gitBranch ?? null);
  return sent;
}

export class AgyPeer {
  readonly conversationId: string;
  readonly peerId: string;
  private readonly agentBaseDir: string;
  private readonly config: IntercomConfig;
  private readonly devices: RemoteDevices;
  private readonly inboundQueue = new AgyInboundQueue();
  private agents: AgyAgentOwner | null = null;
  private agentsLoading: Promise<AgyAgentOwner> | null = null;
  private readonly wakes = new Map<string, AbortController>();
  private readonly startedAt = Date.now();
  private client: IntercomClient | null = null;
  private sentPresence: Map<string, PresenceValue> | null = null;
  private connecting: Promise<IntercomTransport> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private reconnectAttempt = 0;
  private pendingInbound = 0;
  private closed = false;
  private cwd: string;
  private transcriptPath?: string | undefined;
  private modelName?: string | undefined;
  private title?: string | undefined;
  private status = "idle";
  private workingOn?: string | undefined;
  private workingOnUpdatedAt?: number | undefined;
  private lastIntercomActivity?: number | undefined;
  private gitContext?: SessionGitContext | undefined;
  private gitRefresh: AbortController | null = null;

  constructor(
    conversationId: string,
    config: IntercomConfig,
    initial: {
      readonly cwd: string;
      readonly transcriptPath?: string | undefined;
      readonly modelName?: string | undefined;
      readonly title?: string | undefined;
    },
  ) {
    this.conversationId = conversationId;
    this.peerId = agyPeerId(conversationId);
    this.config = config;
    this.cwd = initial.cwd;
    this.transcriptPath = initial.transcriptPath;
    this.modelName = initial.modelName;
    this.title = normalizeLine(initial.title)?.slice(0, MAX_NAME_LENGTH);
    this.devices = new RemoteDevices(config, false);
    this.agentBaseDir = join(resolve(getPiAgentDir()), "sessions", "agent-runs", this.peerId);
  }

  private ensureAgents(): Promise<AgyAgentOwner> {
    if (this.agents !== null) {
      return Promise.resolve(this.agents);
    }
    this.agentsLoading ??= import("./agent-runs.ts")
      .then(({ AgyAgentOwner: Owner }) => {
        const owner = new Owner({
          conversationId: this.conversationId,
          owner: this.peerId,
          cwd: () => this.cwd,
          deliverNotice: (notice, callbacks) => this.deliverAgentNotice(notice, callbacks),
        });
        if (this.closed) {
          void owner.close().catch(() => {
            // Ignore cleanup errors when peer closed while loading agent-runs.
          });
          throw new Error("Antigravity intercom peer is closed.");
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
    return this.title ?? defaultSessionName(this.cwd);
  }

  private registration(): Omit<SessionInfo, "id"> {
    const git = this.gitContext?.cwd === this.cwd ? this.gitContext : undefined;
    return {
      name: this.displayName(),
      rootSessionId: this.peerId,
      cwd: this.cwd,
      model: formatModelLabel(this.modelName),
      ...(git !== undefined ? git : {}),
      ...(this.workingOn !== undefined
        ? {
            workingOn: this.workingOn,
            ...(this.workingOnUpdatedAt !== undefined
              ? { workingOnUpdatedAt: this.workingOnUpdatedAt }
              : {}),
          }
        : {}),
      status: this.status,
      startedAt: this.startedAt,
      ...(this.lastIntercomActivity !== undefined
        ? { lastIntercomActivity: this.lastIntercomActivity }
        : {}),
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

  private recordPresenceIfChanged(patch: PresencePatch): boolean {
    const entries = (Object.entries(patch) as [string, PresenceValue | undefined][]).filter(
      (entry): entry is [string, PresenceValue] => entry[1] !== undefined,
    );
    const sent = this.sentPresence;
    if (sent !== null && entries.every(([key, value]) => Object.is(sent.get(key), value))) {
      return false;
    }
    const next = sent ?? new Map<string, PresenceValue>();
    for (const [key, value] of entries) {
      next.set(key, value);
    }
    this.sentPresence = next;
    return true;
  }

  private syncPresence(): void {
    if (this.closed || !this.client || !this.client.isConnected()) {
      return;
    }
    const patch: PresencePatch = {
      name: this.displayName(),
      model: formatModelLabel(this.modelName),
      status: this.status,
      startedAt: this.startedAt,
      ...(this.lastIntercomActivity !== undefined
        ? { lastIntercomActivity: this.lastIntercomActivity }
        : {}),
      workingOn: this.workingOn ?? null,
      workingOnUpdatedAt: this.workingOnUpdatedAt ?? null,
      ...this.gitPresence(),
    };
    if (this.recordPresenceIfChanged(patch)) {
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
        const changed =
          git.cwd !== this.gitContext?.cwd ||
          git.projectId !== this.gitContext.projectId ||
          git.gitRepo !== this.gitContext.gitRepo ||
          git.gitBranch !== this.gitContext.gitBranch;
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
    next.on("last_request", (request: LastRequest) => {
      this.handleLastRequest(next, request);
    });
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
      this.sentPresence = null;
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
      throw new Error("Antigravity intercom peer is closed.");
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
        throw new Error("Antigravity intercom peer is closed.");
      }
      this.client = next;
      this.sentPresence = seedAgyPresence(registration);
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
      const formatted = formatAgyInboundMessage(from, message, { replyTarget });
      const credentials = readWakeCredentials(this.conversationId);
      if (credentials) {
        const title = formatAgyInboundTitle(from);
        const delivery = await sendViaAgentApi(credentials, this.conversationId, title, formatted);
        if (delivery.ok) {
          return;
        }
      }
      if (!this.isClosed()) {
        this.inboundQueue.enqueue(message.id, formatted);
      }
    } finally {
      this.pendingInbound -= 1;
    }
  }

  private async tryWakeAgentNotice(title: string, text: string): Promise<boolean> {
    const credentials = readWakeCredentials(this.conversationId);
    if (!credentials) {
      return false;
    }
    const delivery = await sendViaAgentApi(credentials, this.conversationId, title, text);
    return delivery.ok;
  }

  private async deliverAgentNotice(
    notice: Completion,
    callbacks: AgyNoticeCallbacks,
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
      const formatted = formatAgyAgentNotice(notice);
      if (
        notice.wake !== false &&
        (await this.tryWakeAgentNotice(formatted.title, formatted.text))
      ) {
        callbacks.commit();
        return;
      }
      if (this.isClosed()) {
        this.inboundQueue.forget(key);
        callbacks.release();
        return;
      }
      this.inboundQueue.enqueue(key, formatted.text, {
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
        readAgyLastMessage(this.transcriptPath, this.sessionSnapshot(), request.query),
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

  private updateMetadata(input: AgyHookInput): void {
    const nextCwd = nonEmpty(input.cwd) ?? nonEmpty(input.workspacePaths?.[0]);
    if (nextCwd !== undefined && nextCwd !== this.cwd) {
      this.cwd = nextCwd;
      this.refreshGitContext();
    }
    this.transcriptPath = nonEmpty(input.transcriptPath) ?? this.transcriptPath;
    this.modelName = nonEmpty(input.modelName) ?? this.modelName;
  }

  onHookEvent(input: AgyHookInput): AgyHookResponse {
    this.updateMetadata(input);
    const { status, response } = applyHookTransition(input, this.inboundQueue);
    if (status !== undefined) {
      this.status = status;
      this.syncPresence();
    }
    return response;
  }

  async executeTool(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const toolPeer: AgyToolPeer = {
      ensureConnected: () => this.ensureConnected(),
      devices: this.devices,
      wakeReady: () => readWakeCredentials(this.conversationId) !== undefined,
      queuedInboundCount: () => this.inboundQueue.length,
      setWorkingOn: (value) => {
        this.workingOn = value;
        this.workingOnUpdatedAt = value === undefined ? undefined : Date.now();
        this.syncPresence();
      },
      markActivity: () => this.markActivity(),
      syncPresence: () => this.syncPresence(),
    };
    return await executeAgyIntercomTool(toolPeer, params, signal);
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
      this.sentPresence = null;
    }
  }
}
