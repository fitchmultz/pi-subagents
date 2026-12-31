import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomClient } from "./broker/client.ts";
import { getBrokerSocketPath, isOwnedBrokerSocket } from "./broker/paths.ts";
import { PresenceDeduper, type IntercomTransport, type PresencePatch } from "./transport.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import {
  isReceiptQuery,
  type LastMessageQuery,
  type Message,
  type SessionInfo,
  type ReceiptQuery,
  type ReceiptResult,
} from "./types.ts";
import type { NativeReadQuery, NativeReadResult } from "./broker/last.ts";
import { readLastMessage, type NativeHistory } from "./last-message.ts";
import { asError } from "./validation.ts";
import {
  type GitConfigSnapshot,
  nativePeerId,
  type NativeGitHeadSnapshot,
  readNativeGitHeadSnapshot,
  resolveGitHeadContext,
  type SessionGitContext,
} from "./session-targets.ts";
import type { WakeResult } from "../shared/parking.ts";
import type { BackgroundReporter } from "../shared/background-reporting.ts";

type Lifecycle = Pick<
  Readonly<IntercomLifecycle>,
  | "activeSubagents"
  | "currentCwd"
  | "currentSessionId"
  | "generation"
  | "gitContext"
  | "health"
  | "identity"
  | "lastTurnError"
  | "live"
  | "model"
  | "registration"
  | "status"
  | "workingOn"
  | "workingOnUpdatedAt"
> &
  Pick<Readonly<IntercomLifecycle>, "setWorkingOn" | "snapshot" | "transport" | "updateGitContext">;

interface ConnectionHooks {
  readonly agentDir?: () => string;
  readonly gitMoved?: () => void;
  readonly receipt: (query: ReceiptQuery) => ReceiptResult;
  readonly incoming: (ctx: ExtensionContext, from: SessionInfo, message: Message) => Promise<void>;
  /** A main answers for and wakes its exited parked children. */
  readonly parkedHistory: (peer: SessionInfo) => Promise<NativeHistory | undefined>;
  readonly wake: (peer: string, signal?: AbortSignal) => Promise<WakeResult>;
}
interface LastRequest {
  readonly requestId: string;
  readonly query: NativeReadQuery;
  readonly parked?: SessionInfo;
}
type AttemptState =
  | { readonly kind: "idle" }
  | { readonly kind: "shutdown"; readonly task: Promise<IntercomTransport> | undefined }
  | {
      readonly kind: "deferred" | "backoff";
      readonly generation: number;
      readonly timer: NodeJS.Timeout;
    }
  | {
      readonly kind: "connecting";
      readonly generation: number;
      readonly task: Promise<IntercomTransport>;
      readonly controller: AbortController;
    };

function sameConfigStamp(
  left: GitConfigSnapshot | undefined,
  right: GitConfigSnapshot | undefined,
): boolean {
  if (left === undefined && right === undefined) {
    return true;
  }
  return (
    left !== undefined &&
    right !== undefined &&
    left.file === right.file &&
    left.stamp !== undefined &&
    left.stamp === right.stamp
  );
}

function importBroker() {
  return Promise.all([import("./broker/client.ts"), import("./broker/spawn.ts")]);
}

export class IntercomConnection {
  private broker: ReturnType<typeof importBroker> | undefined;
  private client: IntercomClient | null = null;
  private readonly presence = new PresenceDeduper();
  private parked: IntercomClient | null = null;
  private parkEpoch = 0;
  private parkTail = Promise.resolve(false);
  private acquisition: AttemptState = { kind: "idle" };
  private attempt = 0;
  private readonly lifecycle: Lifecycle;
  private readonly config: IntercomConfig;
  private readonly hooks: ConnectionHooks;
  private readonly wakes = new Map<string, AbortController>();
  private gitRefresh: {
    readonly cwd: string;
    readonly controller: AbortController;
    readonly promise: Promise<void>;
  } | null = null;
  private gitHeadCache: (NativeGitHeadSnapshot & { readonly cwd: string }) | null = null;
  private lastSettledGitHead: (NativeGitHeadSnapshot & { readonly cwd: string }) | null = null;
  private gitRefreshPending = false;
  private readonly reporter: BackgroundReporter;
  constructor(
    lifecycle: Lifecycle,
    config: IntercomConfig,
    hooks: ConnectionHooks,
    reporter: BackgroundReporter,
  ) {
    this.lifecycle = lifecycle;
    this.config = config;
    this.hooks = hooks;
    this.reporter = reporter;
  }
  get active(): IntercomTransport | null {
    return this.client;
  }
  get siblingClient(): Pick<IntercomClient, "activeSiblings"> | null {
    return this.client;
  }
  get projectClient():
    | Pick<
        IntercomClient,
        | "projectLeads"
        | "hasProjectLeadChanges"
        | "updatePresence"
        | "once"
        | "off"
        | "waitForProjectChange"
      >
    | undefined {
    return this.client?.supportsProjectLeads === true ? this.client : undefined;
  }
  /** Join eager startup only; awareness must not override a reconnect backoff. */
  prepareProject(): Promise<IntercomTransport | undefined> | undefined {
    if (this.acquisition.kind !== "connecting" && this.acquisition.kind !== "deferred") {
      return;
    }
    try {
      return isOwnedBrokerSocket(getBrokerSocketPath())
        ? this.ensure().catch(() => undefined)
        : undefined;
    } catch {
      // Intercom's own startup handles unsupported platforms and invalid namespaces.
      return;
    }
  }
  // First use and session warmup must share the same modules, even after a package update.
  loadBroker(): ReturnType<typeof importBroker> {
    this.broker ??= importBroker();
    return this.broker;
  }
  private requestParking(on: boolean): Promise<boolean> {
    const epoch = ++this.parkEpoch;
    const client = this.client;
    const current = () => epoch === this.parkEpoch && this.client === client;
    // The broker client coalesces park promises. Serialize wire requests, and skip
    // queued intents superseded before they can change the fence.
    const task = this.parkTail.then(async () => {
      if (client === null || !current()) {
        return false;
      }
      const ok = await client.park(on).catch(() => false);
      if (!ok || !current()) {
        return false;
      }
      if (on) {
        this.parked = client;
      }
      return true;
    });
    this.parkTail = task;
    return task;
  }
  park(): Promise<boolean> {
    return this.requestParking(true);
  }
  get parking(): boolean {
    return this.parked !== null;
  }
  get reconnectedWhileParking(): boolean {
    return this.parked !== null && this.client !== null && this.client !== this.parked;
  }
  unpark(): Promise<boolean> {
    this.parked = null;
    return this.requestParking(false);
  }
  start(ctx: ExtensionContext, generation: number): void {
    this.attempt = 0;
    this.parkEpoch += 1;
    this.parked = null;
    this.gitHeadCache = null;
    this.lastSettledGitHead = null;
    this.gitRefreshPending = false;
    this.clearTimers();
    this.scheduleStartup(ctx, generation);
  }
  clearTimers(): void {
    if (this.acquisition.kind === "deferred" || this.acquisition.kind === "backoff") {
      clearTimeout(this.acquisition.timer);
      this.acquisition = { kind: "idle" };
    }
  }
  private scheduleStartup(ctx: ExtensionContext, generation: number): void {
    const timer = setTimeout(() => {
      this.acquisition = { kind: "idle" };
      if (!this.lifecycle.live(ctx, generation)) {
        return;
      }
      this.ensure().catch((error: unknown) => {
        if (!this.lifecycle.live(ctx, generation)) {
          return;
        }
        this.reporter.report("connection", `Intercom connection failed: ${asError(error).message}`);
        this.client = null;
        this.scheduleReconnect();
      });
    }, 0);
    this.acquisition = { kind: "deferred", generation, timer };
    timer.unref();
  }
  private scheduleReconnect(immediate = false): void {
    if (
      this.acquisition.kind === "shutdown" ||
      this.acquisition.kind === "backoff" ||
      this.acquisition.kind === "connecting" ||
      !this.lifecycle.live()
    ) {
      return;
    }
    this.clearTimers();
    const generation = this.lifecycle.generation;
    const delays = [1000, 2000, 5000, 10000, 30000];
    if (immediate) {
      this.attempt = 0;
    }
    const delay = immediate ? 0 : (delays[Math.min(this.attempt, delays.length - 1)] ?? 30000);
    const timer = setTimeout(() => {
      this.acquisition = { kind: "idle" };
      if (this.lifecycle.generation !== generation || !this.lifecycle.live()) {
        return;
      }
      this.attempt += 1;
      this.ensure().catch((error: unknown) => {
        if (this.lifecycle.live()) {
          this.reporter.report(
            "connection",
            `Intercom connection failed: ${asError(error).message}`,
          );
        }
      });
    }, delay);
    this.acquisition = { kind: "backoff", generation, timer };
    timer.unref();
  }
  private presenceState() {
    const health = this.lifecycle.health();
    const git = this.lifecycle.gitContext;
    return {
      model: this.lifecycle.model,
      status: this.lifecycle.status(),
      ...health,
      lastTurnError: health.lastTurnError ?? null,
      activeSubagents: this.lifecycle.activeSubagents ?? null,
      workingOn: this.lifecycle.workingOn ?? null,
      workingOnUpdatedAt: this.lifecycle.workingOnUpdatedAt ?? null,
      ...(git !== undefined ? { cwd: git.cwd, projectId: git.projectId } : {}),
      repoKey: git?.repoKey ?? null,
      gitRepo: git?.gitRepo ?? null,
      gitBranch: git?.gitBranch ?? null,
    };
  }
  private sendPresence(patch: PresencePatch): void {
    if (!this.client) {
      return;
    }
    const delta = this.presence.delta(patch);
    if (delta !== null) {
      try {
        this.client.updatePresence(delta);
        this.reporter.recover("presence");
      } catch (error) {
        this.presence.reset();
        this.reporter.report(
          "presence",
          `Intercom presence update failed: ${asError(error).message}`,
        );
      }
    }
  }
  syncIdentity(sessionId: string): void {
    if (this.client && this.lifecycle.live()) {
      this.sendPresence({
        ...this.lifecycle.identity(sessionId),
        ...this.presenceState(),
      });
    }
  }
  syncModel(sessionId: string, model: string): void {
    if (this.client && this.lifecycle.live()) {
      this.sendPresence({
        ...this.lifecycle.identity(sessionId),
        model,
        status: this.lifecycle.status(),
      });
    }
  }
  syncStatus(): void {
    if (this.client && this.lifecycle.currentSessionId !== null && this.lifecycle.live()) {
      this.sendPresence({
        ...this.presenceState(),
        applicationGuard: this.lifecycle.snapshot().applicationGuard ?? null,
      });
    }
  }
  setWorkingOn(value: string | undefined): void {
    this.lifecycle.setWorkingOn(value);
    if (this.client && this.lifecycle.live()) {
      this.sendPresence({
        workingOn: value ?? null,
        workingOnUpdatedAt: this.lifecycle.workingOnUpdatedAt ?? null,
      });
    }
  }
  refreshGitContext(options: { readonly force?: boolean } = {}): void {
    this.startGitRefresh(options.force ?? true).catch(() => {
      /* Git context refresh is best-effort and never interrupts session work. */
    });
  }
  private publishGitContext(git: SessionGitContext): void {
    const previous = this.lifecycle.gitContext;
    if (!this.lifecycle.updateGitContext(git)) {
      return;
    }
    this.sendPresence({
      cwd: git.cwd,
      projectId: git.projectId,
      repoKey: git.repoKey ?? null,
      gitRepo: git.gitRepo ?? null,
      gitBranch: git.gitBranch ?? null,
    });
    if (
      previous?.cwd !== git.cwd ||
      previous.projectId !== git.projectId ||
      previous.repoKey !== git.repoKey ||
      previous.gitPending !== git.gitPending
    ) {
      this.hooks.gitMoved?.();
    }
  }
  private recordGitHead(
    cwd: string,
    context: SessionGitContext | undefined,
    headSnapshot: NativeGitHeadSnapshot | null,
  ): void {
    this.gitHeadCache = headSnapshot === null ? null : { cwd, ...headSnapshot };
    if (headSnapshot !== null) {
      this.lastSettledGitHead = this.gitHeadCache;
    } else if (context?.gitRepo === undefined || this.lastSettledGitHead?.cwd !== cwd) {
      this.lastSettledGitHead = null;
    }
  }
  private async runGitRefresh(
    ctx: ExtensionContext,
    cwd: string,
    controller: AbortController,
    force: boolean,
  ): Promise<void> {
    const generation = this.lifecycle.generation;
    try {
      const snapshot = await readNativeGitHeadSnapshot(cwd);
      if (controller.signal.aborted || (!force && this.unchangedGitHead(cwd, snapshot))) {
        return;
      }
      const { context, headSnapshot } = await resolveGitHeadContext(
        cwd,
        snapshot,
        controller.signal,
        this.lifecycle.gitContext,
        this.lastSettledGitHead?.cwd === cwd ? this.lastSettledGitHead : undefined,
      );
      if (this.gitRefresh?.controller === controller && this.lifecycle.live(ctx, generation)) {
        this.recordGitHead(cwd, context, headSnapshot);
        this.publishGitContext(context);
      }
    } catch {
      /* Git context refresh is best-effort and never interrupts session work. */
    } finally {
      if (this.gitRefresh?.controller === controller) {
        this.gitRefresh = null;
      }
    }
  }
  private unchangedGitHead(cwd: string, snapshot: NativeGitHeadSnapshot | null): boolean {
    const cached = this.gitHeadCache;
    if (snapshot === null || cached?.cwd !== cwd) {
      return false;
    }
    if (cached.headPath === null || snapshot.headPath === null) {
      return cached.headPath === snapshot.headPath;
    }
    return (
      cached.headPath === snapshot.headPath &&
      cached.headContent === snapshot.headContent &&
      cached.resolvedCwd === snapshot.resolvedCwd &&
      cached.gitDirIdentity === snapshot.gitDirIdentity &&
      cached.gitCommonDir === snapshot.gitCommonDir &&
      sameConfigStamp(cached.config, snapshot.config) &&
      sameConfigStamp(cached.worktreeConfig, snapshot.worktreeConfig)
    );
  }
  private startGitRefresh(force = true): Promise<void> {
    const ctx = this.lifecycle.live();
    if (!ctx) {
      return Promise.resolve();
    }
    if (this.client?.isConnected() !== true) {
      this.gitRefreshPending = true;
      return Promise.resolve();
    }
    this.gitRefreshPending = false;
    const cwd = this.lifecycle.currentCwd(ctx);
    // A scheduled cwd event and the next request can observe the same move.
    // Replacing the in-flight lookup would release its waiter with the old cwd.
    if (this.gitRefresh?.cwd === cwd && this.lifecycle.gitContext?.cwd !== cwd) {
      return this.gitRefresh.promise;
    }
    this.gitRefresh?.controller.abort();
    const controller = new AbortController();
    const promise = this.runGitRefresh(ctx, cwd, controller, force || this.gitRefresh !== null);
    this.gitRefresh = { cwd, controller, promise };
    return promise;
  }
  private abortGitRefresh(): void {
    if (this.gitRefresh !== null) {
      this.gitRefresh.controller.abort();
      this.gitRefresh = null;
      this.gitRefreshPending = true;
    }
  }
  syncGitContextIfCwdChanged(ctx: ExtensionContext): Promise<void> {
    const cwd = this.lifecycle.currentCwd(ctx);
    if (this.gitRefresh?.cwd === cwd) {
      return this.gitRefresh.promise;
    }
    return this.startGitRefresh(false);
  }
  private liveSession(id: string, ctx: ExtensionContext): SessionInfo {
    const git = this.lifecycle.gitContext;
    return {
      id,
      ...this.lifecycle.identity(ctx.sessionManager.getSessionId()),
      cwd: git?.cwd ?? this.lifecycle.currentCwd(ctx),
      model: ctx.model?.id ?? "unknown",
      ...(git !== undefined ? git : {}),
      ...(this.lifecycle.workingOn !== undefined
        ? {
            workingOn: this.lifecycle.workingOn,
            ...(this.lifecycle.workingOnUpdatedAt !== undefined
              ? { workingOnUpdatedAt: this.lifecycle.workingOnUpdatedAt }
              : {}),
          }
        : {}),
      status: this.lifecycle.status(),
      ...(this.lifecycle.lastTurnError !== undefined
        ? { lastTurnError: this.lifecycle.lastTurnError }
        : {}),
      ...(this.lifecycle.activeSubagents !== undefined
        ? { activeSubagents: this.lifecycle.activeSubagents }
        : {}),
    };
  }
  private respondLast(next: IntercomClient, requestId: string, result: NativeReadResult): void {
    try {
      next.respondLast(requestId, result);
    } catch {
      // A response racing disconnect is reported by the requester's broker.
    }
  }
  private receipt(query: ReceiptQuery): ReceiptResult {
    try {
      return this.hooks.receipt(query);
    } catch (error) {
      return { error: asError(error).message };
    }
  }
  private async answerParkedLast(
    client: IntercomClient,
    requestId: string,
    parked: SessionInfo,
    query: LastMessageQuery,
  ): Promise<void> {
    let result: NativeReadResult;
    try {
      const history = await this.hooks.parkedHistory(parked);
      result = history
        ? readLastMessage(history, parked, query)
        : { error: "Parked session history is unavailable." };
    } catch (error) {
      result = { error: asError(error).message };
    }
    this.respondLast(client, requestId, result);
  }
  private answerLast(next: IntercomClient, request: LastRequest): void {
    const ctx = this.lifecycle.live();
    const id = next.sessionId;
    if (this.client !== next || !ctx || id === null) {
      this.respondLast(next, request.requestId, { error: "Intercom runtime no longer active" });
      return;
    }
    const { parked, query } = request;
    if (isReceiptQuery(query)) {
      // The broker refuses receipt reads of an exited parked child before relaying them.
      this.respondLast(
        next,
        request.requestId,
        parked ? { error: "publication_unavailable" } : this.receipt(query),
      );
      return;
    }
    if (parked) {
      this.answerParkedLast(next, request.requestId, parked, query).catch((error: unknown) => {
        this.reporter.report("last-read", `Intercom last read failed: ${asError(error).message}`);
      });
      return;
    }
    try {
      this.respondLast(
        next,
        request.requestId,
        readLastMessage(ctx.sessionManager, this.liveSession(id, ctx), query),
      );
    } catch (error) {
      this.respondLast(next, request.requestId, { error: asError(error).message });
    }
  }
  private receive(next: IntercomClient, from: SessionInfo, message: Message): void {
    const ctx = this.lifecycle.live();
    if (this.client !== next || !ctx) {
      return;
    }
    const owner = `inbound:${from.id}:${message.id}`;
    this.hooks
      .incoming(ctx, from, message)
      .then(() => this.reporter.recover(owner))
      .catch((error: unknown) =>
        this.reporter.report(
          owner,
          `Intercom inbound ${message.id} from ${from.id} failed: ${asError(error).message}`,
        ),
      );
  }
  private createClient(Client: typeof IntercomClient): IntercomClient {
    const next = new Client({
      sendTimeoutMs: this.config.sendTimeoutMs,
      listTimeoutMs: this.config.listTimeoutMs,
    });
    this.client = next;
    next.on("last_request", (request: LastRequest) => {
      this.answerLast(next, request);
    });
    next.on("message", (from: SessionInfo, message: Message) => {
      this.receive(next, from, message);
    });
    next.on("wake", (peer: string) => {
      if (this.client === next) {
        void this.hooks.wake(peer).catch(() => {
          // Old brokers cannot receive wake outcomes.
        });
      }
    });
    next.on("wake_request", (peer: string, requestId: string) => {
      if (this.client === next) {
        const registered = new AbortController();
        this.wakes.set(requestId, registered);
        void this.hooks
          .wake(peer, registered.signal)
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
    });
    next.on("wake_registered", (requestId: string) => {
      if (this.client === next) {
        this.wakes.get(requestId)?.abort();
      }
    });
    next.on("disconnected", (_error: Error, planned: boolean) => {
      if (this.client !== next || this.acquisition.kind === "shutdown") {
        return;
      }
      this.cancelWakes();
      this.abortGitRefresh();
      this.client = null;
      this.presence.reset();
      this.lifecycle.transport(null);
      this.clearTimers();
      this.scheduleReconnect(planned);
    });
    next.on("error", () => {
      /* Disconnect owns recovery; suppress socket noise in the TUI. */
    });
    return next;
  }
  private reportOlderBroker(message?: string): void {
    if (message === undefined) {
      this.reporter.recover("older-broker");
    } else {
      this.reporter.report("older-broker", message, "warning");
    }
  }
  private async discardClient(client: IntercomClient): Promise<void> {
    if (this.client === client) {
      this.cancelWakes();
      this.abortGitRefresh();
      this.client = null;
      this.presence.reset();
      this.lifecycle.transport(null);
    }
    // A failed registration still owns its socket.
    await client.disconnect().catch((cleanupError: unknown) => {
      this.reporter.report(
        "connection-cleanup",
        `Intercom failed connection cleanup: ${asError(cleanupError).message}`,
      );
    });
  }
  private async connect(
    ctx: ExtensionContext,
    generation: number,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<IntercomTransport> {
    signal.throwIfAborted();
    const [{ registration, headSnapshot }, [{ IntercomClient }, { connectOrSpawnBroker }]] =
      await Promise.all([this.lifecycle.registration(signal), this.loadBroker()]);
    signal.throwIfAborted();
    if (!this.lifecycle.live(ctx, generation)) {
      throw new Error("Intercom runtime no longer active");
    }
    this.recordGitHead(registration.cwd, this.lifecycle.gitContext, headSnapshot);
    const peerId = nativePeerId(sessionId);
    const next = await connectOrSpawnBroker(
      this.config.brokerCommand,
      this.config.brokerArgs,
      {
        create: () => this.createClient(IntercomClient),
        connect: (client) => client.connect(registration, peerId, signal),
        discard: (client) => this.discardClient(client),
        isCurrent: (client) => this.client === client,
        warning: (message) => this.reportOlderBroker(message),
      },
      this.hooks.agentDir?.(),
      signal,
    );
    try {
      signal.throwIfAborted();
      if (!this.lifecycle.live(ctx, generation)) {
        throw new Error("Intercom runtime no longer active");
      }
      if (this.client !== next || !next.isConnected()) {
        throw new Error("Intercom disconnected during startup");
      }
      this.presence.seed(registration);
      this.lifecycle.transport(next.sessionId, next.supportsGuardedDelivery);
      this.syncIdentity(ctx.sessionManager.getSessionId());
      if (this.gitRefreshPending) {
        await this.startGitRefresh(true);
      }
      signal.throwIfAborted();
      if (this.client !== next || !next.isConnected()) {
        throw new Error("Intercom disconnected during startup");
      }
      this.attempt = 0;
      this.reporter.recover("connection");
      this.reporter.recover("connection-cleanup");
      return next;
    } catch (error) {
      await this.discardClient(next);
      throw asError(error);
    }
  }
  async ensure(): Promise<IntercomTransport> {
    const generation = this.lifecycle.generation;
    const ctx = this.lifecycle.live();
    if (!ctx || generation !== this.lifecycle.generation || this.acquisition.kind === "shutdown") {
      throw new Error("Intercom shutting down");
    }
    if (this.acquisition.kind === "connecting" && this.acquisition.generation === generation) {
      return this.acquisition.task;
    }
    if (this.client?.isConnected() === true) {
      return this.client;
    }
    const sessionId = this.lifecycle.currentSessionId;
    if (sessionId === null) {
      throw new Error("Intercom runtime not initialized");
    }
    this.clearTimers();
    // Publish ownership before registration, which can synchronously invoke subscribers.
    const controller = new AbortController();
    const attempt = Promise.resolve().then(() =>
      this.connect(ctx, generation, sessionId, controller.signal),
    );
    this.acquisition = { kind: "connecting", task: attempt, generation, controller };
    return await this.finishAttempt(attempt, ctx, generation);
  }
  private async finishAttempt(
    attempt: Promise<IntercomTransport>,
    ctx: ExtensionContext,
    generation: number,
  ): Promise<IntercomTransport> {
    let retry = false;
    try {
      return await attempt;
    } catch (error) {
      retry = this.lifecycle.live(ctx, generation) !== null;
      throw error;
    } finally {
      if (this.acquisition.kind === "connecting" && this.acquisition.task === attempt) {
        this.acquisition = { kind: "idle" };
        if (retry) {
          this.scheduleReconnect();
        }
      }
    }
  }
  async shutdown(): Promise<void> {
    this.clearTimers();
    this.cancelWakes();
    this.abortGitRefresh();
    this.gitHeadCache = null;
    this.lastSettledGitHead = null;
    this.gitRefreshPending = false;
    const acquisition = this.acquisition;
    const task =
      acquisition.kind === "connecting" || acquisition.kind === "shutdown"
        ? acquisition.task
        : undefined;
    this.acquisition = { kind: "shutdown", task };
    if (acquisition.kind === "connecting") {
      acquisition.controller.abort();
    }
    await Promise.allSettled([task]);
    if (this.client) {
      try {
        await this.client.disconnect();
      } finally {
        this.client = null;
        this.presence.reset();
        this.lifecycle.transport(null);
      }
    }
  }
  cancelWakes(): void {
    for (const wake of this.wakes.values()) {
      wake.abort();
    }
    this.wakes.clear();
  }
}
