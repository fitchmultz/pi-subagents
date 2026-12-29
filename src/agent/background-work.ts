import * as fs from "node:fs";
import type {
  AgentSession,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Launch, Waiting } from "./contracts.ts";
import type { WorkerSDK } from "./host.ts";
import { steerTogether, type DeferredCheckpoint } from "./overseer-pause.ts";
import { actor, observeAlive } from "./process.ts";
import { completionReceipts } from "./receipts.ts";
import type * as RunState from "./run-state.ts";
import { launchAt, list, write } from "./storage.ts";
import { Wake } from "./wake.ts";

/** Unfinished work that will message its session when it ends, as the session lists it. */
export interface BackgroundWork {
  readonly id: string;
  readonly description: string;
  readonly cancel: () => Promise<void>;
  readonly survivesRestart?: boolean;
  readonly paused?: true;
  readonly escalationId?: string;
}
export interface SubagentBackgroundWorkInput {
  readonly base: string;
  readonly owner: string;
  readonly sessionManager: ExtensionContext["sessionManager"];
  readonly survivesRestart: boolean;
  readonly stop: (launch: Launch) => void | Promise<void>;
}
function toBackgroundWorkItem(
  launch: Launch,
  survivesRestart: boolean,
  stop: SubagentBackgroundWorkInput["stop"],
  escalationId?: string,
): BackgroundWork {
  const description =
    launch.name !== undefined && launch.name !== ""
      ? `Subagent ${launch.name} (${launch.id})`
      : `Subagent ${launch.id}`;
  return {
    id: launch.id,
    description,
    survivesRestart,
    ...(escalationId !== undefined ? { paused: true, escalationId } : {}),
    cancel: () => Promise.try(() => stop(launch)),
  };
}
type PendingNotice =
  | { readonly pending: false }
  | { readonly pending: true; readonly escalationId?: string };

async function pendingNotice(
  base: string,
  launch: Launch,
  stateModule: typeof RunState,
): Promise<PendingNotice> {
  const state = stateModule.readRunState(base, launch);
  if (state.kind === "settled") {
    return { pending: state.result.owner === launch.owner && state.result.id === launch.id };
  }
  const claim = actor(base, launch);
  if (!claim) {
    return { pending: false };
  }
  // After admission the actor owes a notice even if it exits without a result.
  const pending = state.kind === "admitted" || (await observeAlive([claim]))[0] === true;
  if (stateModule.runStatus(base, launch, state, { live: pending }) !== "running") {
    return { pending: false };
  }
  let escalationId: string | undefined;
  try {
    escalationId = stateModule.runEscalation(base, launch, "running")?.id;
  } catch {
    // Optional pause metadata; keep the running child visible to background_work.
  }
  return escalationId === undefined ? { pending: true } : { pending: true, escalationId };
}
/** Reports active or undelivered subagent runs for the fork's `background_work` event. */
export async function subagentBackgroundWork(
  input: SubagentBackgroundWorkInput,
): Promise<BackgroundWork[]> {
  const { base, owner, sessionManager } = input;
  const ids = list(base);
  if (ids.length === 0) {
    return [];
  }
  const stateModule = await import("./run-state.ts");
  const receipts = completionReceipts(sessionManager, owner);
  const work: BackgroundWork[] = [];
  for (const id of ids) {
    if (receipts.has(id)) {
      continue;
    }
    try {
      const launch = launchAt(base, id, owner);
      const notice = await pendingNotice(base, launch, stateModule);
      if (notice.pending) {
        work.push(
          toBackgroundWorkItem(launch, input.survivesRestart, input.stop, notice.escalationId),
        );
      }
    } catch {
      // Reconciliation reports the damaged run and watches for repair.
      continue;
    }
  }
  return work;
}
/**
 * Fork-only: the session lists the work that can still wake it. Official Pi cannot, so its
 * runs end at the first idle and its children get no `background_command`.
 */
type Reporting = AgentSession & {
  readonly isSettling: boolean;
  readonly getBackgroundWork: () => Promise<BackgroundWork[]>;
};
export function reporting(session: AgentSession): session is Reporting {
  return (
    typeof Reflect.get(session, "getBackgroundWork") === "function" &&
    typeof Reflect.get(session, "isSettling") === "boolean"
  );
}
export async function hasBackgroundWork(session: AgentSession): Promise<boolean> {
  return reporting(session) && (await session.getBackgroundWork()).length > 0;
}
/** The host's `background_command`, only where a run can wait for the jobs it starts. */
export function backgroundCommands(sdk: WorkerSDK): ExtensionFactory | undefined {
  return typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function"
    ? sdk.createBackgroundCommandExtension?.({ hostWaits: true })
    : undefined;
}
// The background_command monitor delivers once a second; a shorter wait learns nothing sooner.
const POLL_MS = 1000;
type WaitPhase = "waiting" | "ended" | "finished";
/**
 * Keeps one run open while its session can still wake without new input: the run ends at the
 * first moment the session is idle, is not settling and lists no background work.
 */
export class BackgroundWait {
  private readonly pause = new Wake();
  private readonly prompts: Promise<void>[] = [];
  checkpoint: DeferredCheckpoint | undefined;
  private phase: WaitPhase = "waiting";
  /** The durable record, or undefined when the run waits on nothing. */
  private recorded?: Waiting | undefined;
  private readonly session: Reporting;
  private readonly file: string;
  /** `file` states what the run waits on while it waits; inventory and inspection read it. */
  constructor(session: Reporting, file: string) {
    this.session = session;
    this.file = file;
  }
  /**
   * Guidance for the waiting session. It enters as a prompt of this run: a message queued on
   * an idle session would hold job notices back. A wake that starts first takes it as steering.
   */
  guide(prompt: string): void {
    if (this.checkpoint) {
      this.checkpoint.push({ role: "user", content: prompt, timestamp: Date.now() });
      return;
    }
    this.track(
      this.session.prompt(prompt, { expandPromptTemplates: false, streamingBehavior: "steer" }),
    );
  }
  private track(prompted: Promise<void>): void {
    prompted.catch(() => {
      // settled() observes this failure.
    });
    this.prompts.push(prompted);
    this.record([]);
    this.pause.raise();
  }
  private resume([first, ...rest]: DeferredCheckpoint): void {
    this.checkpoint = undefined;
    if (this.phase !== "waiting" || !first) {
      return;
    }
    // Pi journals the initiating message first, then drains steering before the first request.
    // Stage the entire tail synchronously so one turn receives the batch in admission order.
    steerTogether(this.session, rest);
    if (first.role === "user") {
      this.guide(first.content);
    } else {
      this.track(this.session.sendCustomMessage(first, { triggerTurn: true }));
    }
  }
  /** Stop ends the wait; the stopping owner cancels the work and aborts the session. */
  end(): void {
    if (this.phase === "waiting") {
      this.phase = "ended";
    }
    this.pause.raise();
  }
  async settled(reviewDeferred: () => Promise<unknown> | undefined): Promise<void> {
    try {
      for (;;) {
        while (!(await this.done())) {
          await this.pause.sleep(POLL_MS);
        }
        this.record([]);
        this.checkpoint = [];
        const review = this.phase === "waiting" ? reviewDeferred() : undefined;
        if (!review) {
          return;
        }
        await review;
        this.resume(this.checkpoint);
        // A parent correction can start a turn that owns more background work.
      }
    } finally {
      this.checkpoint = undefined;
      this.phase = "finished";
      this.record([]);
    }
  }
  private async done(): Promise<boolean> {
    this.pause.take();
    if (!this.session.isIdle) {
      this.record([]);
    }
    await this.session.waitForIdle();
    // A prompt is not a run until its input handlers and auth check have finished.
    for (let prompt = this.prompts.shift(); prompt; prompt = this.prompts.shift()) {
      await prompt;
    }
    const work = await this.session.getBackgroundWork();
    // No await between the list and these reads: the session marks a run active in the same
    // call that delivers a completion, so a wake cannot hide between them.
    const idle = this.session.isIdle && !this.session.isSettling && this.prompts.length === 0;
    if (this.phase !== "waiting" || (idle && work.length === 0)) {
      return true;
    }
    this.record(this.session.isIdle ? work : []);
    return false;
  }
  private record(work: readonly BackgroundWork[]): void {
    const waiting = work.map(({ id, description }) => ({ id, description }));
    if (JSON.stringify(waiting) === JSON.stringify(this.recorded?.work ?? [])) {
      return;
    }
    if (waiting.length === 0) {
      this.recorded = undefined;
      fs.rmSync(this.file, { force: true });
      return;
    }
    this.recorded = { since: this.recorded?.since ?? Date.now(), work: waiting };
    write(this.file, this.recorded satisfies Waiting);
  }
}
/**
 * Stop: requests cancellation of every listed item, then aborts the session. An abort alone
 * leaves `background_command` jobs running, and they outlive this actor. No cancellation is
 * awaited before the abort, so work that is slow to stop cannot delay it.
 */
export async function endSession(
  session: AgentSession,
  failed: (error: unknown) => void,
): Promise<void> {
  let work: BackgroundWork[] = [];
  try {
    work = reporting(session) ? await session.getBackgroundWork() : [];
  } catch (error) {
    failed(error);
  }
  const ended = await Promise.allSettled([
    ...work.map(async (item) => item.cancel()),
    session.abort(),
  ]);
  for (const outcome of ended) {
    if (outcome.status === "rejected") {
      failed(outcome.reason);
    }
  }
}
