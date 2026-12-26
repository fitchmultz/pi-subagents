import * as fs from "node:fs";
import { readOutputBytes } from "../shared/output-page.ts";

const CHILD_INLINE_MAX_BYTES = 96 * 1024;
const WAVE_BUDGET_MIN_BYTES = 32 * 1024;
const WAVE_BUDGET_MAX_BYTES = 192 * 1024;
const WAVE_BUDGET_UNKNOWN_BYTES = 128 * 1024;
const MIN_OMISSION_BYTES = 256;
const MAX_SYNTHETIC_FENCE_CHARS = 64;

interface Fence {
  readonly marker: "`" | "~";
  readonly length: number;
}

export function computeWaveBudget(
  usage: { tokens: number | null; contextWindow: number } | undefined,
  unconsumedBytes: number,
): number {
  let budget = WAVE_BUDGET_UNKNOWN_BYTES;
  if (usage !== undefined && usage.tokens !== null && usage.contextWindow > 0) {
    const reserve = Math.min(64_000, Math.max(16_384, Math.floor(usage.contextWindow * 0.14)));
    const remainingTokens = Math.max(0, usage.contextWindow - reserve - usage.tokens);
    const share = Math.floor(remainingTokens * 4 * 0.25);
    budget = Math.min(WAVE_BUDGET_MAX_BYTES, Math.max(WAVE_BUDGET_MIN_BYTES, share));
  }
  // Debit the whole dispatch once, after clamping. Neither the minimum nor
  // the maximum should replenish the wave on each scan of a busy parent.
  return Math.max(0, budget - unconsumedBytes);
}

export interface WaveBudget {
  readonly availableBytes: number;
  readonly unconsumedBytes: number;
}

/** Keep reports whole, deferring only a suffix. Unpaced hosts have no next-turn hook. */
export function allocateCompletionBudgets(sizes: readonly number[], budget?: WaveBudget): number[] {
  if (sizes.length === 0) {
    return [];
  }
  const allocations: number[] = [];
  let remaining = budget?.availableBytes ?? Infinity;
  for (const size of sizes) {
    const desired = Math.min(size, CHILD_INLINE_MAX_BYTES);
    if (desired > remaining) {
      if (allocations.length === 0 && budget?.unconsumedBytes === 0) {
        allocations.push(Math.min(desired, Math.max(remaining, WAVE_BUDGET_MIN_BYTES)));
      }
      break;
    }
    allocations.push(desired);
    remaining -= desired;
  }
  return allocations;
}

// CommonMark §4.5 forbids backticks in the info string of a backtick fence.
function validOpener(fence: string, info: string): boolean {
  return fence.startsWith("~") || !info.includes("`");
}

function advanceFenceState(text: string, initialOpen: Fence | undefined): Fence | undefined {
  let open = initialOpen;
  for (const [, fence = "", rest = ""] of text.matchAll(/^ {0,3}(`{3,}|~{3,})(.*)$/gmu)) {
    const marker = fence.startsWith("~") ? "~" : "`";
    if (open === undefined) {
      if (validOpener(fence, rest)) {
        open = { marker, length: fence.length };
      }
    } else if (marker === open.marker && fence.length >= open.length && /^[ \t]*$/u.test(rest)) {
      open = undefined;
    }
  }
  return open;
}

function syntheticFence(open: Fence | undefined): string | undefined {
  return open === undefined || open.length > MAX_SYNTHETIC_FENCE_CHARS
    ? undefined
    : open.marker.repeat(open.length);
}

function fenceAtTail(
  file: string,
  { start, end, midLine }: { start: number; end: number; midLine: boolean },
  headOpen: Fence | undefined,
): Fence | undefined {
  if (end - start > 4 * 1024 * 1024) {
    return;
  }
  const fd = fs.openSync(file, "r");
  try {
    const chunk = Buffer.alloc(64 * 1024);
    const decoder = new TextDecoder();
    let open = headOpen;
    let partial = "";
    let skipLine = midLine;
    let offset = start;
    while (offset < end) {
      const count = fs.readSync(fd, chunk, 0, Math.min(chunk.length, end - offset), offset);
      if (count === 0) {
        break;
      }
      offset += count;
      let text = decoder.decode(chunk.subarray(0, count), { stream: true });
      if (skipLine) {
        const newline = text.search(/[\r\n]/u);
        skipLine = newline < 0;
        text = skipLine ? "" : text.slice(newline + 1);
      }
      const cut = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
      if (cut === 0) {
        partial += text;
      } else {
        open = advanceFenceState(partial + text.slice(0, cut), open);
        partial = text.slice(cut);
      }
    }
    return advanceFenceState(partial + decoder.decode(), open);
  } finally {
    fs.closeSync(fd);
  }
}

function closeFence(text: string, open: Fence | undefined): string {
  const fence = syntheticFence(open);
  return fence === undefined ? text : `${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

function joinedExcerpts(
  file: string,
  head: string,
  tail: string,
  { headEnd, tailStart, gap }: { headEnd: number; tailStart: number; gap: string },
): string {
  const headOpen = advanceFenceState(head, undefined);
  const tailOpen = fenceAtTail(
    file,
    { start: headEnd, end: tailStart, midLine: headEnd > 0 && !head.endsWith("\n") },
    headOpen,
  );
  const reopenFence = syntheticFence(tailOpen);
  const reopen = reopenFence === undefined ? "" : `${reopenFence}\n`;
  const tailEnd = advanceFenceState(tail, reopenFence === undefined ? undefined : tailOpen);
  return closeFence(head, headOpen) + gap + reopen + closeFence(tail, tailEnd);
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
  if (omitted <= MIN_OMISSION_BYTES) {
    return wholeOutput(outputFile, size);
  }
  const gap = `\n\n[Omitted middle bytes ${headEnd}-${tailStart - 1} (${omitted} of ${size} bytes total). Full file: ${outputFile} | Unread middle: agent_runs inspect id=${runId} offset=${headEnd} endOffset=${tailStart}]\n\n`;
  const text = joinedExcerpts(outputFile, prefix.toString("utf8"), suffix.toString("utf8"), {
    headEnd,
    tailStart,
    gap,
  });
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
