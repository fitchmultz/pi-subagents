import * as fs from "node:fs";
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import type {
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
  withAttachmentOwner,
  type AttachmentBinding,
  type AttachmentState,
} from "./attachment.ts";
import { isChild, errorText, managedHost, shutdownMode, turnEvents } from "./host.ts";
import { isHistoryRequest, isWakeRequest, PARKED_HISTORY, WAKE } from "../shared/parking.ts";
import type { ParkedChildren } from "./parking.ts";
import type { Attachment, Launch } from "./contracts.ts";
import { actor, observeAlive, ownIdentity } from "./process.ts";
import { runStatus } from "./run-state.ts";
import type { ParentRun } from "./overseer-parent-evidence.ts";
import { localActorAlive, RunnerStandby } from "./actor-spawn.ts";
import { registerAgentTools, type DelegateInput, type RunsInput } from "./tool-schemas.ts";
import {
  inventoryReader,
  latest as latestRun,
  ownerDirectory,
  type InventoryReader,
} from "./storage.ts";
import type { SubagentBackgroundWorkInput } from "./background-work.ts";
import type { CompactCards } from "../shared/compact-cards.ts";
import { BackgroundReporter } from "../shared/background-reporting.ts";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { isToolHostEvent } from "../shared/tool-host.ts";
import { OverseerController, resolveAgentDir } from "./overseer.ts";
import { registerAgentsCommand } from "./observe-command.ts";
import { subscribeInventory } from "./inventory-events.ts";
import type { CompletionCoordinator, ObserverFactory } from "./completion-coordinator.ts";
import type { settle } from "./notifications.ts";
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
    return [details.id, details.predecessor].filter((id): id is string => typeof id === "string");
  }
  const rows = isUnknownArray(details.runs) ? details.runs : [details];
  return rows.flatMap((row) => (isRecord(row) && typeof row.id === "string" ? [row.id] : []));
}

function latestParentLaunches(reader: InventoryReader) {
  const latest = new Map<string, Launch>();
  for (const id of reader.ids) {
    try {
      const launch = reader.launch(id);
      if (!launch) {
        continue;
      }
      const previous = latest.get(launch.rootId);
      if (
        !previous ||
        launch.predecessor === previous.id ||
        launch.createdAt > previous.createdAt
      ) {
        latest.set(launch.rootId, launch);
      }
    } catch {
      // Skip unreadable or foreign launches.
    }
  }
  return latest.values();
}

async function unfinishedStatus(base: string, launch: Launch) {
  const identity = actor(base, launch);
  const live =
    identity !== undefined &&
    (localActorAlive(identity) ?? (await observeAlive([identity]))[0] === true);
  return runStatus(base, launch, { kind: "saved-unadmitted" }, { live });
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
  usage: lazyModule(() => import("./usage.ts")),
  completionCoordinator: lazyModule(() => import("./completion-coordinator.ts")),
  cwd: lazyModule(() => import("./cwd.ts")),
  launch: lazyModule(() => import("./launch.ts")),
  notifications: lazyModule(() => import("./notifications.ts")),
  overseerParentSkeptic: lazyModule(() => import("./overseer-parent-skeptic.ts")),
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

class AgentRuntime {
  private readonly runtime = randomUUID();
  private attachment: AttachmentState = { kind: "detached" };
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
  private readonly child = isChild();
  private readonly pi: ExtensionAPI;
  private readonly overseer: OverseerController;
  private readonly uiObserver: typeof Observer | undefined;
  private readonly compactCards: CompactCards | undefined;
  constructor(pi: ExtensionAPI, ui?: AgentUI) {
    this.pi = pi;
    this.uiObserver = ui?.Observer;
    this.compactCards = ui?.compactCards;
    this.overseer = new OverseerController(
      pi,
      () => this.attachedBasePath(),
      () => agentModules.overseerParentSkeptic(),
      { ensureLiveBase: () => this.ensureOverseerBase(), snapshotRuns: () => this.parentRuns() },
    );
  }
  private async parentRuns(): Promise<readonly ParentRun[]> {
    if (this.attachment.kind === "detached") {
      return [];
    }
    const { base, owner } = this.binding;
    let reader;
    try {
      reader = inventoryReader(this.binding, base, owner);
    } catch {
      return [];
    }
    const { readCanonicalResult } = await agentModules.usage();
    const runs: ParentRun[] = [];
    for (const launch of latestParentLaunches(reader)) {
      try {
        const { id, name, cwd, createdAt } = launch;
        const result = reader.result(id, () => readCanonicalResult(base, launch));
        const status = result?.status ?? (await unfinishedStatus(base, launch));
        runs.push({ id, name, cwd, createdAt, status, endedAt: result?.endedAt });
      } catch {
        // An unreadable or foreign record cannot establish a run's status.
      }
    }
    return runs;
  }
  private attachedBasePath(): string | undefined {
    return this.attachment.kind === "attached" ? this.base : undefined;
  }
  private async ensureOverseerBase(): Promise<string | undefined> {
    if (this.child || this.toolHost || this.stopping) {
      return undefined;
    }
    const existing = this.attachedBasePath();
    if (existing !== undefined) {
      return existing;
    }
    if (this.attachment.kind !== "deferred" && this.attachment.kind !== "waiting") {
      return undefined;
    }
    try {
      await this.awaitAttachment();
      return this.attachedBasePath();
    } catch {
      return undefined;
    }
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
    this.attachment = waiting;
    const host = binding.host;
    if (host === undefined) {
      return;
    }
    // session_start must return before the launcher can acknowledge readiness.
    // Tool execution instead joins readiness and the publication it starts.
    this.managedAttachment = host.ready
      .then((accepted) =>
        accepted && !this.stopping && this.attachment === waiting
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
  private async detachForToolHost(): Promise<void> {
    const previous = this.attachment;
    this.attachment = { kind: "detached" };
    if (!this.child && previous.kind !== "detached") {
      await this.leaveAttachment(previous, { type: "session_shutdown", reason: "quit" });
    }
  }
  private releaseForToolHost(): Promise<void> {
    this.shutdown.abort();
    this.shutdown = new AbortController();
    this.parked = undefined;
    clearTimeout(this.warmup);
    this.warmup = undefined;
    this.completion?.close();
    this.completion = undefined;
    this.standby.close();
    this.deferredAttachment = undefined;
    const task = this.attachmentTail.then(() => this.detachForToolHost());
    this.attachmentTail = task.catch(() => {
      // Later lifecycle work joins settlement while callers receive the release error.
    });
    return task;
  }
  private start(context: ExtensionContext, event: SessionStartEvent): Promise<void> | undefined {
    if (this.stopping) {
      return;
    }
    this.clearDeferredInventory();
    this.toolHost = isToolHostEvent(event);
    if (this.toolHost) {
      return this.releaseForToolHost();
    }
    this.reporter.start();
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
    const agentDir = resolveAgentDir(context, event);
    const binding = { context, owner, agentDir, base: ownerDirectory(agentDir, owner), host };
    this.deferredAttachment = undefined;
    if (this.child) {
      return this.queueAttachment(binding).then(() => this.scheduleWarmup(mode));
    }
    // Mirror AgyAgentOwner.resumeIfPresent(): defer base creation, SQLite ownership lock,
    // fs.watch, and CompletionCoordinator for fresh sessions with no existing subagent state.
    if (!fs.existsSync(binding.base)) {
      this.completion?.close();
      this.completion = undefined;
      this.attachment = { kind: "deferred", binding };
      this.unsubscribeDeferredInventory = subscribeInventory(binding.base, () => {
        this.clearDeferredInventory();
        if (this.attachment.kind === "deferred" && !this.stopping) {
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
    const attempt = this.attachmentTail.then(() => this.attach(binding));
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
  private async attach(binding: AttachmentBinding): Promise<void> {
    this.clearDeferredInventory();
    this.completion?.close();
    const attaching: AttachmentState = { kind: "attaching", binding, generation: randomUUID() };
    this.attachment = attaching;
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
      if (this.toolHost) {
        this.attachment = { kind: "detached" };
        return;
      }
      this.parked ??= new ParkedChildren(
        () =>
          this.attachment.kind === "attached" ? { base: this.base, owner: this.owner } : undefined,
        this.shutdown.signal,
      );
      publishAttachment(
        binding.base,
        ownIdentity(binding.host?.owner.pid),
        attaching.generation,
        binding.host !== undefined,
      );
      if (this.stopping) {
        return;
      }
      this.settleRun = settle;
      this.completion = new CompletionCoordinator(this.pi, this.reporter, this.loadObserver);
      this.attachment = { ...attaching, kind: "attached" };
      this.overseer.publishLive(binding.base, binding.context);
      this.completion.start(binding);
    } catch (error) {
      this.attachment = { ...attaching, kind: "failed" };
      throw error;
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
      const { releaseOwnerAttachment } = await agentModules.runControls();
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
  private async dispose(event: SessionShutdownEvent): Promise<void> {
    this.clearDeferredInventory();
    clearTimeout(this.warmup);
    this.warmup = undefined;
    this.standby.close();
    this.reporter.shutdown();
    this.completion?.close();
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
    const { releaseRetainedAttachments } = await agentModules.runControls();
    const results = await Promise.allSettled([
      releaseCurrent(),
      releaseRetainedAttachments(this.runtime, (message) =>
        this.reporter.report(undefined, message),
      ),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        const error: unknown = result.reason;
        throw error instanceof Error ? error : new Error(errorText(error), { cause: error });
      }
    }
  }
  private async stop(binding: AttachmentBinding, launch: Launch): Promise<void> {
    const { stopRun } = await agentModules.shutdown();
    if (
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
      prepareLaunch: (preparation) => {
        const prepared = this.overseer.prepareDelegation(input);
        return prepareLaunch({
          signal: preparation,
          input,
          context,
          captureOwner: () => this.overseer.syncLiveContext(context),
          standingRules: this.overseer.currentStandingRules,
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
          ...prepared,
        });
      },
      assertAttached: () => this.checkMain(),
    });
  }
  private activeOverseerLaunch() {
    return this.overseer.current.enabled
      ? {
          enabled: true as const,
          judge: this.overseer.current.judge,
          ...(this.overseer.current.structuralCheckpoints === true
            ? { structuralCheckpoints: true as const }
            : {}),
        }
      : undefined;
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
    if (input.action === "continue") {
      this.overseer.syncLiveContext(context);
    }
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
        activeOverseer: () => this.activeOverseerLaunch() ?? null,
        standingRules: () => this.overseer.currentStandingRules,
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
  register(): void {
    if (!this.child) {
      this.compactCards?.registerCompactMessages(this.pi, [
        "agent-completion",
        "agent-escalation",
        "agent-watchdog",
        "overseer-note",
        "subagent-notify",
      ]);
      this.overseer.register();
      this.pi.on("session_tree", () => {
        this.standby.close();
        this.completion?.clearDeferredPhase();
        this.completion?.branchChanged();
        this.completion?.consumed();
        this.completion?.wake();
      });
      this.pi.on("session_before_compact", () => {
        this.completion?.beginDeferredPhase();
      });
      this.pi.on("session_compact", (event, ctx) => {
        this.completion?.endDeferredPhase(!event.willRetry, ctx);
      });
      this.pi.on("session_compact_failed", (event, ctx) => {
        this.completion?.endDeferredPhase(!event.willRetry, ctx);
      });
      this.pi.on("session_before_tree", (event) => {
        this.completion?.beginDeferredPhase("tree", event.signal);
      });
      this.pi.on("agent_start", () => {
        this.completion?.endCompactionIfComplete();
        this.completion?.endTreeIfPending();
      });
      this.pi.on("session_start", () => this.standby.close());
      this.pi.on("message_start", ({ message }) => {
        if (message.role === "assistant") {
          this.standby.close();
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
      this.pi.on("message_end", ({ message }) => {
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
        this.standby.close();
        this.completion?.flushWatchdog();
      });
      registerAgentsCommand(this.pi, async () => {
        if (this.attachment.kind === "deferred" && !this.stopping) {
          await this.awaitAttachment().catch(() => {
            // Leave observer unavailable if deferred attachment cannot publish.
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
    this.pi.on("session_start", (event, context) => this.start(context, event));
    this.pi.on("turn_end", (event, context) => {
      this.standby.close();
      const pending = context.hasPendingMessages() || event.context.pendingMessages.length > 0;
      if (
        this.attachment.kind === "attached" &&
        this.settleRun?.(this.owner, pending, this.attachment) === true
      ) {
        this.completion?.wake();
      }
      if (!pending) {
        this.completion?.flushWatchdog();
      }
    });
    this.pi.on("agent_settled", () => this.completion?.settled());
    this.pi.on("session_shutdown", (event) => this.dispose(event));
    const current = (): SubagentBackgroundWorkInput | undefined => {
      if (
        this.child ||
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
    Reflect.apply(this.pi.on.bind(this.pi), undefined, [
      "background_work",
      async () => {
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
      },
    ]);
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
    Reflect.apply(this.pi.on.bind(this.pi), undefined, [
      "session_usage",
      async (_event: unknown, ctx?: ExtensionContext) => {
        const query = sessionUsageQuery(ctx);
        if (query === undefined) {
          return { sources: [] };
        }
        const { collectSubagentSessionUsage } = await agentModules.sessionUsage();
        return collectSubagentSessionUsage(query);
      },
    ]);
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
        : { renderResult: this.compactCards.renderCompactResult }),
    });
  }
}
export default function agents(pi: ExtensionAPI, ui?: AgentUI): void {
  new AgentRuntime(pi, ui).register();
}
