import {
  fitPriorityExcerpts,
  MIN_RECENT_UPDATE_BUDGET_CHARS,
} from "./overseer-parent-prompt-budget.ts";

export const ROLLOVER = "\n\n--- [Context rolled over] ---";
export const OWNER_OMISSION =
  "[Earlier pre-rollover owner turns omitted to stay within reviewer budget.]\n\n";

export interface OwnerTurn {
  readonly text: string;
  readonly assistant: string | undefined;
  readonly earlierAssistant?: string | undefined;
  readonly quote: string | undefined;
  readonly ownerTexts: readonly string[];
  rolledOver: boolean;
}

const ASSISTANT_LABEL = "[Assistant before owner reply]\n";
const SUPPORT_OVERHEAD = ASSISTANT_LABEL.length + 2;
const RECENT_SUPPORT_RESERVE_CHARS = 3_000;

export function turnChars(turn: OwnerTurn): number {
  return turn.text.length + 2 + (turn.rolledOver ? ROLLOVER.length : 0);
}

function turnSupportChars(turn: OwnerTurn, overhead: number): number {
  const prompt = turn.assistant === undefined ? 0 : overhead + turn.assistant.length;
  const quote = turn.quote?.length ?? 0;
  return prompt + quote;
}

function fitSupportingContext(turns: readonly OwnerTurn[], available: number, startIndex = 0) {
  const prompts: { readonly index: number; readonly text: string }[] = [];
  const quotes = new Map<number, string>();
  let spare = available;
  let newerPrompts = 0;
  // A quoted reply gets its own source before older assistant chatter, but
  // never at the expense of a newer question or any owner answer.
  for (let index = turns.length - 1; index >= startIndex; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined) {
      prompts.push({ index, text: turn.assistant });
      newerPrompts += SUPPORT_OVERHEAD + turn.assistant.length;
    } else if (turn?.quote !== undefined && turn.quote.length <= spare - newerPrompts) {
      quotes.set(index, turn.quote);
      spare -= turn.quote.length;
    }
  }
  const lastRollover = lastRolloverIndex(turns, startIndex);
  const postPrompts = prompts.filter(({ index }) => index > lastRollover);
  const prePrompts = prompts.filter(({ index }) => index <= lastRollover);
  const fittedPost = fitPriorityExcerpts(
    postPrompts,
    spare - SUPPORT_OVERHEAD,
    SUPPORT_OVERHEAD,
    MIN_RECENT_UPDATE_BUDGET_CHARS,
  );
  spare -= fittedPost.reduce((sum, prompt) => sum + SUPPORT_OVERHEAD + prompt.text.length, 0);
  const fittedPre = fitPriorityExcerpts(
    prePrompts,
    spare - SUPPORT_OVERHEAD,
    SUPPORT_OVERHEAD,
    MIN_RECENT_UPDATE_BUDGET_CHARS,
  );
  return { prompts: [...fittedPost, ...fittedPre], quotes };
}

function retainedSupportVector(
  turns: readonly OwnerTurn[],
  sliceStart: number,
  available: number,
  targetStart: number,
): readonly number[] {
  const minIndex = Math.max(sliceStart, targetStart);
  const lengths = new Map<number, number>();
  if (available > 0) {
    const { prompts, quotes } = fitSupportingContext(turns, available, sliceStart);
    for (const prompt of prompts) {
      if (prompt.index >= minIndex) {
        lengths.set(prompt.index, SUPPORT_OVERHEAD + prompt.text.length);
      }
    }
    for (const [index, quote] of quotes) {
      if (index >= minIndex) {
        lengths.set(index, quote.length);
      }
    }
  }
  const vector: number[] = [];
  for (let index = turns.length - 1; index >= minIndex; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined || turn?.quote !== undefined) {
      vector.push(lengths.get(index) ?? 0);
    }
  }
  return vector;
}

function isBetterSupport(nextLens: readonly number[], bestLens: readonly number[]): boolean {
  const size = Math.max(nextLens.length, bestLens.length);
  for (let k = 0; k < size; k += 1) {
    const a = nextLens[k] ?? 0;
    const b = bestLens[k] ?? 0;
    if (a > b) {
      return true;
    }
    if (a < b || a === 0) {
      return false;
    }
  }
  return false;
}

function attachEarlierPrompts(
  turns: readonly OwnerTurn[],
  lines: string[],
  prompts: readonly { readonly index: number; readonly text: string }[],
  initialSpare: number,
): void {
  const promptTextByIndex = new Map(prompts.map((prompt) => [prompt.index, prompt.text]));
  let spare = initialSpare;
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    const earlier = turn?.earlierAssistant;
    if (turn === undefined || earlier === undefined) {
      continue;
    }
    const baseTurn = turn.text + (turn.rolledOver ? ROLLOVER : "");
    if (turn.assistant === undefined) {
      const needed = SUPPORT_OVERHEAD + earlier.length;
      if (needed <= spare) {
        spare -= needed;
        lines[index] = `${ASSISTANT_LABEL}${earlier}\n\n${baseTurn}`;
      }
      continue;
    }
    const fitted = promptTextByIndex.get(index);
    if (fitted === turn.assistant && earlier.length + 2 <= spare) {
      spare -= earlier.length + 2;
      lines[index] = `${ASSISTANT_LABEL}${earlier}\n\n${fitted}\n\n${baseTurn}`;
    }
  }
}

function formatOwnerTurns(turns: readonly OwnerTurn[], omission: string, available: number) {
  const lines = turns.map((turn) => turn.text + (turn.rolledOver ? ROLLOVER : ""));
  const { prompts, quotes } = fitSupportingContext(turns, available);
  let spare = available;
  for (const { index, text } of prompts) {
    spare -= SUPPORT_OVERHEAD + text.length;
    lines[index] = `${ASSISTANT_LABEL}${text}\n\n${lines[index] ?? ""}`;
  }
  for (const quote of quotes.values()) {
    spare -= quote.length;
  }
  // Attach preserved unanswered prompts only when surplus budget remains so they
  // never crowd out owner turns, quotes, or the newest assistant message.
  attachEarlierPrompts(turns, lines, prompts, spare);
  const plain = omission + lines.join("\n\n");
  if (quotes.size === 0) {
    return { ownerConversation: plain };
  }
  for (const [index, quote] of quotes) {
    lines[index] = quote + (lines[index] ?? "");
  }
  return { ownerConversation: omission + lines.join("\n\n"), withoutQuotes: plain };
}

function lastRolloverIndex(turns: readonly OwnerTurn[], fromIndex = 0): number {
  for (let index = turns.length - 1; index >= fromIndex; index -= 1) {
    if (turns[index]?.rolledOver === true) {
      return index;
    }
  }
  return -1;
}

function sumLengths(lens: readonly number[], count = lens.length): number {
  let total = 0;
  const limit = Math.min(count, lens.length);
  for (let index = 0; index < limit; index += 1) {
    total += lens[index] ?? 0;
  }
  return total;
}

function newestSupportIndex(turns: readonly OwnerTurn[], fromIndex = 0): number {
  for (let index = turns.length - 1; index >= fromIndex; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined || turn?.quote !== undefined) {
      return index;
    }
  }
  return -1;
}

function priorSupportWindow(
  turns: readonly OwnerTurn[],
): { readonly targetStart: number; readonly maxTrimIndex: number } | undefined {
  const newestSupport = newestSupportIndex(turns, 0);
  const priorRollover = turns.findLastIndex(
    (turn, index) => index < newestSupport && turn.rolledOver,
  );
  if (priorRollover < 0) {
    return undefined;
  }
  return { targetStart: priorRollover + 1, maxTrimIndex: priorRollover };
}

function postRolloverSupportChars(turns: readonly OwnerTurn[]): number {
  const lastRollover = lastRolloverIndex(turns);
  if (lastRollover < 0) {
    return 0;
  }
  let total = 0;
  for (let index = lastRollover + 1; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn !== undefined) {
      total += turnSupportChars(turn, SUPPORT_OVERHEAD);
    }
  }
  return total;
}

interface SupportSuffix {
  readonly suffixUsed: Int32Array;
  readonly suffixSupport: Int32Array;
  readonly suffixQuotes: Int32Array;
  readonly suffixSupportCount: Int32Array;
  readonly nextQuoteIndex: Int32Array;
  readonly postRolloverSupport: number;
}

function buildSupportSuffix(turns: readonly OwnerTurn[], lastRollover: number): SupportSuffix {
  const count = turns.length;
  const suffixUsed = new Int32Array(count + 1);
  const suffixSupport = new Int32Array(count + 1);
  const suffixQuotes = new Int32Array(count + 1);
  const suffixSupportCount = new Int32Array(count + 1);
  const nextQuoteIndex = new Int32Array(count + 1);
  let used = 0;
  let support = 0;
  let quotes = 0;
  let supportCount = 0;
  let nextQuote = count;
  nextQuoteIndex[count] = count;
  for (let index = count - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn !== undefined) {
      used += turnChars(turn);
      support += turnSupportChars(turn, SUPPORT_OVERHEAD);
      quotes += turn.quote?.length ?? 0;
      if (turn.assistant !== undefined || turn.quote !== undefined) {
        supportCount += 1;
      }
      if (turn.quote !== undefined) {
        nextQuote = index;
      }
    }
    suffixUsed[index] = used;
    suffixSupport[index] = support;
    suffixQuotes[index] = quotes;
    suffixSupportCount[index] = supportCount;
    nextQuoteIndex[index] = nextQuote;
  }
  return {
    suffixUsed,
    suffixSupport,
    suffixQuotes,
    suffixSupportCount,
    nextQuoteIndex,
    postRolloverSupport: lastRollover < 0 ? 0 : (suffixSupport[lastRollover + 1] ?? 0),
  };
}

function findFirstIndex(low: number, high: number, predicate: (index: number) => boolean): number {
  let lowIndex = low;
  let highIndex = high;
  while (lowIndex < highIndex) {
    const mid = Math.floor((lowIndex + highIndex) / 2);
    if (predicate(mid)) {
      highIndex = mid;
    } else {
      lowIndex = mid + 1;
    }
  }
  return lowIndex;
}

interface SupportProbe {
  readonly availAt: (start: number) => number;
  readonly vecAt: (start: number) => readonly number[];
  readonly satisfied: (start: number) => boolean;
}

function collectSupportThresholds(
  turns: readonly OwnerTurn[],
  targetStart: number,
  limit: number,
  quoteBudget: number,
): readonly number[] {
  const thresholds: number[] = [];
  const prompts: { readonly text: string }[] = [];
  for (let index = turns.length - 1; index >= targetStart; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined) {
      prompts.push({ text: turn.assistant });
    }
  }
  const first = prompts[0];
  if (first !== undefined) {
    const firstCost = SUPPORT_OVERHEAD + first.text.length;
    const candidates = prompts
      .slice(1)
      .filter(
        ({ text }) =>
          quoteBudget +
            firstCost +
            SUPPORT_OVERHEAD +
            Math.min(text.length, MIN_RECENT_UPDATE_BUDGET_CHARS) <=
          limit,
      )
      .sort((a, b) => a.text.length - b.text.length);
    let cumulative = quoteBudget + firstCost;
    for (const candidate of candidates) {
      cumulative +=
        SUPPORT_OVERHEAD + Math.min(candidate.text.length, MIN_RECENT_UPDATE_BUDGET_CHARS);
      if (cumulative > limit) {
        break;
      }
      thresholds.push(cumulative);
    }
  }
  return thresholds;
}

function hasTruncatedPrompt(
  turns: readonly OwnerTurn[],
  targetStart: number,
  candidate: number,
  candidateVec: readonly number[],
): boolean {
  let position = 0;
  for (let index = turns.length - 1; index >= Math.max(candidate, targetStart); index -= 1) {
    const turn = turns[index];
    if (turn?.assistant === undefined && turn?.quote === undefined) {
      continue;
    }
    const len = candidateVec[position] ?? 0;
    if (turn.assistant !== undefined && len > 0 && len < SUPPORT_OVERHEAD + turn.assistant.length) {
      return true;
    }
    position += 1;
  }
  return false;
}

function earliestMatchingStart(
  turns: readonly OwnerTurn[],
  targetStart: number,
  candidate: number,
  candidateVec: readonly number[],
  probe: SupportProbe,
): number {
  if (candidate <= 1 || hasTruncatedPrompt(turns, targetStart, candidate, candidateVec)) {
    return candidate;
  }
  const needed = sumLengths(candidateVec);
  return findFirstIndex(
    1,
    candidate,
    (start) => probe.availAt(start) >= needed && !isBetterSupport(candidateVec, probe.vecAt(start)),
  );
}

function bestCaseAStart(
  turns: readonly OwnerTurn[],
  targetStart: number,
  probe: SupportProbe,
  stopStart: number,
  upper: number,
): number {
  let bestStart = 0;
  let bestVec = probe.vecAt(0);
  for (let start = stopStart; start <= upper; start += 1) {
    if (probe.availAt(start) >= 0) {
      const vec = probe.vecAt(start);
      if (isBetterSupport(vec, bestVec)) {
        bestStart = start;
        bestVec = vec;
      }
      if (probe.satisfied(start)) {
        break;
      }
    }
  }
  return bestStart > 0
    ? earliestMatchingStart(turns, targetStart, bestStart, bestVec, probe)
    : bestStart;
}

function bestCaseBStart(
  turns: readonly OwnerTurn[],
  targetStart: number,
  candidate: number,
  probe: SupportProbe,
): number {
  const baselineVec = probe.vecAt(0);
  const candidateVec = probe.vecAt(candidate);
  if (
    candidateVec.length > 0 &&
    candidateVec[0] === 0 &&
    !isBetterSupport(candidateVec, baselineVec)
  ) {
    return 0;
  }
  if (!hasTruncatedPrompt(turns, targetStart, candidate, candidateVec)) {
    if (!isBetterSupport(candidateVec, baselineVec)) {
      return 0;
    }
    return earliestMatchingStart(turns, targetStart, candidate, candidateVec, probe);
  }
  const avail0 = probe.availAt(0);
  const candidateAvail = probe.availAt(candidate);
  let quoteBudget = 0;
  for (const quote of fitSupportingContext(turns, candidateAvail, candidate).quotes.values()) {
    quoteBudget += quote.length;
  }
  const starts = new Set<number>([candidate]);
  for (const threshold of collectSupportThresholds(
    turns,
    targetStart,
    candidateAvail,
    quoteBudget,
  )) {
    if (threshold <= avail0 || threshold > candidateAvail) {
      continue;
    }
    const index = findFirstIndex(1, candidate, (start) => probe.availAt(start) >= threshold);
    if (index > 1) {
      starts.add(index - 1);
    }
  }
  let bestStart = 0;
  let bestVec = baselineVec;
  for (const start of [...starts].sort((a, b) => a - b)) {
    if (start === 0) {
      continue;
    }
    const vec = probe.vecAt(start);
    if (isBetterSupport(vec, bestVec)) {
      bestStart = start;
      bestVec = vec;
    }
  }
  return bestStart;
}

function trimSupportWindow(
  turns: readonly OwnerTurn[],
  budget: number,
  targetStart: number,
  maxTrimIndex: number,
  hasOmission: boolean,
): { readonly start: number; readonly used: number; readonly trimmed: boolean } {
  const suffix = buildSupportSuffix(turns, lastRolloverIndex(turns));
  const lastTurn = turns.at(-1);
  const maxBudgetCap =
    lastTurn === undefined
      ? 0
      : Math.max(0, budget - OWNER_OMISSION.length - (turnChars(lastTurn) - 2));
  const usedAt = (start: number) => (suffix.suffixUsed[start] ?? 0) - 2;
  const availAt = (start: number) =>
    budget - usedAt(start) - (start === 0 && !hasOmission ? 0 : OWNER_OMISSION.length);
  const reserveStartAt = (start: number) =>
    hasOmission ? Math.max(start + 1, targetStart) : targetStart;
  const reserveAt = (fromIndex: number) => {
    const quoteIndex = suffix.nextQuoteIndex[fromIndex] ?? turns.length;
    const quoteSpan = quoteIndex >= turns.length ? 0 : (suffix.suffixSupport[quoteIndex] ?? 0);
    const cap = Math.min(
      Math.max(
        (suffix.suffixQuotes[fromIndex] ?? 0) + RECENT_SUPPORT_RESERVE_CHARS,
        suffix.postRolloverSupport,
        quoteSpan,
      ),
      maxBudgetCap,
    );
    return Math.min(suffix.suffixSupport[fromIndex] ?? 0, cap);
  };
  const vecCache = new Map<number, readonly number[]>();
  const vecAt = (start: number) => {
    const cached = vecCache.get(start);
    if (cached !== undefined) {
      return cached;
    }
    const vector = retainedSupportVector(turns, start, availAt(start), targetStart);
    vecCache.set(start, vector);
    return vector;
  };
  const satisfied = (start: number) => {
    const reserveStart = reserveStartAt(start);
    const req = reserveAt(reserveStart);
    if (req === 0) {
      return true;
    }
    const avail = availAt(start);
    if (avail < 0) {
      return false;
    }
    return sumLengths(vecAt(start), suffix.suffixSupportCount[reserveStart] ?? 0) >= req;
  };
  if (satisfied(0)) {
    return { start: 0, used: usedAt(0), trimmed: false };
  }
  const upper = maxTrimIndex + 1;
  const stopStart = findFirstIndex(
    1,
    upper,
    (start) => availAt(start) >= reserveAt(reserveStartAt(start)),
  );
  const probe: SupportProbe = { availAt, vecAt, satisfied };
  if (stopStart <= maxTrimIndex && availAt(stopStart) >= 0) {
    const bestStart = bestCaseAStart(turns, targetStart, probe, stopStart, upper);
    return { start: bestStart, used: usedAt(bestStart), trimmed: bestStart > 0 };
  }
  let candidate = upper;
  while (candidate > 0 && availAt(candidate) < 0) {
    candidate -= 1;
  }
  if (candidate === 0) {
    return { start: 0, used: usedAt(0), trimmed: false };
  }
  const bestStart = bestCaseBStart(turns, targetStart, candidate, probe);
  return { start: bestStart, used: usedAt(bestStart), trimmed: bestStart > 0 };
}

function trimForRecentSupport(
  turns: readonly OwnerTurn[],
  used: number,
  budget: number,
): { readonly start: number; readonly used: number } {
  if (turns.length <= 1) {
    return { start: 0, used };
  }
  const lastRollover = lastRolloverIndex(turns);
  if (lastRollover === turns.length - 1) {
    return { start: 0, used };
  }
  let targetStart: number;
  let maxTrimIndex: number;
  if (lastRollover < 0) {
    targetStart = 0;
    maxTrimIndex = turns.length - 2;
  } else if (postRolloverSupportChars(turns) > 0) {
    targetStart = lastRollover + 1;
    maxTrimIndex = turns.length - 2;
  } else {
    const priorWindow = priorSupportWindow(turns);
    if (priorWindow === undefined) {
      return { start: 0, used };
    }
    targetStart = priorWindow.targetStart;
    maxTrimIndex = priorWindow.maxTrimIndex;
  }
  const result = trimSupportWindow(turns, budget, targetStart, maxTrimIndex, true);
  return { start: result.start, used: result.used };
}

function trimForUnrolledQuote(
  turns: readonly OwnerTurn[],
  used: number,
  budget: number,
): { readonly start: number; readonly used: number; readonly trimmed: boolean } {
  const quoteIndex = turns.findLastIndex((turn) => turn.quote !== undefined);
  if (quoteIndex < 1) {
    return { start: 0, used, trimmed: false };
  }
  if (fitSupportingContext(turns, budget - used).quotes.has(quoteIndex)) {
    return { start: 0, used, trimmed: false };
  }
  const result = trimSupportWindow(turns, budget, quoteIndex, quoteIndex - 1, false);
  if (!result.trimmed) {
    return { start: 0, used, trimmed: false };
  }
  const available = budget - result.used - OWNER_OMISSION.length;
  if (!fitSupportingContext(turns, available, result.start).quotes.has(quoteIndex)) {
    return { start: 0, used, trimmed: false };
  }
  return { start: result.start, used: result.used, trimmed: true };
}

function trimPreRolloverSupport(
  turns: readonly OwnerTurn[],
  used: number,
  budget: number,
): { readonly start: number; readonly used: number; readonly trimmed: boolean } {
  const lastRollover = lastRolloverIndex(turns);
  if (lastRollover < 0) {
    return trimForUnrolledQuote(turns, used, budget);
  }
  if (lastRollover === turns.length - 1) {
    return { start: 0, used, trimmed: false };
  }
  let targetStart: number;
  let maxTrimIndex: number;
  if (postRolloverSupportChars(turns) > 0) {
    targetStart = lastRollover + 1;
    maxTrimIndex = lastRollover;
  } else {
    const priorWindow = priorSupportWindow(turns);
    if (priorWindow === undefined) {
      return { start: 0, used, trimmed: false };
    }
    targetStart = priorWindow.targetStart;
    maxTrimIndex = priorWindow.maxTrimIndex;
  }
  const result = trimSupportWindow(turns, budget, targetStart, maxTrimIndex, false);
  return { start: result.start, used: result.used, trimmed: result.trimmed };
}

export function fitOwnerTurns(
  turns: readonly OwnerTurn[],
  length: number,
  omitted: boolean,
  budget: number,
): { readonly ownerConversation: string; readonly withoutQuotes?: string } {
  let omission = omitted ? OWNER_OMISSION : "";
  let used = length - 2;
  let start = 0;
  // On a smaller reviewer, recover space from omitted decisions before
  // selecting prompts, so a retained "yes" can still carry its question.
  for (const turn of turns) {
    if (used + omission.length <= budget || start === turns.length - 1) {
      break;
    }
    used -= turnChars(turn);
    omission = OWNER_OMISSION;
    start += 1;
  }
  const retained = start === 0 ? turns : turns.slice(start);
  if (omission !== "") {
    // Reserve space for recent support so an overflowing owner timeline never
    // starves the newest question or reply quote.
    const trimmed = trimForRecentSupport(retained, used, budget);
    start = trimmed.start;
    used = trimmed.used;
  } else {
    const trimmed = trimPreRolloverSupport(retained, used, budget);
    start = trimmed.start;
    used = trimmed.used;
    if (trimmed.trimmed) {
      omission = OWNER_OMISSION;
    }
  }
  return formatOwnerTurns(retained.slice(start), omission, budget - used - omission.length);
}
