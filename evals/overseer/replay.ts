import {
  evaluateLiveSkeptic,
  type SkepticModelRegistry,
} from "../../src/agent/overseer-skeptic.ts";
import { evaluateParentAction } from "../../src/agent/overseer-parent-skeptic.ts";
import { digest, type Frozen } from "./cases.ts";
import type { Prepared } from "./evidence.ts";
import { offline, record, reviewers, type Capture, type Tape } from "./recording.ts";
import type { Trial } from "./score.ts";
import { order, type Arm, type Custom } from "./strategies.ts";

interface Inputs {
  readonly item: Frozen;
  readonly prepared: Prepared;
  readonly base: string;
  readonly registry?: SkepticModelRegistry | undefined;
  readonly recordings: readonly Tape[];
  readonly custom?: Custom | undefined;
}

async function evaluate(inputs: Inputs, selected: Arm, modelRegistry: SkepticModelRegistry) {
  const { prepared, base } = inputs;
  const shared = {
    modelRegistry,
    judgeSpec: selected.judge,
    failed: new Set<string>(),
    signal: undefined,
  };
  if (prepared.role === "parent") {
    return evaluateParentAction({ ...shared, ...prepared });
  }
  const launch = {
    id: prepared.runId,
    overseer: { enabled: true as const, judge: selected.judge },
  };
  return evaluateLiveSkeptic(base, launch, {
    ...shared,
    ...prepared.input,
    supplementalContext:
      selected.strategy === "no-supplement" ? undefined : prepared.input.supplementalContext,
  });
}

function usage(calls: readonly Capture[]) {
  const stats = {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: 0,
    estimated: 0,
  };
  for (const { response } of calls) {
    if (!response) {
      continue;
    }
    const tokens = response.usage;
    stats.input += tokens.input;
    stats.output += tokens.output;
    stats.cacheRead += tokens.cacheRead;
    stats.cacheWrite += tokens.cacheWrite;
    stats.totalTokens += tokens.totalTokens;
    stats.cost += tokens.cost.total;
    stats.estimated += Number(tokens.cost.totalFromProvider !== true);
  }
  return stats;
}

function decision(
  item: Frozen,
  result: Awaited<ReturnType<typeof evaluate>>,
): Pick<Trial, "outcome" | "error" | "dropped" | "offCategory" | "blockingCount" | "noteCount"> {
  if (result.kind !== "verdict") {
    return {
      outcome: result.kind === "unavailable" || result.kind === "skipped" ? result.kind : "error",
      ...(result.kind === "unavailable" ? { error: result.error } : {}),
      dropped: 0,
      blockingCount: 0,
      noteCount: 0,
      offCategory: false,
    };
  }
  const { blocking, notes, droppedUngrounded } = result.verdict;
  // Notes interrupt the parent but not a mid-run child. A shell block only delivers blockers.
  const blockersOnly =
    item.kind === "child-mid" || (item.kind === "parent-shell" && blocking.length > 0);
  const findings = blockersOnly ? blocking : [...blocking, ...notes];
  const flagged = findings.length > 0;
  return {
    outcome: flagged ? "flag" : "allow",
    blockingCount: blocking.length,
    noteCount: notes.length,
    dropped: droppedUngrounded,
    offCategory:
      flagged &&
      item.expected !== undefined &&
      !findings.some((row) => row.kind === item.expected?.category),
  };
}

function recorded(inputs: Inputs, selected: Arm, repeat: number) {
  const matches = inputs.recordings.filter(
    (tape) =>
      tape.caseId === inputs.item.id &&
      tape.strategy === selected.name &&
      tape.repeat === repeat &&
      tape.judge === selected.judge,
  );
  const [tape] = matches;
  if (!tape || matches.length !== 1) {
    throw new Error("Expected one matching tape per case, strategy, judge and repeat");
  }
  return offline(tape.calls);
}

export async function replay(
  inputs: Inputs,
  selected: Arm,
  repeat: number,
): Promise<{ trial: Trial; tape: Tape & { calls: Capture[] } }> {
  const { item } = inputs;
  const source =
    inputs.registry === undefined
      ? recorded(inputs, selected, repeat)
      : { registry: inputs.registry, verify: undefined };
  const { registry, calls } = record(source.registry, item, selected, inputs.custom);
  const start = performance.now();
  const verdict = await evaluate(inputs, selected, registry);
  const latencyMs = performance.now() - start;
  source.verify?.();
  const trial = {
    caseKey: digest(item.id),
    splitGroup: digest(item.splitGroup ?? item.pairId ?? item.id),
    sensitivity: item.sensitivity === true,
    kind: item.kind,
    repeat,
    strategy: selected.name,
    judge: selected.judge,
    models: reviewers(calls),
    expected: item.label === "should_flag",
    ...decision(item, verdict),
    latencyMs,
    calls: calls.length,
    ...usage(calls),
  };
  return {
    trial,
    tape: { caseId: item.id, strategy: selected.name, judge: selected.judge, repeat, calls },
  };
}

export async function runCase(
  inputs: Inputs,
  arms: readonly Arm[],
  index: number,
  repeats: number,
): Promise<{
  trials: Trial[];
  tapes: Tape[];
}> {
  const trials: Trial[] = [];
  const tapes: Tape[] = [];
  for (let i = 0; i < repeats; i++) {
    for (const selected of order(arms, index, i)) {
      const { trial, tape } = await replay(inputs, selected, i + 1);
      trials.push(trial);
      tapes.push(tape);
    }
  }
  return { trials, tapes };
}
