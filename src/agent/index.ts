import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type {
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionShutdownEvent,
  SessionStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  attachmentHandoff,
  beginRetainedHandoff,
  claimRetainedHandoff,
  detachAttachment,
  publishAttachment,
  releasesAttachment,
  retireAttachment,
  withAttachmentOwner,
  type AttachmentBinding,
  type AttachmentState,
} from "./attachment.ts";
import { isChild, errorText, managedHost, shutdownMode, turnEvents } from "./host.ts";
import { isHistoryRequest, isWakeRequest, PARKED_HISTORY, WAKE } from "../shared/parking.ts";
import type { ParkedChildren } from "./parking.ts";
import type { Attachment, Launch } from "./contracts.ts";
import { ownIdentity } from "./process.ts";
import { RunnerStandby } from "./actor-spawn.ts";
import { registerAgentTools, type DelegateInput, type RunsInput } from "./tool-schemas.ts";
import { latest as latestRun, ownerDirectory } from "./storage.ts";
import type { SubagentBackgroundWorkInput } from "./background-work.ts";
import type { CompactCards } from "../shared/compact-cards.ts";
import { BackgroundReporter } from "../shared/background-reporting.ts";
import { registerForkEvent } from "../shared/fork-events.ts";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import type { SteeringBudget } from "./steering-budget.ts";
import { isToolHostEvent } from "../shared/tool-host.ts";
import { resolveAgentDir } from "../pi-intercom/agent-dir.ts";
import { registerAgentsCommand } from "./observe-command.ts";
import { subscribeInventory } from "./inventory-events.ts";
import { retainFirstReports } from "./reports.ts";
import type { CompletionCoordinator, ObserverFactory } from "./completion-coordinator.ts";
import type { PendingCustomMessage, settle } from "./notifications.ts";
import type { Observer } from "./observe.ts";

export interface AgentUI {
  readonly Observer?: typeof Observer;
  readonly compactCards?: CompactCards;
}

function inspectedRunIds(input: RunsInput, details: unknown): string[] {
  if (!isRecord(details)) {
    return [];
  }
  // Receipts resolve short IDs and can name both a successor and the original run.
  if (input.action === "continue" || input.action === "stop") {
    return [details["id"], details["predecessor"]].filter(
      (id): id is string => typeof id === "string",
    );
  }
  const rows = isUnknownArray(details["runs"]) ? details["runs"] : [details];
  return rows.flatMap((row) => (isRecord(row) && typeof row["id"] === "string" ? [row["id"]] : []));
}

// Memoize lazy imports so delayed warmup and concurrent runtime calls share one promise
// (preventing Jiti moduleCache:false concurrent-import races). Retain rejected promises instead
// of retrying: after a mid-evaluation throw, Jiti's moduleCache:false cache returns a partially
// evaluated module with undefined exports instead of rethrowing (unjs/jiti#487).
// /reload creates a fresh loader. A failed native ESM dependency may still need a restart.
function lazyModule<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | undefined;
  return () => {
    pending ??= load();
    return pending;
  };
}

const agentModules = {
  backgroundWork: lazyModule(() => import("./background-work.ts")),
  parking: lazyModule(() => import("./parking.ts")),
  sessionUsage: lazyModule(() => import("./session-usage.ts")),
  steeringBudget: lazyModule(() => import("./steering-budget.ts")),
  completionCoordinator: lazyModule(() => import("./completion-coordinator.ts")),
  cwd: lazyModule(() => import("./cwd.ts")),
  launch: lazyModule(() => import("./launch.ts")),
  notifications: lazyModule(() => import("./notifications.ts")),
  runControls: lazyModule(() => import("./run-controls.ts")),
  shutdown: lazyModule(() => import("./shutdown.ts")),
};

const tuiAgentModules = {
  observe: lazyModule(() => import("./observe.ts")),
  observeScreen: lazyModule(() => import("./observe-screen.ts")),
};

function warmAgentModules(mode: ExtensionContext["mode"], reporter: BackgroundReporter): void {
  const entries: ReadonlyArray<readonly [string, () => Promise<unknown>]> = [
    ...Object.entries(agentModules),
    ...(mode === "tui" ? Object.entries(tuiAgentModules) : []),
  ];
  for (const [name, load] of entries) {
    void load().catch((error: unknown) => {
      reporter.report(
        `agent-module-warmup:${name}`,
        `Agent module warmup (${name}): ${errorText(error)}. Try /reload in interactive Pi, or restart Pi to retry.`,
      );
    });
  }
}

interface InflightAttachment {
  readonly attaching: AttachmentState;
  readonly previous: AttachmentState;
  published: boolean;
}

class AgentRuntime {
  private readonly runtime = randomUUID();
  private attachment: AttachmentState = { kind: "detached" };
  private inflightAttachment: InflightAttachment | undefined;
  private readonly reporter = new BackgroundReporter(() => this.ctx);
  private completion: CompletionCoordinator | undefined;
  private settleRun: typeof settle | undefined;
  private attachmentTail: Promise<void> = Promise.resolve();
  private managedAttachment: Promise<void> | undefined;
  private deferredAttachment: Promise<void> | undefined;
  private unsubscribeDeferredInventory: (() => void) | undefined;
  private warmup: NodeJS.Timeout | undefined;
  private shutdown = new AbortController();
  private readonly standby = new RunnerStandby();
  private parked: ParkedChildren | undefined;
  private toolHost = false;
  private disposed = false;
  private releaseEpoch = 0;
  private steering: SteeringBudget | undefined;
  private readonly child = isChild();
  private readonly pi: ExtensionAPI;
  private readonly uiObserver: typeof Observer | undefined;
  private readonly compactCards: CompactCards | undefined;
  constructor(pi: ExtensionAPI, ui?: AgentUI) {
    this.pi = pi;
    this.uiObserver = ui?.Observer;
    this.compactCards = ui?.compactCards;
  }
  private get binding(): AttachmentBinding {
    if (this.attachment.kind === "detached") {
      throw new Error("Agent runtime is not attached.");
    }
    return this.attachment.binding;
  }
  private get ctx(): ExtensionContext | undefined {
    return this.attachment.kind === "deferred" ||
      this.attachment.kind === "attaching" ||
      this.attachment.kind === "attached" ||
      this.attachment.kind === "failed"
      ? this.attachment.binding.context
      : undefined;
  }
  private get stopping(): boolean {
    return this.shutdown.signal.aborted;
  }
  private get base(): string {
    return this.binding.base;
  }
  private get owner(): string {
    return this.binding.owner;
  }
  private assertMain(): void {
    if (isChild()) {
      throw new Error("Only a main session may delegate or control agent runs.");
    }
  }
  private checkMain(): void {
    this.assertMain();
    if (this.stopping || this.toolHost || this.attachment.kind !== "attached") {
      throw new Error("Agent runtime is not attached.");
    }
  }
  private async raceShutdown(task: Promise<unknown> | undefined): Promise<void> {
    if (task === undefined || this.stopping) {
      return;
    }
    const stopped = Promise.withResolvers<undefined>();
    const abort = addAbortListener(this.shutdown.signal, () => stopped.resolve(undefined));
    try {
      await Promise.race([task, stopped.promise]);
    } finally {
      abort[Symbol.dispose]();
    }
  }
  private beginManagedAttachment(binding: AttachmentBinding): void {
    const waiting: AttachmentState = { kind: "waiting", binding };
    const epoch = this.releaseEpoch;
    const signal = this.shutdown.signal;
    this.attachment = waiting;
    const host = binding.host;
    if (host === undefined) {
      return;
    }
    // session_start must return before the launcher can acknowledge readiness.
    // Tool execution instead joins readiness and the publication it starts.
    this.managedAttachment = host.ready
      .then((accepted) =>
        accepted &&
        !this.stopping &&
        !this.toolHost &&
        !signal.aborted &&
        this.releaseEpoch === epoch &&
        this.attachment === waiting
          ? this.queueAttachment(binding)
          : Promise.resolve(),
      )
      .catch((error: unknown) => {
        this.reporter.report(undefined, `Agent runtime attachment: ${errorText(error)}`);
      });
  }
  private async awaitAttachment(): Promise<void> {
    this.assertMain();
    if (this.attachment.kind === "deferred" && !this.stopping) {
      const { binding } = this.attachment;
      if (binding.host !== undefined) {
        this.beginManagedAttachment(binding);
      } else {
        this.deferredAttachment ??= this.queueAttachment(binding).finally(() => {
          this.deferredAttachment = undefined;
        });
        await this.deferredAttachment;
      }
    }
    if (this.attachment.kind === "waiting" && !this.stopping) {
      await this.raceShutdown(this.managedAttachment);
    }
    await this.attachmentTail;
    this.checkMain();
  }
  private clearDeferredInventory(): void {
    this.unsubscribeDeferredInventory?.();
    this.unsubscribeDeferredInventory = undefined;
  }
  private async detachForToolHost(
    outgoing: AttachmentState,
    inflight: InflightAttachment | undefined,
  ): Promise<void> {
    let settled = outgoing;
    if (inflight !== undefined && outgoing === inflight.attaching) {
      settled = inflight.published ? inflight.attaching : inflight.previous;
    }
    if (!this.child && settled.kind !== "detached") {
      await this.leaveAttachment(settled, { type: "session_shutdown", reason: "quit" });
    }
  }
  private releaseForToolHost(): Promise<void> {
    this.reporter.shutdown();
    this.shutdown.abort();
    this.releaseEpoch++;
    const inflight = this.inflightAttachment;
    const outgoing = this.attachment;
    this.attachment = { kind: "detached" };
    this.parked = undefined;
    clearTimeout(this.warmup);
    this.warmup = undefined;
    this.completion?.close();
    this.completion = undefined;
    this.standby.close();
    this.deferredAttachment = undefined;
    const task = this.attachmentTail.then(() => this.detachForToolHost(outgoing, inflight));
    this.attachmentTail = task.catch(() => {
      // Later lifecycle work joins settlement while callers receive the release error.
    });
    return task;
  }
  private start(context: ExtensionContext, event: SessionStartEvent): Promise<void> | undefined {
    if (this.disposed) {
      return;
    }
    const nextToolHost = isToolHostEvent(event);
    if (nextToolHost) {
      this.clearDeferredInventory();
      if (this.toolHost && this.stopping) {
        return this.attachmentTail;
      }
      this.toolHost = true;
      return this.releaseForToolHost();
    }
    if (this.toolHost) {
      this.toolHost = false;
      this.shutdown = new AbortController();
    } else if (this.stopping) {
      return;
    }
    this.clearDeferredInventory();
    const agentDir = resolveAgentDir(context, event);
    this.reporter.start(agentDir);
    const { mode } = context;
    const owner = context.sessionManager.getSessionId();
    const host = managedHost(context);
    const handoff = attachmentHandoff({
      ownerPid: host?.owner.pid,
      owner,
      reason: event.reason,
      previous: event.previousSessionFile,
      next: context.sessionManager.getSessionFile(),
    });
    claimRetainedHandoff(handoff, this.runtime);
    const binding = { context, owner, agentDir, base: ownerDirectory(agentDir, owner), host };
    this.deferredAttachment = undefined;
    if (this.child) {
      return this.queueAttachment(binding).then(() => this.scheduleWarmup(mode));
    }
    // Mirror AgyAgentOwner.resumeIfPresent(): defer base creation, SQLite ownership lock,
    // fs.watch, and CompletionCoordinator for fresh sessions with no existing subagent state.
    if (!fs.existsSync(binding.base)) {
      const epoch = this.releaseEpoch;
      this.completion?.close();
      this.completion = undefined;
      this.attachment = { kind: "deferred", binding };
      this.unsubscribeDeferredInventory = subscribeInventory(binding.base, () => {
        this.clearDeferredInventory();
        if (
          this.attachment.kind === "deferred" &&
          !this.stopping &&
          !this.toolHost &&
          this.releaseEpoch === epoch
        ) {
          void this.awaitAttachment().catch((error: unknown) => {
            if (binding.host === undefined) {
              this.reporter.report(undefined, `Agent runtime attachment: ${errorText(error)}`);
            }
          });
        }
      });
      this.scheduleWarmup(mode);
      return undefined;
    }
    if (
      host === undefined ||
      this.attachment.kind === "attached" ||
      this.attachment.kind === "attaching"
    ) {
      return this.queueAttachment(binding).then(() => this.scheduleWarmup(mode));
    }
    this.beginManagedAttachment(binding);
    this.scheduleWarmup(mode);
    return undefined;
  }
  private scheduleWarmup(mode: ExtensionContext["mode"]): void {
    if (this.child || this.stopping || this.warmup !== undefined) {
      return;
    }
    this.warmup = setTimeout(() => {
      this.warmup = undefined;
      // Pin the package's modules after attachment yields; first use can load them sooner.
      warmAgentModules(mode, this.reporter);
    }, 0).unref();
  }
  private queueAttachment(binding: AttachmentBinding): Promise<void> {
    const signal = this.shutdown.signal;
    const epoch = this.releaseEpoch;
    const attempt = this.attachmentTail.then(() => this.attach(binding, signal, epoch));
    this.attachmentTail = attempt.catch(() => {
      // The caller receives this attempt's failure; later lifecycle work only joins settlement.
    });
    return attempt;
  }
  private readonly loadObserver = async (): Promise<ObserverFactory> => {
    const ObserverView = this.uiObserver ?? (await tuiAgentModules.observe()).Observer;
    return (binding, changed) =>
      new ObserverView(
        binding.context,
        binding.base,
        changed,
        () => tuiAgentModules.observeScreen(),
        binding.agentDir,
      );
  };
  private attachStale(epoch: number): boolean {
    return this.toolHost || epoch !== this.releaseEpoch;
  }
  private attachEnded(epoch: number): boolean {
    return this.stopping || this.attachStale(epoch);
  }
  private ownsAttachment(
    attaching: Extract<AttachmentState, { readonly generation: string }>,
  ): boolean {
    return (
      this.attachment === attaching ||
      (this.attachment.kind === "attached" && this.attachment.generation === attaching.generation)
    );
  }
  private async attach(
    binding: AttachmentBinding,
    signal: AbortSignal,
    epoch: number,
  ): Promise<void> {
    if (epoch !== this.releaseEpoch) {
      return;
    }
    this.clearDeferredInventory();
    this.completion?.close();
    this.completion = undefined;
    const previous = this.attachment;
    const attaching: AttachmentState = { kind: "attaching", binding, generation: randomUUID() };
    const inflight: InflightAttachment = { attaching, previous, published: false };
    this.attachment = attaching;
    this.inflightAttachment = inflight;
    try {
      if (this.child) {
        this.attachment = { ...attaching, kind: "attached" };
        return;
      }
      const [, { CompletionCoordinator }, { settle }, { ParkedChildren }] = await Promise.all([
        fs.promises.mkdir(binding.base, { recursive: true, mode: 0o700 }),
        agentModules.completionCoordinator(),
        agentModules.notifications(),
        agentModules.parking(),
      ]);
      if (this.attachStale(epoch)) {
        if (this.attachment === attaching) {
          this.attachment = previous;
        }
        return;
      }
      this.parked ??= new ParkedChildren(
        () =>
          this.attachment.kind === "attached" ? { base: this.base, owner: this.owner } : undefined,
        signal,
      );
      publishAttachment(
        binding.base,
        ownIdentity(binding.host?.owner.pid),
        attaching.generation,
        binding.host !== undefined,
      );
      inflight.published = true;
      if (this.attachEnded(epoch)) {
        return;
      }
      this.settleRun = settle;
      this.completion = new CompletionCoordinator(
        this.pi,
        this.reporter,
        this.loadObserver,
        this.steering,
      );
      const attached: AttachmentState = { ...attaching, kind: "attached" };
      this.attachment = attached;
      this.completion.start(binding);
    } catch (error) {
      if (this.ownsAttachment(attaching)) {
        this.completion?.close();
        this.completion = undefined;
        this.attachment = { ...attaching, kind: "failed" };
      }
      throw error;
    } finally {
      if (this.inflightAttachment === inflight) {
        this.inflightAttachment = undefined;
      }
    }
  }
  private async leaveAttachment(
    state: Exclude<AttachmentState, { kind: "detached" }>,
    event: SessionShutdownEvent,
  ): Promise<void> {
    const { base, owner, host, context } = state.binding;
    const ownerPid = host?.owner.pid;
    const options = {
      base,
      owner,
      ownerPid,
      matches: (attachment: Attachment) => releasesAttachment(state, attachment),
    };
    const mode = shutdownMode(event);
    if (state.kind === "deferred" && !fs.existsSync(base)) {
      if (mode !== "release") {
        beginRetainedHandoff(
          this.runtime,
          attachmentHandoff({
            ownerPid,
            owner,
            reason: event.reason,
            previous: context.sessionManager.getSessionFile(),
            next: event.targetSessionFile,
          }),
        );
      }
      return;
    }
    // Reload retains the native queue and its admissions; switching and quitting discard it.
    if (mode === "release" || mode === "detach") {
      this.settleRun?.(owner, false, state);
    }
    if (mode === "release") {
      let releaseOwnerAttachment: Awaited<
        ReturnType<typeof agentModules.runControls>
      >["releaseOwnerAttachment"];
      try {
        ({ releaseOwnerAttachment } = await agentModules.runControls());
      } catch (error) {
        try {
          retireAttachment(options);
        } catch {
          // Preserve the module load failure after best-effort retirement.
        }
        throw error;
      }
      await releaseOwnerAttachment({
        ...options,
        report: (message) => this.reporter.report(undefined, message),
      });
      return;
    }
    const handoff = attachmentHandoff({
      ownerPid,
      owner,
      reason: event.reason,
      previous: context.sessionManager.getSessionFile(),
      next: event.targetSessionFile,
    });
    try {
      if (mode === "detach") {
        detachAttachment({ ...options, runtime: this.runtime });
      }
    } finally {
      beginRetainedHandoff(this.runtime, handoff);
    }
  }
  private async dispose(
    event: SessionShutdownEvent & { readonly processExiting?: boolean },
  ): Promise<void> {
    this.disposed = true;
    this.clearDeferredInventory();
    clearTimeout(this.warmup);
    this.warmup = undefined;
    this.standby.close();
    this.reporter.shutdown();
    this.completion?.close({ abandon: event.processExiting === true });
    this.completion = undefined;
    this.shutdown.abort();
    await this.attachmentTail;
    const state = this.attachment;
    if (this.child) {
      this.attachment = { kind: "detached" };
      return;
    }
    const releaseCurrent = async (): Promise<void> => {
      if (state.kind !== "detached") {
        await this.leaveAttachment(state, event);
        this.attachment = { kind: "detached" };
      }
    };
    if (shutdownMode(event) !== "release") {
      await releaseCurrent();
      return;
    }
    const tasks = [
      releaseCurrent(),
      agentModules
        .runControls()
        .then(({ releaseRetainedAttachments }) =>
          releaseRetainedAttachments(this.runtime, (message) =>
            this.reporter.report(undefined, message),
          ),
        ),
    ];
    const results = await Promise.allSettled(tasks);
    const rejected: { readonly index: number; readonly reason: unknown }[] = [];
    for (const [index, result] of results.entries()) {
      if (result.status === "rejected") {
        rejected.push({ index, reason: result.reason });
      }
    }
    if (rejected.length === 1) {
      const only = rejected[0];
      if (only !== undefined) {
        await tasks[only.index];
      }
    }
    if (rejected.length > 1) {
      throw new AggregateError(
        rejected.map(({ reason }) => reason),
        "Could not dispose agent runtime.",
      );
    }
  }
  private async stop(binding: AttachmentBinding, launch: Launch): Promise<void> {
    const { stopRun } = await agentModules.shutdown();
    if (
      this.toolHost ||
      this.stopping ||
      this.attachment.kind === "detached" ||
      this.attachment.kind === "failed" ||
      this.attachment.binding !== binding
    ) {
      return;
    }
    const stop = (): void => {
      stopRun(binding.base, launch, (message) => this.reporter.report(undefined, message));
    };
    if (this.attachment.kind === "attached") {
      stop();
    } else {
      withAttachmentOwner(binding.base, ownIdentity(binding.host?.owner.pid), stop);
    }
  }
  private async delegate(
    toolCallId: string,
    input: DelegateInput,
    signal: AbortSignal | undefined,
    context: ExtensionContext,
  ) {
    if (this.toolHost) {
      throw new Error("Delegation is disabled in tool-host mode.");
    }
    const { signal: shutdown } = this.shutdown;
    await this.awaitAttachment();
    const [{ executeOwnerDelegate }, { prepareLaunch }, { executionCwd }] = await Promise.all([
      agentModules.runControls(),
      agentModules.launch(),
      agentModules.cwd(),
    ]);
    const diagnostics: string[] = [];
    return executeOwnerDelegate({
      base: this.base,
      standby: { runners: this.standby, id: toolCallId },
      shutdown,
      signal,
      ctx: this.ctx,
      diagnostics,
      prepareLaunch: (preparation) =>
        prepareLaunch({
          signal: preparation,
          input,
          context,
          base: this.base,
          owner: this.owner,
          agentDir: this.binding.agentDir,
          thinking: context.thinkingLevel ?? this.pi.getThinkingLevel(),
          modelThinkingLevel: (provider, id) =>
            this.pi.getSettings().modelThinkingLevels?.[`${provider}/${id}`],
          executionCwd: executionCwd(this.pi, context),
          onDiagnostic: (message) => {
            diagnostics.push(message);
          },
        }),
      assertAttached: () => this.checkMain(),
    });
  }
  private async runs(input: RunsInput, signal: AbortSignal | undefined, context: ExtensionContext) {
    signal?.throwIfAborted();
    if (this.toolHost) {
      throw new Error("Run control is disabled in tool-host mode.");
    }
    const { signal: shutdown } = this.shutdown;
    await this.awaitAttachment();
    const [{ executeOwnerRuns }, { executionCwd }] = await Promise.all([
      agentModules.runControls(),
      agentModules.cwd(),
    ]);
    const completion = this.completion;
    const reply = await executeOwnerRuns(
      {
        base: this.base,
        owner: this.owner,
        shutdown,
        inventoryScope: this.binding,
        ctx: this.ctx,
        pi: this.pi,
        executionCwd: () => executionCwd(this.pi, context),
        scanCompletions: () => completion?.scan(),
        report: (message) => this.reporter.report(undefined, message),
      },
      input,
      signal,
    );
    if (input.action !== "unhandled" && input.action !== "handled") {
      completion?.markInspected(inspectedRunIds(input, reply.details));
    }
    return reply;
  }
  private readonly finishTurn = (): void => {
    this.completion?.endCompactionIfComplete("turn_end");
  };
  private readonly finishSettlement = (
    event: AgentSettledEvent & { readonly pendingCustomMessages?: readonly PendingCustomMessage[] },
    context: ExtensionContext,
  ): void => {
    this.steering?.clear();
    if (
      event.aborted &&
      event.pendingCustomMessages !== undefined &&
      this.attachment.kind === "attached"
    ) {
      this.settleRun?.(this.owner, false, this.attachment, {
        pi: this.pi,
        context,
        pendingCustomMessages: event.pendingCustomMessages,
      });
    }
    this.completion?.settled(event.aborted);
  };
  register(): void {
    if (!this.child) {
      this.pi.on("turn_start", (_event, ctx) => this.steering?.startTurn(ctx));
      this.compactCards?.registerCompactMessages(this.pi, [
        "agent-completion",
        "agent-watchdog",
        "subagent-notify",
      ]);
      this.pi.on("session_tree", () => {
        this.steering?.clear();
        this.standby.close();
        this.completion?.clearDeferredPhase();
        this.completion?.branchChanged();
        this.completion?.consumed();
        this.completion?.wake();
      });
      this.pi.on("session_before_compact", ({ reason }) => {
        if (reason !== "threshold") {
          this.steering?.clear();
        }
        this.completion?.beginDeferredPhase();
      });
      this.pi.on("session_compact", (event, ctx) => {
        retainFirstReports(this.pi, ctx.sessionManager, event);
        this.completion?.endDeferredPhase(event, ctx);
      });
      this.pi.on("session_compact_failed", (event, ctx) => {
        this.completion?.endDeferredPhase(event, ctx);
      });
      this.pi.on("session_before_tree", (event) => {
        this.completion?.beginDeferredPhase("tree", event.signal);
      });
      this.pi.on("agent_start", (event, ctx) => {
        this.steering?.clear();
        this.steering?.startRun(ctx.signal);
        this.completion?.startAgent(event, ctx);
        this.completion?.endTreeIfPending();
      });
      this.pi.on("session_start", () => this.standby.close());
      this.pi.on("message_start", ({ message }) => {
        if (message.role === "assistant") {
          this.standby.close();
          this.completion?.startAssistant();
        }
      });
      turnEvents(this.pi).on(
        "message_update",
        ({ assistantMessageEvent: event }, ctx) => {
          if (this.toolHost) {
            return;
          }
          if (
            event.type === "toolcall_start" ||
            event.type === "toolcall_delta" ||
            event.type === "toolcall_end"
          ) {
            const block =
              event.type === "toolcall_end"
                ? event.toolCall
                : event.partial.content[event.contentIndex];
            this.standby.update(
              event.contentIndex,
              block?.type === "toolCall" && block.name === "delegate" ? block.id : undefined,
              ctx.signal,
            );
          }
        },
        { assistantMessageEventTypes: ["toolcall_start", "toolcall_delta", "toolcall_end"] },
      );
      this.pi.on("message_end", ({ message }, ctx) => {
        if (message.role === "user" || message.role === "custom") {
          this.completion?.endInput(ctx, message);
        }
        if (message.role === "assistant") {
          this.steering?.clear();
          this.completion?.endAssistant(message);
        }
        if (message.role === "assistant" && this.standby.active) {
          if (message.stopReason === "aborted" || message.stopReason === "error") {
            this.standby.close();
          } else {
            this.standby.retain(
              new Set(
                message.content.flatMap((block) =>
                  block.type === "toolCall" && block.name === "delegate" ? [block.id] : [],
                ),
              ),
            );
          }
        }
      });
      this.pi.on("agent_end", () => {
        this.steering?.endRun();
        this.standby.close();
        this.completion?.flushWatchdog();
      });
      registerAgentsCommand(this.pi, async () => {
        if (
          (this.attachment.kind === "deferred" || this.attachment.kind === "waiting") &&
          !this.stopping
        ) {
          await this.awaitAttachment().catch(() => {
            // Leave observer unavailable if deferred or managed attachment cannot publish.
          });
        } else {
          await this.attachmentTail;
        }
        return this.completion?.getObserver();
      });
      this.pi.on("tool_execution_end", (event) => {
        this.standby.discard(event.toolCallId);
        if (
          this.ctx?.mode === "tui" &&
          (event.toolName === "delegate" || event.toolName === "agent_runs")
        ) {
          this.completion?.wake();
        }
      });
    }
    this.pi.events.on(WAKE, (request) => {
      if (isWakeRequest(request)) {
        if (this.toolHost) {
          request.reply(
            Promise.resolve({
              status: "failed",
              reason: "Parked child wake is disabled in tool-host mode.",
            }),
          );
          return;
        }
        request.reply(
          this.parked?.wake(request.peer, request.signal) ??
            Promise.resolve(
              request.signal?.aborted === true
                ? { status: "requested" }
                : { status: "failed", reason: "No active agent runtime owns this parked child." },
            ),
        );
      } else if (typeof request === "string" && !this.toolHost) {
        this.parked
          ?.wake(request)
          .catch((error: unknown) => this.reporter.report(undefined, errorText(error)));
      }
    });
    this.pi.events.on(PARKED_HISTORY, (request) => {
      if (isHistoryRequest(request)) {
        request.reply(this.parked?.history(request.peer) ?? Promise.resolve(undefined));
      }
    });
    this.pi.on("session_start", async (event, context) => {
      if (!this.child && !isToolHostEvent(event)) {
        // Only the first main startup needs the full SDK. Reattachment must
        // still enqueue its work synchronously with respect to shutdown.
        if (this.steering === undefined) {
          const { SteeringBudget } = await agentModules.steeringBudget();
          this.steering ??= new SteeringBudget();
        }
        if (this.disposed) {
          return;
        }
        this.steering.start(this.pi, context.sessionManager, this.finishTurn);
      } else {
        this.steering?.close();
      }
      return this.start(context, event);
    });
    this.pi.on("turn_end", (event, context) => {
      this.standby.close();
      const pending = context.hasPendingMessages() || event.context.pendingMessages.length > 0;
      const stopped = context.signal?.aborted === true;
      if (!pending && this.attachment.kind === "attached") {
        // Official Pi exposes a peek, not the exact retained set. Only a fully empty
        // stopped boundary proves withdrawal, and only for admissions already made.
        const aborted = stopped ? { pi: this.pi, context, pendingCustomMessages: [] } : undefined;
        if (this.settleRun?.(this.owner, false, this.attachment, aborted) === true) {
          this.completion?.wake();
        }
      }
      if (
        !stopped &&
        event.outcome === "completed" &&
        this.steering?.endTurn(event, context, pending) === true
      ) {
        this.finishTurn();
      }
      if (!pending) {
        this.completion?.flushWatchdog();
      }
    });
    this.pi.on("agent_settled", this.finishSettlement);
    this.pi.on("session_shutdown", (event) => {
      this.steering?.close();
      return this.dispose(event);
    });
    const current = (): SubagentBackgroundWorkInput | undefined => {
      if (
        this.child ||
        this.toolHost ||
        this.stopping ||
        this.attachment.kind === "detached" ||
        this.attachment.kind === "failed"
      ) {
        return;
      }
      const binding = this.attachment.binding;
      const { base, owner, context, host } = binding;
      return {
        base,
        owner,
        sessionManager: context.sessionManager,
        survivesRestart: host !== undefined,
        stop: (launch) => this.stop(binding, launch),
      };
    };
    registerForkEvent(this.pi, "background_work", async () => {
      const input = current();
      if (!input) {
        return;
      }
      const { subagentBackgroundWork } = await agentModules.backgroundWork();
      return {
        work: await subagentBackgroundWork({
          ...input,
          stop: (launch) => input.stop(latestRun(input.base, launch)),
        }),
      };
    });
    const sessionUsageQuery = (ctx?: ExtensionContext) => {
      if (this.child || this.toolHost || this.stopping) {
        return;
      }
      if (this.attachment.kind !== "detached") {
        const { base, owner, context } = this.attachment.binding;
        return { base, owner, sessionManager: context.sessionManager };
      }
      if (ctx === undefined) {
        return;
      }
      const owner = ctx.sessionManager.getSessionId();
      if (owner === "") {
        return;
      }
      return {
        base: ownerDirectory(resolveAgentDir(ctx), owner),
        owner,
        sessionManager: ctx.sessionManager,
      };
    };
    registerForkEvent(this.pi, "session_usage", async (_event, ctx) => {
      const query = sessionUsageQuery(ctx);
      if (query === undefined) {
        return { sources: [] };
      }
      const { collectSubagentSessionUsage } = await agentModules.sessionUsage();
      return collectSubagentSessionUsage(query);
    });
    if (this.child) {
      this.pi.on("tool_call", (event) => {
        if (event.toolName === "delegate" || event.toolName === "agent_runs") {
          return { block: true, reason: "Only main sessions may delegate or control agent runs." };
        }
        if (event.toolName === "ask_question") {
          return {
            block: true,
            reason:
              "Delegated subagents run headless without a user dialog UI and cannot call ask_question; report any open decision back to the parent session.",
          };
        }
        return;
      });
    }
    registerAgentTools(this.pi, {
      child: this.child,
      executeDelegate: (...args) => this.delegate(args[0], args[1], args[2], args[4]),
      executeRuns: (...args) => this.runs(args[1], args[2], args[4]),
      ...(this.child || this.compactCards === undefined
        ? {}
        : {
            delegateCard: this.compactCards.agentTools.delegate,
            runsCard: this.compactCards.agentTools.runs,
          }),
    });
  }
}
export default function agents(pi: ExtensionAPI, ui?: AgentUI): void {
  new AgentRuntime(pi, ui).register();
}
