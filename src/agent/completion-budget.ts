import * as fs from "node:fs";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  SettingsManager,
  shouldCompact,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { readOutputBytes } from "../shared/output-page.ts";
import { contextBudgetModel, projectedTokens, type SteeringBudget } from "./steering-budget.ts";

const CHILD_INLINE_MAX_BYTES = 96 * 1024;
const MIN_SINGLE_REPORT_BYTES = 32 * 1024;
const MIN_OMISSION_BYTES = 256;
// Estimate four bytes per token and leave half the room for the parent's reply and tools.
const WAVE_BYTES_PER_TOKEN = 2;

type CompactionBudgetSettings = Readonly<ReturnType<SettingsManager["getCompactionSettings"]>>;

export function createCompactionBudgetReader(
  pi: Pick<ExtensionAPI, "getSettings">,
): (model: ExtensionContext["model"]) => CompactionBudgetSettings {
  let defaults: SettingsManager | undefined;
  let cachedKey: string | undefined;
  let cachedManager: SettingsManager | undefined;
  return (model) => {
    const { compaction } = pi.getSettings();
    if (compaction === undefined) {
      defaults ??= SettingsManager.inMemory();
      return defaults.getCompactionSettings(model);
    }
    const key = JSON.stringify(compaction);
    if (cachedManager === undefined || cachedKey !== key) {
      cachedManager = SettingsManager.inMemory({ compaction });
      cachedKey = key;
    }
    return cachedManager.getCompactionSettings(model);
  };
}

export function computeWaveBudget(
  usage: { tokens: number | null; contextWindow: number } | undefined,
  unconsumedBytes: number,
  compaction: CompactionBudgetSettings,
): number {
  let budget = CHILD_INLINE_MAX_BYTES;
  if (usage !== undefined && usage.contextWindow > 0) {
    budget = Math.floor(remainingWaveTokens(usage, compaction) * WAVE_BYTES_PER_TOKEN);
  }
  return Math.max(0, budget - unconsumedBytes);
}

function remainingWaveTokens(
  usage: { tokens: number | null; contextWindow: number },
  compaction: CompactionBudgetSettings,
): number {
  const reserve = compaction.enabled ? compaction.reserveTokens : 0;
  const usableTokens = Math.max(0, usage.contextWindow - reserve);
  return Math.max(0, usableTokens - (usage.tokens ?? compaction.keepRecentTokens));
}

export function committedWaveTokens(
  context: ExtensionContext,
  pending: readonly AgentMessage[],
  settings: ReturnType<typeof createCompactionBudgetReader>,
): number | undefined {
  const usage = context.getContextUsage();
  if (usage === undefined || usage.contextWindow <= 0) {
    return;
  }
  const { messages } = context.sessionManager.buildSessionProjection();
  const model = contextBudgetModel(context);
  const tokens = projectedTokens([...messages, ...pending], model);
  return remainingWaveTokens({ tokens, contextWindow: usage.contextWindow }, settings(model));
}

export interface WaveBudget {
  readonly availableBytes: number | "defer";
  readonly hasReports: boolean;
}

function projectedUsage(
  boundary: Extract<SteeringBudget["current"], { kind: "live" | "ordinary" | "changed" }>,
  context: ExtensionContext,
) {
  const usage = context.getContextUsage();
  if (usage === undefined || boundary.kind === "live") {
    return usage;
  }
  if (boundary.kind === "changed") {
    return usage.tokens === null
      ? {
          ...usage,
          tokens: projectedTokens(
            context.sessionManager.buildSessionProjection().messages,
            contextBudgetModel(context),
          ),
        }
      : usage;
  }
  const { preview, pendingTokens } = boundary;
  if (preview?.kind === "replace") {
    return { ...usage, tokens: preview.tokens + pendingTokens };
  }
  if (usage.tokens === null) {
    return usage;
  }
  const delta = (preview?.delta ?? 0) + pendingTokens;
  return delta === 0 ? usage : { ...usage, tokens: Math.max(0, usage.tokens + delta) };
}

export function steeringBytes(
  boundary: SteeringBudget["current"],
  context: ExtensionContext,
  unconsumedBytes: number,
  settings: ReturnType<typeof createCompactionBudgetReader>,
): WaveBudget["availableBytes"] {
  switch (boundary.kind) {
    case "waiting":
    case "proposed":
      return "defer";
    case "draft":
    case "committed": {
      if (boundary.signal?.aborted === true) {
        return "defer";
      }
      if (boundary.remainingTokens === undefined) {
        const pendingTokens = boundary.kind === "draft" ? boundary.pendingTokens : 0;
        return Math.max(
          0,
          CHILD_INLINE_MAX_BYTES - unconsumedBytes - pendingTokens * WAVE_BYTES_PER_TOKEN,
        );
      }
      // A priced cut already counts eligible input. Charge only the rest of the debit.
      const spent = Math.max(0, unconsumedBytes - boundary.pendingBytes);
      return Math.max(0, boundary.remainingTokens * WAVE_BYTES_PER_TOKEN - spent);
    }
    case "live":
    case "changed":
    case "ordinary": {
      const usage = projectedUsage(boundary, context);
      const compaction = settings(contextBudgetModel(context));
      // Pi checks its own threshold after turn_end. Don't spend the progress
      // floor on the outgoing window while that check is still ahead of us.
      if (
        boundary.kind === "ordinary" &&
        (boundary.signal?.aborted === true ||
          (usage !== undefined &&
            usage.tokens !== null &&
            shouldCompact(usage.tokens, usage.contextWindow, compaction)))
      ) {
        return "defer";
      }
      const pendingTokens =
        boundary.kind === "ordinary" && (usage === undefined || usage.tokens === null)
          ? boundary.pendingTokens
          : 0;
      return computeWaveBudget(
        usage,
        unconsumedBytes + pendingTokens * WAVE_BYTES_PER_TOKEN,
        compaction,
      );
    }
  }
}

/** Keep reports whole, deferring only a suffix. Unpaced hosts have no next-turn hook. */
export function allocateCompletionBudgets(sizes: readonly number[], budget?: WaveBudget): number[] {
  if (sizes.length === 0) {
    return [];
  }
  const allocations: number[] = [];
  let remaining = budget?.availableBytes ?? Infinity;
  if (remaining === "defer") {
    return [];
  }
  for (const size of sizes) {
    const desired = Math.min(size, CHILD_INLINE_MAX_BYTES);
    if (desired > remaining) {
      if (allocations.length === 0 && budget?.hasReports === false) {
        allocations.push(Math.min(desired, Math.max(remaining, MIN_SINGLE_REPORT_BYTES)));
      }
      break;
    }
    allocations.push(desired);
    remaining -= desired;
  }
  return allocations;
}

interface CompletionOutput {
  readonly text: string;
  readonly page: {
    readonly offset: number;
    readonly nextOffset: number;
    readonly size: number;
    readonly truncated: boolean;
    readonly tailOffset?: number;
  };
  readonly inlineBytes: number;
}

function wholeOutput(outputFile: string, size: number): CompletionOutput {
  return {
    text: fs.readFileSync(outputFile, "utf8"),
    page: { offset: 0, nextOffset: size, size, truncated: false },
    inlineBytes: size,
  };
}

export function formatCompletionOutput(
  outputFile: string,
  runId: string,
  allocatedBytes: number,
  size = fs.statSync(outputFile).size,
): CompletionOutput {
  if (size <= allocatedBytes + MIN_OMISSION_BYTES) {
    return wholeOutput(outputFile, size);
  }
  const headTarget = Math.max(1, Math.floor(allocatedBytes * 0.65));
  const tailTarget = allocatedBytes - headTarget;
  const head = readOutputBytes(outputFile, { offset: 0, length: headTarget });
  const tail =
    tailTarget > 0 ? readOutputBytes(outputFile, { length: tailTarget }).bytes : Buffer.alloc(0);
  const last = head.bytes.lastIndexOf(0x0a);
  const first = tail.indexOf(0x0a);
  const prefix = last >= head.bytes.length / 2 ? head.bytes.subarray(0, last + 1) : head.bytes;
  const suffix = first >= 0 && first < tail.length / 2 ? tail.subarray(first + 1) : tail;
  const headEnd = head.offset + prefix.length;
  const tailStart = size - suffix.length;
  const omitted = tailStart - headEnd;
  const gap = `\n\n[Omitted middle bytes ${headEnd}-${tailStart - 1} (${omitted} of ${size} bytes total). Full file: ${outputFile} | Unread middle: agent_runs inspect id=${runId} offset=${headEnd} endOffset=${tailStart}]\n\n`;
  if (omitted <= Buffer.byteLength(gap, "utf8")) {
    return wholeOutput(outputFile, size);
  }
  const text = prefix.toString("utf8") + gap + suffix.toString("utf8");
  return {
    text,
    page: {
      offset: head.offset,
      nextOffset: headEnd,
      size,
      truncated: true,
      tailOffset: tailStart,
    },
    inlineBytes: Buffer.byteLength(text, "utf8"),
  };
}
