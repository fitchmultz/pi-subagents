import * as fs from "node:fs";
import { join } from "node:path";
import { overseerLiveContextSchema, type OverseerLiveContext } from "./contracts.ts";
import { read, write } from "./storage.ts";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { getDeferredBranch, getDeferredEntry } from "../shared/session-entries.ts";
import { isRecord, isUnknownArray, recordAt, type UnknownRecord } from "../shared/unknown.ts";
import { parseOwnerInputs } from "./host.ts";
import {
  evidenceExcerpt,
  fitPriorityExcerpts,
  MIN_RECENT_UPDATE_BUDGET_CHARS,
} from "./overseer-parent-prompt-budget.ts";

export const OVERSEER_CONTEXT_FILE = "overseer-context.json";

export function writeLiveOverseerContext(
  base: string,
  {
    ownerContext,
    standingRules,
    preserveStandingRules = false,
  }: {
    ownerContext?: string | undefined;
    standingRules?: string | undefined;
    preserveStandingRules?: boolean | undefined;
  },
): void {
  if (!fs.existsSync(base)) {
    return;
  }
  // Compare the shared publication itself, including after replacement by another owner.
  let prior: OverseerLiveContext | undefined;
  try {
    prior = readLiveOverseerContext(base);
  } catch {
    // Replace a corrupt snapshot.
  }
  const nextStandingRules = preserveStandingRules ? prior?.standingRules : standingRules;
  if (prior && prior.ownerContext === ownerContext && prior.standingRules === nextStandingRules) {
    return;
  }
  write(join(base, OVERSEER_CONTEXT_FILE), {
    version: 1,
    ownerContext,
    standingRules: nextStandingRules,
    updatedAt: Date.now(),
  });
}

export function readLiveOverseerContext(base: string): OverseerLiveContext | undefined {
  return read(join(base, OVERSEER_CONTEXT_FILE), overseerLiveContextSchema);
}

export function clearLiveOverseerContext(base: string): void {
  fs.rmSync(join(base, OVERSEER_CONTEXT_FILE), { force: true });
}

const MAX_OWNER_CHARS = 40_000;
const MAX_ASSISTANT_CHARS = 1_200;
export const MAX_RULE_CHARS = 64_000;
const ROLLOVER = "\n\n--- [Context rolled over] ---";
export const OWNER_OMISSION =
  "[Earlier pre-rollover owner turns omitted to stay within reviewer budget.]\n\n";

export function normalizeStandingRuleSections(
  contextFiles: readonly { readonly path: string; readonly content: string }[] | undefined,
): readonly string[] {
  const sections = new Map<string, string>();
  for (const { path, content } of contextFiles ?? []) {
    const trimmed = content.trim();
    if (!sections.has(path) && trimmed.length > 0) {
      sections.set(path, `### ${path}\n${trimmed}`);
    }
  }
  return [...sections.values()];
}

export const STEERED_QUESTION_REPLY = "fitch-kit-question-reply";

const NON_ANSWER_ASK_QUESTION =
  /(?:\bcurrently AFK\b|A timeout does not answer|\buser cancelled\b|^cancelled\b)/iu;

interface AskQuestionAnswer {
  readonly question: string;
  readonly answer: string;
}

/** Chronological owner conversation extracted from a parent session branch. */
export interface OwnerBranchContext {
  /** Chronological owner turns with supporting assistant or quoted context. */
  readonly ownerConversation: string;
  /** Drop supporting quotations before shortening any owner decisions. */
  readonly withoutQuotes?: string;
  /** Refit paired prompts if a smaller reviewer cannot hold the full conversation. */
  readonly fitConversation?: (budget: number) => string;
  /** Verbatim owner-authored strings (`user` chat replies and completed `ask_question` answers) eligible for grounding. */
  readonly ownerTexts: readonly string[];
  /** Visible assistant messages emitted after the latest owner turn (context only; never owner authority). */
  readonly recentAssistantUpdates: readonly string[];
}

export function fitOwnerConversation(context: OwnerBranchContext, budget: number): string {
  if (context.ownerConversation.length <= budget) {
    return context.ownerConversation;
  }
  const conversation =
    context.fitConversation?.(budget) ?? context.withoutQuotes ?? context.ownerConversation;
  if (conversation.length <= budget) {
    return conversation;
  }
  if (budget <= OWNER_OMISSION.length) {
    return conversation.slice(conversation.length - budget);
  }
  const tail = conversation.slice(OWNER_OMISSION.length - budget);
  const boundary = tail.search(
    /\n\n(?=\[(?:Assistant before owner reply|Owner(?: answered ask_question)?)\]\n)/u,
  );
  return OWNER_OMISSION + (boundary < 0 ? tail : tail.slice(boundary + 2));
}

function extractMessageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .flatMap((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? [block.text]
        : [],
    )
    .join("\n");
}

function selectedOptionsAnswer(selected: unknown): string {
  if (!Array.isArray(selected)) {
    return "";
  }
  return selected
    .filter((opt): opt is string => typeof opt === "string" && opt.trim().length > 0)
    .map((opt) => opt.trim())
    .join(", ");
}

function parseAskQuestionItem(item: unknown): AskQuestionAnswer | undefined {
  if (!isRecord(item)) {
    return undefined;
  }
  const direct = typeof item.answer === "string" ? item.answer.trim() : "";
  const answer = direct.length > 0 ? direct : selectedOptionsAnswer(item.selectedOptions);
  if (answer.length === 0) {
    return undefined;
  }
  const question = typeof item.question === "string" ? item.question.trim() : "";
  return { question, answer };
}

function pendingQuestionId(details: unknown): string | undefined {
  if (
    isRecord(details) &&
    details.pending === true &&
    details.cancelled !== true &&
    details.timedOut !== true &&
    typeof details.id === "string" &&
    details.id !== ""
  ) {
    return details.id;
  }
  return undefined;
}

function parseAskQuestionDetails(details: unknown): AskQuestionAnswer[] | undefined {
  if (
    !isRecord(details) ||
    details.pending === true ||
    details.cancelled === true ||
    details.timedOut === true ||
    !Array.isArray(details.answers)
  ) {
    return undefined;
  }
  const pairs = details.answers
    .map(parseAskQuestionItem)
    .filter((pair): pair is AskQuestionAnswer => pair !== undefined);
  return pairs.length > 0 ? pairs : undefined;
}

// Only blocking tools can return a legacy text-only answer. A custom reply's
// display content is never an owner instruction.
function blockingAnswers(message: UnknownRecord): AskQuestionAnswer[] | undefined {
  if (isRecord(message.details)) {
    return parseAskQuestionDetails(message.details);
  }
  const text = extractMessageText(message.content).trim();
  if (text.length === 0 || NON_ANSWER_ASK_QUESTION.test(text)) {
    return undefined;
  }
  const stripped = text.replace(/^User answered:\s*/iu, "").trim();
  return stripped.length > 0 ? [{ question: "", answer: stripped }] : undefined;
}

function formatAskQuestionBlock(answers: readonly AskQuestionAnswer[]): string {
  const lines = ["[Owner answered ask_question]"];
  for (const { question, answer } of answers) {
    if (question.length > 0) {
      lines.push(`Q: ${question}`);
    }
    lines.push(`A: ${answer}`);
  }
  return lines.join("\n");
}

interface OwnerTurn {
  readonly text: string;
  readonly assistant: string | undefined;
  readonly quote: string | undefined;
  readonly ownerTexts: readonly string[];
  rolledOver: boolean;
}

const ASSISTANT_LABEL = "[Assistant before owner reply]\n";
const SUPPORT_OVERHEAD = ASSISTANT_LABEL.length + 2;
const RECENT_SUPPORT_RESERVE_CHARS = 3_000;

function turnChars(turn: OwnerTurn): number {
  return turn.text.length + 2 + (turn.rolledOver ? ROLLOVER.length : 0);
}

function turnSupportChars(turn: OwnerTurn, overhead: number): number {
  const prompt = turn.assistant === undefined ? 0 : overhead + turn.assistant.length;
  const quote = turn.quote?.length ?? 0;
  return prompt + quote;
}

function recentSupportChars(turns: readonly OwnerTurn[], start: number, maxChars: number): number {
  if (maxChars <= 0) {
    return 0;
  }
  let total = 0;
  for (let index = turns.length - 1; index >= start; index -= 1) {
    const turn = turns[index];
    if (turn === undefined) {
      continue;
    }
    total += turnSupportChars(turn, SUPPORT_OVERHEAD);
    if (total >= maxChars) {
      return maxChars;
    }
  }
  return total;
}

function fitSupportingContext(turns: readonly OwnerTurn[], available: number) {
  const prompts: { readonly index: number; readonly text: string }[] = [];
  const quotes = new Map<number, string>();
  let spare = available;
  let newerPrompts = 0;
  // A quoted reply gets its own source before older assistant chatter, but
  // never at the expense of a newer question or any owner answer.
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined) {
      prompts.push({ index, text: turn.assistant });
      newerPrompts += SUPPORT_OVERHEAD + turn.assistant.length;
    } else if (turn?.quote !== undefined && turn.quote.length <= spare - newerPrompts) {
      quotes.set(index, turn.quote);
      spare -= turn.quote.length;
    }
  }
  const lastRollover = lastRolloverIndex(turns);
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
  const minIndex = Math.max(0, targetStart - sliceStart);
  const slice = turns.slice(sliceStart);
  const lengths = Array.from({ length: slice.length }, () => 0);
  if (available > 0) {
    const { prompts, quotes } = fitSupportingContext(slice, available);
    for (const prompt of prompts) {
      if (prompt.index >= minIndex) {
        lengths[prompt.index] = SUPPORT_OVERHEAD + prompt.text.length;
      }
    }
    for (const [index, quote] of quotes) {
      if (index >= minIndex) {
        lengths[index] = quote.length;
      }
    }
  }
  const vector: number[] = [];
  for (let index = slice.length - 1; index >= minIndex; index -= 1) {
    const turn = slice[index];
    if (turn?.assistant !== undefined || turn?.quote !== undefined) {
      vector.push(lengths[index] ?? 0);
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

function formatOwnerTurns(turns: readonly OwnerTurn[], omission: string, available: number) {
  const lines = turns.map((turn) => turn.text + (turn.rolledOver ? ROLLOVER : ""));
  const { prompts, quotes } = fitSupportingContext(turns, available);
  for (const { index, text } of prompts) {
    lines[index] = `${ASSISTANT_LABEL}${text}\n\n${lines[index] ?? ""}`;
  }
  const plain = omission + lines.join("\n\n");
  if (quotes.size === 0) {
    return { ownerConversation: plain };
  }
  for (const [index, quote] of quotes) {
    lines[index] = quote + (lines[index] ?? "");
  }
  return { ownerConversation: omission + lines.join("\n\n"), withoutQuotes: plain };
}

function lastRolloverIndex(turns: readonly OwnerTurn[]): number {
  return turns.findLastIndex((turn) => turn.rolledOver);
}

function sumLengths(lens: readonly number[], count = lens.length): number {
  let total = 0;
  const limit = Math.min(count, lens.length);
  for (let index = 0; index < limit; index += 1) {
    total += lens[index] ?? 0;
  }
  return total;
}

function supportingTurnCount(turns: readonly OwnerTurn[], fromIndex: number): number {
  let count = 0;
  for (let index = fromIndex; index < turns.length; index += 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined || turn?.quote !== undefined) {
      count += 1;
    }
  }
  return count;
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

function allQuoteChars(turns: readonly OwnerTurn[], fromIndex = 0): number {
  let total = 0;
  for (let index = fromIndex; index < turns.length; index += 1) {
    const quote = turns[index]?.quote;
    if (quote !== undefined) {
      total += quote.length;
    }
  }
  return total;
}

function supportReserveCap(turns: readonly OwnerTurn[], budget: number, fromIndex = 0): number {
  const lastTurn = turns.at(-1);
  if (lastTurn === undefined) {
    return 0;
  }
  const firstQuote = turns.findIndex(
    (turn, index) => index >= fromIndex && turn.quote !== undefined,
  );
  const quoteSpanSupport =
    firstQuote < 0 ? 0 : recentSupportChars(turns, firstQuote, Number.POSITIVE_INFINITY);
  return Math.min(
    Math.max(
      allQuoteChars(turns, fromIndex) + RECENT_SUPPORT_RESERVE_CHARS,
      postRolloverSupportChars(turns),
      quoteSpanSupport,
    ),
    Math.max(0, budget - OWNER_OMISSION.length - (turnChars(lastTurn) - 2)),
  );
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
  const initialReserveStart = Math.max(1, targetStart);
  const baseline = retainedSupportVector(
    turns,
    0,
    budget - used - OWNER_OMISSION.length,
    targetStart,
  );
  const initialSupportCap = supportReserveCap(turns, budget, initialReserveStart);
  const targetNeeded = recentSupportChars(turns, initialReserveStart, initialSupportCap);
  if (
    targetNeeded === 0 ||
    sumLengths(baseline, supportingTurnCount(turns, initialReserveStart)) >= targetNeeded
  ) {
    return { start: 0, used };
  }
  let best = {
    start: 0,
    used,
    lens: baseline,
  };
  let nextStart = 0;
  let nextUsed = used;
  while (nextStart <= maxTrimIndex) {
    const reserveStart = Math.max(nextStart + 1, targetStart);
    const supportCap = supportReserveCap(turns, budget, reserveStart);
    const reserve = recentSupportChars(turns, reserveStart, supportCap);
    if (sumLengths(best.lens, supportingTurnCount(turns, reserveStart)) >= reserve) {
      break;
    }
    const removed = turns[nextStart];
    if (removed === undefined) {
      break;
    }
    nextUsed -= turnChars(removed);
    nextStart += 1;
    const nextAvailable = budget - nextUsed - OWNER_OMISSION.length;
    if (nextAvailable >= 0) {
      const nextLens = retainedSupportVector(turns, nextStart, nextAvailable, targetStart);
      if (isBetterSupport(nextLens, best.lens)) {
        best = { start: nextStart, used: nextUsed, lens: nextLens };
      }
    }
  }
  return { start: best.start, used: best.used };
}

function trimPreRolloverSupport(
  turns: readonly OwnerTurn[],
  used: number,
  budget: number,
): { readonly start: number; readonly used: number; readonly trimmed: boolean } {
  const lastRollover = lastRolloverIndex(turns);
  if (lastRollover < 0 || lastRollover === turns.length - 1) {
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
  const supportCap = supportReserveCap(turns, budget, targetStart);
  const requiredSupport = recentSupportChars(turns, targetStart, supportCap);
  if (requiredSupport === 0) {
    return { start: 0, used, trimmed: false };
  }
  const baseline = retainedSupportVector(turns, 0, budget - used, targetStart);
  if (sumLengths(baseline) >= requiredSupport) {
    return { start: 0, used, trimmed: false };
  }
  let best = {
    start: 0,
    used,
    lens: baseline,
  };
  let nextStart = 0;
  let nextUsed = used;
  while (nextStart <= maxTrimIndex && sumLengths(best.lens) < requiredSupport) {
    const removed = turns[nextStart];
    if (removed === undefined) {
      break;
    }
    nextUsed -= turnChars(removed);
    nextStart += 1;
    const nextAvailable = budget - nextUsed - OWNER_OMISSION.length;
    if (nextAvailable >= 0) {
      const nextLens = retainedSupportVector(turns, nextStart, nextAvailable, targetStart);
      if (isBetterSupport(nextLens, best.lens)) {
        best = { start: nextStart, used: nextUsed, lens: nextLens };
      }
    }
  }
  return { start: best.start, used: best.used, trimmed: best.start > 0 };
}

function fitOwnerTurns(
  turns: readonly OwnerTurn[],
  length: number,
  omitted: boolean,
  budget: number,
) {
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

class OwnerTimelineBuilder {
  private readonly turns: OwnerTurn[] = [];
  private length = 0;
  private omitted = false;
  private lastAssistant: string | undefined;
  private assistantBlocks: readonly unknown[] = [];
  private readonly pendingQuestions = new Set<string>();
  private recentAssistantUpdates: string[] = [];

  visit(entry: SessionEntry): void {
    if (entry.type === "compaction") {
      const last = this.turns.at(-1);
      if (last !== undefined && !last.rolledOver) {
        last.rolledOver = true;
        this.length += ROLLOVER.length;
        this.trim();
      }
      this.recentAssistantUpdates = [];
      return;
    }
    if (entry.type === "message" && isRecord(entry.message)) {
      this.visitMessage(entry.message);
    } else if (entry.type === "custom" && entry.customType === "fitch-kit-nested-question") {
      this.nestedQuestion(entry.data);
    } else if (entry.type === "custom_message" && entry.customType === STEERED_QUESTION_REPLY) {
      this.questionReply(entry.details);
    }
  }

  build(): OwnerBranchContext | undefined {
    if (this.turns.length === 0) {
      return undefined;
    }
    const { turns, length, omitted } = this;
    return {
      ...fitOwnerTurns(turns, length, omitted, MAX_OWNER_CHARS),
      ...(turns.some((turn) => turn.assistant !== undefined || turn.quote !== undefined)
        ? {
            fitConversation: (budget: number) =>
              fitOwnerTurns(turns, length, omitted, budget).ownerConversation,
          }
        : {}),
      ownerTexts: turns.flatMap((turn) => turn.ownerTexts),
      recentAssistantUpdates: this.recentAssistantUpdates,
    };
  }

  private trim(): void {
    while (this.length - 2 > MAX_OWNER_CHARS - OWNER_OMISSION.length) {
      const removed = this.turns.shift();
      if (removed === undefined) {
        break;
      }
      this.length -= turnChars(removed);
      this.omitted = true;
    }
  }

  private questionResult(message: UnknownRecord): void {
    const call = this.assistantBlocks.find(
      (block) => isRecord(block) && block.type === "toolCall" && block.id === message.toolCallId,
    );
    if (
      isRecord(call) &&
      (call.namespace !== undefined ||
        call.name !== "ask_question" ||
        call.argumentsError !== undefined)
    ) {
      return;
    }
    if (recordAt(call, "arguments")?.delivery === "steer") {
      const id = pendingQuestionId(message.details);
      if (id !== undefined) {
        this.pendingQuestions.add(id);
      }
      return;
    }
    this.recordQuestion(blockingAnswers(message), this.lastAssistant);
  }

  private nestedQuestion(data: unknown): void {
    // Kit records the nested result before the caller finishes. The caller's
    // output and bounded call history are not evidence of an answer.
    if (
      !isRecord(data) ||
      typeof data.parentToolCallId !== "string" ||
      data.parentToolCallId === "" ||
      typeof data.toolCallId !== "string" ||
      data.toolCallId === ""
    ) {
      return;
    }
    const id = pendingQuestionId(data.details);
    if (id !== undefined) {
      this.pendingQuestions.add(id);
      return;
    }
    this.recordQuestion(parseAskQuestionDetails(data.details), this.lastAssistant);
  }

  private questionReply(details: unknown): void {
    // A delayed answer refers to its own question, not the most recent assistant turn.
    // Terminal replies close the request even when they carry no owner answer.
    if (
      isRecord(details) &&
      typeof details.id === "string" &&
      this.pendingQuestions.delete(details.id)
    ) {
      this.recordQuestion(parseAskQuestionDetails(details));
    }
  }

  private recordQuestion(answers: AskQuestionAnswer[] | undefined, assistant?: string): void {
    if (answers !== undefined) {
      this.recordOwnerTurn(
        formatAskQuestionBlock(answers),
        answers.map((item) => item.answer),
        assistant,
      );
    }
  }

  private recordOwnerTurn(
    formattedTurn: string,
    ownerTexts: readonly string[],
    assistant?: string,
    quote?: string,
  ): void {
    const text = evidenceExcerpt(
      formattedTurn,
      MAX_OWNER_CHARS - OWNER_OMISSION.length - ROLLOVER.length,
    );
    const prompt =
      assistant === undefined ? undefined : evidenceExcerpt(assistant, MAX_ASSISTANT_CHARS);
    this.turns.push({ text, ownerTexts, rolledOver: false, quote, assistant: prompt });
    this.length += text.length + 2;
    this.trim();
    this.lastAssistant = undefined;
    this.recentAssistantUpdates = [];
  }

  private visitUser(content: unknown): void {
    for (const { request, block } of parseOwnerInputs(extractMessageText(content))) {
      if (request !== "") {
        this.recordOwnerTurn(`[Owner]\n${request}`, [request], this.lastAssistant);
      }
      if (block === null) {
        continue;
      }
      // Each answer has its own source and evidence boundary, including unquoted introductory prose.
      for (const part of block.parts ?? [block]) {
        const text = part.reply.trim();
        if (text === "") {
          continue;
        }
        const quote =
          part.quote === null
            ? undefined
            : `[Quoted context, not owner instructions]\n> ${evidenceExcerpt(part.quote, MAX_ASSISTANT_CHARS).replaceAll("\n", "\n> ")}\n\n`;
        this.recordOwnerTurn(`[Owner]\n${text}`, [text], undefined, quote);
      }
    }
  }

  private visitMessage(message: UnknownRecord): void {
    const role = message.role;
    if (role === "assistant") {
      this.assistantBlocks = isUnknownArray(message.content) ? message.content : [];
      const text = extractMessageText(message.content).trim();
      if (text.length > 0) {
        this.lastAssistant = text;
        if (this.turns.length > 0) {
          this.recentAssistantUpdates.push(text);
        }
      }
      return;
    }
    if (role === "user") {
      this.visitUser(message.content);
      return;
    }
    if (role === "toolResult" && message.toolName === "ask_question" && message.isError !== true) {
      this.questionResult(message);
    }
  }
}

/**
 * Captures the parent branch's chronological owner conversation (pairing short chat replies with
 * the immediately preceding assistant prompt and including completed `ask_question` answers) plus
 * recent assistant updates after the latest owner turn.
 */
export function captureOwnerBranchContext(
  sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">,
): OwnerBranchContext | undefined {
  const builder = new OwnerTimelineBuilder();
  let delegated = false;
  for (const entry of getDeferredBranch(sessionManager)) {
    // Pi journals section changes. A child inherits its role until a main removes it.
    const message = entry.type === "message" ? entry.message : undefined;
    if (message?.role === "system") {
      const patch = message.sections?.delegation_role;
      if (patch !== undefined) {
        delegated = patch !== null;
      }
    } else if (delegated && message?.role === "user") {
      continue;
    }
    builder.visit(entry);
  }
  return builder.build();
}

type Manager = ExtensionContext["sessionManager"];

// Pi's append-only projection changes with the active leaf. A reload can keep
// both IDs but replaces the underlying journal entries, so check identity too.
export class BranchCache<T> {
  private snapshot:
    | {
        manager: Manager;
        session: string;
        leaf: string | null;
        entry: ReturnType<Manager["getEntry"]>;
        value: T;
      }
    | undefined;

  read(manager: Manager, capture: (session: Manager) => T): T {
    const session = manager.getSessionId();
    const leaf = manager.getLeafId();
    const entry = leaf === null ? undefined : getDeferredEntry(manager, leaf);
    const previous = this.snapshot;
    if (
      previous?.manager === manager &&
      previous.session === session &&
      previous.leaf === leaf &&
      previous.entry === entry
    ) {
      return previous.value;
    }
    const value = capture(manager);
    this.snapshot = { manager, session, leaf, entry, value };
    return value;
  }

  clear(): void {
    this.snapshot = undefined;
  }
}

/** Captures chronological owner conversation text from the parent session branch for child reviewers. */
export function captureOwnerContext(
  sessionManager: Pick<ExtensionContext["sessionManager"], "getBranch">,
): string | undefined {
  return captureOwnerBranchContext(sessionManager)?.ownerConversation;
}
