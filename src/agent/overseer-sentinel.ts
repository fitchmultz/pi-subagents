import { randomUUID } from "node:crypto";
import * as path from "node:path";
import type {
  AgentBeforeSettleEvent,
  BoundaryResult,
  ExtensionAPI,
  ExtensionContext,
  TurnEndEvent,
} from "@earendil-works/pi-coding-agent";
import type { WordPart } from "sh-syntax";
import {
  overseerNotesSchema,
  type CheckpointKind,
  type Escalation,
  type Launch,
  type OverseerNote,
  type OverseerNotes,
  type SkepticFinding,
} from "./contracts.ts";
import { executionCwd } from "./cwd.ts";
import { unwrapCommandTokens } from "./overseer-bash-wrappers.ts";
import type { TreeDelta } from "./overseer-diff.ts";
import {
  ESCALATION_EXCERPT_CHARS,
  ReviewWorktrees,
  type WorktreeReview,
} from "./overseer-worktree.ts";
import {
  clearJudgeUnavailable,
  findingEvidence,
  recordJudgeCheckpoint,
  recordJudgeUnavailable,
  ToolErrorWindow,
  turnToolCalls,
} from "./overseer-evidence.ts";
import { checkpointGuidance, type CheckpointCorrection } from "./overseer-guidance.ts";
import { EscalationPause, type EscalationAnswer, type SteerCommand } from "./overseer-pause.ts";
import {
  evaluateLiveSkeptic,
  isJudgeDisabled,
  type LiveSkepticOutcome,
} from "./overseer-skeptic.ts";
import { activeOverseer, overseerUsageRecorder, readLiveOverseerContext } from "./overseer.ts";
import { notifyInventory } from "./inventory-events.ts";
import { read, runDirectory, write } from "./storage.ts";

const MUTATING_TOOLS = new Set([
  "edit",
  "write",
  "replace_text",
  "write_files",
  "apply_patch",
  "bash",
]);
const SKEPTIC_TURN_INTERVAL = 12;
const SKEPTIC_DIFF_DELTA = 400;
const LOCAL_CI = /\b(?:npm|pnpm|yarn|make)\b[\s\S]*\bci\b/u;
const REQUESTED_CI = /\b(?:npm\s+run|(?:pnpm|yarn)(?:\s+run)?|make|full)\s+ci\b(?![:-])/iu;
const PROHIBITED_CI = new RegExp(
  String.raw`\b(?:don't|do not|never|avoid|skip|without|not)\b[^.\n]{0,40}${REQUESTED_CI.source}`,
  "iu",
);
const TERMINAL_GIT_TIMEOUT_MS = 2_000;

function literalPart(part: WordPart): string {
  if (part.type === "Lit" || part.type === "SglQuoted") {
    return part.value;
  }
  return part.type === "DblQuoted" ? part.parts.map(literalPart).join("") : "\0";
}

async function localCiSuite(command: string): Promise<string | undefined> {
  const { parse, walk } = await import("sh-syntax");
  const ast = await parse(command).catch(() => undefined);
  if (ast === undefined) {
    return undefined;
  }
  const calls: string[][] = [];
  walk(ast, (node) => {
    if (node.type === "CallExpr") {
      calls.push(node.args.map((word) => word.parts.map(literalPart).join("")));
    }
    return node.type !== "FuncDecl";
  });
  for (const call of calls) {
    const [exe, first, second] = await unwrapCommandTokens(call, 0, async (raw) =>
      raw.trim().split(/\s+/u),
    );
    const cmd = path.posix.basename(exe ?? "");
    if (first === "ci" && ["pnpm", "yarn", "make"].includes(cmd)) {
      return `${cmd} ci`;
    }
    if (first === "run" && second === "ci" && ["npm", "pnpm", "yarn"].includes(cmd)) {
      return `${cmd} run ci`;
    }
  }
  return undefined;
}

function mutates(name: string, input: Record<string, unknown> | undefined): boolean {
  return MUTATING_TOOLS.has(name) || (name === "background_command" && input?.action === "start");
}

function turnMutated(event: TurnEndEvent): boolean {
  const calls = turnToolCalls(event);
  return event.toolResults.some(
    (result) =>
      mutates(result.toolName, calls.get(result.toolCallId)?.arguments) ||
      result.nestedCalls?.calls.some((call) => mutates(call.name, call.arguments)) === true,
  );
}

function nestedDirectoryChange(event: TurnEndEvent): boolean {
  return event.toolResults.some(
    (result) =>
      result.nestedCalls?.calls.some(
        (call) => call.name === "change_dir" && call.status === "ok",
      ) === true,
  );
}

interface RunSentinelState {
  readonly runId: string;
  readonly worktrees: ReviewWorktrees;
  readonly history: string[];
  shapeChecked: boolean;
  nestedMutation: boolean;
  readonly toolErrors: ToolErrorWindow;
  readonly admittedCorrections: Map<string, CheckpointCorrection>;
  readonly failedJudges: Set<string>;
  readonly reportedLocalCi: Set<string>;
  pauses: number;
  steers: number;
}

interface PausePayload {
  readonly kind: CheckpointKind;
  readonly summary: string;
  readonly final?: boolean | undefined;
  readonly model?: string | undefined;
  readonly findings?: readonly SkepticFinding[] | undefined;
  readonly toolErrorTurns?: Escalation["toolErrorTurns"] | undefined;
}

type SkepticSession = { readonly ctx: ExtensionContext; readonly pi: ExtensionAPI };

interface SentinelOptions {
  readonly base: string;
  readonly signal: AbortSignal;
  readonly activeLaunch: () => Launch;
  readonly activeRunBaseline: () => ReadonlySet<string> | undefined;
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

export const readOverseerNotes = (base: string, runId: string): OverseerNote[] =>
  read(path.join(runDirectory(base, runId), "overseer-notes.json"), overseerNotesSchema)?.notes ??
  [];

function appendOverseerNote(base: string, note: OverseerNote): void {
  const file = path.join(runDirectory(base, note.runId), "overseer-notes.json");
  const next: OverseerNotes = { version: 1, notes: [...readOverseerNotes(base, note.runId), note] };
  write(file, next);
  notifyInventory(base, note.runId);
}

const shouldTriggerShapeCheck = (state: RunSentinelState, delta: TreeDelta): boolean =>
  !state.shapeChecked && !delta.unreadable && delta.files.length > 0;

function reviewContext(base: string, launch: Launch) {
  const { ownerContext, standingRules } = readLiveOverseerContext(base) ?? launch;
  return { ownerContext, standingRules };
}

function unchangedRejection({ checkout, snapshot }: WorktreeReview): boolean {
  return checkout.rejectedTree !== undefined && checkout.rejectedTree === snapshot.tree;
}

function alreadyJudged(review: WorktreeReview, final: boolean): boolean {
  const { checkout, snapshot, focus } = review;
  const previous = checkout.skeptic;
  return (
    checkout.rejectedTree === undefined &&
    previous !== undefined &&
    previous.tree === snapshot.tree &&
    ((checkout.acknowledged && focus.files.length === 0) ||
      (previous.from === checkout.seen.tree && (!final || previous.final)))
  );
}

function shouldRunSkeptic(review: WorktreeReview, final: boolean): boolean {
  const { full, focus, checkout } = review;
  if (full.unreadable || (full.diff === "" && focus.diff === "") || focus.unreadable) {
    return false;
  }
  if (alreadyJudged(review, final)) {
    return false;
  }
  return (
    final ||
    checkout.turnsSinceAttempt >= SKEPTIC_TURN_INTERVAL ||
    Math.abs(focus.lineCount - checkout.lastAttemptLines) >= SKEPTIC_DIFF_DELTA
  );
}

function unavailableReason(delta: TreeDelta): string {
  return delta.truncated === true ? "patch exceeds 64 MiB" : "git snapshot unreadable or pruned";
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
  if (!shouldTriggerShapeCheck(current, delta)) {
    return undefined;
  }
  const plural = delta.files.length === 1 ? "" : "s";
  return {
    kind: "shape_check",
    summary: `Early shape check: first substantive edits (${delta.files.length} file${plural}, ${delta.lineCount} diff lines).`,
  };
}

/** A final warning about the intended change must describe that comparison, even
 * when the incremental patch since the last checkpoint is readable. */
function reportedDelta(
  review: WorktreeReview,
  final: boolean | undefined,
): { delta: TreeDelta; since: Escalation["since"] } {
  if (final === true && review.full.unreadable) {
    return { delta: review.full, since: review.snapshot.base === undefined ? "entry" : "base" };
  }
  return {
    delta: review.focus,
    since: review.checkout.acknowledged ? "checkpoint" : review.checkout.since,
  };
}

function buildEscalation(
  launch: Launch,
  current: RunSentinelState,
  payload: PausePayload,
  review: WorktreeReview | undefined,
): Escalation {
  const common = {
    id: randomUUID(),
    runId: launch.id,
    owner: launch.owner,
    at: Date.now(),
    pauseNumber: current.pauses,
    kind: payload.kind,
    ...(payload.model !== undefined ? { model: payload.model } : {}),
    ...(payload.toolErrorTurns !== undefined ? { toolErrorTurns: payload.toolErrorTurns } : {}),
    steers: current.steers,
  };
  if (review === undefined) {
    return {
      ...common,
      summary: payload.summary,
      changedFiles: [],
      diffExcerpt: "",
      diffDigest: "non-git",
      since: "entry",
    };
  }
  const { delta, since } = reportedDelta(review, payload.final);
  return {
    ...common,
    summary:
      review.snapshot.intermediate === undefined
        ? payload.summary
        : `Intermediate worktree state: ${review.snapshot.intermediate}. Review after resolution; no finished diff is available.`,
    reviewedWorktree: review.top,
    comparisonBase: review.base,
    ...findingEvidence(payload.findings, review),
    changedFiles: [...delta.files],
    diffExcerpt: delta.diff.slice(0, ESCALATION_EXCERPT_CHARS),
    diffDigest: review.snapshot.tree ?? "non-git",
    since,
    ...(delta.stat !== "" ? { stat: delta.stat } : {}),
    ...(delta.diffCommand !== undefined ? { diffCommand: delta.diffCommand } : {}),
  };
}

export class OverseerSentinel {
  private state: RunSentinelState | undefined;
  private pause: EscalationPause | undefined;
  private readonly options: SentinelOptions;

  constructor(options: SentinelOptions) {
    this.options = options;
  }

  isPaused(): boolean {
    return this.pause !== undefined;
  }

  steerPaused(command: SteerCommand): boolean {
    return this.pause?.steer(command) ?? false;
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

  changedFiles(pi: ExtensionAPI, ctx: ExtensionContext): Promise<string[] | undefined> {
    const launch = this.options.activeLaunch();
    const state = this.state;
    if (launch.readOnly === true || state?.runId !== launch.id) {
      return Promise.resolve(undefined);
    }
    // Best effort even on a normal exit, and always inside the stop escalation window.
    const deadline = AbortSignal.timeout(TERMINAL_GIT_TIMEOUT_MS);
    const signal = this.options.signal.aborted
      ? deadline
      : AbortSignal.any([this.options.signal, deadline]);
    return this.runWithSignal(signal, () =>
      state.worktrees.changedFiles(executionCwd(pi, ctx), signal),
    );
  }

  private ensureState(launch: Launch): RunSentinelState {
    if (this.state?.runId === launch.id) {
      return this.state;
    }
    const excludePaths = harnessExcludePaths(this.options.base, launch);

    this.state = {
      runId: launch.id,
      worktrees: new ReviewWorktrees(excludePaths, this.options.signal),
      history: [],
      shapeChecked: false,
      nestedMutation: false,
      toolErrors: new ToolErrorWindow(),
      admittedCorrections: new Map(),
      failedJudges: new Set(),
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
        current.worktrees.markRejected(codeReview);
      }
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
    if (!live.enabled || live.judge === "off") {
      clearJudgeUnavailable(this.options.base, launch.id);
      return { kind: "disabled" };
    }
    const current = this.ensureState(launch);
    const guidance = checkpointGuidance(ctx.sessionManager, launch, {
      baseline: this.options.activeRunBaseline(),
      admittedCorrections: current.admittedCorrections,
    });
    const outcome = await evaluateLiveSkeptic(this.options.base, launch, {
      modelRegistry: ctx.modelRegistry,
      recordUsage: overseerUsageRecorder(pi),
      judgeSpec: live.judge,
      ...reviewContext(this.options.base, launch),
      taskPrompt: launch.prompt,
      guidance,
      changedFiles: [...new Set([...review.full.files, ...review.focus.files])],
      diff: review.full.diff,
      review: {
        description: `${review.top}; branch: ${review.snapshot.branch ?? "detached"}; base: ${review.base}; current tree: ${review.snapshot.tree ?? "unavailable"}`,
        final,
        history: current.history,
        focus: review.focus.diff === review.full.diff ? undefined : review.focus.diff,
      },
      failed: current.failedJudges,
      signal: ctx.signal,
    });
    const { checkout } = review;
    if (outcome.kind === "verdict" || outcome.kind === "unavailable") {
      checkout.turnsSinceAttempt = 0;
      checkout.lastAttemptLines = review.focus.lineCount;
    }
    if (outcome.kind === "verdict") {
      checkout.skeptic = {
        from: checkout.seen.tree,
        tree: review.snapshot.tree,
        final,
      };
    }
    this.recordSkepticOutcome(launch, outcome);
    return outcome;
  }

  private recordSkepticOutcome(launch: Launch, outcome: LiveSkepticOutcome): void {
    if (outcome.kind === "disabled" || outcome.kind === "skipped") {
      clearJudgeUnavailable(this.options.base, launch.id);
      return;
    }
    if (outcome.kind === "aborted") {
      return;
    }

    recordJudgeCheckpoint(this.options.base, launch.id, outcome.checkpoint);
    if (outcome.kind === "unavailable") {
      recordJudgeUnavailable(this.options.base, launch.id, outcome.error);
      return;
    }
    clearJudgeUnavailable(this.options.base, launch.id);
    if (outcome.verdict.blocking.length === 0 && outcome.verdict.notes.length > 0) {
      appendOverseerNote(this.options.base, {
        id: randomUUID(),
        runId: launch.id,
        owner: launch.owner,
        at: Date.now(),
        model: outcome.verdict.model,
        findings: [...outcome.verdict.notes],
      });
    }
  }

  private async checkTurnDelta(
    launch: Launch,
    session: SkepticSession,
    review: WorktreeReview,
  ): Promise<void> {
    const delta = review.focus;
    if (launch.readOnly === true || delta.files.length === 0) {
      return;
    }
    const current = this.ensureState(launch);
    const structural = this.structuralCheckpointsEnabled(launch)
      ? structuralTurnPayload(current, review)
      : undefined;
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
    for (const review of reviews) {
      review.checkout.turnsSinceAttempt += 1;
      await this.checkTurnDelta(launch, session, review);
      if (current.steers !== steers || !this.canReview(launch)) {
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
    const mutated = current.nestedMutation || turnMutated(event);
    current.nestedMutation = false;
    if (toolErrorTurns !== undefined) {
      const active = await current.worktrees.reviewActive(executionCwd(pi, ctx));
      this.options.signal.throwIfAborted();
      if (mutated) {
        active.checkout.turnsSinceAttempt += 1;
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
          "Pre-ship check: the rejected worktree is unchanged. The requested fixes are still missing.",
        model: skeptic?.model,
        findings: skeptic?.findings,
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
    const outcome = await this.runSkeptic(launch, session, review, true);
    return outcome.kind === "verdict" && outcome.verdict.blocking.length > 0
      ? { model: outcome.verdict.model, findings: outcome.verdict.blocking }
      : undefined;
  }

  private shouldSkipFinalPause(
    review: WorktreeReview,
    skeptic: { readonly model: string; readonly findings: readonly SkepticFinding[] } | undefined,
    structuralCheckpoints: boolean,
  ): boolean {
    if (unchangedRejection(review) || skeptic !== undefined) {
      return false;
    }
    if (review.focus.files.length === 0) {
      return true;
    }
    if (review.focus.unreadable || review.full.unreadable) {
      return review.checkout.unreadableAcknowledged(review.snapshot, true);
    }
    return !structuralCheckpoints;
  }

  private canReview(launch: Launch): boolean {
    return !this.options.isStopping() && activeOverseer(this.options.base, launch).enabled;
  }

  private structuralCheckpointsEnabled(launch: Launch): boolean {
    return activeOverseer(this.options.base, launch).structuralCheckpoints;
  }

  private async checkFinalDelta(
    launch: Launch,
    session: SkepticSession,
    review: WorktreeReview,
  ): Promise<BoundaryResult | undefined> {
    const skeptic = await this.evaluateFinalSkeptic(launch, session, review);
    if (
      this.shouldSkipFinalPause(review, skeptic, this.structuralCheckpointsEnabled(launch)) ||
      this.options.isStopping()
    ) {
      return undefined;
    }
    const answer = await this.pauseForParent(
      launch,
      this.buildFinalPayload(review, skeptic),
      review,
    );
    return "commands" in answer && answer.commands.length > 0 ? { continue: true } : undefined;
  }

  private async onBeforeSettle(
    event: AgentBeforeSettleEvent,
    ctx: ExtensionContext,
    pi: ExtensionAPI,
  ): Promise<BoundaryResult | undefined> {
    const launch = this.options.activeLaunch();
    if (event.outcome !== "completed" || launch.readOnly === true || !this.canReview(launch)) {
      return undefined;
    }
    const current = this.ensureState(launch);
    for await (const review of current.worktrees.reviewAll(executionCwd(pi, ctx))) {
      if (!this.canReview(launch)) {
        return undefined;
      }
      const result = await this.checkFinalDelta(launch, { ctx, pi }, review);
      if (result !== undefined || !this.canReview(launch)) {
        return result;
      }
    }
    return undefined;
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

  attach(pi: ExtensionAPI): void {
    pi.on("tool_result", async (event, ctx) => {
      if (this.options.activeRunBaseline() === undefined) {
        return;
      }
      if (
        event.toolName === "bash" ||
        (event.toolName === "background_command" && event.input.action === "start")
      ) {
        await this.reportLocalCi(event.input.command);
      }
      // Pi dispatches this hook for nested calls too, before the next script call.
      // Capture the destination before a same-script edit, not at turn_end.
      if (event.toolName === "change_dir" && !event.isError) {
        await this.enter(pi, ctx);
      }
      if (mutates(event.toolName, event.input)) {
        this.state?.worktrees.markActiveTouched();
        // The outer result's bounded nestedCalls can omit calls or large arguments.
        if (event.parentToolCallId !== undefined) {
          this.ensureState(this.options.activeLaunch()).nestedMutation = true;
        }
      }
    });
    pi.on("turn_end", (event, ctx) =>
      this.options.activeRunBaseline() === undefined
        ? undefined
        : this.untilStopped(() => this.onTurnEnd(event, ctx, pi)),
    );
    pi.on("agent_before_settle", (event, ctx) =>
      this.options.activeRunBaseline() === undefined
        ? undefined
        : this.untilStopped(() => this.onBeforeSettle(event, ctx, pi)),
    );
  }
}
