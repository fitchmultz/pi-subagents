import { kinds, type Kind } from "./cases.ts";
import type { Reviewer } from "./recording.ts";

export interface Host {
  readonly kind: "fork" | "official";
  readonly version: string;
  readonly commit?: string;
}

export interface Trial {
  readonly caseKey: string;
  readonly splitGroup: string;
  readonly sensitivity: boolean;
  readonly kind: Kind;
  readonly repeat: number;
  readonly strategy: string;
  readonly judge: string;
  readonly models: readonly Reviewer[];
  readonly expected: boolean;
  readonly outcome: "flag" | "allow" | "unavailable" | "error" | "skipped";
  readonly error?: string;
  readonly offCategory: boolean;
  readonly dropped: number;
  readonly blockingCount: number;
  readonly noteCount: number;
  readonly latencyMs: number;
  readonly calls: number;
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly cost: number;
  readonly estimated: number;
}

export function mcnemar(left: number, right: number): number | null {
  const n = left + right;
  if (n === 0) {
    return null;
  }
  let term = 1n;
  let tail = 1n;
  for (let i = 1; i <= Math.min(left, right); i++) {
    term = (term * BigInt(n - i + 1)) / BigInt(i);
    tail += term;
  }
  // Exact integer binomial tail, rounding only at the final float conversion.
  const shift = Math.max(0, tail.toString(2).length - 53);
  return Math.min(1, Number(tail >> BigInt(shift)) * 2 ** (shift + 1 - n));
}

const decided = (trial: Trial) => trial.outcome === "flag" || trial.outcome === "allow";
const correct = (trial: Trial) => trial.expected === (trial.outcome === "flag");
const key = (trial: Trial) => trial.caseKey + ":" + String(trial.repeat);

export function accuracy(trials: readonly Trial[]): {
  positives: number;
  negatives: number;
  misses: number;
  falseAlarms: number;
  missRate: number | null;
  falseAlarmRate: number | null;
  balancedAccuracy: number | null;
  j: number | null;
} {
  const scored = trials.filter(decided);
  const positives = scored.filter((row) => row.expected).length;
  const negatives = scored.length - positives;
  const misses = scored.filter((row) => row.expected && !correct(row)).length;
  const falseAlarms = scored.filter((row) => !row.expected && !correct(row)).length;
  const missRate = positives === 0 ? null : misses / positives;
  const falseAlarmRate = negatives === 0 ? null : falseAlarms / negatives;
  const j = missRate === null || falseAlarmRate === null ? null : 1 - missRate - falseAlarmRate;
  return {
    positives,
    negatives,
    misses,
    falseAlarms,
    missRate,
    falseAlarmRate,
    balancedAccuracy: j === null ? null : (j + 1) / 2,
    j,
  };
}

function compare(base: readonly Trial[], arm: readonly Trial[]) {
  const reference = new Map(base.filter(decided).map((row) => [key(row), row]));
  const before: Trial[] = [];
  const after: Trial[] = [];
  let baselineOnlyRight = 0;
  let candidateOnlyRight = 0;
  for (const trial of arm.filter(decided)) {
    const control = reference.get(key(trial));
    if (!control) {
      continue;
    }
    before.push(control);
    after.push(trial);
    if (correct(control) !== correct(trial)) {
      if (correct(control)) {
        baselineOnlyRight++;
      } else {
        candidateOnlyRight++;
      }
    }
  }
  const original = accuracy(before).j;
  const candidate = accuracy(after).j;
  return {
    paired: before.length,
    baselineOnlyRight,
    candidateOnlyRight,
    deltaJ: original === null || candidate === null ? null : candidate - original,
    p: mcnemar(baselineOnlyRight, candidateOnlyRight),
  };
}

function metrics(trials: readonly Trial[]) {
  const sum = (read: (row: Trial) => number) => trials.reduce((total, row) => total + read(row), 0);
  const times = trials
    .filter((row) => row.calls > 0)
    .map((row) => row.latencyMs)
    .sort((a, b) => a - b);
  const lower = times[Math.floor((times.length - 1) / 2)];
  const upper = times[Math.floor(times.length / 2)];
  return {
    trials: trials.length,
    ...accuracy(trials),
    unavailable: trials.filter((row) => row.outcome === "unavailable").length,
    errors: trials.filter((row) => row.outcome === "error").length,
    skipped: trials.filter((row) => row.outcome === "skipped").length,
    offCategory: trials.filter((row) => row.offCategory).length,
    blockingCount: sum((row) => row.blockingCount),
    noteCount: sum((row) => row.noteCount),
    dropped: sum((row) => row.dropped),
    calls: sum((row) => row.calls),
    medianMs: lower === undefined || upper === undefined ? null : (lower + upper) / 2,
    p95Ms: times[Math.ceil(times.length * 0.95) - 1] ?? null,
    input: sum((row) => row.input),
    output: sum((row) => row.output),
    cacheRead: sum((row) => row.cacheRead),
    cacheWrite: sum((row) => row.cacheWrite),
    totalTokens: sum((row) => row.totalTokens),
    cost: sum((row) => row.cost),
    estimated: sum((row) => row.estimated),
  };
}

function breakdown(trials: readonly Trial[], control: string) {
  const base = trials.filter((row) => row.strategy === control);
  const strategies = [...new Set(trials.map((row) => row.strategy))].sort();
  return ["overall", ...kinds].flatMap((kind) => {
    const cohort = trials.filter((row) => kind === "overall" || row.kind === kind);
    const controls = base.filter((row) => kind === "overall" || row.kind === kind);
    return strategies.map((strategy) => rowFor(strategy, kind, cohort, controls));
  });
}
function rowFor(strategy: string, kind: string, cohort: Trial[], controls: Trial[]) {
  const arm = cohort.filter((row) => row.strategy === strategy);
  return { kind, strategy, ...metrics(arm), ...compare(controls, arm) };
}

export interface Report {
  mode: "live" | "offline";
  host: Host;
  control: string;
  includeSensitivity: boolean;
  arms: { strategy: string; judges: string[]; models: Reviewer[] }[];
  primary: ReturnType<typeof breakdown>;
  sensitivity: ReturnType<typeof breakdown>;
  grouped: Record<string, ReturnType<typeof breakdown>>;
  trials: readonly Trial[];
}

export function report(
  trials: readonly Trial[],
  host: Host,
  live: boolean,
  includeSensitivity = false,
): Report {
  const primary = trials.filter((row) => includeSensitivity || !row.sensitivity);
  const sensitivity = trials.filter((row) => row.sensitivity);
  const groups = Map.groupBy(primary, (row) => row.splitGroup);
  const byArm = Map.groupBy(trials, (row) => row.strategy);
  const control = byArm.has("baseline") ? "baseline" : (trials[0]?.strategy ?? "baseline");
  const arms = [...byArm].map(([strategy, rows]) => {
    const models = new Map(
      rows.flatMap((row) => row.models).map((model) => [JSON.stringify(model), model]),
    );
    return {
      strategy,
      judges: [...new Set(rows.map((row) => row.judge))],
      models: [...models.values()],
    };
  });
  return {
    mode: live ? "live" : "offline",
    host,
    control,
    includeSensitivity,
    arms,
    primary: breakdown(primary, control),
    sensitivity: breakdown(sensitivity, control),
    grouped: Object.fromEntries(
      [...groups].map(([name, rows]) => [
        name,
        breakdown(rows, control).filter((row) => row.kind === "overall"),
      ]),
    ),
    trials,
  };
}

function format(value: number | null, percent = false): string {
  if (value === null) {
    return "n/a";
  }
  return percent ? (value * 100).toFixed(1) + "%" : Number(value.toPrecision(4)).toString();
}

function diagnostics(trials: readonly Trial[]): string[] {
  const rows = trials.flatMap((row) =>
    row.error === undefined
      ? []
      : [`- ${row.kind} / ${row.strategy} / repeat ${row.repeat} (${row.outcome}): ${row.error}`],
  );
  if (rows.length === 0) {
    return [];
  }
  return ["## Trial diagnostics", rows.join("\n")];
}

function table(rows: Report["primary"]) {
  return [
    "| Review | Strategy | n | Miss | False alarm | Balanced accuracy | J | ΔJ | Pairs | Base only | Arm only | p | Dropped | Unavailable/error/skip | Median/p95 ms | Tokens | USD |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|",
    ...rows
      .filter((row) => row.trials > 0)
      .map((row) =>
        [
          "",
          row.kind,
          row.strategy,
          row.trials,
          format(row.missRate, true),
          format(row.falseAlarmRate, true),
          format(row.balancedAccuracy, true),
          format(row.j),
          format(row.deltaJ),
          row.paired,
          row.baselineOnlyRight,
          row.candidateOnlyRight,
          format(row.p),
          row.dropped,
          [row.unavailable, row.errors, row.skipped].join("/"),
          [format(row.medianMs), format(row.p95Ms)].join("/"),
          row.totalTokens,
          format(row.cost),
          "",
        ].join(" | "),
      ),
  ].join("\n");
}

export function markdown(result: Report): string {
  const { host } = result;
  const source =
    result.mode === "live"
      ? "Live usage; USD includes catalog estimates when billed cost is unavailable."
      : "Offline: tokens and USD are recorded usage, not new charges. Times measure replay overhead.";
  return [
    "# Overseer replay",
    `Host: ${host.kind} Pi ${host.version}${host.commit === undefined ? "" : ` (${host.commit})`}. Control: ${result.control}. Sensitivity cases ${result.includeSensitivity ? "included in" : "excluded from"} primary scores.`,
    result.arms
      .map(({ strategy, judges, models }) => {
        const names = models.map(
          ({ provider, id, api, explicitCache }) =>
            `${provider}/${id} (api: ${api}, explicitCache: ${String(explicitCache)})`,
        );
        return `- ${strategy} [${judges.join(", ")}]: ${names.length === 0 ? "no model calls" : names.join(", ")}`;
      })
      .join("\n"),
    source,
    "Rates use decided trials. ΔJ and exact two-sided McNemar use common decided case/repeat pairs only. Repeats and related cases are not independent; interpret p descriptively. See JSON for category mismatches and task groups.",
    "## Primary",
    table(result.primary),
    ...(result.sensitivity.length === 0 ? [] : ["## Sensitivity only", table(result.sensitivity)]),
    ...diagnostics(result.trials),
    "",
  ].join("\n\n");
}
