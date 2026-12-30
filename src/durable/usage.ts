import type { Run, UsageTotals } from "./state.ts";
import { formatCompactTokens, formatCompactUsd } from "./usage-format.ts";
import type { DurableUsageState, SubagentsDurablePrimitives, Tx } from "./types.ts";

function summarizeUsageState(state: Readonly<DurableUsageState>): UsageTotals {
  let costUsd = 0;
  let totalTokens = 0;
  for (const bucket of [state.models, state.tools]) {
    for (const usage of Object.values(bucket)) {
      if (Number.isFinite(usage.cost.total) && usage.cost.total > 0) {
        costUsd += usage.cost.total;
      }
      const tokens = Number.isFinite(usage.totalTokens)
        ? usage.totalTokens
        : usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
      if (Number.isFinite(tokens) && tokens > 0) {
        totalTokens += tokens;
      }
    }
  }
  return { costUsd, totalTokens };
}

function subtractUsageTotals(
  end: UsageTotals | undefined,
  start: UsageTotals | undefined,
): UsageTotals | undefined {
  if (end === undefined || start === undefined) {
    return undefined;
  }
  return {
    costUsd: Math.max(0, end.costUsd - start.costUsd),
    totalTokens: Math.max(0, end.totalTokens - start.totalTokens),
  };
}

export function formatUsageSummary(usage: UsageTotals | undefined): string | undefined {
  if (usage === undefined || (usage.costUsd <= 0 && usage.totalTokens <= 0)) {
    return undefined;
  }
  const parts = [
    formatCompactUsd(usage.costUsd),
    formatCompactTokens(usage.totalTokens, "token"),
  ].filter((part) => part.length > 0);
  return parts.length > 0 ? parts.join(", ") : undefined;
}

export function formatUsageTag(summary: string | undefined): string {
  return summary === undefined ? "" : ` [${summary}]`;
}

export async function readRunUsage(
  p: Pick<SubagentsDurablePrimitives, "UsageDoc">,
  tx: Tx,
  conversationId: number,
): Promise<UsageTotals | undefined> {
  if (p.UsageDoc === undefined) {
    return undefined;
  }
  return summarizeUsageState(await tx.doc(p.UsageDoc, conversationId));
}

async function predecessorHasUnsettled(tx: Tx, predecessor: Run): Promise<boolean> {
  if (predecessor.submissionId !== undefined) {
    const record = await tx.submission(predecessor.submissionId);
    if (record !== undefined && (record.status === "queued" || record.status === "placed")) {
      return true;
    }
  }
  for (const entry of predecessor.secondary ?? []) {
    const record = await tx.submission(entry.submissionId);
    if (record?.status === "placed") {
      return true;
    }
  }
  return false;
}

export async function freezePredecessorUsage(
  p: Pick<SubagentsDurablePrimitives, "UsageDoc">,
  tx: Tx,
  predecessor: Run | undefined,
  options: { readonly usageNow?: UsageTotals | undefined; readonly markOverlapped?: boolean } = {},
): Promise<boolean> {
  if (predecessor === undefined) {
    return false;
  }
  if (predecessor.usageOverlapped === true) {
    return true;
  }
  if (await predecessorHasUnsettled(tx, predecessor)) {
    if (options.markOverlapped === true) {
      predecessor.usageOverlapped = true;
    }
    return true;
  }
  if (predecessor.usageEnd === undefined) {
    const end = options.usageNow ?? (await readRunUsage(p, tx, predecessor.conversationId));
    if (end !== undefined) {
      predecessor.usageEnd = end;
    }
  }
  return false;
}

export async function beginRunUsage(
  p: Pick<SubagentsDurablePrimitives, "UsageDoc">,
  tx: Tx,
  predecessor: Run | undefined,
  usageNow: UsageTotals | undefined,
): Promise<UsageTotals | undefined> {
  const overlapped = await freezePredecessorUsage(p, tx, predecessor, {
    usageNow,
    markOverlapped: true,
  });
  return overlapped ? undefined : usageNow;
}

export async function settledRunUsage(
  p: Pick<SubagentsDurablePrimitives, "UsageDoc">,
  tx: Tx,
  run: Run,
  usageStart: UsageTotals | undefined,
): Promise<UsageTotals | undefined> {
  if (run.usageOverlapped === true) {
    return undefined;
  }
  const usageEnd = run.usageEnd ?? (await readRunUsage(p, tx, run.conversationId));
  if (usageEnd !== undefined && run.usageEnd === undefined) {
    run.usageEnd = usageEnd;
  }
  return subtractUsageTotals(usageEnd, usageStart);
}
