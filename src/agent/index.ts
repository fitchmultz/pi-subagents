import * as fs from "node:fs";
import * as path from "node:path";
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
import { isChild, errorText, managedHost, preloadSDK, shutdownMode } from "./host.ts";
import { serveParked } from "./parking.ts";
import type { Attachment, Launch } from "./contracts.ts";
import { ownIdentity } from "./process.ts";
import { registerAgentTools, type DelegateInput, type RunsInput } from "./tool-schemas.ts";
import { ownerDirectory } from "./storage.ts";
import { registerSubagentBackgroundWork } from "./background-work.ts";
import { getPiAgentDir } from "../pi-intercom/agent-dir.ts";
import type { CompactCards } from "../shared/compact-cards.ts";
import { BackgroundReporter } from "../shared/background-reporting.ts";
import { OverseerController } from "./overseer.ts";
import { registerAgentsCommand } from "./observe-command.ts";
import { subscribeInventory } from "./inventory-events.ts";
import type { CompletionCoordinator, ObserverFactory } from "./completion-coordinator.ts";
import type { Observer } from "./observe.ts";

export interface AgentUI {
  readonly Observer?: typeof Observer;
  readonly compactCards?: CompactCards;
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
  completionCoordinator: lazyModule(() => import("./completion-coordinator.ts")),
  cwd: lazyModule(() => import("./cwd.ts")),
  launch: lazyModule(() => import("./launch.ts")),
  notifications: lazyModule(() => import("./notifications.ts")),
  overseerParentSkeptic: lazyModule(() => import("./overseer-parent-skeptic.ts")),
  process: lazyModule(() => import("./process.ts")),
  runControls: lazyModule(() => import("./run-controls.ts")),
  saved: lazyModule(() => import("./saved.ts")),
  shutdown: lazyModule(() => import("./shutdown.ts")),
  storage: lazyModule(() => import("./storage.ts")),
  view: lazyModule(() => import("./view.ts")),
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
  private settleRun: ((owner: string, hasPending: boolean) => boolean) | undefined;
  private attachmentTail: Promise<void> = Promise.resolve();
  private managedAttachment: Promise<void> | undefined;
  private deferredAttachment: Promise<void> | undefined;
  private unsubscribeDeferredInventory: (() => void) | undefined;
  private warmup: NodeJS.Immediate | undefined;
  private readonly shutdown = new AbortController();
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
      () => this.ensureOverseerBase(),
    );
  }
  private attachedBasePath(): string | undefined {
    return this.attachment.kind === "attached" ? this.base : undefined;
  }
  private async ensureOverseerBase(): Promise<string | undefined> {
    if (this.child || this.stopping) {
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
    if (this.stopping || this.attachment.kind !== "attached") {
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
  private start(context: ExtensionContext, event: SessionStartEvent): Promise<void> | undefined {
    if (this.stopping) {
      return;
    }
    this.clearDeferredInventory();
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
    const profile: unknown = Reflect.get(context, "agentDir");
    const agentDir = path.resolve(typeof profile === "string" ? profile : getPiAgentDir());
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
    this.warmup = setImmediate(() => {
      this.warmup = undefined;
      preloadSDK();
      // Pin the package's modules after attachment yields; first use can load them sooner.
      warmAgentModules(mode, this.reporter);
    }).unref();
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
      new ObserverView(binding.context, binding.base, changed, () =>
        tuiAgentModules.observeScreen(),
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
      const [, { CompletionCoordinator }, { settle }] = await Promise.all([
        fs.promises.mkdir(binding.base, { recursive: true, mode: 0o700 }),
        agentModules.completionCoordinator(),
        agentModules.notifications(),
      ]);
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
    clearImmediate(this.warmup);
    this.warmup = undefined;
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
    input: DelegateInput,
    signal: AbortSignal | undefined,
    context: ExtensionContext,
  ) {
    await this.awaitAttachment();
    const [{ executeOwnerDelegate }, { prepareLaunch }, { executionCwd }] = await Promise.all([
      agentModules.runControls(),
      agentModules.launch(),
      agentModules.cwd(),
    ]);
    const diagnostics: string[] = [];
    this.overseer.syncLiveContext(context);
    return executeOwnerDelegate({
      base: this.base,
      shutdown: this.shutdown.signal,
      signal,
      ctx: this.ctx,
      diagnostics,
      prepareLaunch: (preparation) => {
        const prepared = this.overseer.prepareDelegation(input);
        return prepareLaunch({
          signal: preparation,
          input,
          context,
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
  private async continueSaved(
    input: RunsInput & { id: string },
    context: ExtensionContext,
    signal: AbortSignal,
  ) {
    if (input.prompt === undefined) {
      throw new Error("continue requires the entire new prompt.");
    }
    const [
      { ensureActor },
      { savedContinuation },
      { continuationThinkingDiagnostics },
      { enqueue },
      { renderReceipt },
      { executionCwd, resolveDelegatedCwd },
    ] = await Promise.all([
      agentModules.process(),
      agentModules.saved(),
      agentModules.launch(),
      agentModules.storage(),
      agentModules.view(),
      agentModules.cwd(),
    ]);
    const cwd =
      input.cwd !== undefined
        ? resolveDelegatedCwd(executionCwd(this.pi, context), input.cwd, "Continuation")
        : undefined;
    const { launch, kind, previousThinking } = await savedContinuation({
      signal,
      id: input.id,
      prompt: input.prompt,
      cwd,
      readOnly: input.readOnly,
      thinking: input.thinking,
      persistent: input.persistent,
      overseer: this.activeOverseerLaunch(),
      context,
      base: this.base,
      agentDir: this.binding.agentDir,
    });
    if (kind === "created") {
      signal.throwIfAborted();
      enqueue(this.base, launch, { action: "run" });
      await ensureActor(this.base, launch, this.shutdown.signal);
    }
    const diagnostics =
      kind === "created" && previousThinking !== undefined
        ? continuationThinkingDiagnostics({
            provider: launch.provider,
            modelId: launch.model,
            previousThinking,
            nextThinking: input.thinking,
            ctx: context,
          })
        : [];
    return renderReceipt(this.base, launch, this.ctx, {
      receipt: kind === "created" ? "continuation" : "existing-successor",
      ...(diagnostics.length > 0 ? { diagnostics } : {}),
    });
  }
  private async runs(
    callId: string,
    input: RunsInput,
    signal: AbortSignal | undefined,
    context: ExtensionContext,
  ) {
    signal?.throwIfAborted();
    await this.awaitAttachment();
    const [{ executeOwnerRuns }, { executionCwd }] = await Promise.all([
      agentModules.runControls(),
      agentModules.cwd(),
    ]);
    if (input.action === "continue") {
      this.overseer.syncLiveContext(context);
    }
    const { inspection, ...reply } = await executeOwnerRuns(
      {
        base: this.base,
        owner: this.owner,
        shutdown: this.shutdown.signal,
        ctx: this.ctx,
        executionCwd: () => executionCwd(this.pi, context),
        activeOverseer: () => this.activeOverseerLaunch() ?? null,
        standingRules: () => this.overseer.currentStandingRules,
        scanCompletions: () => this.completion?.scan(),
        report: (message) => this.reporter.report(undefined, message),
        continueSaved: (savedInput, preparation) =>
          this.continueSaved(savedInput, context, preparation),
      },
      input,
      signal,
    );
    if (inspection) {
      this.completion?.inspected(callId, inspection);
    }
    return reply;
  }
  register(): void {
    if (!this.child) {
      this.compactCards?.registerCompactMessages(this.pi, [
        "agent-completion",
        "agent-escalation",
        "overseer-note",
        "subagent-notify",
      ]);
      this.overseer.register();
      this.pi.on("session_tree", () => this.completion?.wake());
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
        if (
          this.ctx?.mode === "tui" &&
          (event.toolName === "delegate" || event.toolName === "agent_runs")
        ) {
          this.completion?.wake();
        }
      });
    }
    serveParked(
      this.pi,
      () =>
        this.child || this.attachment.kind !== "attached"
          ? undefined
          : { base: this.base, owner: this.owner },
      this.shutdown.signal,
    );
    this.pi.on("session_start", (event, context) => this.start(context, event));
    this.pi.on("turn_end", (event, context) => {
      this.completion?.turnEnd(event);
      if (
        this.attachment.kind === "attached" &&
        this.settleRun?.(
          this.owner,
          context.hasPendingMessages() ||
            event.context.pendingMessages.some(
              // Context-only overseer notes wait for the turn-end flush; queued steering still holds admissions.
              (message) => message.role !== "custom" || message.customType !== "overseer-note",
            ),
        ) === true
      ) {
        this.completion?.wake();
      }
    });
    this.pi.on("agent_settled", () => this.completion?.settled());
    this.pi.on("session_shutdown", (event) => this.dispose(event));
    registerSubagentBackgroundWork(this.pi, () => {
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
      executeDelegate: (...args) => this.delegate(args[1], args[2], args[4]),
      executeRuns: (...args) => this.runs(args[0], args[1], args[2], args[4]),
      ...(this.child || this.compactCards === undefined
        ? {}
        : { renderResult: this.compactCards.renderCompactResult }),
    });
  }
}
export default function agents(pi: ExtensionAPI, ui?: AgentUI): void {
  new AgentRuntime(pi, ui).register();
}
