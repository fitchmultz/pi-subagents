import * as fs from "node:fs";
import type {
  AgentSession,
  ExtensionContext,
  ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { Launch, Waiting } from "./contracts.ts";
import type { WorkerSDK } from "./host.ts";
import type { Attributed } from "../shared/message-origin.ts";
import { actor, localActorPresence, observeAlive, type OwnedProcess } from "./process.ts";
import { completionReceipts } from "./receipts.ts";
import type * as RunState from "./run-state.ts";
import { list, savedLaunch, write } from "./storage.ts";
import { Wake } from "./wake.ts";

/** Unfinished work that will message its session when it ends, as the session lists it. */
export interface BackgroundWork {
  readonly id: string;
  readonly description: string;
  readonly cancel: () => Promise<void>;
  readonly survivesRestart?: boolean;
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
): BackgroundWork {
  const description =
    launch.name !== undefined && launch.name !== ""
      ? `Subagent ${launch.name} (${launch.id})`
      : `Subagent ${launch.id}`;
  return {
    id: launch.id,
    description,
    survivesRestart,
    cancel: () => Promise.try(() => stop(launch)),
  };
}
interface PendingNotice {
  readonly launch: Launch;
  readonly state: RunState.RunState;
  readonly probeIndex?: number | undefined;
}
function pendingNotice(
  base: string,
  launch: Launch,
  stateModule: typeof RunState,
  claims: OwnedProcess[],
): PendingNotice | undefined {
  const state = stateModule.readRunState(base, launch);
  if (state.kind === "settled") {
    return state.result.owner === launch.owner && state.result.id === launch.id
      ? { launch, state }
      : undefined;
  }
  const claim = actor(base, launch);
  if (!claim) {
    return undefined;
  }
  // After admission the actor owes a notice even if it exits without a result.
  if (state.kind === "admitted") {
    return { launch, state };
  }
  // Read durable evidence inside this run's error boundary, not in the shared probe.
  const local = localActorPresence(claim);
  if (local !== undefined) {
    return local ? { launch, state } : undefined;
  }
  const { directory: _, ...identity } = claim;
  const probeIndex = claims.push(identity) - 1;
  return { launch, state, probeIndex };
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
  const pending: PendingNotice[] = [];
  const claims: OwnedProcess[] = [];
  for (const id of ids) {
    if (receipts.has(id)) {
      continue;
    }
    try {
      const notice = pendingNotice(base, savedLaunch(base, id, owner), stateModule, claims);
      if (notice) {
        pending.push(notice);
      }
    } catch {
      // Reconciliation reports the damaged run and watches for repair.
      continue;
    }
  }
  const verdicts = claims.length > 0 ? await observeAlive(claims) : [];
  return pending.flatMap(({ launch, state, probeIndex }) => {
    try {
      const live = probeIndex === undefined || verdicts[probeIndex] === true;
      return state.kind === "settled" ||
        stateModule.runStatus(base, launch, state, { live }) === "running"
        ? [toBackgroundWorkItem(launch, input.survivesRestart, input.stop)]
        : [];
    } catch {
      // Reconciliation reports the damaged run and watches for repair.
      return [];
    }
  });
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
/** The native `background_command` for a private session held by one claimed child actor. */
export function backgroundCommands(sdk: WorkerSDK): ExtensionFactory | undefined {
  return typeof Reflect.get(sdk.AgentSession.prototype, "getBackgroundWork") === "function"
    ? sdk.createBackgroundCommandExtension?.({ hostWaits: true, sessionOwnership: "exclusive" })
    : undefined;
}
// The background_command monitor delivers once a second; a shorter wait learns nothing sooner.
const POLL_MS = 1000;
type WaitPhase = "waiting" | "ended" | "finished";
type WaitObserver = (kind: "wait" | "resume") => void;
/**
 * Keeps one run open while its session can still wake without new input: the run ends at the
 * first moment the session is idle, is not settling and lists no background work.
 */
export class BackgroundWait {
  private readonly wake = new Wake();
  private readonly prompts: Promise<void>[] = [];
  private phase: WaitPhase = "waiting";
  private backgroundOnly = false;
  /** The durable record, or undefined when the run waits on nothing. */
  private recorded?: Waiting | undefined;
  private reportedFailure = false;
  private readonly session: Reporting;
  private readonly file: string;
  private readonly onError?: ((error: unknown) => void) | undefined;
  private readonly observe?: WaitObserver | undefined;
  /** `file` states what the run waits on while it waits; inventory and inspection read it. */
  constructor(
    session: Reporting,
    file: string,
    onError?: (error: unknown) => void,
    observe?: WaitObserver,
  ) {
    this.session = session;
    this.file = file;
    this.onError = onError;
    this.observe = observe;
  }
  /** Only an actual native start ends a wait by resuming foreground work. */
  foregroundStarted(): void {
    if (this.phase === "waiting" && this.backgroundOnly) {
      this.record([]);
      this.wake.raise();
      this.backgroundOnly = false;
      this.observe?.("resume");
    }
  }
  /**
   * Guidance for the waiting session. It enters as a prompt of this run: a message queued on
   * an idle session would hold job notices back. A wake that starts first takes it as steering.
   */
  guide(prompt: string, owner: string): void {
    const options: Attributed<NonNullable<Parameters<AgentSession["prompt"]>[1]>> = {
      expandPromptTemplates: false,
      streamingBehavior: "steer",
      origin: { kind: "parent", name: owner },
    };
    const prompted = this.session.prompt(prompt, options).catch((error: unknown) => {
      // A rejected submission doesn't settle the assignment or cancel its live work.
      this.onError?.(error);
    });
    this.prompts.push(prompted);
    this.record([]);
    this.wake.raise();
  }
  /** Stop ends the wait; the stopping owner cancels the work and aborts the session. */
  end(): void {
    if (this.phase === "waiting") {
      this.phase = "ended";
    }
    this.wake.raise();
  }
  async settled(): Promise<void> {
    try {
      while (!(await this.done())) {
        await this.wake.sleep(POLL_MS);
      }
    } finally {
      this.phase = "finished";
      this.record([]);
    }
  }
  private async done(): Promise<boolean> {
    this.wake.take();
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
    this.record(idle ? work : []);
    if (idle && !this.backgroundOnly) {
      this.backgroundOnly = true;
      this.observe?.("wait");
    }
    return false;
  }
  private record(work: readonly BackgroundWork[]): void {
    const waiting = work.map(({ id, description }) => ({ id, description }));
    if (JSON.stringify(waiting) === JSON.stringify(this.recorded?.work ?? [])) {
      return;
    }
    try {
      if (waiting.length === 0) {
        fs.rmSync(this.file, { force: true });
        this.recorded = undefined;
        this.reportedFailure = false;
        return;
      }
      const next: Waiting = { since: this.recorded?.since ?? Date.now(), work: waiting };
      write(this.file, next);
      this.recorded = next;
      this.reportedFailure = false;
    } catch (error) {
      if (!this.reportedFailure) {
        this.reportedFailure = true;
        this.onError?.(error);
      }
    }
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
