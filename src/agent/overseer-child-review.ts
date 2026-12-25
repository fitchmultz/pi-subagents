import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Launch } from "./contracts.ts";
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
