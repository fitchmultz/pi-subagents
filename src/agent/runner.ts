import * as fs from "node:fs";
import { enableCompileCache } from "node:module";
import * as path from "node:path";
import type { ValidatedTarget } from "./preflight.ts";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeferredEntries } from "../shared/session-entries.ts";
import type { Attributed } from "../shared/message-origin.ts";
import { resolveIntercomPresenceName } from "../pi-intercom/identity.ts";
import { STOP_ESCALATION_TIMEOUT_MS, type Command, type Launch, type Result } from "./contracts.ts";
import { withRuntime, runDirectory, safeId, savedLaunch, write } from "./storage.ts";
import { ownIdentity, shells, signalProcess } from "./process.ts";
import { ParentCheck } from "./parent-check.ts";
import { errorText, loadHostAI, selectWorkerSDK, type WorkerSDK } from "./host.ts";
import { Parking, type ParkOutcome, type Runtime } from "./parking.ts";
import { trackRunActivity, writeRetryingActivity } from "./activity.ts";
import { UsageIndex } from "./usage.ts";
import { initializeCwd, selectCwd } from "./cwd.ts";
import { childRuntime, type PreparedChild } from "./child-runtime.ts";
import {
  applyPersistentMode,
  assertDeadlineRenewable,
  assertLaunchModel,
  hasHostedDeadline,
  reasoningSnapshot,
  renewExhaustedDeadline,
} from "./persistent.ts";
import { ActorObservation, type ObservationStats } from "./observation.ts";
import { BackgroundWait, endSession, reporting } from "./background-work.ts";
import { DirectoryWatch, Wake } from "./wake.ts";
import { parkedToken, recordWakeFailure, workingPath } from "./generation.ts";
import { matchesActorLaunch } from "./run-state.ts";
import { CommandInbox } from "./runner-commands.ts";
import {
  observeNativeTurn,
  type NativeTurnObserver,
  type PromptDisposition,
} from "./runner-turn-observer.ts";
import { captureResult, saveResult, saveTerminalResult } from "./runner-result.ts";
import { waitForProvider } from "./provider-readiness.ts";
import { createTurnRecovery } from "./turn-recovery.ts";

interface LiveActor {
  readonly session: AgentSession;
  readonly sessionId: string;
  readonly context: { readonly pi: ExtensionAPI; readonly ctx: ExtensionContext };
  readonly observation: ActorObservation;
  readonly turns: NativeTurnObserver;
}
type ActorPhase =
  | { readonly kind: "unopened" }
  | { readonly kind: "live"; readonly actor: LiveActor }
  | { readonly kind: "finished" };
type StopPhase =
  | { readonly kind: "active" }
  | { readonly kind: "stopping"; deadline?: NodeJS.Timeout; ended?: Promise<void> | undefined };
type ObserveRun = (
  event: { kind: "bind" | "wait" | "resume" } | { kind: "release"; reason: Result["status"] },
) => void;
class Actor {
  private work:
    | { readonly kind: "idle"; readonly wait?: never }
    | {
        readonly kind: "running";
        readonly launch: Launch;
        readonly task: Promise<void>;
        entered?: boolean;
        error?: string;
        /** Journal boundary captured immediately before the delegated prompt. */
        baseline?: ReadonlySet<string>;
        /** Only the current extended backoff timer, not the native turn. */
        retryBackoff?: AbortController | undefined;
        /** Set once the run stays open for the session's own background work. */
        wait?: BackgroundWait | undefined;
        /** Blocks new steering once terminal result saving begins. */
        finalizing?: boolean;
      } = { kind: "idle" };
  private phase: ActorPhase = { kind: "unopened" };
  private stopPhase: StopPhase = { kind: "active" };
  private readonly stoppingController = new AbortController();
  private disposing = false;
  private exitWhenIdle = false;
  private nextParentCheck = 0;
  private parkOutcome: ParkOutcome = "resident";
  private readonly parent: ParentCheck;
  // Raised when durable commands may need admission: change hints and stop.
  private readonly wake = new Wake();
  // A deferred run waits for an idle session, which has no command-file event.
  private deferredRun = false;
  private readonly errors: string[] = [];
  private readonly commands: CommandInbox;
  private readonly accounting = new UsageIndex();
  private readonly base: string;
  private readonly initial: Launch;
  private latestLaunch: Launch;
  private readonly token: string;
  constructor(base: string, initial: Launch, token: string) {
    this.base = base;
    this.initial = initial;
    this.latestLaunch = initial;
    this.token = token;
    this.commands = new CommandInbox(base, initial, token);
    this.parent = new ParentCheck(path.join(base, "attachment.json"), this.stop, this.errors);
  }
  private activeLaunch(): Launch {
    return this.work.kind === "running" ? this.work.launch : this.latestLaunch;
  }
  private get dir(): string {
    return runDirectory(this.base, this.initial.rootId);
  }
  private get stopping(): boolean {
    return this.stopPhase.kind === "stopping";
  }
  private get exiting(): boolean {
    return this.stopping || this.exitWhenIdle;
  }
  private get actor(): LiveActor | undefined {
    return this.phase.kind === "live" ? this.phase.actor : undefined;
  }
  private requireActor(): LiveActor {
    const actor = this.actor;
    if (!actor) {
      throw new Error("Native child session is not ready.");
    }
    return actor;
  }
  private captureFault(action: () => void): void {
    try {
      action();
    } catch (error) {
      this.errors.push(errorText(error));
    }
  }
  private readonly stop = (): void => {
    if (this.stopping) {
      return;
    }
    const actor = this.actor;
    const work = this.work;
    const ending: Extract<StopPhase, { kind: "stopping" }> = { kind: "stopping" };
    this.stopPhase = ending;
    this.stoppingController.abort();
    this.wake.raise();
    this.captureFault(() =>
      write(path.join(this.dir, `stopping-${safeId(this.token)}.json`), { at: Date.now() }),
    );
    this.captureFault(() =>
      write(path.join(this.dir, "stop-acknowledged.json"), {
        at: Date.now(),
        id: work.kind === "running" ? work.launch.id : undefined,
      }),
    );
    work.wait?.end();
    ending.ended =
      actor && !this.disposing
        ? endSession(actor.session, (error) => {
            this.errors.push(errorText(error));
          })
        : undefined;
    this.stopShells("SIGTERM");
    // Parent death leaves no parent-side escalation timer to stop an uncooperative tool.
    ending.deadline = setTimeout(() => {
      this.stopShells("SIGKILL");
      process.exit(1);
    }, STOP_ESCALATION_TIMEOUT_MS);
    ending.deadline.unref();
  };
  private stopShells(signal: NodeJS.Signals): void {
    this.captureFault(() => {
      for (const identity of shells(this.base, this.initial, this.token)) {
        this.captureFault(() => {
          signalProcess(identity, signal);
        });
      }
    });
  }
  private run(launch: Launch): void {
    const actor = this.requireActor();
    this.latestLaunch = launch;
    const { id, rootId, owner, predecessor } = launch;
    const identity = {
      version: 1,
      sessionId: actor.sessionId,
      childRunId: id,
      rootId,
      owner,
      ...(predecessor === undefined ? {} : { predecessor }),
    };
    const observe: ObserveRun = (event) => {
      try {
        actor.context.pi.events.emit("pi-subagents:run-lifecycle", {
          ...identity,
          at: Date.now(),
          ...event,
        });
      } catch {
        // Optional observers cannot affect delegated execution or the saved result.
      }
    };
    const task = Promise.resolve().then(() => this.executeRun(launch, actor, observe));
    // A failure publishing the result remains observed after the work slot returns to idle.
    const observed = task.catch((error: unknown) => this.observeBrokenRun(launch, error));
    this.work = { kind: "running", launch, task: observed };
    actor.observation.working(true);
    observe({ kind: "bind" });
  }
  private requestExitWhenIdle(): void {
    if (this.exitWhenIdle) {
      return;
    }
    this.exitWhenIdle = true;
    this.wake.raise();
    if (!this.stopping) {
      this.captureFault(() =>
        write(path.join(this.dir, `stopping-${safeId(this.token)}.json`), { at: Date.now() }),
      );
    }
  }
  private publishRunResult(settled: ReturnType<typeof captureResult>): void {
    if (settled.terminalFailure) {
      this.requestExitWhenIdle();
    }
    saveResult(this.base, settled);
  }
  /** A run whose own save failed still ends with a terminal result and a recorded fault. */
  private observeBrokenRun(launch: Launch, error: unknown): void {
    this.errors.push(errorText(error));
    process.exitCode = 1;
    this.captureFault(() => this.requestExitWhenIdle());
    this.captureFault(() => saveTerminalResult(this.base, launch, this.stopping, errorText(error)));
  }
  private preparePrompt(session: AgentSession, launch: Launch): void {
    if (launch.provider !== this.initial.provider || launch.model !== this.initial.model) {
      throw new Error("Continuation model snapshot changed unexpectedly.");
    }
    // Stop was admitted while this run was only scheduled; no prompt follows a stop.
    if (this.stopping) {
      throw new Error("Stopped before the run started; no prompt was submitted.");
    }
    applyPersistentMode(session, launch.persistent === true);
    if (launch.persistent !== true && session.thinkingLevel !== launch.thinking) {
      session.setThinkingLevel(launch.thinking);
    }
  }
  /** Pi has reserved our prompt but has not rendered directory context yet. */
  private beforeUserStart(pi: ExtensionAPI, ctx: ExtensionContext): void {
    const work = this.work;
    if (
      work.kind !== "running" ||
      work.launch.explicitCwd !== true ||
      work.baseline !== undefined ||
      work.finalizing === true
    ) {
      return;
    }
    try {
      this.stoppingController.signal.throwIfAborted();
      selectCwd(pi, ctx, work.launch.cwd);
      work.entered = true;
    } catch (error) {
      // Pi reports hook errors and continues. Abort before any request can use the wrong cwd.
      work.error = errorText(error);
      ctx.abort();
    }
  }
  private async submitPrompt(
    { session, context, turns }: LiveActor,
    launch: Launch,
    onStarted: () => void,
  ): Promise<PromptDisposition> {
    for (;;) {
      // Pi reports idle during agent_settled hooks; join any native turn or settlement first.
      const wake = turns.waiting();
      if (wake !== undefined) {
        await this.waitUnlessStopped(wake);
        continue;
      }
      this.stoppingController.signal.throwIfAborted();
      let disposition: PromptDisposition | undefined;
      const admission = { started: false };
      try {
        assertLaunchModel(launch, session.model);
        if (launch.persistent === true) {
          assertDeadlineRenewable(session);
        }
        const options: Attributed<NonNullable<Parameters<AgentSession["prompt"]>[1]>> & {
          rejectWhenBusy: true;
        } = {
          expandPromptTemplates: false,
          rejectWhenBusy: true,
          origin: { kind: "parent", name: launch.owner },
          preflightResult: (result) => {
            if (this.stopping) {
              context.ctx.abort();
              return;
            }
            if (result === "started") {
              if (!admission.started) {
                admission.started = true;
                onStarted();
              }
              disposition = "started";
            } else if (result === "handled") {
              disposition = "handled";
            }
          },
        };
        const prompt = session.prompt(launch.prompt, options);
        void prompt.catch(() => {
          // Stop abandons the unresolved prompt; its later failure stays observed here.
        });
        await this.waitUnlessStopped(prompt, () => !admission.started);
      } catch (failure) {
        // Pi can still lose the idle slot during async input/auth preflight. This refusal
        // is emitted before any delegated message is admitted.
        if (admission.started || !errorText(failure).startsWith("Agent is already processing.")) {
          throw failure;
        }
        continue;
      }
      if (disposition === undefined) {
        throw new Error("Pi did not report a prompt disposition.");
      }
      return disposition;
    }
  }
  /** Stop abandons only when `canAbort()` holds; a started turn awaits full settlement. */
  private async waitUnlessStopped(
    wait: Promise<void>,
    canAbort: () => boolean = () => true,
  ): Promise<void> {
    const signal = this.stoppingController.signal;
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        wait,
        new Promise<void>((resolve) => {
          abort = () => {
            if (canAbort()) {
              resolve();
            }
          };
          signal.addEventListener("abort", abort);
        }),
      ]);
    } finally {
      if (abort) {
        signal.removeEventListener("abort", abort);
      }
    }
    if (canAbort()) {
      signal.throwIfAborted();
    }
  }
  private async executeRun(launch: Launch, actor: LiveActor, observe: ObserveRun): Promise<void> {
    let reason: Result["status"] | undefined;
    try {
      const { session, context } = actor;
      const work = this.work;
      if (work.kind !== "running") {
        throw new Error("Delegated run lost its admission.");
      }
      const journalBoundary = () =>
        new Set(getDeferredEntries(session.sessionManager).map((entry) => entry.id));
      // Keep pre-prompt compaction billable, but advance past any independent wake
      // that settles before the delegated prompt starts.
      let boundary = journalBoundary();
      const automaticCompactions = new Set<string>();
      using tracking = new DisposableStack();
      using _turns = {
        [Symbol.dispose]: actor.turns.watch({
          onStarted: () => work.wait?.foregroundStarted(),
          onSettled: () => {
            if (work.baseline === undefined && work.finalizing !== true) {
              boundary = journalBoundary();
            }
          },
        }),
      };
      let handled = false;
      try {
        this.preparePrompt(session, launch);
        const recovery = { launch, session, signal: this.stoppingController.signal };
        await waitForProvider({
          ...recovery,
          onRetrying: (retrying) => writeRetryingActivity(this.base, launch, retrying),
        });
        this.stoppingController.signal.throwIfAborted();
        const disposition = await this.submitPrompt(actor, launch, () => {
          work.baseline = boundary;
          try {
            this.stoppingController.signal.throwIfAborted();
            if (launch.explicitCwd === true && work.entered !== true) {
              throw new Error("Pi did not confirm the delegated checkout before starting.");
            }
            const telemetry = this.accounting.watch(this.base, launch, work.baseline);
            tracking.defer(telemetry.close);
            const tracker = trackRunActivity(this.base, launch, session, telemetry.refresh);
            tracking.defer(tracker.close);
            tracking.defer(
              context.pi.on("session_compact", ({ reason: compactionReason }) => {
                if (compactionReason === "manual") {
                  return;
                }
                const manager = session.sessionManager;
                // Official Pi locates the event entry by summary, which can match an older copy.
                let entry = manager.getLeafEntry();
                while (entry !== undefined && entry.type !== "compaction") {
                  entry = entry.parentId === null ? undefined : manager.getEntry(entry.parentId);
                }
                if (entry !== undefined) {
                  automaticCompactions.add(entry.id);
                }
              }),
            );
            if (launch.persistent === true) {
              renewExhaustedDeadline(session);
            }
            // Preflight may have held guidance before the actor's first change hint.
            // Pi now owns this turn and drains steering before the first request.
            this.admitGuidance(launch);
            const recoverTurn = createTurnRecovery({
              ...recovery,
              onBackoff: (backoff) => {
                work.retryBackoff = backoff?.controller;
                tracker.setRetrying(backoff?.failed);
                actor.observation.retrying(backoff !== undefined);
              },
            });
            tracking.defer(context.pi.on("agent_before_settle", recoverTurn));
          } catch (failure) {
            // Native preflightResult runs outside Pi's prompt cleanup. Abort rather than throw.
            work.error ??= errorText(failure);
            context.ctx.abort();
          }
        });
        handled = disposition === "handled";
        if (disposition === "started" && !this.stopping && reporting(session)) {
          // No await since the prompt: guidance for the now idle session always finds the wait.
          const file = path.join(runDirectory(this.base, launch.id), "waiting.json");
          work.wait = new BackgroundWait(
            session,
            file,
            (failure) => this.errors.push(errorText(failure)),
            (kind) => observe({ kind }),
          );
          await work.wait.settled();
        }
      } catch (failure) {
        work.error ??= errorText(failure);
      }
      work.wait = undefined;
      work.finalizing = true;
      this.captureFault(() => this.admitGuidance(launch));
      const settled = captureResult(launch, {
        session,
        baseline: work.baseline ?? journalBoundary(),
        automaticCompactions,
        accounting: this.accounting,
        stopping: this.stopping,
        error: work.error,
        handled,
      });
      tracking.dispose();
      this.publishRunResult(settled);
      reason = settled.result.status;
    } finally {
      // The shutdown wake can be consumed as soon as this frame returns.
      this.work = { kind: "idle" };
      try {
        actor.observation.working(false);
      } finally {
        observe({ kind: "release", reason: reason ?? (this.stopping ? "stopped" : "failed") });
      }
    }
  }
  private admitPending(): void {
    for (const command of this.commands.pending()) {
      this.accept(command);
    }
  }
  private admitGuidance(launch: Launch): void {
    for (const command of this.commands.pending()) {
      if (command.action === "steer" && command.runId === launch.id) {
        this.accept(command);
      }
    }
  }
  private accept(command: Command): void {
    const { session, turns } = this.requireActor();
    const launch = this.commands.launch(command);
    if (!launch) {
      return;
    }
    if (command.action === "run" && !matchesActorLaunch(launch, this.initial)) {
      this.stop();
      return;
    }
    if (command.action === "run" && (this.exiting || this.work.kind === "running" || turns.busy)) {
      this.deferredRun = true;
      return;
    }
    const work = this.stopping || this.work.kind !== "running" ? undefined : this.work;
    const admitted = this.commands.admit(command, launch, work, session, this.errors);
    if (admitted === "deferred") {
      this.deferredRun = true;
    } else if (admitted === "accepted") {
      this.applyCommand(command, launch, session);
    }
  }
  private applyCommand(command: Command, launch: Launch, session: AgentSession): void {
    switch (command.action) {
      case "stop":
        this.stop();
        return;
      case "run":
        this.run(launch);
        return;
      case "steer": {
        if (session.isIdle && this.work.wait) {
          this.work.wait.guide(command.prompt, launch.owner);
          return;
        }
        // Synchronous native queue admission cannot turn into an idle prompt after an await.
        const message: Attributed<
          Extract<Parameters<typeof session.agent.steer>[0], { role: "user" }>
        > = {
          role: "user",
          content: [{ type: "text", text: command.prompt }],
          timestamp: Date.now(),
          origin: { kind: "parent", name: launch.owner },
        };
        session.agent.steer(message);
        if (this.work.kind === "running") {
          // Only preempt our extended wait; abortRetry() cancels Pi's retry and resets its budget.
          this.work.retryBackoff?.abort();
        }
        break;
      }
    }
  }
  private shouldExit(): boolean {
    const now = performance.now();
    if (!this.stopping && now >= this.nextParentCheck) {
      this.nextParentCheck = now + 1000;
      // One observation at a time; a slow one keeps the regular schedule.
      this.parent.check().catch((error: unknown) => this.errors.push(errorText(error)));
    }
    return this.exiting && this.work.kind === "idle" && (this.actor?.session.isIdle ?? true);
  }
  /** Durable command readiness, not elapsed time, defines admission. */
  async #admitCommands(runtime: Runtime, parked: Parking): Promise<void> {
    // Queued commands create this directory; otherwise the inbox does and the next pass arms.
    const directory = this.commands.directory;
    const commands = new DirectoryWatch(directory, () => true, this.wake.raise);
    try {
      while (!this.shouldExit()) {
        // Each liveness tick also rechecks the directory for change hints the OS dropped.
        const watch = commands.ensure();
        if ((this.wake.take() || this.deferredRun || watch !== "watching") && !this.exiting) {
          this.deferredRun = false;
          this.admitPending();
        }
        if (await this.park(runtime, parked)) {
          return;
        }
        const polling = this.deferredRun || this.exiting || watch === "unwatched";
        const tick = Math.max(1, this.nextParentCheck - performance.now());
        await this.wake.sleep(polling ? 100 : tick);
      }
    } finally {
      commands.close();
    }
  }
  /** Parks a final-idle actor; the parent/stop owner stays live while preparation awaits. */
  private async park(runtime: Runtime, parked: Parking): Promise<boolean> {
    const actor = this.actor;
    const busy =
      this.exiting || this.work.kind === "running" || actor?.observation.watched === true;
    if (!actor?.context.pi) {
      return false;
    }
    let watch: { signal: AbortSignal; timer: NodeJS.Timeout } | undefined;
    const startWatch = () => {
      const owner = new AbortController();
      const timer = setInterval(() => {
        if (this.shouldExit() || this.stopping) {
          owner.abort();
        }
      }, 100);
      return { signal: owner.signal, timer };
    };
    try {
      this.parkOutcome = await parked.park(runtime, {
        pi: actor.context.pi,
        busy,
        // Preparation requests the signal only after eligibility passes.
        get signal() {
          watch ??= startWatch();
          return watch.signal;
        },
        // Raced commands and viewers keep this actor resident; the loop admits after release.
        quiet: () => {
          const queued = this.commands.pending().some((command) => this.commands.launch(command));
          if (queued) {
            this.wake.raise();
          }
          const idle = this.work.kind === "idle" && !this.exiting;
          return !queued && idle && !actor.observation.watched;
        },
        errors: this.errors,
        dispose: () => {
          // Strict native shutdown owns abort from here; a second abort invalidates its save.
          this.disposing = true;
          return runtime.dispose();
        },
      });
    } finally {
      clearInterval(watch?.timer);
    }
    return this.parkOutcome !== "resident";
  }
  async #start(sdk: WorkerSDK, parked: Parking, validated?: ValidatedTarget): Promise<Runtime> {
    let sessionManager: ReturnType<Parking["open"]>;
    let prepared: PreparedChild | undefined;
    try {
      sessionManager = parked.open();
      prepared = preparedFor(this.initial, this.dir, parked, validated);
    } catch (error) {
      await validated?.prepared?.services.modelRuntime.dispose().catch(() => undefined);
      throw error;
    }
    if (prepared === undefined) {
      await validated?.prepared?.services.modelRuntime.dispose().catch(() => undefined);
    }
    let started: LiveActor["context"] | undefined;
    let preparedOwned = prepared;
    const factory = childRuntime(
      sdk,
      this.initial,
      {
        directory: this.dir,
        token: this.token,
        activeLaunch: () => this.activeLaunch(),
        saved: parked.saved,
        beforeUserStart: (pi, ctx) => this.beforeUserStart(pi, ctx),
        started: (pi, ctx) => {
          started = { pi, ctx };
        },
        tool: (event) => this.actor?.observation.tool(event),
        stopping: () => this.stopping,
      },
      prepared,
    );
    let runtime: Runtime;
    try {
      runtime = await sdk.createAgentSessionRuntime(
        (options) => {
          // Once the factory begins, childRuntime owns disposal of prepared.services.modelRuntime.
          preparedOwned = undefined;
          return factory(options);
        },
        { cwd: this.initial.cwd, agentDir: this.initial.agentDir, sessionManager },
      );
    } catch (error) {
      await preparedOwned?.services.modelRuntime.dispose().catch(() => undefined);
      throw error;
    }
    const turns = observeNativeTurn(runtime.session, this.wake.raise, () => this.stopping);
    try {
      // `session_start` fires during bindExtensions, after this call starts.
      await this.ready(runtime, parked, turns, () => started);
    } catch (error) {
      // A runtime that never became ready is still disposed, so the failed actor exits.
      // A rejecting disposal is recorded; it must not mask the original readiness failure.
      try {
        await runtime.dispose().catch((dispose: unknown) => this.errors.push(errorText(dispose)));
      } finally {
        if (this.phase.kind !== "live") {
          turns.close();
        }
      }
      throw error;
    }
    return runtime;
  }
  private async publishIdentity(session: AgentSession, pi: ExtensionAPI): Promise<void> {
    const ai = await loadHostAI(this.initial.sdk);
    const identity = {
      ...ownIdentity(),
      token: this.token,
      cwd: this.initial.cwd,
      trusted: this.initial.trusted,
    };
    let published: string | undefined;
    const refresh = () => {
      const model = session.model && reasoningSnapshot(session.model);
      const hostedDeadline = model !== undefined && hasHostedDeadline(ai, model, session.messages);
      const key = JSON.stringify([model, hostedDeadline]);
      if (key !== published) {
        write(path.join(this.dir, "actor.lock", "process.json"), {
          ...identity,
          model,
          hostedDeadline,
        });
        published = key;
      }
    };
    refresh();
    // Model and branch changes have extension hooks but no AgentSessionEvent.
    pi.on("model_select", refresh);
    pi.on("session_tree", refresh);
    session.subscribe((event) => {
      if (
        event.type === "agent_settled" ||
        event.type === "compaction_end" ||
        (event.type === "entry_appended" &&
          ["context_edit", "compaction", "model_change"].includes(event.entry.type))
      ) {
        refresh();
      }
    });
  }
  private async ready(
    runtime: Runtime,
    parked: Parking,
    turns: NativeTurnObserver,
    started: () => LiveActor["context"] | undefined,
  ): Promise<void> {
    const { session } = runtime;
    await session.bindExtensions({
      mode: "print",
      onError: (error) => {
        this.errors.push(error.error);
      },
    });
    this.stoppingController.signal.throwIfAborted();
    const context = started();
    if (!context) {
      throw new Error("Child extension context is unavailable.");
    }
    assertLaunchModel(this.initial, session.model);
    initializeCwd(context.pi, context.ctx, this.initial.cwd, this.dir);
    const { id, name, rootId } = this.initial;
    if (!parked.saved && (name !== undefined || id === rootId)) {
      // An unnamed fork inherits its main's name. Use the random run prefix, not
      // the timestamp prefix shared by concurrently created native session IDs.
      session.setSessionName(resolveIntercomPresenceName(name, rootId));
    }
    // Optional live view, bound before readiness; its faults never change native execution.
    const sessionId = session.sessionManager.getSessionId();
    const { token } = this;
    const observation = await ActorObservation.open(session, { token, rootId, sessionId });
    try {
      this.stoppingController.signal.throwIfAborted();
    } catch (error) {
      observation.close();
      throw error;
    }
    this.phase = { kind: "live", actor: { session, sessionId, context, observation, turns } };
    await this.publishIdentity(session, context.pi);
    write(path.join(this.dir, "ready.json"), {
      pid: process.pid,
      token,
      sessionId,
      at: Date.now(),
    });
    parked.adopt();
    // setPersistent appends to the native journal, invalidating the parked digest.
    applyPersistentMode(session, this.initial.persistent === true);
  }
  static async serve(): Promise<void> {
    const claim = await actorClaim();
    const { base, rootId, token, firstId, control } = claim;
    let validated = claim.validated;
    claim.validated = undefined;
    const dir = runDirectory(base, rootId);
    let loaded: Launch | undefined;
    let actor: Actor | undefined;
    let runtime: Runtime | undefined;
    let parked: Parking | undefined;
    let parkedBeforeOpen: string | undefined;
    try {
      parkedBeforeOpen = parkedToken(dir);
      loaded = claimedLaunch(base, firstId, rootId);
      let worker: Pick<ValidatedTarget, "root" | "load"> | undefined =
        validated ?? selectWorkerSDK(loaded.sdk);
      const initial = withRuntime(loaded, worker.root);
      actor = new Actor(base, initial, token);
      process.on("SIGTERM", actor.stop);
      process.on("SIGINT", actor.stop);
      await actor.parent.watch(control);
      actor.stoppingController.signal.throwIfAborted();
      const sdk = await worker.load();
      worker = undefined;
      actor.stoppingController.signal.throwIfAborted();
      parked = new Parking(base, initial, token, sdk);
      {
        const candidate = validated;
        validated = undefined;
        runtime = await actor.#start(sdk, parked, candidate);
      }
      await actor.parent.beforeAdmission();
      actor.nextParentCheck = performance.now() + 1000;
      await actor.#admitCommands(runtime, parked);
      if (actor.work.kind === "running") {
        await actor.work.task;
      }
    } catch (error) {
      process.exitCode = 1;
      const reason = errorText(error);
      try {
        recordWakeFailure(dir, token, reason, {
          previous: parkedBeforeOpen,
          journalOpened: parked !== undefined && !parked.preservesParkedCut,
        });
      } catch (failure) {
        actor?.errors.push(errorText(failure));
      }
      if (loaded) {
        const launch = actor ? actor.activeLaunch() : loaded;
        saveTerminalResult(base, launch, actor?.stopping === true, reason);
      }
    } finally {
      if (validated?.prepared !== undefined) {
        await validated.prepared.services.modelRuntime.dispose().catch(() => undefined);
      }
      if (actor) {
        await actor.#finish(runtime);
      }
    }
  }
  async #finish(runtime: Runtime | undefined): Promise<void> {
    this.parent.cancel();
    // Stop's cancellations need the session's job monitor, which disposal ends. Keep signal
    // handlers installed through runtime.dispose() and shutdown publication so a delayed
    // requestStop SIGTERM cannot terminate the actor mid-disposal.
    const actor = this.actor;
    await (this.stopPhase.kind === "stopping" ? this.stopPhase.ended : undefined);
    this.disposing = true;
    const observation: ObservationStats | undefined = actor?.observation.close();
    try {
      if (this.parkOutcome === "resident") {
        // A rejecting disposal is recorded and the actor-owned remainder still runs:
        // shell escalation, the deadline clear and the shutdown record follow it.
        await runtime?.dispose().catch((error: unknown) => this.errors.push(errorText(error)));
      }
    } finally {
      // Keep the stop guard through session_shutdown so a resumed wake cannot start a request.
      actor?.turns.close();
    }
    if (this.stopping) {
      this.stopShells("SIGKILL");
    }
    clearTimeout(this.stopPhase.kind === "stopping" ? this.stopPhase.deadline : undefined);
    write(path.join(this.dir, `shutdown-${this.token}.json`), {
      at: Date.now(),
      errors: this.errors,
      ...(observation === undefined ? {} : { observation }),
    });
    this.phase = { kind: "finished" };
    process.off("SIGTERM", this.stop);
    process.off("SIGINT", this.stop);
  }
}
function claimedLaunch(base: string, firstId: string, rootId: string): Launch {
  const launch = savedLaunch(base, firstId, path.basename(base));
  if (launch.rootId !== rootId) {
    throw new Error("Launch does not belong to the claimed conversation.");
  }
  return launch;
}

function preparedFor(
  initial: Launch,
  dir: string,
  parked: Parking,
  validated?: ValidatedTarget,
): PreparedChild | undefined {
  if (
    !validated ||
    validated.cwd !== initial.cwd ||
    validated.agentDir !== initial.agentDir ||
    validated.trusted !== initial.trusted ||
    validated.entry !== initial.entry
  ) {
    return;
  }
  // A competing wake can replace the cut. A cwd move deliberately opens just the journal.
  const token = parked.saved && parkedToken(dir);
  const state = token === undefined ? undefined : workingPath(fs.realpathSync(dir), token);
  return validated.state === state ? validated.prepared : undefined;
}

async function actorClaim() {
  if (process.send) {
    return (await import("./preflight.ts")).validateRunner();
  }
  const [base, rootId, token, firstId, control] = process.argv.slice(2);
  if (base === undefined || rootId === undefined || token === undefined || firstId === undefined) {
    throw new Error("Expected saved conversation and actor claim.");
  }
  return { base, rootId, token, firstId, control, validated: undefined };
}

enableCompileCache();
await Actor.serve();
// Native disposal and shutdown publication are complete. Extension handles do not own
// the process lifetime, even if an authorized candidate failed before Actor construction.
process.exit();
