import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type {
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  ModelRuntime,
  SessionBoundaryDraft,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import {
  finalNotesSchema,
  overseerNotesSchema,
  type Escalation,
  type FinalNotes,
  type JudgeFailure,
  type Launch,
  type OverseerNote,
  type OverseerNotes,
  type SkepticFinding,
} from "./contracts.ts";
import { executionCwd } from "./cwd.ts";
import { submittedCommand } from "./mutation-input.ts";
import { onJobCompletion } from "./overseer-edit-hooks.ts";
import {
  ReviewWorktrees,
  materializeTurn,
  mutates,
  nestedDirectoryChange,
  reportedDelta,
  shouldRunSkeptic,
  shouldSkipFinalPause,
  unchangedRejection,
  unavailableReason,
  skepticEvidence,
  type WorktreeReview,
} from "./overseer-worktree.ts";
import {
  clearJudgeUnavailable,
  localCiSuite,
  recordJudgeCheckpoint,
  recordJudgeUnavailable,
  ToolErrorWindow,
} from "./overseer-evidence.ts";
import { childReviewContext } from "./overseer-child-evidence.ts";
import {
  buildEscalation,
  ChildReviews,
  reviewedRules,
  type PausePayload,
} from "./overseer-child-review.ts";
import { recordPhase } from "./timing.ts";
import { checkpointGuidance, type CheckpointCorrection } from "./overseer-guidance.ts";
import { EscalationPause, type EscalationAnswer, type SteerCommand } from "./overseer-pause.ts";
import { isJudgeDisabled, ReviewerMemory, type LiveSkepticOutcome } from "./overseer-skeptic.ts";
import { activeOverseer, overseerUsageRecorder, readLiveOverseerContext } from "./overseer.ts";
import { notifyInventory } from "./inventory-events.ts";
import { clearNoteHints, flushNoteHints, queueNoteHint } from "./notification-scan-cache.ts";
import { read, runDirectory, write } from "./storage.ts";

const LOCAL_CI = /\b(?:npm|pnpm|yarn|make)\b[\s\S]*\bci\b/u;
const REQUESTED_CI =
  /\b(?:npm\s+run|(?:pnpm|yarn)(?:\s+run)?|make|full)\s+(?:local\s+)?ci\b(?![:-])/iu;
const PROHIBITED_CI = new RegExp(
  String.raw`\b(?:(?:do\s+not|don['’]t)(?!\s+(?:forget|skip)\b)|never(?!\s+(?:skip|forget)\b)|avoid|without|(?<!\b(?:do\s+not|don['’]t|never|not)\s+)skip|not(?!\s+(?:forget|skip)\b))\b[^.\n]{0,40}${REQUESTED_CI.source}`,
  "iu",
);
const TERMINAL_GIT_TIMEOUT_MS = 2_000;

function countMutation(review: WorktreeReview): void {
  const { checkout, identity } = review;
  if (checkout.lastTurnIdentity !== identity) {
    checkout.lastTurnIdentity = identity;
    checkout.turnsSinceAttempt += 1;
  }
}

function settlementAction(answer: EscalationAnswer): BoundaryResult | undefined {
  return "commands" in answer && answer.commands.length > 0 ? { continue: true } : undefined;
}

interface RunSentinelState {
  readonly runId: string;
  readonly worktrees: ReviewWorktrees;
  readonly history: string[];
  readonly priorFindings: ReviewerMemory;
  readonly finalNotes: Map<string, FinalNotes["reviews"][number]>;
  shapeChecked: boolean;
  turnMutated: boolean;
  readonly toolErrors: ToolErrorWindow;
  readonly admittedCorrections: Map<string, CheckpointCorrection>;
  readonly failedJudges: Set<string>;
  readonly failedJudgeReasons: Map<string, JudgeFailure>;
  readonly reportedLocalCi: Set<string>;
  pauses: number;
  steers: number;
}

type SkepticSession = { readonly ctx: ExtensionContext; readonly pi: ExtensionAPI };

interface SentinelOptions {
  readonly base: string;
  readonly signal: AbortSignal;
  readonly activeLaunch: () => Launch;
  readonly activeRunBaseline: () => ReadonlySet<string> | undefined;
  readonly hasActiveBackgroundWork?: () => Promise<boolean>;
  readonly isStopping: () => boolean;
  readonly admitPending?: () => void;
  readonly admitInlineSteer?: ((command: SteerCommand) => void) | undefined;
  readonly queueCorrections: (commands: readonly SteerCommand[]) => void;
}

const harnessExcludePaths = (base: string, launch: Launch): string[] => [
  base,
  launch.agentDir,
  path.dirname(launch.sessionFile),
];

const finalNotesFile = (base: string, runId: string) =>
  path.join(runDirectory(base, runId), "final-notes.json");

export const readFinalNotes = (base: string, runId: string): FinalNotes["reviews"] =>
  read(finalNotesFile(base, runId), finalNotesSchema)?.reviews ?? [];

function clearFinalNotes(base: string, current: RunSentinelState): void {
  current.worktrees.invalidatePendingReviews(current.finalNotes);
  current.priorFindings.discardPendingNotes();
  current.finalNotes.clear();
  fs.rmSync(finalNotesFile(base, current.runId), { force: true });
}

function saveFinalNotes(
  base: string,
  current: RunSentinelState,
  top: string,
  notes: FinalNotes["reviews"][number] | undefined,
): void {
  if (notes !== undefined) {
    current.finalNotes.set(top, notes);
  } else {
    current.finalNotes.delete(top);
  }
  if (current.finalNotes.size === 0) {
    clearFinalNotes(base, current);
    return;
  }
  write(finalNotesFile(base, current.runId), {
    version: 1,
    reviews: [...current.finalNotes.values()],
  } satisfies FinalNotes);
}

export const readOverseerNotes = (base: string, runId: string): OverseerNote[] =>
  read(path.join(runDirectory(base, runId), "overseer-notes.json"), overseerNotesSchema)?.notes ??
  [];

function appendOverseerNote(base: string, note: OverseerNote): void {
  const file = path.join(runDirectory(base, note.runId), "overseer-notes.json");
  const next: OverseerNotes = { version: 1, notes: [...readOverseerNotes(base, note.runId), note] };
  write(file, next);
  queueNoteHint(base, note.runId);
  if (!flushNoteHints(base) && !flushNoteHints(base)) {
    // Advance base mtime without allocating disk blocks or unlinking the shared event log,
    // so the owner's scanner reconciles without dropping other writers' events.
    try {
      const now = new Date();
      fs.utimesSync(base, now, now);
      clearNoteHints(base);
    } catch {
      // Keep the runId queued in pendingNoteHints for retry on shutdown.
    }
  }
  notifyInventory(base, note.runId);
}

function structuralTurnPayload(
  current: RunSentinelState,
  review: WorktreeReview,
): PausePayload | undefined {
  const { focus: delta, snapshot, checkout } = review;
  if (delta.unreadable) {
    if (snapshot.intermediate !== undefined || checkout.unreadableAcknowledged(snapshot, false)) {
      return undefined;
    }
    return {
      kind: current.shapeChecked ? "final_diff" : "shape_check",
      summary: `Working-tree diff is unavailable (${unavailableReason(delta)}); inspect changes before continuing.`,
    };
  }
  if (current.shapeChecked || delta.files.length === 0) {
    return undefined;
  }
  const plural = delta.files.length === 1 ? "" : "s";
  return {
    kind: "shape_check",
    summary: `Early shape check: first substantive edits (${delta.files.length} file${plural}, ${delta.lineCount} diff lines).`,
  };
}

export class OverseerSentinel {
  private state: RunSentinelState | undefined;
  private deferredRun: string | undefined;
  private pause: EscalationPause | undefined;
  private readonly reviews = new ChildReviews();
  private modelRuntime: ModelRuntime | undefined;
  private syncCompletedJobs:
    | ((
        ctx: ExtensionContext,
        entries?: readonly SessionBoundaryDraft[],
        signal?: AbortSignal,
      ) => Promise<void>)
    | undefined;
  private readonly options: SentinelOptions;

  constructor(options: SentinelOptions) {
    this.options = options;
  }

  isPaused(): boolean {
    return this.pause !== undefined;
  }

  private async runWithSignal<T>(
    signal: AbortSignal,
    operation: () => Promise<T>,
  ): Promise<T | undefined> {
    try {
      signal.throwIfAborted();
      return await operation();
    } catch (error) {
      if (!signal.aborted || error !== signal.reason) {
        throw error;
      }
      return undefined;
    }
  }

  private untilStopped<T>(operation: () => Promise<T>): Promise<T | undefined> {
    return this.runWithSignal(this.options.signal, operation);
  }

  async enter(pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
    const launch = this.options.activeLaunch();
    if (launch.readOnly !== true) {
      await this.untilStopped(() =>
        this.ensureState(launch).worktrees.enter(executionCwd(pi, ctx)),
      );
    }
  }

  async changedFiles(pi: ExtensionAPI, ctx: ExtensionContext): Promise<string[] | undefined> {
    const launch = this.options.activeLaunch();
    if (launch.readOnly === true) {
      return;
    }
    const state = this.state;
    if (state?.runId !== launch.id) {
      return;
    }
    // Best effort even on a normal exit, and always inside the stop escalation window.
    const deadline = AbortSignal.timeout(TERMINAL_GIT_TIMEOUT_MS);
    const signal = this.options.signal.aborted
      ? deadline
      : AbortSignal.any([this.options.signal, deadline]);
    const cwd = executionCwd(pi, ctx);
    return this.runWithSignal(signal, async () => {
      await this.syncCompletedJobs?.(ctx, undefined, signal);
      return state.worktrees.changedFiles(cwd, signal);
    });
  }

  private ensureState(launch: Launch): RunSentinelState {
    if (this.state?.runId === launch.id) {
      return this.state;
    }
    this.reviews.cancel();
    const excludePaths = harnessExcludePaths(this.options.base, launch);

    this.state = {
      runId: launch.id,
      worktrees: new ReviewWorktrees(excludePaths, this.options.signal, {
        base: this.options.base,
        launch,
      }),
      history: [],
      priorFindings: new ReviewerMemory(),
      finalNotes: new Map(),
      shapeChecked: false,
      turnMutated: false,
      toolErrors: new ToolErrorWindow(),
      admittedCorrections: new Map(),
      failedJudges: new Set(),
      failedJudgeReasons: new Map(),
      reportedLocalCi: new Set(),
      pauses: 0,
      steers: 0,
    };
    return this.state;
  }

  private async pauseForParent(
    launch: Launch,
    payload: PausePayload,
    review: WorktreeReview | undefined,
  ): Promise<EscalationAnswer> {
    const current = this.ensureState(launch);
    current.pauses += 1;
    current.worktrees.invalidateFinal();
    current.toolErrors.clear();
    const escalation = buildEscalation(launch, current, payload, review);
    const pause = new EscalationPause(launch.id);
    this.pause = pause;
    let answer: EscalationAnswer | undefined;
    try {
      answer = await pause.wait(this.options.base, escalation, this.options.isStopping, {
        signal: this.options.signal,
        admitInlineSteer: this.options.admitInlineSteer,
        shouldRelease: () => {
          const live = activeOverseer(this.options.base, launch);
          return !live.enabled || (payload.kind === "skeptic" && live.judge === "off");
        },
      });
      await this.applyAnswer(launch, review, payload, answer);
      return answer;
    } finally {
      this.pause = undefined;
      if (answer !== undefined && answer.verdict !== "stopped") {
        this.options.admitPending?.();
      }
    }
  }

  private recordAnswerHistory(
    current: RunSentinelState,
    review: WorktreeReview | undefined,
    payload: PausePayload,
    decision: "steered" | "approved",
  ): void {
    if (review !== undefined && payload.findings !== undefined) {
      current.priorFindings.remember(payload.findings, decision, review);
    }
    current.history.push(
      review === undefined
        ? `#${current.pauses} ${payload.kind} ${decision} (read-only)`
        : `#${current.pauses} ${payload.kind} ${decision} in ${review.top} (${review.base}): ${reportedDelta(review, payload.final).delta.files.join(", ")}`,
    );
  }

  private applyCorrections(commands: readonly SteerCommand[]): void {
    const current = this.state;
    if (current === undefined || commands.length === 0) {
      return;
    }
    current.steers += 1;
    for (const { id, prompt } of commands) {
      current.admittedCorrections.set(id, { prompt, checkpoint: current.pauses });
    }
    this.options.queueCorrections(commands);
  }

  private releasePause(launch: Launch, review: WorktreeReview | undefined): void {
    if (isJudgeDisabled(this.options.base, launch)) {
      clearJudgeUnavailable(this.options.base, launch.id);
      clearFinalNotes(this.options.base, this.ensureState(launch));
    }
    const checkout = review?.checkout;
    if (checkout !== undefined) {
      checkout.skeptic = undefined;
    }
  }

  private async applyAnswer(
    launch: Launch,
    review: WorktreeReview | undefined,
    payload: PausePayload,
    answer: EscalationAnswer,
  ): Promise<void> {
    const current = this.state;
    if (current === undefined || answer.verdict === "stopped") {
      return;
    }
    if (answer.verdict === "released") {
      this.releasePause(launch, review);
      return;
    }
    const codeReview = payload.kind === "tool_errors" ? undefined : review;
    if (answer.verdict === "steered") {
      if (codeReview !== undefined) {
        current.worktrees.markRejected(codeReview, {
          model: payload.model,
          findings: payload.findings,
          notes: current.finalNotes.get(codeReview.top),
        });
      }
      clearFinalNotes(this.options.base, current);
      this.recordAnswerHistory(current, review, payload, "steered");
      this.applyCorrections(answer.commands);
      return;
    }
    if (codeReview !== undefined) {
      await current.worktrees.acknowledge(codeReview, payload.final === true);
      this.options.signal.throwIfAborted();
      current.shapeChecked = true;
      clearJudgeUnavailable(this.options.base, launch.id);
    }
    this.recordAnswerHistory(current, review, payload, "approved");
  }

  private async runSkeptic(
    launch: Launch,
    { ctx, pi }: SkepticSession,
    review: WorktreeReview,
    final: boolean,
  ): Promise<LiveSkepticOutcome> {
    const live = activeOverseer(this.options.base, launch);
    const current = this.ensureState(launch);
    if (!live.enabled || live.judge === "off") {
      this.reviews.cancel();
      clearJudgeUnavailable(this.options.base, launch.id);
      clearFinalNotes(this.options.base, current);
      return { kind: "disabled" };
    }
    // A reviewer call or a parent pause can leave ample time for other writers.
    current.worktrees.invalidateFinal();
    const started = performance.now();
    const evidence = skepticEvidence(review);
    const { changedFiles, diff, focus, sharedScope } = evidence;
    const supplementalContext = await childReviewContext(
      review.snapshot,
      evidence,
      this.options.signal,
    );
    const guidance = checkpointGuidance(ctx.sessionManager, launch, {
      baseline: this.options.activeRunBaseline(),
      admittedCorrections: current.admittedCorrections,
    });
    const { ownerContext, standingRules } = readLiveOverseerContext(this.options.base) ?? launch;
    recordPhase("evidence", started);
    const outcome = await this.reviews.evaluate(this.options, live, launch, {
      modelRegistry: ctx.modelRegistry,
      modelRuntime: this.modelRuntime,
      recordUsage: overseerUsageRecorder(pi),
      judgeSpec: live.judge,
      ownerContext,
      standingRules: reviewedRules(ctx, review.top, standingRules),
      taskPrompt: launch.prompt,
      guidance,
      changedFiles,
      diff,
      supplementalContext,
      review: {
        description: `${review.top}; branch: ${review.snapshot.branch ?? "detached"}; base: ${review.base}; change: ${review.identity ?? "unavailable"}`,
        final,
        history: current.history,
        priorFindings: current.priorFindings.forWorktree(review.top),
        tree: review.identity,
        sharedScope,
        focus,
      },
      failed: current.failedJudges,
      failedReasons: current.failedJudgeReasons,
      signal: ctx.signal,
    });
    this.recordSkepticOutcome(current, review, outcome, final);
    return outcome;
  }

  private recordSkepticOutcome(
    current: RunSentinelState,
    review: WorktreeReview,
    outcome: LiveSkepticOutcome,
    final: boolean,
  ): void {
    const { base } = this.options;
    const { runId, priorFindings } = current;
    if (outcome.kind === "disabled") {
      clearFinalNotes(base, current);
    } else if (final) {
      const notes =
        outcome.kind === "verdict" && outcome.verdict.notes.length > 0
          ? { model: outcome.verdict.model, findings: [...outcome.verdict.notes] }
          : undefined;
      saveFinalNotes(base, current, review.top, notes);
    }
    if (outcome.kind === "aborted") {
      return;
    }
    if (outcome.kind === "disabled" || outcome.kind === "skipped") {
      clearJudgeUnavailable(base, runId);
      return;
    }
    const { checkout } = review;
    priorFindings.checkpoint += 1;
    checkout.turnsSinceAttempt = 0;
    checkout.lastTurnIdentity = review.identity;
    checkout.lastAttemptLines = review.focus.lineCount;
    recordJudgeCheckpoint(base, runId, outcome.checkpoint);
    if (outcome.kind === "unavailable") {
      recordJudgeUnavailable(base, runId, outcome.error);
      return;
    }
    clearJudgeUnavailable(base, runId);
    priorFindings.remember(outcome.verdict.notes, final ? "noted" : "observed", review);
    checkout.skeptic = { identity: review.identity, final };
  }

  private async checkTurnDelta(
    launch: Launch,
    session: SkepticSession,
    summary: WorktreeReview,
  ): Promise<void> {
    if (launch.readOnly === true) {
      return;
    }
    const checkpoints = this.structuralCheckpointsEnabled(launch);
    const review = await materializeTurn(summary, checkpoints);
    if (!review) {
      return;
    }
    const current = this.ensureState(launch);
    const structural = checkpoints ? structuralTurnPayload(current, review) : undefined;
    if (structural !== undefined) {
      await this.pauseForParent(launch, structural, review);
      return;
    }
    if (!shouldRunSkeptic(review, false)) {
      return;
    }
    const outcome = await this.runSkeptic(launch, session, review, false);
    if (
      outcome.kind === "verdict" &&
      outcome.verdict.blocking.length > 0 &&
      !this.options.isStopping()
    ) {
      const count = outcome.verdict.blocking.length;
      await this.pauseForParent(
        launch,
        {
          kind: "skeptic",
          model: outcome.verdict.model,
          summary: `${outcome.verdict.model} flagged ${count} grounded concern${count === 1 ? "" : "s"}.`,
          findings: outcome.verdict.blocking,
        },
        review,
      );
    }
  }

  private async pauseOnToolErrors(
    launch: Launch,
    toolErrorTurns: NonNullable<Escalation["toolErrorTurns"]>,
    review: WorktreeReview | undefined,
  ): Promise<void> {
    await this.pauseForParent(
      launch,
      {
        kind: "tool_errors",
        summary: `${toolErrorTurns.length} consecutive turns reported tool errors.`,
        toolErrorTurns,
      },
      review,
    );
  }

  private async reviewTurnWorktrees(
    launch: Launch,
    current: RunSentinelState,
    session: SkepticSession,
    reviews: readonly WorktreeReview[],
  ): Promise<void> {
    const steers = current.steers;
    for (const [index, review] of reviews.entries()) {
      countMutation(review);
      await this.checkTurnDelta(launch, session, review);
      if (current.steers !== steers || (index + 1 < reviews.length && !this.canReview(launch))) {
        return;
      }
    }
  }

  private async onTurnEnd(
    event: TurnEndEvent,
    ctx: ExtensionContext,
    pi: ExtensionAPI,
  ): Promise<void> {
    const launch = this.options.activeLaunch();
    if (!this.canReview(launch)) {
      return;
    }
    const current = this.ensureState(launch);
    const toolErrorTurns = current.toolErrors.record(event);
    if (launch.readOnly === true) {
      if (toolErrorTurns !== undefined) {
        await this.pauseOnToolErrors(launch, toolErrorTurns, undefined);
      }
      return;
    }
    // A new turn means settlement was interrupted, e.g. by queued steering.
    current.worktrees.invalidateFinal();
    if (current.finalNotes.size > 0) {
      clearFinalNotes(this.options.base, current);
    }
    const mutated = current.turnMutated;
    current.turnMutated = false;
    if (toolErrorTurns !== undefined) {
      const active = await current.worktrees.reviewActive(executionCwd(pi, ctx));
      this.options.signal.throwIfAborted();
      if (mutated) {
        countMutation(active);
      }
      await this.pauseOnToolErrors(launch, toolErrorTurns, active);
      return;
    }
    if (!mutated && nestedDirectoryChange(event)) {
      await current.worktrees.enter(executionCwd(pi, ctx));
    }
    const reviews = await current.worktrees.reviewTurn(mutated ? executionCwd(pi, ctx) : undefined);
    this.options.signal.throwIfAborted();
    await this.reviewTurnWorktrees(launch, current, { ctx, pi }, reviews);
  }

  private buildFinalPayload(
    review: WorktreeReview,
    skeptic: { readonly model: string; readonly findings: readonly SkepticFinding[] } | undefined,
  ): PausePayload {
    if (unchangedRejection(review)) {
      return {
        kind: "final_diff",
        final: true,
        summary:
          "Pre-ship check: this child's rejected edits are unchanged. Confirm whether the requested changes are still needed.",
        model: review.checkout.rejection?.model,
        findings: review.checkout.rejection?.findings,
      };
    }
    const { delta } = reportedDelta(review, true);
    if (skeptic !== undefined) {
      const count = skeptic.findings.length;
      return {
        kind: "skeptic",
        final: true,
        model: skeptic.model,
        findings: skeptic.findings,
        summary: `Pre-ship check: ${skeptic.model} flagged ${count} grounded concern${count === 1 ? "" : "s"} before completion.`,
      };
    }
    if (delta.unreadable) {
      return {
        kind: "final_diff",
        final: true,
        summary: `Final diff check: working-tree diff is unavailable (${unavailableReason(delta)}); inspect changes before completion.`,
      };
    }
    const plural = delta.files.length === 1 ? "" : "s";
    return {
      kind: "final_diff",
      final: true,
      summary: `Final diff check: ${delta.files.length} file${plural} (${delta.lineCount} diff lines) changed since last look.`,
    };
  }

  private async evaluateFinalSkeptic(
    launch: Launch,
    session: SkepticSession,
    review: WorktreeReview,
  ): Promise<{ readonly model: string; readonly findings: readonly SkepticFinding[] } | undefined> {
    if (!shouldRunSkeptic(review, true)) {
      return undefined;
    }
    this.ensureState(launch).priorFindings.discardPendingNotes(review.top);
    const outcome = await this.runSkeptic(launch, session, review, true);
    return outcome.kind === "verdict" && outcome.verdict.blocking.length > 0
      ? { model: outcome.verdict.model, findings: outcome.verdict.blocking }
      : undefined;
  }

  private canReview(launch: Launch): boolean {
    const live = activeOverseer(this.options.base, launch);
    if (
      this.state?.runId === launch.id &&
      this.state.finalNotes.size > 0 &&
      (!live.enabled || live.judge === "off")
    ) {
      clearFinalNotes(this.options.base, this.state);
    }
    return !this.options.isStopping() && live.enabled;
  }

  private structuralCheckpointsEnabled(launch: Launch): boolean {
    return activeOverseer(this.options.base, launch).structuralCheckpoints;
  }

  private confirmRejection(launch: Launch, review: WorktreeReview): Promise<EscalationAnswer> {
    const notes = review.checkout.rejection?.notes;
    if (notes !== undefined && !isJudgeDisabled(this.options.base, launch)) {
      const current = this.ensureState(launch);
      saveFinalNotes(this.options.base, current, review.top, notes);
      current.priorFindings.remember(notes.findings, "noted", review);
    }
    return this.pauseForParent(launch, this.buildFinalPayload(review, undefined), review);
  }

  private async checkFinalDelta(
    launch: Launch,
    session: SkepticSession,
    review: WorktreeReview,
  ): Promise<BoundaryResult | undefined> {
    const rejected = unchangedRejection(review);
    if (rejected) {
      const answer = await this.confirmRejection(launch, review);
      if (answer.verdict !== "approved" || !this.canReview(launch)) {
        return settlementAction(answer);
      }
      // Approval resolves the rejection, but a mid-run verdict or shape check
      // cannot stand in for the first review of the finished change.
    }
    const skeptic = await this.evaluateFinalSkeptic(launch, session, review);
    const skip = rejected
      ? skeptic === undefined
      : shouldSkipFinalPause(
          review,
          skeptic !== undefined,
          this.structuralCheckpointsEnabled(launch),
        );
    if (skip || this.options.isStopping()) {
      return undefined;
    }
    const answer = await this.pauseForParent(
      launch,
      this.buildFinalPayload(review, skeptic),
      review,
    );
    return settlementAction(answer);
  }

  private async onBeforeSettle(completed: boolean, session: SkepticSession) {
    const launch = this.options.activeLaunch();
    this.deferredRun = undefined;
    if (!completed || launch.readOnly === true || !this.canReview(launch)) {
      return;
    }
    if ((await this.options.hasActiveBackgroundWork?.()) === true) {
      this.deferredRun = launch.id;
      return;
    }
    return this.reviewFinal(launch, session);
  }

  // Work can disappear without a wake turn. Only consume a still-pending review for this run.
  reviewDeferred(session: SkepticSession): Promise<BoundaryResult | undefined> | undefined {
    const launch = this.options.activeLaunch();
    if (this.deferredRun === launch.id && this.canReview(launch)) {
      this.deferredRun = undefined;
      return this.untilStopped(() => this.reviewFinal(launch, session));
    }
    return;
  }

  private async reviewFinal(launch: Launch, session: SkepticSession) {
    if (launch.readOnly === true) {
      return;
    }
    await this.syncCompletedJobs?.(session.ctx);
    const { worktrees } = this.ensureState(launch);
    for await (const review of worktrees.reviewAll(executionCwd(session.pi, session.ctx))) {
      if (!this.canReview(launch)) {
        return;
      }
      const result = await this.checkFinalDelta(launch, session, review);
      if (result !== undefined || !this.canReview(launch)) {
        return result;
      }
    }
    return;
  }

  private async reportLocalCi(command: unknown): Promise<void> {
    if (typeof command !== "string" || !LOCAL_CI.test(command)) {
      return;
    }
    const launch = this.options.activeLaunch();
    if (
      !this.canReview(launch) ||
      (REQUESTED_CI.test(launch.prompt) && !PROHIBITED_CI.test(launch.prompt))
    ) {
      return;
    }
    const suite = await localCiSuite(command);
    if (suite === undefined) {
      return;
    }
    const normalized = command.trim().replaceAll(/\s+/gu, " ");
    const { reportedLocalCi } = this.ensureState(launch);
    if (reportedLocalCi.has(normalized)) {
      return;
    }
    reportedLocalCi.add(normalized);
    appendOverseerNote(this.options.base, {
      id: randomUUID(),
      runId: launch.id,
      owner: launch.owner,
      at: Date.now(),
      model: "overseer-tripwire",
      summary: `Child ran a full local CI suite (${suite}) — prefer targeted tests locally and full CI in remote runners.`,
      findings: [],
    });
  }

  attach(pi: ExtensionAPI, modelRuntime?: ModelRuntime): void {
    this.modelRuntime = modelRuntime;
    pi.on("session_shutdown", () => {
      flushNoteHints(this.options.base);
      this.reviews.cancel();
    });
    this.syncCompletedJobs = onJobCompletion(pi, (jobs, _ctx, signal) =>
      this.options.activeLaunch().readOnly === true
        ? undefined
        : this.state?.worktrees.completed(jobs, signal),
    );
    pi.on("tool_call", async (event, ctx) => {
      if (this.options.activeRunBaseline() === undefined || !mutates(event.toolName, event.input)) {
        return;
      }
      const launch = this.options.activeLaunch();
      if (launch.readOnly !== true) {
        const jobCwd =
          event.toolName === "background_command"
            ? (await import("./overseer-parent-evidence.ts")).resolveParentActionCwd(pi, ctx, event)
            : undefined;
        await this.untilStopped(() =>
          this.ensureState(launch).worktrees.beginMutation(event, jobCwd ?? executionCwd(pi, ctx)),
        );
      }
    });
    pi.on("tool_result", async (event, ctx) => {
      if (this.options.activeRunBaseline() === undefined) {
        return;
      }
      const launch = this.options.activeLaunch();
      if (launch.readOnly !== true) {
        const current = this.ensureState(launch);
        current.worktrees.invalidateFinal(event);
        // Nested calls have their own IDs, even when the outer result truncates them.
        const changed = await this.untilStopped(() => current.worktrees.markActiveTouched(event));
        current.turnMutated ||= changed === true;
      }
      if (
        event.toolName === "bash" ||
        (event.toolName === "background_command" && event.input.action === "start")
      ) {
        await this.reportLocalCi(submittedCommand(event.input));
      }
      // Pi dispatches this hook for nested calls too, before the next script call.
      // Capture the destination before a same-script edit, not at turn_end.
      if (launch.readOnly !== true && event.toolName === "change_dir" && !event.isError) {
        await this.enter(pi, ctx);
      }
    });
    pi.on("turn_end", async (event, ctx) => {
      if (this.options.activeRunBaseline() === undefined) {
        return;
      }
      return this.untilStopped(async () => {
        await this.syncCompletedJobs?.(ctx, event.entries);
        return this.onTurnEnd(event, ctx, pi);
      });
    });
    pi.on("agent_before_settle", async (event, ctx) => {
      if (this.options.activeRunBaseline() === undefined) {
        return;
      }
      return this.untilStopped(async () => {
        await this.syncCompletedJobs?.(ctx, event.entries);
        return this.onBeforeSettle(event.outcome === "completed", { ctx, pi });
      });
    });
  }
}
