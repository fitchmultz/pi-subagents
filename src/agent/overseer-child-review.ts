import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { CheckpointKind, Escalation, Launch, SkepticFinding } from "./contracts.ts";
import { treeDiffCommand } from "./overseer-evidence.ts";
import {
  ESCALATION_EXCERPT_CHARS,
  reportedDelta,
  type WorktreeReview,
} from "./overseer-worktree.ts";
import { MAX_RULE_CHARS, normalizeStandingRuleSections } from "./overseer-owner-context.ts";
import { fitStandingRuleSections } from "./overseer-parent-prompt-budget.ts";
import { ShadowJudge } from "./overseer-shadow.ts";
import {
  evaluateLiveSkeptic,
  type SkepticEvaluationInput,
  type LiveSkepticOutcome,
} from "./overseer-skeptic.ts";
import type { ActiveOverseer } from "./overseer.ts";

export function reviewedRules(
  ctx: ExtensionContext & {
    getContextFilesForDirectory?: (top: string) => readonly { path: string; content: string }[];
  },
  top: string,
  fallback: string | undefined,
): string | undefined {
  const sections = normalizeStandingRuleSections(ctx.getContextFilesForDirectory?.(top));
  return sections.length > 0 ? fitStandingRuleSections(sections, MAX_RULE_CHARS) : fallback;
}

export interface PausePayload {
  readonly kind: CheckpointKind;
  readonly summary: string;
  readonly final?: boolean | undefined;
  readonly model?: string | undefined;
  readonly findings?: readonly SkepticFinding[] | undefined;
  readonly toolErrorTurns?: Escalation["toolErrorTurns"] | undefined;
}

function findingEvidence(
  findings: readonly SkepticFinding[] | undefined,
  review: WorktreeReview,
): Pick<Escalation, "findings" | "intendedDiffCommand"> {
  if (findings === undefined || findings.length === 0) {
    return {};
  }
  const from = review.checkout.intended.tree;
  const to = review.snapshot.tree;
  return {
    findings: [...findings],
    ...(from !== undefined && to !== undefined && review.full.diff !== review.focus.diff
      ? { intendedDiffCommand: treeDiffCommand(from, to, review.full.lineCount, review.paths) }
      : {}),
  };
}

export function buildEscalation(
  launch: Launch,
  current: { readonly pauses: number; readonly steers: number },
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
    diffDigest: review.identity ?? "non-git",
    since,
    ...(delta.stat !== "" ? { stat: delta.stat } : {}),
    ...(delta.diffCommand !== undefined ? { diffCommand: delta.diffCommand } : {}),
  };
}

export class ChildReviews {
  private shadow: ShadowJudge | undefined;

  cancel(): void {
    this.shadow?.cancel();
    this.shadow = undefined;
  }

  evaluate(
    { base, signal }: { readonly base: string; readonly signal: AbortSignal },
    live: ActiveOverseer,
    launch: Launch,
    input: Omit<SkepticEvaluationInput, "runId" | "review" | "judgeSpec"> & {
      review: NonNullable<SkepticEvaluationInput["review"]>;
      judgeSpec: string;
    },
  ): Promise<LiveSkepticOutcome> {
    if (this.shadow || live.shadowJudge !== undefined) {
      this.shadow = ShadowJudge.select(this.shadow, live, launch.agentDir);
    }
    const shadow = this.shadow;
    if (!shadow) {
      return evaluateLiveSkeptic(base, launch, input);
    }
    const review = {
      ...input.review,
      history: [...input.review.history],
      priorFindings: input.review.priorFindings.map((finding) => ({ ...finding })),
    };
    return shadow.compare(
      review.final ? "child-final" : "child-mid",
      input.judgeSpec,
      (measurement) => evaluateLiveSkeptic(base, launch, { ...input, measurement }),
      (options) =>
        evaluateLiveSkeptic(
          base,
          launch,
          {
            ...input,
            ...options,
            signal: AbortSignal.any([signal, options.signal]),
            review,
          },
          shadow,
        ),
    );
  }
}
