import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getDeferredBranch, getDeferredEntries } from "../shared/session-entries.ts";
import {
  commandSchema,
  STOP_ESCALATION_TIMEOUT_MS,
  type AccountingState,
  type Command,
  type Launch,
  type Result,
} from "./contracts.ts";
import { commandIdentity, withRuntime, read, runDirectory, savedLaunch, write } from "./storage.ts";
import { ownIdentity, shells, signalProcess } from "./process.ts";
import { ParentCheck } from "./parent-check.ts";
import { errorText, loadHostAI, type loadSDK, selectWorkerSDK } from "./host.ts";
import { Parking, type ParkOutcome, type Runtime } from "./parking.ts";
import { accountingFields, settledReply, UsageIndex } from "./usage.ts";
import { initializeCwd, sameDirectory, selectCwd } from "./cwd.ts";
import { childRuntime } from "./child-runtime.ts";
import { applyPersistentMode, hasHostedDeadline, reasoningSnapshot } from "./persistent.ts";
import { ActorObservation, type ObservationStats } from "./observation.ts";
import { BackgroundWait, endSession, reporting } from "./background-work.ts";
import { DirectoryWatch, Wake } from "./wake.ts";
import { parkedToken, recordWakeFailure } from "./generation.ts";
import { OverseerSentinel } from "./overseer-sentinel.ts";
import { admitInlineSteer, queueCorrections } from "./overseer-pause.ts";

function completionStatus(
  stopping: boolean,
  message: AssistantMessage | undefined,
  error: string | undefined,
): Result["status"] {
  if (stopping) {
    return "stopped";
  }
  // Refusing a checkout aborts Pi to prevent a request, but the run failed.
  if (error !== undefined || !message || message.stopReason === "error") {
    return "failed";
  }
  return message.stopReason === "aborted" ? "stopped" : "completed";
}

const failureReason = (
  error: string | undefined,
  message: AssistantMessage | undefined,
): string | undefined =>
  error ??
  message?.errorMessage ??
  (message ? undefined : "Native run produced no terminal assistant message.");

function output(message: AssistantMessage | undefined): string {
  return (
    message?.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n") ?? ""
  );
}

interface EndedRun {
  readonly session: AgentSession;
  readonly baseline: ReadonlySet<string>;
  readonly accounting: UsageIndex;
  readonly stopping: boolean;
  readonly error?: string | undefined;
}

function usage(
  launch: Launch,
  run: EndedRun,
  reply: ReturnType<typeof settledReply>,
): AccountingState {
  const terminal = reply?.id;
  const trailingUsage = reply?.trailingUsage ?? [];
  try {
    return {
      kind: "verified",
      ...run.accounting.read(launch, run.baseline, terminal, trailingUsage),
      terminalEntryId: terminal,
    };
  } catch (error) {
    return terminal === undefined
      ? { kind: "unavailable", error: errorText(error), terminalEntryId: undefined }
      : {
          kind: "pending",
          error: errorText(error),
          pending: {
            terminalCandidate: terminal,
            baseline: [...run.baseline],
            ...(trailingUsage.length > 0 ? { trailingUsage } : {}),
          },
        };
  }
}

function saveTerminalResult(base: string, launch: Launch, stopping: boolean, error: string): void {
  const directory = runDirectory(base, launch.id);
  if (fs.existsSync(path.join(directory, "result.json"))) {
    return;
  }
  write(path.join(directory, "result.json"), {
    id: launch.id,
    owner: launch.owner,
    status: stopping ? "stopped" : "failed",
    endedAt: Date.now(),
    error,
  });
  if (!fs.existsSync(path.join(directory, "output.txt"))) {
    fs.writeFileSync(path.join(directory, "output.txt"), "", { mode: 0o600 });
  }
}

function captureResult(launch: Launch, run: EndedRun): { result: Result; output: string } {
  const terminal = settledReply(getDeferredBranch(run.session.sessionManager), run.baseline);
  const message = terminal?.message;
  const failure = failureReason(run.error, message);
  const result: Result = {
    id: launch.id,
    owner: launch.owner,
    status: completionStatus(run.stopping, message, run.error),
    endedAt: Date.now(),
    ...accountingFields(usage(launch, run, terminal)),
    ...(failure !== undefined ? { error: failure } : {}),
  };
  return { result, output: output(message) };
}

function saveResult(
  base: string,
  settled: ReturnType<typeof captureResult>,
  changedFiles: string[] | undefined,
): void {
  const directory = runDirectory(base, settled.result.id);
  fs.writeFileSync(path.join(directory, "output.txt"), settled.output, {
    mode: 0o600,
  });
  write(path.join(directory, "result.json"), {
    ...settled.result,
    ...(changedFiles !== undefined ? { changedFiles } : {}),
  });
}

function observeNativeTurn(session: AgentSession, onSettled: () => void) {
  let settled: PromiseWithResolvers<undefined> | undefined;
  let settlements = 0;
  const close = session.subscribe((event) => {
    if (event.type === "agent_start") {
      settled ??= Promise.withResolvers<undefined>();
    } else if (event.type === "agent_settled") {
      onSettled();
      settlements++;
      settled?.resolve(undefined);
      settled = undefined;
    }
  });
  return {
    close,
    get settlements() {
      return settlements;
    },
    // Pi reports idle during agent_settled hooks, before it can dispatch a new prompt.
    waiting: () => (session.isIdle ? settled?.promise : session.waitForIdle()),
  };
}

interface LiveActor {
  readonly session: AgentSession;
  readonly context: { readonly pi: ExtensionAPI; readonly ctx: ExtensionContext };
  readonly observation: ActorObservation;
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
    | { readonly kind: "idle" }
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
      admitPending: () => this.pending().forEach((command) => this.accept(command)),
      admitInlineSteer: (command) => admitInlineSteer(this.dir, this.started, command),
      queueCorrections: (commands) => queueCorrections(this.requireActor().session, commands),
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
    if (work.kind === "running") {
      work.wait?.end();
    }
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
    this.actor?.observation.working(true);
  }
  /** A run whose own save failed still ends with a terminal result and a recorded fault. */
  private observeBrokenRun(launch: Launch, error: unknown): void {
    this.errors.push(errorText(error));
    process.exitCode = 1;
    try {
      saveTerminalResult(this.base, launch, this.stopping, errorText(error));
    } catch (failure) {
      this.errors.push(errorText(failure));
    }
  }
  /** The refusal that must end an admitted run before its prompt, or undefined to start it. */
  private runRefusal(launch: Launch): string | undefined {
    if (launch.provider !== this.initial.provider || launch.model !== this.initial.model) {
      return "Continuation model snapshot changed unexpectedly.";
    }
    // Stop was admitted while this run was only scheduled; no prompt follows a stop.
    if (this.stopping) {
      return "Stopped before the run started; no prompt was submitted.";
    }
    return undefined;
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
    { session, context }: LiveActor,
    launch: Launch,
    nativeTurn: ReturnType<typeof observeNativeTurn>,
    onStarted: () => void,
  ): Promise<void> {
    for (;;) {
      // A busy preflight can return while the wake still owns its checkout.
      const wake = nativeTurn.waiting();
      if (wake !== undefined) {
        await wake;
        continue;
      }
      this.stoppingController.signal.throwIfAborted();
      const settlements = nativeTurn.settlements;
      if (launch.explicitCwd !== true) {
        await this.sentinel.enter(context.pi, context.ctx);
      }
      // Native wake turns can start during the entry snapshot. Join them before submitting.
      for (let idle = nativeTurn.waiting(); idle !== undefined; idle = nativeTurn.waiting()) {
        await idle;
      }
      this.stoppingController.signal.throwIfAborted();
      // A wake may have switched checkouts, even if it settled before we checked for it.
      if (settlements !== nativeTurn.settlements) {
        continue;
      }
      const admission = { started: false };
      try {
        await session.prompt(launch.prompt, {
          expandPromptTemplates: false,
          preflightResult: (disposition) => {
            if (disposition === "started") {
              admission.started = true;
              onStarted();
            }
          },
        });
        return;
      } catch (failure) {
        // Pi can still lose the idle slot during async input/auth preflight. This refusal
        // is emitted before any delegated message is admitted.
        if (admission.started || !errorText(failure).startsWith("Agent is already processing.")) {
          throw failure;
        }
      }
    }
  }
  private applyLaunchReasoning(session: AgentSession, launch: Launch): void {
    applyPersistentMode(session, launch.persistent === true);
    if (launch.persistent !== true && session.thinkingLevel !== launch.thinking) {
      session.setThinkingLevel(launch.thinking);
    }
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
    const nativeTurn = observeNativeTurn(session, () => {
      if (work.baseline === undefined && work.finalizing !== true) {
        boundary = journalBoundary();
      }
    });
    let stopTelemetry: (() => void) | undefined;
    try {
      try {
        const refusal = this.runRefusal(launch);
        if (refusal !== undefined) {
          throw new Error(refusal);
        }
        this.applyLaunchReasoning(session, launch);
        await this.submitPrompt(actor, launch, nativeTurn, () => {
          work.baseline = boundary;
          // Stop can still be enumerating background work after cancelling the entry snapshot.
          if (this.stopping) {
            context.ctx.abort();
          } else if (launch.explicitCwd === true && work.entered !== true) {
            work.error ??= "Pi did not confirm the delegated checkout before starting.";
            context.ctx.abort();
          }
          stopTelemetry = this.accounting.watch(this.base, launch, work.baseline);
        });
        if (!this.stopping && reporting(session)) {
          // No await since the prompt: guidance for the now idle session always finds the wait.
          const wait = new BackgroundWait(
            session,
            path.join(runDirectory(this.base, launch.id), "waiting.json"),
          );
          work.wait = wait;
          await wait.settled();
        }
      } catch (failure) {
        work.error = errorText(failure);
      }
      work.wait = undefined;
      work.finalizing = true;
      const settled = captureResult(launch, {
        session,
        baseline: work.baseline ?? journalBoundary(),
        accounting: this.accounting,
        stopping: this.stopping,
        error: work.error,
      });
      stopTelemetry?.();
      stopTelemetry = undefined;
      const changedFiles = await this.sentinel.changedFiles(context.pi, context.ctx);
      saveResult(this.base, settled, changedFiles);
    } finally {
      nativeTurn.close();
      stopTelemetry?.();
      this.work = { kind: "idle" };
      this.actor?.observation.working(false);
    }
  }
  private commandLaunch(command: Command): Launch | undefined {
    const receipt = path.join(this.dir, "admissions", `${command.id}.json`);
    if (fs.existsSync(receipt) || this.started.has(command.id)) {
      return undefined;
    }
    if (
      command.action === "run" &&
      fs.existsSync(path.join(runDirectory(this.base, command.runId), "successor.json"))
    ) {
      // A durable handoff supersedes even an unadmitted predecessor; never replay it.
      return undefined;
    }
    const launch = savedLaunch(this.base, command.runId, this.initial.owner);
    if (launch.rootId !== this.initial.rootId || launch.sessionFile !== this.initial.sessionFile) {
      throw new Error("Foreign conversation command.");
    }
    return withRuntime(launch, this.initial.sdk);
  }
  private accept(command: Command): void {
    const { session } = this.requireActor();
    const receipt = path.join(this.dir, "admissions", `${command.id}.json`);
    const launch = this.commandLaunch(command);
    if (!launch) {
      return;
    }
    if (command.action === "run" && !sameDirectory(launch.cwd, this.initial.cwd)) {
      this.stop();
      return;
    }
    if (
      command.action === "run" &&
      (this.stopping || this.work.kind === "running" || !session.isIdle)
    ) {
      this.deferredRun = true;
      return;
    }
    this.started.add(command.id);
    const stale = this.staleCommand(command, launch, session);
    // This is queue admission, never a claim of native journal publication.
    write(
      receipt,
      {
        id: command.id,
        runId: launch.id,
        action: command.action,
        state: stale ? "stale" : "accepted",
        at: Date.now(),
      },
      true,
    );
    if (!stale) {
      this.applyCommand(command, launch, session);
    }
  }
  private staleCommand(command: Command, launch: Launch, session: AgentSession): boolean {
    switch (command.action) {
      case "stop":
        return command.actorToken !== this.token;
      case "steer":
        // An idle session takes guidance only while its run waits on background work,
        // and never after terminal result finalization starts.
        return (
          this.stopping ||
          this.work.kind !== "running" ||
          this.work.launch.id !== launch.id ||
          this.work.baseline === undefined ||
          this.work.finalizing === true ||
          (session.isIdle && this.work.wait === undefined)
        );
      case "run":
        return false;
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
      case "steer":
        if (this.sentinel.steerPaused(command)) {
          return;
        }
        if (session.isIdle && this.work.kind === "running" && this.work.wait) {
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
    const identity = commandIdentity(file);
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
    if (command && identity !== undefined && commandIdentity(file) === identity) {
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
    return this.stopping && this.work.kind === "idle" && (this.actor?.session.isIdle ?? true);
  }
  /** Durable command readiness, not elapsed time, defines admission. */
  private async admitCommands(runtime: Runtime, parked: Parking): Promise<void> {
    // Queued commands create this directory; otherwise pending() does and the next pass arms.
    const directory = path.join(this.dir, "commands");
    const commands = new DirectoryWatch(directory, () => true, this.wake.raise);
    try {
      while (!this.shouldExit()) {
        // Each liveness tick also rechecks the directory for change hints the OS dropped.
        const watch = commands.ensure();
        if ((this.wake.take() || this.deferredRun || watch !== "watching") && !this.stopping) {
          this.deferredRun = false;
          this.pending().forEach((command) => this.accept(command));
        }
        if (await this.park(runtime, parked)) {
          return;
        }
        const polling = this.deferredRun || this.stopping || watch === "unwatched";
        const tick = Math.max(1, this.nextParentCheck - performance.now());
        await this.wake.sleep(polling ? 100 : tick);
      }
    } finally {
      // A verdict settling after the loop ends must not act.
      this.parent.cancel();
      commands.close();
    }
  }
  /** Parks a final-idle actor; the parent/stop owner stays live while preparation awaits. */
  private async park(runtime: Runtime, parked: Parking): Promise<boolean> {
    const owner = new AbortController();
    const actor = this.actor;
    const watch = setInterval(() => {
      if (this.shouldExit() || this.stopping) {
        owner.abort();
      }
    }, 100);
    try {
      this.parkOutcome = await parked.park(runtime, {
        signal: owner.signal,
        pi: actor?.context.pi,
        busy: this.stopping || this.work.kind === "running" || actor?.observation.watched === true,
        // Raced commands and viewers keep this actor resident; the loop admits after release.
        quiet: () => {
          const queued = this.pending().some((command) => this.commandLaunch(command));
          if (queued) {
            this.wake.raise();
          }
          const idle = this.work.kind === "idle" && !this.stopping;
          return !queued && idle && actor?.observation.watched !== true;
        },
        errors: this.errors,
      });
    } finally {
      clearInterval(watch);
    }
    return this.parkOutcome !== "resident";
  }
  private async start(sdk: Awaited<ReturnType<typeof loadSDK>>, parked: Parking): Promise<Runtime> {
    const sessionManager = parked.open();
    let started: LiveActor["context"] | undefined;
    const runtime = await sdk.createAgentSessionRuntime(
      childRuntime(sdk, this.initial, {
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
      }),
      { cwd: this.initial.cwd, agentDir: this.initial.agentDir, sessionManager },
    );
    try {
      // `session_start` fires during bindExtensions, after this call starts.
      await this.ready(runtime, parked, () => started);
    } catch (error) {
      // A runtime that never became ready is still disposed, so the failed actor exits.
      // A rejecting disposal is recorded; it must not mask the original readiness failure.
      await runtime.dispose().catch((dispose: unknown) => this.errors.push(errorText(dispose)));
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
    started: () => LiveActor["context"] | undefined,
  ): Promise<void> {
    const { session } = runtime;
    applyPersistentMode(session, this.initial.persistent === true);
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
    initializeCwd(context.pi, context.ctx, this.initial.cwd, this.dir);
    if (this.initial.name !== undefined && !parked.saved) {
      session.sessionManager.appendSessionInfo(this.initial.name);
    }
    // Optional live view, bound before readiness; its faults never change native execution.
    const observation = await ActorObservation.open(session, {
      token: this.token,
      rootId: this.initial.rootId,
      sessionId: session.sessionManager.getSessionId(),
    });
    this.phase = { kind: "live", actor: { session, context, observation } };
    await this.publishIdentity(session, context.pi);
    write(path.join(this.dir, "ready.json"), {
      pid: process.pid,
      token: this.token,
      sessionId: session.sessionManager.getSessionId(),
      at: Date.now(),
    });
    parked.adopt();
  }
  static async serve(): Promise<void> {
    const { base, rootId, token, firstId, control } = actorClaim();
    const dir = runDirectory(base, rootId);
    let loaded: Launch | undefined;
    let actor: Actor | undefined;
    let runtime: Runtime | undefined;
    let parked: Parking | undefined;
    let parkedBeforeOpen: string | undefined;
    try {
      parkedBeforeOpen = parkedToken(dir);
      loaded = savedLaunch(base, firstId, path.basename(base));
      if (loaded.rootId !== rootId) {
        throw new Error("Launch does not belong to the claimed conversation.");
      }
      const worker = selectWorkerSDK(loaded.sdk);
      const initial = withRuntime(loaded, worker.root);
      actor = new Actor(base, initial, token);
      process.on("SIGTERM", actor.stop);
      process.on("SIGINT", actor.stop);
      const sdk = await worker.load();
      parked = new Parking(base, initial, token, sdk);
      runtime = await actor.start(sdk, parked);
      actor.parent.watch(control);
      await actor.admitCommands(runtime, parked);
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
      if (loaded?.rootId === rootId) {
        const launch = actor ? actor.activeLaunch() : loaded;
        saveTerminalResult(base, launch, actor?.stopping === true, reason);
      }
    } finally {
      await actor?.finish(runtime);
    }
  }
  private async finish(runtime: Runtime | undefined): Promise<void> {
    // Stop's cancellations need the session's job monitor, which disposal ends. Keep signal
    // handlers installed through runtime.dispose() and shutdown publication so a delayed
    // requestStop SIGTERM cannot terminate the actor mid-disposal.
    const actor = this.actor;
    await (this.stopPhase.kind === "stopping" ? this.stopPhase.ended : undefined);
    this.disposing = true;
    const observation: ObservationStats | undefined = actor?.observation.close();
    if (this.parkOutcome === "resident") {
      // A rejecting disposal is recorded and the actor-owned remainder still runs:
      // shell escalation, the deadline clear and the shutdown record follow it.
      await runtime?.dispose().catch((error: unknown) => this.errors.push(errorText(error)));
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
    // Native disposal and shutdown publication are complete. Extension handles do not
    // own this actor's lifetime; preserve its exit code and leave its claim as evidence.
    process.exit();
  }
}
function actorClaim() {
  const [base, rootId, token, firstId, control] = process.argv.slice(2);
  if (base === undefined || rootId === undefined || token === undefined || firstId === undefined) {
    throw new Error("Expected saved conversation and actor claim.");
  }
  return { base, rootId, token, firstId, control };
}
await Actor.serve();
