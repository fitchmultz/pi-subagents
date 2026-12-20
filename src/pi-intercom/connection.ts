import { readFile } from "node:fs/promises";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomClient } from "./broker/client.ts";
import { PresenceDeduper, type IntercomTransport, type PresencePatch } from "./transport.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { Message, SessionInfo, ReceiptQuery, ReceiptResult } from "./types.ts";
import type { NativeReadQuery } from "./broker/last.ts";
import { readLastMessage, type NativeHistory } from "./last-message.ts";
import { asError } from "./validation.ts";
import {
  nativePeerId,
  parseNativeGitHead,
  readNativeGitHeadSnapshot,
  resolveSessionGitContext,
  type SessionGitContext,
} from "./session-targets.ts";
import type { WakeResult } from "../shared/parking.ts";
import type { BackgroundReporter } from "../shared/background-reporting.ts";

type Lifecycle = Pick<
  Readonly<IntercomLifecycle>,
  | "currentCwd"
  | "currentSessionId"
  | "generation"
  | "gitContext"
  | "health"
  | "identity"
  | "lastTurnError"
  | "live"
  | "registration"
  | "status"
  | "workingOn"
  | "workingOnUpdatedAt"
> &
  Pick<Readonly<IntercomLifecycle>, "setWorkingOn" | "snapshot" | "transport" | "updateGitContext">;

interface ConnectionHooks {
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
    };

function importBroker() {
  return Promise.all([import("./broker/client.ts"), import("./broker/spawn.ts")]);
}

export class IntercomConnection {
  private broker: ReturnType<typeof importBroker> | undefined;
  private client: IntercomClient | null = null;
  private readonly presence = new PresenceDeduper();
  private parked: IntercomClient | null = null;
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
  private gitHeadCache: {
    readonly cwd: string;
    readonly headPath: string | null;
    readonly headContent: string | null;
  } | null = null;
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
  // First use and session warmup must share the same modules, even after a package update.
  loadBroker(): ReturnType<typeof importBroker> {
    this.broker ??= importBroker();
    return this.broker;
  }
  async park(): Promise<boolean> {
    const client = this.client;
    this.parked = client !== null && (await client.park().catch(() => false)) ? client : null;
    return this.parked !== null && this.parked === this.client;
  }
  get parking(): boolean {
    return this.parked !== null;
  }
  get reconnectedWhileParking(): boolean {
    return this.parked !== null && this.client !== null && this.client !== this.parked;
  }
  unpark(): Promise<boolean> {
    const client = this.parked === this.client ? this.client : null;
    this.parked = null;
    return client?.park(false).catch(() => false) ?? Promise.resolve(false);
  }
  start(ctx: ExtensionContext, generation: number): void {
    this.attempt = 0;
    this.gitHeadCache = null;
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
      this.ensure().catch(() => {
        if (!this.lifecycle.live(ctx, generation)) {
          return;
        }
        this.client = null;
        this.scheduleReconnect();
      });
    }, 0);
    this.acquisition = { kind: "deferred", generation, timer };
    timer.unref();
  }
  private scheduleReconnect(immediate = false): void {
    if (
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
      this.ensure().catch(() => {
        /* ensure owns the next retry after settlement. */
      });
    }, delay);
    this.acquisition = { kind: "backoff", generation, timer };
    timer.unref();
  }
  private presenceState() {
    const health = this.lifecycle.health();
    const git = this.lifecycle.gitContext;
    return {
      status: this.lifecycle.status(),
      ...health,
      lastTurnError: health.lastTurnError ?? null,
      workingOn: this.lifecycle.workingOn ?? null,
      workingOnUpdatedAt: this.lifecycle.workingOnUpdatedAt ?? null,
      ...(git !== undefined ? { cwd: git.cwd, projectId: git.projectId } : {}),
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
      this.client.updatePresence(delta);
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
    const task =
      options.force === false
        ? this.refreshGitContextIfChanged(false)
        : this.refreshGitContextIfChanged(true);
    task.catch(() => {
      /* Git context refresh is best-effort and never interrupts session work. */
    });
  }
  private publishGitContext(git: SessionGitContext): void {
    if (!this.lifecycle.updateGitContext(git)) {
      return;
    }
    this.sendPresence({
      cwd: git.cwd,
      projectId: git.projectId,
      gitRepo: git.gitRepo ?? null,
      gitBranch: git.gitBranch ?? null,
    });
  }
  private tryNativeHeadBranchUpdate(
    cwd: string,
    headPath: string,
    currentGit: SessionGitContext,
    raw: string,
  ): boolean {
    const parsed = parseNativeGitHead(raw);
    if (parsed.kind !== "branch") {
      return false;
    }
    this.gitHeadCache = { cwd, headPath, headContent: raw };
    this.publishGitContext({ ...currentGit, gitBranch: parsed.branch });
    return true;
  }
  private async tryForceGitHead(
    cwd: string,
    ctx: ExtensionContext,
    generation: number,
    currentGit: SessionGitContext,
  ): Promise<boolean> {
    const cached = this.gitHeadCache;
    if (cached === null || cached.cwd !== cwd) {
      return false;
    }
    const latest = await readNativeGitHeadSnapshot(cwd);
    if (!this.lifecycle.live(ctx, generation)) {
      return true;
    }
    if (latest === null || latest.headPath !== cached.headPath) {
      return false;
    }
    if (latest.headPath === null || latest.headContent === cached.headContent) {
      return true;
    }
    return this.tryNativeHeadBranchUpdate(
      cwd,
      latest.headPath,
      currentGit,
      latest.headContent ?? "",
    );
  }
  private async tryReadCachedHead(
    ctx: ExtensionContext,
    generation: number,
    currentGit: SessionGitContext,
    cached: { readonly headPath: string; readonly headContent: string | null },
  ): Promise<boolean> {
    try {
      const raw = await readFile(cached.headPath, "utf8");
      if (!this.lifecycle.live(ctx, generation) || raw === cached.headContent) {
        return true;
      }
      return this.tryNativeHeadBranchUpdate(currentGit.cwd, cached.headPath, currentGit, raw);
    } catch {
      return false;
    }
  }
  private async tryUncachedNativeHead(
    cwd: string,
    ctx: ExtensionContext,
    generation: number,
    currentGit: SessionGitContext,
  ): Promise<boolean> {
    const snapshot = await readNativeGitHeadSnapshot(cwd);
    if (!this.lifecycle.live(ctx, generation)) {
      return true;
    }
    if (snapshot === null) {
      return false;
    }
    if (snapshot.headPath === null) {
      if (currentGit.gitRepo !== undefined || currentGit.gitBranch !== undefined) {
        return false;
      }
      this.gitHeadCache = { cwd, headPath: null, headContent: null };
      return true;
    }
    if (currentGit.gitRepo === undefined) {
      return false;
    }
    return this.tryNativeHeadBranchUpdate(
      cwd,
      snapshot.headPath,
      currentGit,
      snapshot.headContent ?? "",
    );
  }
  private async tryCachedGitHead(
    cwd: string,
    ctx: ExtensionContext,
    generation: number,
    force: boolean,
  ): Promise<boolean> {
    const currentGit = this.lifecycle.gitContext;
    if (currentGit?.cwd !== cwd) {
      return false;
    }
    if (force) {
      return await this.tryForceGitHead(cwd, ctx, generation, currentGit);
    }
    const cached = this.gitHeadCache;
    if (cached !== null && cached.cwd === cwd) {
      if (cached.headPath === null) {
        return true;
      }
      return await this.tryReadCachedHead(ctx, generation, currentGit, {
        headPath: cached.headPath,
        headContent: cached.headContent,
      });
    }
    return await this.tryUncachedNativeHead(cwd, ctx, generation, currentGit);
  }
  private async refreshGitContextIfChanged(force: boolean): Promise<void> {
    const ctx = this.lifecycle.live();
    if (!this.client || !ctx) {
      return;
    }
    const generation = this.lifecycle.generation;
    const cwd = this.lifecycle.currentCwd(ctx);
    if (await this.tryCachedGitHead(cwd, ctx, generation, force)) {
      return;
    }
    await this.startGitRefresh();
  }
  private async runGitRefresh(
    ctx: ExtensionContext,
    generation: number,
    cwd: string,
    controller: AbortController,
  ): Promise<void> {
    try {
      const [git, snapshot] = await Promise.all([
        resolveSessionGitContext(cwd, controller.signal),
        readNativeGitHeadSnapshot(cwd),
      ]);
      if (this.gitRefresh?.controller === controller && this.lifecycle.live(ctx, generation)) {
        this.gitHeadCache =
          snapshot === null
            ? null
            : { cwd: git.cwd, headPath: snapshot.headPath, headContent: snapshot.headContent };
        this.publishGitContext(git);
      }
    } catch {
      /* Git context refresh is best-effort and never interrupts session work. */
    } finally {
      if (this.gitRefresh?.controller === controller) {
        this.gitRefresh = null;
      }
    }
  }
  private startGitRefresh(): Promise<void> {
    const ctx = this.lifecycle.live();
    if (!this.client || !ctx) {
      return Promise.resolve();
    }
    const generation = this.lifecycle.generation;
    const cwd = this.lifecycle.currentCwd(ctx);
    this.gitRefresh?.controller.abort();
    const controller = new AbortController();
    const promise = this.runGitRefresh(ctx, generation, cwd, controller);
    this.gitRefresh = { cwd, controller, promise };
    return promise;
  }
  syncGitContextIfCwdChanged(ctx: ExtensionContext): Promise<void> {
    const cwd = this.lifecycle.currentCwd(ctx);
    if (this.lifecycle.gitContext?.cwd === cwd) {
      return Promise.resolve();
    }
    if (this.gitRefresh?.cwd === cwd) {
      return this.gitRefresh.promise;
    }
    return this.startGitRefresh();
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
    };
  }
  private answerLast(next: IntercomClient, request: LastRequest): void {
    const ctx = this.lifecycle.live();
    const id = next.sessionId;
    if (this.client !== next || !ctx || id === null) {
      next.respondLast(request.requestId, { error: "Intercom runtime no longer active" });
      return;
    }
    const { parked, query } = request;
    if ("messageId" in query) {
      // The broker refuses receipt reads of an exited parked child before relaying them.
      next.respondLast(
        request.requestId,
        parked ? { error: "publication_unavailable" } : this.hooks.receipt(query),
      );
      return;
    }
    if (parked) {
      this.hooks
        .parkedHistory(parked)
        .then((history) =>
          history
            ? readLastMessage(history, parked, query)
            : { error: "Parked session history is unavailable." },
        )
        .catch((error: unknown) => ({ error: asError(error).message }))
        .then((result) => {
          next.respondLast(request.requestId, result);
        })
        .catch(() => {
          /* The requester's broker timeout reports a lost transport. */
        });
      return;
    }
    try {
      next.respondLast(
        request.requestId,
        readLastMessage(ctx.sessionManager, this.liveSession(id, ctx), query),
      );
    } catch (error) {
      next.respondLast(request.requestId, { error: asError(error).message });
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
      if (this.client !== next) {
        return;
      }
      this.cancelWakes();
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
      this.client = null;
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
  ): Promise<IntercomTransport> {
    const cwd = this.lifecycle.currentCwd(ctx);
    const [registration, headSnapshot, [{ IntercomClient }, { connectOrSpawnBroker }]] =
      await Promise.all([
        this.lifecycle.registration(),
        readNativeGitHeadSnapshot(cwd),
        this.loadBroker(),
      ]);
    if (!this.lifecycle.live(ctx, generation)) {
      throw new Error("Intercom runtime no longer active");
    }
    if (headSnapshot !== null && this.lifecycle.gitContext?.cwd === cwd) {
      this.gitHeadCache = {
        cwd,
        headPath: headSnapshot.headPath,
        headContent: headSnapshot.headContent,
      };
    }
    const peerId = nativePeerId(sessionId);
    const next = await connectOrSpawnBroker(this.config.brokerCommand, this.config.brokerArgs, {
      create: () => this.createClient(IntercomClient),
      connect: (client) => client.connect(registration, peerId),
      discard: (client) => this.discardClient(client),
      isCurrent: (client) => this.client === client,
      warning: (message) => this.reportOlderBroker(message),
    });
    try {
      if (!this.lifecycle.live(ctx, generation)) {
        await this.discardClient(next);
        throw new Error("Intercom runtime no longer active");
      }
      this.client = next;
      this.presence.seed(registration);
      this.lifecycle.transport(next.sessionId, next.supportsGuardedDelivery);
      this.syncIdentity(ctx.sessionManager.getSessionId());
      this.attempt = 0;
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
    if (!ctx || generation !== this.lifecycle.generation) {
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
    const attempt = Promise.resolve().then(() => this.connect(ctx, generation, sessionId));
    this.acquisition = { kind: "connecting", task: attempt, generation };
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
      }
      if (retry) {
        this.scheduleReconnect();
      }
    }
  }
  async shutdown(): Promise<void> {
    this.clearTimers();
    this.cancelWakes();
    this.gitRefresh?.controller.abort();
    this.gitRefresh = null;
    this.gitHeadCache = null;
    const task =
      this.acquisition.kind === "connecting" || this.acquisition.kind === "shutdown"
        ? this.acquisition.task
        : undefined;
    this.acquisition = { kind: "shutdown", task };
    // The bounded launcher attempt is joined before socket shutdown.
    await Promise.allSettled([task]);
    if (this.client) {
      await this.client.disconnect();
      this.client = null;
      this.presence.reset();
    }
  }
  private cancelWakes(): void {
    for (const wake of this.wakes.values()) {
      wake.abort();
    }
    this.wakes.clear();
  }
}
