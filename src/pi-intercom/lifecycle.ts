import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { getDeferredBranch, getDeferredEntries } from "../shared/session-entries.ts";
import type { IntercomConfig } from "./config.ts";
import { buildPresenceIdentity, WORKER_STARTED_AT, type IntercomLineage } from "./identity.ts";
import { getSanitizedAssistantError } from "./message-format.ts";
import {
  type NativeGitHeadSnapshot,
  readNativeGitHeadSnapshot,
  resolveGitHeadContext,
  type SessionGitContext,
} from "./session-targets.ts";
import {
  isContextTarget,
  type ContextTarget,
  type DeliveryGuard,
  type SessionInfo,
} from "./types.ts";
import { isRecord, safeLabel } from "./validation.ts";

export function isExplicitCompactionDetails(details: unknown): boolean {
  return isRecord(details) && details["posthorse"] === 1 && details["reason"] === "explicit";
}

/** Branch entries still retained in native context after the latest compaction. */
export function retainedBranchEntries(branch: readonly SessionEntry[]): readonly SessionEntry[] {
  const index = branch.findLastIndex((entry) => entry.type === "compaction");
  if (index === -1) {
    return branch;
  }
  const compaction = branch[index];
  const firstKept = compaction?.type === "compaction" ? compaction.firstKeptEntryId : undefined;
  const kept = firstKept === undefined ? -1 : branch.findIndex((entry) => entry.id === firstKept);
  const start = kept === -1 ? index + 1 : kept;
  return branch.slice(start).filter((entry) => entry.type !== "compaction");
}

function appendedExplicitResetIds(
  ctx: Pick<ExtensionContext, "sessionManager">,
  sinceIndex: number,
): ReadonlySet<string> {
  const entries = getDeferredEntries(ctx.sessionManager);
  const resets = new Set<string>();
  for (let index = sinceIndex; index < entries.length; index++) {
    const entry = entries[index];
    if (entry?.type === "compaction" && isExplicitCompactionDetails(entry.details)) {
      resets.add(entry.id);
    }
  }
  return resets;
}

export function isContextRequest(value: unknown): value is Readonly<Record<string, unknown>> & {
  readonly respond: (response: unknown) => void;
} {
  return isRecord(value) && typeof value["respond"] === "function";
}

type ContextSnapshot = Readonly<Record<keyof ContextTarget, string | null>> &
  Pick<SessionInfo, "parentSessionId" | "applicationGuard"> & {
    readonly version: 1;
    readonly connected: boolean;
    readonly guardedDelivery: 1 | null;
  };

type ContextState =
  | { readonly kind: "inactive"; readonly epoch: number }
  | { readonly kind: "invalidated"; readonly epoch: number; readonly sessionId: string }
  | {
      readonly kind: "live";
      readonly epoch: number;
      readonly context: ExtensionContext;
      readonly sessionId: string;
      readonly incarnation: string;
    };
/** The registration this process holds; absent until a broker accepts its transport. */
interface TransportState {
  readonly peerId: string;
  readonly guardedDelivery: boolean;
}

/** Owns native context validity and occupancy, never journal or socket state. */
export class IntercomLifecycle {
  private state: ContextState = { kind: "inactive", epoch: 0 };
  private modelId = "unknown";
  private transportPeer?: TransportState | undefined;
  private applicationGuard: string | undefined;
  private turnError: string | undefined;
  private turnAborted = false;
  private activeSubagentCount: number | undefined;
  private restoreLeads: ((branch: readonly SessionEntry[]) => void) | undefined;
  private workingOnText: string | undefined;
  private workingOnAt: number | undefined;
  private workingOnEntryCount: number | undefined;
  private git: SessionGitContext | undefined;
  private run: "idle" | "active" | { readonly joined: AbortSignal } = "idle";
  private activity = 0;
  private readonly tools = new Map<string, string>();
  private readonly pi: ExtensionAPI;
  private readonly config: IntercomConfig;
  private readonly lineage: IntercomLineage | undefined;
  constructor(pi: ExtensionAPI, config: IntercomConfig, lineage?: IntercomLineage) {
    this.pi = pi;
    this.config = config;
    this.lineage = lineage;
  }
  get generation(): number {
    return this.state.epoch;
  }
  get currentSessionId(): string | null {
    return this.state.kind === "inactive" ? null : this.state.sessionId;
  }
  get parentSessionId(): string | undefined {
    return this.lineage?.parentSessionId;
  }
  get lastTurnError(): string | undefined {
    return this.turnError;
  }
  get lastTurnAborted(): boolean {
    return this.turnAborted;
  }
  get activeSubagents(): number | undefined {
    return this.activeSubagentCount;
  }
  setActiveSubagents(count: number): boolean {
    const next = Number.isSafeInteger(count) && count > 0 ? count : undefined;
    if (this.activeSubagentCount === next) {
      return false;
    }
    this.activeSubagentCount = next;
    return true;
  }
  get model(): string {
    return this.modelId;
  }
  get workingOn(): string | undefined {
    return this.workingOnText;
  }
  get workingOnUpdatedAt(): number | undefined {
    return this.workingOnAt;
  }
  setWorkingOn(value: string | undefined): void {
    this.workingOnText = value;
    this.workingOnAt = value === undefined ? undefined : Date.now();
    const live = value === undefined ? null : this.live();
    this.workingOnEntryCount =
      live === null ? undefined : getDeferredEntries(live.sessionManager).length;
  }
  hasNewExplicitContextReset(ctx: Pick<ExtensionContext, "sessionManager">): boolean {
    if (this.workingOnText === undefined || this.workingOnEntryCount === undefined) {
      return false;
    }
    const appended = appendedExplicitResetIds(ctx, this.workingOnEntryCount);
    return (
      appended.size > 0 &&
      getDeferredBranch(ctx.sessionManager).some((entry) => appended.has(entry.id))
    );
  }
  currentCwd(ctx: ExtensionContext): string {
    const request: {
      sessionManager: ExtensionContext["sessionManager"];
      result?: { readonly cwd?: unknown; readonly error?: unknown };
    } = { sessionManager: ctx.sessionManager };
    this.pi.events.emit("pi-change-working-dir:resolve-execution-cwd", request);
    if (request.result?.error === undefined && safeLabel(request.result?.cwd)) {
      return request.result.cwd;
    }
    return ctx.cwd;
  }
  get gitContext(): SessionGitContext | undefined {
    return this.git;
  }
  updateGitContext(next: SessionGitContext): boolean {
    const previous = this.git;
    // Even identical presence can describe a different on-disk checkout.
    this.git = next;
    return (
      previous?.cwd !== next.cwd ||
      previous.projectId !== next.projectId ||
      previous.repoKey !== next.repoKey ||
      previous.gitRepo !== next.gitRepo ||
      previous.gitBranch !== next.gitBranch ||
      previous.gitPending !== next.gitPending
    );
  }
  registerContextEvents(sync: () => void): void {
    this.pi.events.on("pi-intercom:context-query", (request) => this.contextRequest(request));
    this.pi.events.on("pi-intercom:application-guard", (request) =>
      this.contextRequest(request, sync),
    );
  }
  private contextRequest(request: unknown, sync?: () => void): void {
    if (!isContextRequest(request)) {
      return;
    }
    if (request["version"] !== 1) {
      request.respond({ error: "unsupported_version" });
      return;
    }
    if (sync) {
      if (
        !isContextTarget(request["target"]) ||
        !this.matches(request["target"]) ||
        !(request["revision"] === null || safeLabel(request["revision"]))
      ) {
        request.respond({ error: "context_changed" });
        return;
      }
      this.applicationGuard = request["revision"] === null ? undefined : request["revision"];
      sync();
      this.publishContext();
    }
    request.respond(this.snapshot());
  }
  snapshot(): ContextSnapshot {
    if (this.state.kind !== "live" || !this.live()) {
      return {
        version: 1,
        rootSessionId: null,
        peerId: null,
        incarnation: null,
        connected: false,
        guardedDelivery: null,
      } as const;
    }
    return {
      version: 1,
      rootSessionId: this.lineage?.rootSessionId ?? this.state.sessionId,
      parentSessionId: this.lineage?.parentSessionId,
      peerId: this.transportPeer?.peerId ?? null,
      incarnation: this.state.incarnation,
      connected: this.transportPeer !== undefined,
      guardedDelivery: this.transportPeer?.guardedDelivery === true ? 1 : null,
      applicationGuard: this.applicationGuard,
    } as const;
  }
  private publishContext(): void {
    this.pi.events.emit("pi-intercom:context-state", this.snapshot());
  }
  transport(peerId: string | null, guardedDelivery = false): void {
    this.transportPeer = peerId === null ? undefined : { peerId, guardedDelivery };
    this.publishContext();
  }
  private matches(target: ContextTarget): boolean {
    const current = this.snapshot();
    return (
      current.connected &&
      current.rootSessionId === target.rootSessionId &&
      current.peerId === target.peerId &&
      current.incarnation === target.incarnation
    );
  }
  accepts(guard: DeliveryGuard): boolean {
    return (
      this.transportPeer?.guardedDelivery === true &&
      this.lineage?.parentSessionId === undefined &&
      this.matches(guard) &&
      this.applicationGuard === guard.applicationGuard
    );
  }
  start(ctx: ExtensionContext): number {
    this.state = {
      kind: "live",
      epoch: this.state.epoch + 1,
      context: ctx,
      sessionId: ctx.sessionManager.getSessionId(),
      incarnation: randomUUID(),
    };
    this.applicationGuard = undefined;
    this.activeSubagentCount = undefined;
    this.workingOnText = undefined;
    this.workingOnAt = undefined;
    this.workingOnEntryCount = undefined;
    this.git = undefined;
    this.modelId = ctx.model?.id ?? "unknown";
    this.syncTurnError(ctx);
    // Reload may bind after agent_start. Adopt only that specific live run.
    this.run = ctx.signal ? { joined: ctx.signal } : "idle";
    this.activity = 0;
    this.tools.clear();
    this.transport(null);
    return this.state.epoch;
  }
  registerLeadRestore(restore: (branch: readonly SessionEntry[]) => void): void {
    this.restoreLeads = restore;
  }
  syncTurnError(ctx: Pick<ExtensionContext, "sessionManager">): void {
    const branch = getDeferredBranch(ctx.sessionManager);
    this.restoreLeads?.(branch);
    const latest = branch.findLast(
      (entry) => entry.type === "message" && entry.message.role === "assistant",
    );
    this.turnError =
      latest?.type === "message" ? getSanitizedAssistantError(latest.message) : undefined;
    this.turnAborted =
      latest?.type === "message" &&
      latest.message.role === "assistant" &&
      latest.message.stopReason === "aborted";
  }
  recordTurnOutcome(message: unknown): boolean {
    if (!isRecord(message) || message["role"] !== "assistant") {
      return false;
    }
    const next = getSanitizedAssistantError(message);
    this.turnAborted = message["stopReason"] === "aborted";
    if (this.turnError === next) {
      return false;
    }
    this.turnError = next;
    return true;
  }
  invalidate(): void {
    const epoch = this.state.epoch + 1;
    this.state =
      this.state.kind === "inactive"
        ? { kind: "inactive", epoch }
        : { kind: "invalidated", epoch, sessionId: this.state.sessionId };
    this.run = "idle";
    this.tools.clear();
    this.publishContext();
  }
  clear(): void {
    this.state = { kind: "inactive", epoch: this.state.epoch };
    this.turnError = undefined;
    this.activeSubagentCount = undefined;
    this.workingOnText = undefined;
    this.workingOnAt = undefined;
    this.workingOnEntryCount = undefined;
    this.git = undefined;
  }
  live(
    ctx: ExtensionContext | null = this.state.kind === "live" ? this.state.context : null,
    generation = this.state.epoch,
  ): ExtensionContext | null {
    if (this.state.kind !== "live" || generation !== this.state.epoch || !ctx) {
      return null;
    }
    try {
      if (ctx.sessionManager.getSessionId() !== this.state.sessionId) {
        return null;
      }
      // Reading a native property detects invalidated contexts without modifying them.
      const hasUI = ctx.hasUI;
      if (typeof hasUI !== "boolean") {
        return null;
      }
      return ctx;
    } catch {
      return null;
    }
  }
  deliveryMode(ctx: ExtensionContext): "trigger" | "steer" | "queue" {
    // Only agent_start guarantees an owner. Preparation can fail without a settlement
    // event; manual compaction can block in another extension before our hooks run.
    // Both SDKs drain steers after agent_start, before the first provider request.
    if (ctx.isIdle()) {
      return "trigger";
    }
    return this.run === "active" || (this.run !== "idle" && this.run.joined === ctx.signal)
      ? "steer"
      : "queue";
  }
  agentStart(): void {
    this.run = "active";
    this.tools.clear();
  }
  agentSettled(): void {
    this.run = "idle";
    this.tools.clear();
  }
  toolStart(id: string, name: string): void {
    this.tools.set(id, name);
  }
  toolEnd(id: string): void {
    this.tools.delete(id);
  }
  selectModel(id: string): void {
    this.modelId = id;
  }
  markActivity(): void {
    this.activity = Date.now();
  }
  identity(sessionId: string): Pick<SessionInfo, "name" | "rootSessionId" | "parentSessionId"> {
    return {
      ...buildPresenceIdentity(this.pi, sessionId),
      rootSessionId: this.lineage?.rootSessionId ?? sessionId,
      parentSessionId: this.lineage?.parentSessionId,
    };
  }
  status(): string {
    const tool = this.tools.values().next().value;
    let status = this.run !== "idle" ? "thinking" : "idle";
    if (tool !== undefined && tool !== "") {
      status = `tool:${tool}`;
    }
    return this.config.status !== undefined && this.config.status !== ""
      ? `${status} · ${this.config.status}`
      : status;
  }
  health(): Pick<SessionInfo, "startedAt" | "lastIntercomActivity" | "lastTurnError"> {
    return {
      startedAt: WORKER_STARTED_AT,
      lastIntercomActivity: this.activity,
      ...(this.turnError !== undefined ? { lastTurnError: this.turnError } : {}),
    };
  }
  async registration(signal?: AbortSignal): Promise<{
    readonly registration: Omit<SessionInfo, "id">;
    readonly headSnapshot: NativeGitHeadSnapshot | null;
  }> {
    const live = this.live();
    if (!live || this.state.kind !== "live") {
      throw new Error("Intercom runtime not initialized");
    }
    const generation = this.state.epoch;
    const cwd = this.currentCwd(live);
    let { context: git, headSnapshot } = await resolveGitHeadContext(
      cwd,
      await readNativeGitHeadSnapshot(cwd),
      signal,
      this.git,
    );
    signal?.throwIfAborted();
    if (this.live(live, generation)) {
      const latestCwd = this.currentCwd(live);
      if (latestCwd !== cwd) {
        const refreshed = await resolveGitHeadContext(
          latestCwd,
          await readNativeGitHeadSnapshot(latestCwd),
          signal,
          this.git,
        );
        signal?.throwIfAborted();
        git = refreshed.context;
        headSnapshot = refreshed.headSnapshot;
      }
      if (this.live(live, generation) && this.currentCwd(live) === git.cwd) {
        this.updateGitContext(git);
      }
    }
    const { gitPending: _gitPending, ...gitPresence } = git;
    const registration = {
      ...this.identity(this.state.sessionId),
      incarnation: this.state.incarnation,
      guardedDelivery: 1,
      applicationGuard: this.applicationGuard,
      ...gitPresence,
      model: this.modelId,
      ...(this.workingOnText !== undefined
        ? {
            workingOn: this.workingOnText,
            ...(this.workingOnAt !== undefined ? { workingOnUpdatedAt: this.workingOnAt } : {}),
          }
        : {}),
      lastSeen: Date.now(),
      status: this.status(),
      ...this.health(),
    } satisfies Omit<SessionInfo, "id">;
    return { registration, headSnapshot };
  }
}
