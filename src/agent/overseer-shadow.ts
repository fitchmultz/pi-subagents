// Compare two grounded verdicts without giving the shadow any session mutation capabilities.
import { randomUUID } from "node:crypto";
import { addAbortListener } from "node:events";
import { constants, promises as fs } from "node:fs";
import { dirname, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { AssistantMessage, ThinkingLevel } from "@earendil-works/pi-ai";
import type { OverseerLaunch } from "./contracts.ts";

export interface GroundedVerdict {
  readonly blocking: readonly unknown[];
  readonly notes: readonly unknown[];
  readonly droppedUngrounded: number;
}

export type ReviewOutcome =
  | { readonly kind: "verdict"; readonly verdict: GroundedVerdict }
  | { readonly kind: "skipped" | "disabled" | "aborted" | "unavailable" };

export const validSpec = (s: string): boolean => {
  const i = s.indexOf("/");
  return i > 0 && i < s.length - 1 && !/[\s,]/u.test(s);
};

export function validReviewerList(spec: string): boolean {
  return spec === "off" || spec.split(",").every((token) => token === "auto" || validSpec(token));
}

export type ShadowSettings = Pick<OverseerLaunch, "shadowJudge" | "shadowReceiptPath">;

export function shadowSettings(
  source?: ShadowSettings | Readonly<Record<string, unknown>>,
): ShadowSettings {
  const shadowJudge = typeof source?.shadowJudge === "string" ? source.shadowJudge.trim() : "off";
  if (shadowJudge !== "auto" && !validSpec(shadowJudge)) {
    return {};
  }
  const shadowReceiptPath =
    typeof source?.shadowReceiptPath === "string" ? source.shadowReceiptPath.trim() : "";
  return shadowReceiptPath === "" ? { shadowJudge } : { shadowJudge, shadowReceiptPath };
}

type Kind = "parent-shell" | "parent-coordination" | "child-mid" | "child-final";
type ResolvedThinking = ThinkingLevel | "off";

interface Verdict {
  judgeSpec: string;
  model: string | null;
  thinking: ResolvedThinking | null;
  outcome: string;
  groundedCount: number;
  blockingCount: number;
  noteCount: number;
  droppedCount: number;
  attempts: number;
  durationMs: number;
  inputTokens: number | null;
  outputTokens: number | null;
  costUsd: number | null;
  errorCategory: string | null;
}

export class ReviewMeasurement {
  readonly shadow: boolean;
  private readonly start = performance.now();
  private model: string | null = null;
  private thinking: ResolvedThinking | null = null;
  private attempts = 0;
  private inputTokens: number | null = null;
  private outputTokens: number | null = null;
  private costUsd: number | null = null;

  constructor(shadow: boolean) {
    this.shadow = shadow;
  }

  attempt(model: string, thinking: ResolvedThinking): void {
    this.model = model;
    this.thinking = thinking;
    this.attempts++;
  }

  record({ usage }: AssistantMessage): void {
    this.inputTokens = (this.inputTokens ?? 0) + usage.input;
    this.outputTokens = (this.outputTokens ?? 0) + usage.output;
    this.costUsd = (this.costUsd ?? 0) + usage.cost.total;
  }

  result(judgeSpec: string, result: ReviewOutcome): Verdict {
    const verdict =
      result.kind === "verdict"
        ? result.verdict
        : { blocking: [], notes: [], droppedUngrounded: 0 };
    const blockingCount = verdict.blocking.length;
    const noteCount = verdict.notes.length;
    let outcome: string = result.kind;
    if (result.kind === "verdict") {
      outcome = blockingCount > 0 ? "flagged" : "ok";
    }
    if (outcome === "ok" && noteCount > 0) {
      outcome = "notes";
    }
    return {
      judgeSpec,
      model: this.model,
      thinking: this.thinking,
      outcome,
      groundedCount: blockingCount + noteCount,
      blockingCount,
      noteCount,
      droppedCount: verdict.droppedUngrounded,
      attempts: this.attempts,
      durationMs: Math.round(performance.now() - this.start),
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      costUsd: this.costUsd,
      errorCategory: result.kind === "verdict" ? null : result.kind,
    };
  }
}

function comparison(production: Verdict, shadow: Verdict) {
  if (production.errorCategory !== null || shadow.errorCategory !== null) {
    return "incomplete";
  }
  const prodFlag = production.groundedCount > 0;
  const shadowFlag = shadow.groundedCount > 0;
  if (prodFlag === shadowFlag) {
    return prodFlag ? "agree-flag" : "agree-ok";
  }
  return prodFlag ? "prod-only-flag" : "shadow-only-flag";
}

interface ShadowInput {
  readonly judgeSpec: string;
  readonly signal: AbortSignal;
  readonly failed: Set<string>;
  readonly measurement: ReviewMeasurement;
  readonly recordUsage: undefined;
}

export class ShadowJudge {
  private readonly controller = new AbortController();
  private readonly failed = new Set<string>();
  private readonly file: string;
  private readonly spec: string;
  private readonly agentDir: string;
  private readonly receiptPath: string | undefined;

  private constructor(spec: string, agentDir: string, receiptPath?: string) {
    this.spec = spec;
    this.agentDir = agentDir;
    this.receiptPath = receiptPath;
    this.file = resolve(agentDir, receiptPath ?? "overseer-shadow/comparisons.jsonl");
  }

  matches(settings: ShadowSettings, agentDir = this.agentDir): boolean {
    return (
      agentDir === this.agentDir &&
      !this.controller.signal.aborted &&
      this.spec === settings.shadowJudge &&
      this.receiptPath === settings.shadowReceiptPath
    );
  }

  static select(
    current: ShadowJudge | undefined,
    settings: ShadowSettings,
    agentDir: string,
  ): ShadowJudge | undefined {
    const { shadowJudge, shadowReceiptPath } = settings;
    if (current?.matches(settings, agentDir) === true) {
      return current;
    }
    current?.cancel();
    return shadowJudge !== undefined && shadowJudge !== "off"
      ? new ShadowJudge(shadowJudge, agentDir, shadowReceiptPath)
      : undefined;
  }

  cancel(): void {
    this.controller.abort();
  }

  compare<T extends ReviewOutcome>(
    kind: Kind,
    judgeSpec: string,
    productionSignal: AbortSignal | undefined,
    production: (measurement: ReviewMeasurement) => Promise<T>,
    shadow: (input: ShadowInput) => Promise<ReviewOutcome>,
  ): Promise<T> {
    const metrics = new ReviewMeasurement(false);
    const result = production(metrics);
    const measured = result.then(
      (outcome) => metrics.result(judgeSpec, outcome),
      () => metrics.result(judgeSpec, { kind: "unavailable" }),
    );
    this.record(kind, measured, shadow, productionSignal).catch(() => {
      // A failed experiment or unavailable receipt destination must not affect the session.
    });
    return result;
  }

  private async record(
    kind: Kind,
    measured: Promise<Verdict>,
    evaluate: (input: ShadowInput) => Promise<ReviewOutcome>,
    productionSignal: AbortSignal | undefined,
  ) {
    const timestamp = Date.now();
    await setImmediate();
    const metrics = new ReviewMeasurement(true);
    const signal =
      productionSignal === undefined
        ? this.controller.signal
        : AbortSignal.any([productionSignal, this.controller.signal]);
    const cancelled = Promise.withResolvers<ReviewOutcome>();
    using _abort = addAbortListener(signal, () => cancelled.resolve({ kind: "aborted" }));
    let outcome: ReviewOutcome;
    try {
      outcome = signal.aborted
        ? { kind: "aborted" }
        : await Promise.race([
            evaluate({
              judgeSpec: this.spec,
              failed: this.failed,
              signal,
              measurement: metrics,
              recordUsage: undefined,
            }),
            cancelled.promise,
          ]);
    } catch {
      outcome = { kind: "unavailable" };
    }
    const shadow = metrics.result(this.spec, outcome);
    const production = await measured;
    const receipt = {
      pairId: randomUUID(),
      timestamp,
      kind,
      production,
      shadow,
      comparison: comparison(production, shadow),
    };
    const line = `${JSON.stringify(receipt)}\n`;
    await fs.mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    if (process.platform === "win32") {
      await fs.appendFile(this.file, line, { mode: 0o600 });
      return;
    }
    // Creation mode doesn't protect an existing destination. Check the same descriptor we append to.
    const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW, O_NONBLOCK } = constants;
    await using handle = await fs.open(
      this.file,
      O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW | O_NONBLOCK,
      0o600,
    );
    const stat = await handle.stat();
    if (stat.isFile() && (stat.mode & 0o077) === 0) {
      await handle.appendFile(line);
    }
  }
}
