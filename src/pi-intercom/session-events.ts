import type {
  ExtensionAPI,
  ExtensionContext,
  SessionCompactEvent,
} from "@earendil-works/pi-coding-agent";
import { isExplicitCompactionDetails, type IntercomLifecycle } from "./lifecycle.ts";
import type { IntercomConnection } from "./connection.ts";
import type { InboundDeliveryOwner } from "./inbound-delivery.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import { asError, isRecord, nonNegativeInteger } from "./validation.ts";
import { isToolHostEvent } from "../shared/tool-host.ts";
import { inboundIdFromCustomMessage } from "./message-format.ts";

function isExplicitContextReset(event: SessionCompactEvent): boolean {
  return event.reason === "manual" || isExplicitCompactionDetails(event.compactionEntry.details);
}
// The native lifecycle orchestrator explicitly owns these transitions, not other owner operations.
type Lifecycle = Readonly<
  Pick<
    IntercomLifecycle,
    | "agentSettled"
    | "agentStart"
    | "clear"
    | "currentSessionId"
    | "generation"
    | "hasNewExplicitContextReset"
    | "identity"
    | "invalidate"
    | "live"
    | "recordTurnOutcome"
    | "selectModel"
    | "setActiveSubagents"
    | "start"
    | "status"
    | "syncTurnError"
    | "toolEnd"
    | "toolStart"
    | "workingOn"
  >
>;
type Connection = Readonly<
  Pick<
    IntercomConnection,
    | "active"
    | "cancelWakes"
    | "clearTimers"
    | "refreshGitContext"
    | "setWorkingOn"
    | "shutdown"
    | "start"
    | "syncIdentity"
    | "syncModel"
    | "syncStatus"
  >
>;
type Journal = Readonly<
  Pick<
    InboundJournal,
    | "clearNative"
    | "consume"
    | "hasQueued"
    | "prepareReload"
    | "reconcileConsumed"
    | "releaseNative"
    | "reset"
  >
> &
  Readonly<Partial<Pick<InboundJournal, "size" | "unconsumed">>>;
type InboundDeliveryHandle = Readonly<
  Pick<
    InboundDeliveryOwner,
    | "clearTimer"
    | "drain"
    | "flush"
    | "pause"
    | "preparing"
    | "redeliver"
    | "reset"
    | "restoring"
    | "resume"
    | "schedule"
    | "start"
  >
>;

interface SessionOwners {
  readonly lifecycle: Lifecycle;
  readonly connection: Connection;
  readonly delivery: InboundDeliveryHandle;
  readonly journal: Journal;
  readonly setToolHost?: (toolHost: boolean) => void;
}
const NON_GIT_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "grep",
  "find",
  "ls",
  "replace_text",
  "write_files",
  "apply_patch",
  "intercom",
  "notes",
  "delegate",
  "agent_runs",
  "tool_search",
  "get_context_remaining",
  "new_context",
]);

/** Native phase ordering is centralized here; each resource is cleaned by its owner. */
export class IntercomSessionEvents {
  private readonly pi: ExtensionAPI;
  private readonly owners: SessionOwners;
  private gitMayHaveChanged = false;
  constructor(pi: ExtensionAPI, owners: SessionOwners) {
    this.pi = pi;
    this.owners = owners;
  }
  private pendingGitRefresh: NodeJS.Immediate | undefined;
  private scheduleGitRefresh(ctx: ExtensionContext): void {
    const { lifecycle, connection } = this.owners;
    if (this.pendingGitRefresh) {
      return;
    }
    const generation = lifecycle.generation;
    this.pendingGitRefresh = setImmediate(() => {
      this.pendingGitRefresh = undefined;
      if (lifecycle.live(ctx, generation)) {
        connection.refreshGitContext();
      }
    });
  }
  private async start(reason: string, ctx: ExtensionContext, event: object): Promise<void> {
    const toolHost = isToolHostEvent(event);
    this.owners.setToolHost?.(toolHost);
    if (toolHost) {
      await this.shutdown();
      return;
    }
    const { lifecycle, connection, delivery } = this.owners;
    this.gitMayHaveChanged = false;
    const generation = lifecycle.start(ctx);
    connection.clearTimers();
    const restoreTask = delivery.start(ctx, reason, generation);
    connection.start(ctx, generation);
    try {
      await restoreTask;
    } catch (error) {
      if (lifecycle.live(ctx, generation)) {
        await this.shutdown();
      }
      throw error;
    }
  }
  private async shutdown(): Promise<void> {
    const { connection, delivery, lifecycle, journal } = this.owners;
    this.gitMayHaveChanged = false;
    connection.clearTimers();
    connection.cancelWakes();
    clearImmediate(this.pendingGitRefresh);
    this.pendingGitRefresh = undefined;
    delivery.clearTimer();
    // Reload has already checkpointed native ownership. Fence new work before
    // joining the cancelled scan, the delivery batch, and the broker transport.
    const draining = delivery.drain();
    lifecycle.invalidate();
    try {
      const results = await Promise.allSettled([draining, connection.shutdown()]);
      for (const result of results) {
        if (result.status === "rejected") {
          throw asError(result.reason);
        }
      }
    } finally {
      delivery.reset();
      journal.reset();
      lifecycle.clear();
    }
  }
  private consumeMessage(message: unknown): void {
    const id = inboundIdFromCustomMessage(message);
    if (id !== undefined && id !== "") {
      this.owners.journal.consume(id);
    }
  }
  private messageEnd(message: unknown): void {
    const { lifecycle, connection } = this.owners;
    this.consumeMessage(message);
    if (lifecycle.recordTurnOutcome(message) && lifecycle.live()) {
      connection.syncStatus();
    }
  }
  private syncExplicitContextReset(ctx: ExtensionContext): void {
    if (this.owners.lifecycle.hasNewExplicitContextReset(ctx)) {
      this.owners.connection.setWorkingOn(undefined);
    }
  }
  private registerSessionBoundaries(): void {
    const { lifecycle, connection, journal } = this.owners;
    this.pi.on("session_start", async (event, ctx) => {
      await this.start(event.reason, ctx, event);
    });
    this.pi.on("session_shutdown", async (event, ctx) => {
      try {
        if (event.reason === "reload") {
          journal.prepareReload(ctx);
        }
      } finally {
        await this.shutdown();
      }
    });
    this.pi.on("session_info_changed", (_event, ctx) => {
      const id = lifecycle.currentSessionId;
      if (lifecycle.live(ctx) && id !== null) {
        connection.syncIdentity(id);
      }
    });
    this.pi.on("session_tree", (_event, ctx) => {
      if (lifecycle.live(ctx)) {
        this.syncExplicitContextReset(ctx);
        lifecycle.syncTurnError(ctx);
        journal.reconcileConsumed(ctx, true);
        connection.syncStatus();
        connection.refreshGitContext();
      }
    });
    this.pi.on("session_compact_failed", (_event, ctx) => this.resumeQueued(ctx));
    this.pi.on("session_compact", (event, ctx) => {
      this.resumeQueued(ctx);
      if (
        lifecycle.live(ctx) &&
        isExplicitContextReset(event) &&
        lifecycle.workingOn !== undefined
      ) {
        connection.setWorkingOn(undefined);
      }
    });
    this.pi.on("model_select", (event, ctx) => {
      if (!lifecycle.live(ctx)) {
        return;
      }
      lifecycle.selectModel(event.model.id);
      connection.syncModel(ctx.sessionManager.getSessionId(), event.model.id);
    });
  }
  private resumeQueued(ctx: ExtensionContext): void {
    if (this.owners.lifecycle.live(ctx) && this.owners.journal.hasQueued) {
      this.owners.delivery.schedule(0);
    }
  }
  private registerTurns(): void {
    const { lifecycle, connection, journal, delivery } = this.owners;
    this.pi.on("before_agent_start", async (event, ctx) => {
      const id =
        event.messageType === "custom" ? inboundIdFromCustomMessage(event.message) : undefined;
      delivery.preparing(ctx, id);
      if (id === undefined) {
        return;
      }
      const generation = lifecycle.generation;
      const restoring = delivery.restoring;
      if (restoring !== undefined) {
        await restoring;
      }
      if (lifecycle.live(ctx, generation)) {
        // Pi has taken the deferred trigger off its queue. Until it is placed,
        // keep it retryable if this preparation fails.
        journal.releaseNative(id);
      }
    });
    this.pi.on("turn_start", (_event, ctx) => {
      if (!lifecycle.live(ctx)) {
        return;
      }
      this.syncExplicitContextReset(ctx);
      connection.syncIdentity(ctx.sessionManager.getSessionId());
    });
    this.pi.on("turn_end", (event, ctx) => {
      if (!lifecycle.live(ctx)) {
        return;
      }
      if (journal.size !== 0) {
        if (event.context.pendingMessages.length === 0) {
          journal.clearNative();
        }
        if (journal.hasQueued) {
          delivery.schedule(0);
        }
      }
    });
    this.pi.on("message_end", (event) => {
      this.messageEnd(event.message);
    });
    this.pi.on("agent_start", () => {
      if (!lifecycle.live()) {
        return;
      }
      lifecycle.agentStart();
      connection.syncStatus();
      delivery.resume();
      return delivery.flush();
    });
    this.pi.on("agent_settled", async (event, ctx) => {
      if (!lifecycle.live(ctx) || ctx.signal) {
        return;
      }
      const generation = lifecycle.generation;
      this.syncExplicitContextReset(ctx);
      lifecycle.agentSettled();
      delivery.preparing(ctx, undefined);
      connection.syncStatus();
      const forceGitRefresh = this.gitMayHaveChanged;
      this.gitMayHaveChanged = false;
      connection.refreshGitContext({ force: forceGitRefresh });
      if (event.aborted) {
        delivery.pause();
        return;
      }
      await delivery.redeliver(ctx, generation);
      if (
        lifecycle.live(ctx, generation) &&
        (journal.hasQueued || (journal.unconsumed?.().length ?? 0) > 0)
      ) {
        delivery.schedule(0);
      }
    });
  }
  register(): void {
    this.registerSessionBoundaries();
    this.registerTurns();
    const { lifecycle, connection, delivery } = this.owners;
    this.pi.on("tool_execution_start", (event) => {
      if (!lifecycle.live()) {
        return;
      }
      if (!NON_GIT_TOOLS.has(event.toolName)) {
        this.gitMayHaveChanged = true;
      }
      lifecycle.toolStart(event.toolCallId, event.toolName);
      connection.syncStatus();
    });
    this.pi.on("tool_execution_end", (event) => {
      if (!lifecycle.live()) {
        return;
      }
      lifecycle.toolEnd(event.toolCallId);
      connection.syncStatus();
      return delivery.flush();
    });
    this.pi.events.on("pi-change-working-dir:execution-cwd-changed", (event) => {
      const ctx = lifecycle.live();
      if (ctx && isRecord(event) && event["sessionManager"] === ctx.sessionManager) {
        this.scheduleGitRefresh(ctx);
      }
    });
    this.pi.events.on("pi-subagents:children-count", (event) => {
      if (!lifecycle.live() || !isRecord(event) || !nonNegativeInteger(event["activeCount"])) {
        return;
      }
      if (lifecycle.setActiveSubagents(event["activeCount"])) {
        connection.syncStatus();
      }
    });
    this.pi.on("tool_result", (event, ctx) => {
      if (event.toolName === "change_dir" && !event.isError && lifecycle.live(ctx)) {
        this.scheduleGitRefresh(ctx);
      }
    });
  }
}
