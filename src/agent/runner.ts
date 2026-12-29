import * as fs from "node:fs";
import * as path from "node:path";
import type { ValidatedTarget } from "./preflight.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeferredEntries } from "../shared/session-entries.ts";
import { resolveIntercomPresenceName } from "../pi-intercom/identity.ts";
import {
  commandSchema,
  STOP_ESCALATION_TIMEOUT_MS,
  type Command,
  type Launch,
} from "./contracts.ts";
import { fileStamp, withRuntime, read, runDirectory, savedLaunch, write } from "./storage.ts";
import { ownIdentity, shells, signalProcess } from "./process.ts";
import { ParentCheck } from "./parent-check.ts";
import { errorText, loadHostAI, selectWorkerSDK, type WorkerSDK } from "./host.ts";
import { Parking, type ParkOutcome, type Runtime } from "./parking.ts";
import { trackRunActivity } from "./activity.ts";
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
import { BackgroundWait, endSession, hasBackgroundWork, reporting } from "./background-work.ts";
import { DirectoryWatch, Wake } from "./wake.ts";
import { parkedToken, recordWakeFailure, workingPath } from "./generation.ts";
import { matchesActorLaunch, runCommandFenced } from "./run-state.ts";
import { OverseerSentinel } from "./overseer-sentinel.ts";
import { admitInlineSteer, queueCorrections } from "./overseer-pause.ts";
import { captureResult, saveResult, saveTerminalResult } from "./runner-result.ts";

type PromptDisposition = "started" | "handled";
interface NativeTurnHandlers {
  readonly onSettled: () => void;
  readonly refreshUsage: () => void;
}

function observeNativeTurn(session: AgentSession, wake: () => void, stopping: () => boolean) {
  let settled: PromiseWithResolvers<undefined> | undefined;
  let turnWait: PromiseWithResolvers<undefined> | undefined;
  let activeTurns = 0;
  let settlements = 0;
  let handlers: NativeTurnHandlers | undefined;
  const agent = session.agent;
  const agentPrompt = agent.prompt.bind(agent);
  const guardedAgentPrompt: typeof agent.prompt = async (
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[],
  ) => {
    if (stopping()) {
      throw new DOMException(
        "Delegated prompt stopped before the native run started.",
        "AbortError",
      );
    }
    if (typeof input === "string") {
      return agentPrompt(input, images);
    }
    return agentPrompt(input);
  };
  agent.prompt = guardedAgentPrompt;
  const beginTurn = (): void => {
    activeTurns++;
  };
  const endTurn = (): void => {
    activeTurns--;
    if (activeTurns === 0) {
      turnWait?.resolve(undefined);
      turnWait = undefined;
    }
    wake();
  };
  // Both hosts await every deferred settlement action inside the outer run's
  // finally block, so tracking all three public turn entry points holds
  // admission through preflight, runs, settlement, and deferred actions.
  const prompt = session.prompt.bind(session);
  const observedPrompt: typeof session.prompt = async (...args) => {
    beginTurn();
    try {
      await prompt(...args);
    } finally {
      endTurn();
    }
  };
  session.prompt = observedPrompt;
  const sendCustomMessage = session.sendCustomMessage.bind(session);
  const observedSendCustomMessage: typeof session.sendCustomMessage = async (message, options) => {
    beginTurn();
    try {
      await sendCustomMessage(message, options);
    } finally {
      endTurn();
    }
  };
  session.sendCustomMessage = observedSendCustomMessage;
  const sendUserMessage = session.sendUserMessage.bind(session);
  const observedSendUserMessage: typeof session.sendUserMessage = async (content, options) => {
    beginTurn();
    try {
      await sendUserMessage(content, options);
    } finally {
      endTurn();
    }
  };
  session.sendUserMessage = observedSendUserMessage;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_start") {
      settled ??= Promise.withResolvers<undefined>();
    } else if (event.type === "tool_execution_start" || event.type === "turn_end") {
      // Both hosts persist after message_end. Refresh before a long tool or a background wait.
      handlers?.refreshUsage();
    } else if (event.type === "agent_settled") {
      handlers?.onSettled();
      settlements++;
      settled?.resolve(undefined);
      settled = undefined;
      wake();
    }
  });
  return {
    close() {
      unsubscribe();
      if (agent.prompt === guardedAgentPrompt) {
        Reflect.deleteProperty(agent, "prompt");
      }
      if (session.prompt === observedPrompt) {
        Reflect.deleteProperty(session, "prompt");
      }
      if (session.sendCustomMessage === observedSendCustomMessage) {
        Reflect.deleteProperty(session, "sendCustomMessage");
      }
      if (session.sendUserMessage === observedSendUserMessage) {
        Reflect.deleteProperty(session, "sendUserMessage");
      }
    },
    get settlements() {
      return settlements;
    },
    get busy(): boolean {
      return !session.isIdle || settled !== undefined || activeTurns > 0;
    },
    watch(next: NativeTurnHandlers): () => void {
      handlers = next;
      return () => {
        if (handlers === next) {
          handlers = undefined;
        }
      };
    },
    // Join an active native turn via session.waitForIdle() first, then hold
    // through agent_settled and any deferred turn preflight/settlement work.
    waiting: (): Promise<void> | undefined => {
      if (!session.isIdle) {
        return session.waitForIdle();
      }
      if (settled !== undefined) {
        return settled.promise;
      }
      if (activeTurns > 0) {
        turnWait ??= Promise.withResolvers<undefined>();
        return turnWait.promise;
      }
      return;
    },
  };
}
type NativeTurnObserver = ReturnType<typeof observeNativeTurn>;

interface LiveActor {
  readonly session: AgentSession;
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
        /** Set once the run stays open for the session's own background work. */
        wait?: BackgroundWait | undefined;
        /** Set once terminal result saving begins; blocks late steering during async Git diffing. */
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
  private readonly started = new Set<string>();
  // Actor-local validation metadata only; never retain command prompts or receipt authority.
  private readonly validated = new Map<string, { identity: string; id: string }>();
  private readonly accounting = new UsageIndex();
  private readonly sentinel: OverseerSentinel;
  private readonly base: string;
  private readonly initial: Launch;
  private latestLaunch: Launch;
  private readonly token: string;
  constructor(base: string, initial: Launch, token: string) {
    this.base = base;
    this.initial = initial;
    this.latestLaunch = initial;
    this.token = token;
    this.parent = new ParentCheck(path.join(base, "attachment.json"), this.stop, this.errors);
    this.sentinel = new OverseerSentinel({
      base,
      signal: this.stoppingController.signal,
      activeLaunch: () => this.activeLaunch(),
      activeRunBaseline: () =>
        this.work.kind === "running" && this.work.finalizing !== true
          ? this.work.baseline
          : undefined,
      isStopping: () => this.stopping,
      hasActiveBackgroundWork: () => hasBackgroundWork(this.requireActor().session),
      admitPending: () => this.admitPending(),
      admitInlineSteer: (command) => {
        admitInlineSteer(this.dir, this.started, command);
        // Only earlier ordinary steers may precede this matching checkpoint correction.
        this.admitGuidance(this.activeLaunch(), command.createdAt);
      },
      queueCorrections: (commands) =>
        queueCorrections(this.requireActor().session, commands, this.work.wait?.checkpoint),
    });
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
    write(path.join(this.dir, `stopping-${this.token}.json`), { at: Date.now() });
    write(path.join(this.dir, "stop-acknowledged.json"), {
      at: Date.now(),
      id: work.kind === "running" ? work.launch.id : undefined,
    });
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
    try {
      for (const identity of shells(this.base, this.initial, this.token)) {
        try {
          signalProcess(identity, signal);
        } catch (error) {
          this.errors.push(errorText(error));
        }
      }
    } catch (error) {
      this.errors.push(errorText(error));
    }
  }
  private run(launch: Launch): void {
    const actor = this.requireActor();
    this.latestLaunch = launch;
    const task = Promise.resolve().then(() => this.executeRun(launch, actor));
    // executeRun saves its own failures; only a failing save rejects past it. That
    // rejection stays observed here even after the work slot returns to idle.
    const observed = task.catch((error: unknown) => this.observeBrokenRun(launch, error));
    this.work = { kind: "running", launch, task: observed };
    actor.observation.working(true);
  }
  private requestExitWhenIdle(): void {
    if (this.exitWhenIdle) {
      return;
    }
    this.exitWhenIdle = true;
    this.wake.raise();
    if (!this.stopping) {
      write(path.join(this.dir, `stopping-${this.token}.json`), { at: Date.now() });
    }
  }
  private publishRunResult(
    settled: ReturnType<typeof captureResult>,
    changedFiles: string[] | undefined,
  ): void {
    if (settled.terminalFailure) {
      this.requestExitWhenIdle();
    }
    saveResult(this.base, settled, changedFiles);
  }
  /** A run whose own save failed still ends with a terminal result and a recorded fault. */
  private observeBrokenRun(launch: Launch, error: unknown): void {
    this.errors.push(errorText(error));
    process.exitCode = 1;
    try {
      this.requestExitWhenIdle();
      saveTerminalResult(this.base, launch, this.stopping, errorText(error));
    } catch (failure) {
      this.errors.push(errorText(failure));
    }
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
  private async beforeUserStart(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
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
      await this.sentinel.enter(pi, ctx);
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
      const settlements = turns.settlements;
      if (launch.explicitCwd !== true) {
        await this.sentinel.enter(context.pi, context.ctx);
      }
      // Native wake turns can start during the entry snapshot. Join them before submitting.
      for (let idle = turns.waiting(); idle !== undefined; idle = turns.waiting()) {
        await this.waitUnlessStopped(idle);
      }
      this.stoppingController.signal.throwIfAborted();
      // A wake may have switched checkouts, even if it settled before we checked for it.
      if (settlements !== turns.settlements) {
        continue;
      }
      let disposition: PromptDisposition | undefined;
      const admission = { started: false };
      try {
        assertLaunchModel(launch, session.model);
        if (launch.persistent === true) {
          assertDeadlineRenewable(session);
        }
        const prompt = session.prompt(launch.prompt, {
          expandPromptTemplates: false,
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
        });
        void prompt.catch(() => {
          // Stop abandons the unresolved prompt; its later failure stays observed here.
        });
        await this.waitForPromptUnlessStopped(prompt, admission);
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
  /** Stop abandons only an unresolved preflight; a started turn awaits full settlement. */
  private async waitForPromptUnlessStopped(
    prompt: Promise<void>,
    admission: { readonly started: boolean },
  ): Promise<void> {
    const signal = this.stoppingController.signal;
    signal.throwIfAborted();
    let abort: (() => void) | undefined;
    try {
      await Promise.race([
        prompt,
        new Promise<void>((resolve) => {
          abort = () => {
            if (!admission.started) {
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
    if (!admission.started) {
      signal.throwIfAborted();
    }
  }
  private async waitUnlessStopped(wait: Promise<void>): Promise<void> {
    const signal = this.stoppingController.signal;
    signal.throwIfAborted();
    let cleanup: (() => void) | undefined;
    try {
      await Promise.race([
        wait,
        new Promise<void>((resolve) => {
          const abort = (): void => resolve();
          signal.addEventListener("abort", abort, { once: true });
          cleanup = () => signal.removeEventListener("abort", abort);
        }),
      ]);
    } finally {
      cleanup?.();
    }
    signal.throwIfAborted();
  }
  private async executeRun(launch: Launch, actor: LiveActor): Promise<void> {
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
    let telemetry: ReturnType<UsageIndex["watch"]> | undefined;
    const tracking = new DisposableStack();
    const onSettled = () => {
      if (work.baseline === undefined && work.finalizing !== true) {
        boundary = journalBoundary();
      }
    };
    const stopWatching = actor.turns.watch({
      onSettled,
      refreshUsage: () => telemetry?.refresh(),
    });
    let handled = false;
    try {
      try {
        this.preparePrompt(session, launch);
        const disposition = await this.submitPrompt(actor, launch, () => {
          work.baseline = boundary;
          try {
            this.stoppingController.signal.throwIfAborted();
            if (launch.explicitCwd === true && work.entered !== true) {
              throw new Error("Pi did not confirm the delegated checkout before starting.");
            }
            telemetry = this.accounting.watch(this.base, launch, work.baseline);
            tracking.defer(telemetry.close);
            tracking.defer(trackRunActivity(this.base, launch, session).close);
            if (launch.persistent === true) {
              renewExhaustedDeadline(session);
            }
            // Preflight may have held guidance before the actor's first change hint.
            // Pi now owns this turn and drains steering before the first request.
            this.admitGuidance(launch);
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
          work.wait = new BackgroundWait(session, file);
          await work.wait.settled(() => this.sentinel.reviewDeferred(context));
        }
      } catch (failure) {
        work.error ??= errorText(failure);
      }
      work.wait = undefined;
      work.finalizing = true;
      this.admitGuidance(launch);
      const settled = captureResult(launch, {
        session,
        baseline: work.baseline ?? journalBoundary(),
        accounting: this.accounting,
        stopping: this.stopping,
        error: work.error,
        handled,
      });
      tracking.dispose();
      telemetry = undefined;
      const changedFiles = await this.sentinel.changedFiles(context.pi, context.ctx);
      this.publishRunResult(settled, changedFiles);
    } finally {
      stopWatching();
      tracking.dispose();
      this.work = { kind: "idle" };
      actor.observation.working(false);
    }
  }
  private commandLaunch(command: Command): Launch | undefined {
    const receipt = path.join(this.dir, "admissions", `${command.id}.json`);
    if (fs.existsSync(receipt) || this.started.has(command.id)) {
      return undefined;
    }
    if (command.action === "run" && runCommandFenced(this.base, command.runId)) {
      return undefined;
    }
    const launch = savedLaunch(this.base, command.runId, this.initial.owner);
    if (launch.rootId !== this.initial.rootId || launch.sessionFile !== this.initial.sessionFile) {
      throw new Error("Foreign conversation command.");
    }
    return withRuntime(launch, this.initial.sdk);
  }
  private admitPending(): void {
    for (const command of this.pending()) {
      this.accept(command);
    }
  }
  private admitGuidance(launch: Launch, beforeCorrection?: number): void {
    for (const command of this.pending()) {
      if (command.action === "steer" && command.runId === launch.id) {
        this.accept(command, beforeCorrection);
      }
    }
  }
  private accept(command: Command, beforeCorrection?: number): void {
    const { session, turns } = this.requireActor();
    const receipt = path.join(this.dir, "admissions", `${command.id}.json`);
    const launch = this.commandLaunch(command);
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
    const disposition = this.disposition(command, launch, session, beforeCorrection);
    if (disposition === "pending") {
      return;
    }
    this.started.add(command.id);
    // This is queue admission, never a claim of native journal publication.
    write(
      receipt,
      {
        id: command.id,
        runId: launch.id,
        action: command.action,
        state: disposition,
        at: Date.now(),
      },
      true,
    );
    if (disposition === "accepted") {
      this.applyCommand(command, launch, session);
    }
  }
  private disposition(
    command: Command,
    launch: Launch,
    session: AgentSession,
    beforeCorrection?: number,
  ): "accepted" | "pending" | "stale" {
    switch (command.action) {
      case "stop":
        return command.actorToken !== this.token ? "stale" : "accepted";
      case "steer": {
        const earlier = beforeCorrection !== undefined && command.createdAt < beforeCorrection;
        return this.guidanceDisposition(launch, session, earlier);
      }
      case "run":
        return "accepted";
    }
  }
  private guidanceDisposition(
    launch: Launch,
    session: AgentSession,
    precedesCorrection: boolean,
  ): "accepted" | "pending" | "stale" {
    const work = this.work;
    if (
      this.stopping ||
      work.kind !== "running" ||
      work.launch.id !== launch.id ||
      work.finalizing === true
    ) {
      return "stale";
    }
    // Keep guidance on disk during preflight and until a checkpoint is explicitly resolved.
    if (work.baseline === undefined || (this.sentinel.isPaused() && !precedesCorrection)) {
      return "pending";
    }
    return session.isIdle && work.wait === undefined ? "stale" : "accepted";
  }
  private applyCommand(command: Command, launch: Launch, session: AgentSession): void {
    switch (command.action) {
      case "stop":
        this.stop();
        return;
      case "run":
        this.run(launch);
        return;
      case "steer":
        if (session.isIdle && this.work.wait) {
          this.work.wait.guide(command.prompt);
          return;
        }
        // Synchronous native queue admission cannot turn into an idle prompt after an await.
        session.agent.steer({
          role: "user",
          content: [{ type: "text", text: command.prompt }],
          timestamp: Date.now(),
        });
    }
  }
  private pendingCommand(file: string): Command | undefined {
    const identity = fileStamp(file);
    const cached = this.validated.get(file);
    if (
      identity !== undefined &&
      cached?.identity === identity &&
      fs.existsSync(path.join(this.dir, "admissions", `${cached.id}.json`))
    ) {
      return;
    }
    this.validated.delete(file);
    const command = read(file, commandSchema);
    // A replacement during validation must not inherit the old body's validated identity.
    if (command && identity !== undefined && fileStamp(file) === identity) {
      this.validated.set(file, { identity, id: command.id });
    }
    return command;
  }
  private pending(): Command[] {
    const dir = path.join(this.dir, "commands");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs
      .readdirSync(dir)
      .filter((file) => file.endsWith(".json"))
      .flatMap((file) => {
        const command = this.pendingCommand(path.join(dir, file));
        return command ? [command] : [];
      })
      .sort((a, b) => a.createdAt - b.createdAt);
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
    // Queued commands create this directory; otherwise pending() does and the next pass arms.
    const directory = path.join(this.dir, "commands");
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
          const queued = this.pending().some((command) => this.commandLaunch(command));
          if (queued) {
            this.wake.raise();
          }
          const idle = this.work.kind === "idle" && !this.exiting;
          return !queued && idle && !actor.observation.watched;
        },
        errors: this.errors,
      });
    } finally {
      clearInterval(watch?.timer);
    }
    return this.parkOutcome !== "resident";
  }
  async #start(sdk: WorkerSDK, parked: Parking, validated?: ValidatedTarget): Promise<Runtime> {
    const sessionManager = parked.open();
    let started: LiveActor["context"] | undefined;
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(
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
          sentinel: this.sentinel,
          stopping: () => this.stopping,
        },
        preparedFor(this.initial, this.dir, parked, validated),
      ),
      { cwd: this.initial.cwd, agentDir: this.initial.agentDir, sessionManager },
    );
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
    this.phase = { kind: "live", actor: { session, context, observation, turns } };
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
    const { base, rootId, token, firstId, control, validated } = await actorClaim();
    const dir = runDirectory(base, rootId);
    let loaded: Launch | undefined;
    let actor: Actor | undefined;
    let runtime: Runtime | undefined;
    let parked: Parking | undefined;
    let parkedBeforeOpen: string | undefined;
    try {
      parkedBeforeOpen = parkedToken(dir);
      loaded = claimedLaunch(base, firstId, rootId);
      const worker = validated ?? selectWorkerSDK(loaded.sdk);
      const initial = withRuntime(loaded, worker.root);
      actor = new Actor(base, initial, token);
      process.on("SIGTERM", actor.stop);
      process.on("SIGINT", actor.stop);
      await actor.parent.watch(control);
      actor.stoppingController.signal.throwIfAborted();
      const sdk = await worker.load();
      actor.stoppingController.signal.throwIfAborted();
      parked = new Parking(base, initial, token, sdk);
      runtime = await actor.#start(sdk, parked, validated);
      await actor.parent.beforeAdmission();
      actor.nextParentCheck = performance.now() + 1000;
      await actor.#admitCommands(runtime, parked);
      if (actor.work.kind === "running") {
        await actor.work.task;
      }
    } catch (error) {
      process.exitCode = 1;
      const reason = errorText(error);
      recordWakeFailure(dir, token, reason, {
        previous: parkedBeforeOpen,
        journalOpened: parked !== undefined && !parked.preservesParkedCut,
      });
      if (loaded) {
        const launch = actor ? actor.activeLaunch() : loaded;
        saveTerminalResult(base, launch, actor?.stopping === true, reason);
      }
    } finally {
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

await Actor.serve();
// Native disposal and shutdown publication are complete. Extension handles do not own
// the process lifetime, even if an authorized candidate failed before Actor construction.
process.exit();
