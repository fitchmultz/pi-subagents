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

function turnChars(turn: OwnerTurn): number {
  return turn.text.length + 2 + (turn.rolledOver ? ROLLOVER.length : 0);
}

function fitSupportingContext(turns: readonly OwnerTurn[], available: number) {
  const overhead = ASSISTANT_LABEL.length + 2;
  const prompts = [];
  const quotes = new Map<number, string>();
  let spare = available;
  let newerPrompts = 0;
  // A quoted reply gets its own source before older assistant chatter, but
  // never at the expense of a newer question or any owner answer.
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = turns[index];
    if (turn?.assistant !== undefined) {
      prompts.push({ index, text: turn.assistant });
      newerPrompts += overhead + turn.assistant.length;
    } else if (turn?.quote !== undefined && turn.quote.length <= spare - newerPrompts) {
      quotes.set(index, turn.quote);
      spare -= turn.quote.length;
    }
  }
  // Preserve the newest prompt first, sharing spare space among earlier questions.
  return {
    prompts: fitPriorityExcerpts(
      prompts,
      spare - overhead,
      overhead,
      MIN_RECENT_UPDATE_BUDGET_CHARS,
    ),
    quotes,
  };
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
  return formatOwnerTurns(turns.slice(start), omission, budget - used - omission.length);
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
