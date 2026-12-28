import { hash } from "node:crypto";
import { addAbortListener } from "node:events";
import type { CoercingValidator } from "@earendil-works/pi-schema";
import type {
  Api,
  AssistantMessage,
  contentText,
  Context,
  getOverflowPatterns,
  getSystemMessageText,
  isContextOverflow,
  Model,
  ModelsSimpleStreamOptions,
  normalizeContext,
  ThinkingLevel,
  Tool,
} from "@earendil-works/pi-ai";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { loadHostAI, packageRoot } from "./host.ts";
import type { ParentAction } from "./overseer-parent-prompt-budget.ts";
import type { ReviewMeasurement, ReviewOutcome, GroundedVerdict } from "./overseer-shadow.ts";
import { recordPhase } from "./timing.ts";

const REVIEWER_REQUEST_MAX_RETRIES = 2;

function jsonStringEnd(text: string, start: number): number {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
    } else if (char === '"') {
      return index + 1;
    } else if (char === "\n" || char === "\r") {
      return -1;
    } else {
      index += 1;
    }
  }
  return -1;
}

function singleQuotedEnd(text: string, start: number): number | undefined {
  let index = start + 1;
  while (index < text.length) {
    const char = text[index];
    if (char === "\\") {
      index += 2;
    } else if (char === "'") {
      return index + 1;
    } else if (char === "\n" || char === "\r") {
      return;
    } else {
      index += 1;
    }
  }
  return;
}

/** Brace-balanced spans, ignoring delimiters inside JSON string literals. */
function objectSpans(text: string): string[] {
  const spans: string[] = [];
  let index = 0;
  while (index < text.length) {
    if (text[index] !== "{") {
      index += 1;
      continue;
    }
    const start = index;
    let depth = 1;
    index += 1;
    while (index < text.length && depth > 0) {
      const char = text[index];
      if (char === '"') {
        const end = jsonStringEnd(text, index);
        index = end === -1 ? index + 1 : end;
        continue;
      }
      if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
      }
      index += 1;
    }
    spans.push(text.slice(start, index));
  }
  return spans;
}

function isVerdictKey(value: unknown): boolean {
  return value === "action" || value === "findings";
}

function isVerdictKeyLiteral(literal: string): boolean {
  const parsed = parseJsonObject(literal);
  return parsed.ok && isVerdictKey(parsed.value);
}

function isWordCharacter(char: string | undefined): boolean {
  return char !== undefined && /[A-Za-z0-9_$]/u.test(char);
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && /\s/u.test(text.charAt(index))) {
    index += 1;
  }
  return index;
}

function isQuotedVerdictKey(text: string, start: number, end: number): boolean {
  return (
    text.charAt(skipWhitespace(text, end)) === ":" && isVerdictKeyLiteral(text.slice(start, end))
  );
}

interface MalformedPosition {
  readonly keyPosition: boolean;
  readonly eofAllowed: boolean;
}

function isMalformedVerdictLiteral(
  text: string,
  start: number,
  end: number,
  position: MalformedPosition,
): boolean {
  const next = skipWhitespace(text, end);
  const after = text.charAt(next);
  return (
    (position.keyPosition ||
      after === ":" ||
      after === "}" ||
      (position.eofAllowed && next === text.length)) &&
    isVerdictKeyLiteral(text.slice(start, end))
  );
}

function isMalformedSingleVerdictLiteral(
  text: string,
  start: number,
  end: number,
  position: MalformedPosition,
): boolean {
  const next = skipWhitespace(text, end);
  const after = text.charAt(next);
  return (
    (position.keyPosition ||
      after === ":" ||
      after === "}" ||
      (position.eofAllowed && next === text.length)) &&
    isVerdictKey(text.slice(start + 1, end - 1))
  );
}

function isUnquotedVerdictKeyAt(text: string, index: number): boolean {
  const char = text.charAt(index);
  if ((char !== "a" && char !== "f") || isWordCharacter(text[index - 1])) {
    return false;
  }
  const match = /^(?:action|findings)\b/u.exec(text.slice(index));
  return match !== null && text.charAt(skipWhitespace(text, index + match[0].length)) === ":";
}

function hasMalformedBareVerdictKey(text: string, index: number, keyPosition: boolean): boolean {
  return (
    (keyPosition && /^(?:action|findings)\b/u.test(text.slice(index))) ||
    isUnquotedVerdictKeyAt(text, index)
  );
}

function isObjectKeyPosition(containers: readonly string[], previous: string | undefined): boolean {
  return containers.at(-1) === "{" && (previous === "{" || previous === ",");
}

function allowsMalformedEof(containers: readonly string[], previous: string | undefined): boolean {
  return previous !== ":" && containers.at(-1) !== "[";
}

function trackContainer(char: string, containers: string[]): void {
  if (char === "{" || char === "[") {
    containers.push(char);
  } else if (char === "}" || char === "]") {
    containers.pop();
  }
}

interface QuotedMalformedStep {
  readonly next: number;
  readonly previous: string;
  readonly verdict: boolean;
}

function malformedQuotedStep(
  text: string,
  index: number,
  position: MalformedPosition,
): QuotedMalformedStep | undefined {
  const char = text.charAt(index);
  if (char === '"') {
    const end = jsonStringEnd(text, index);
    return end === -1
      ? { next: index + 1, previous: char, verdict: false }
      : {
          next: end,
          previous: char,
          verdict: isMalformedVerdictLiteral(text, index, end, position),
        };
  }
  if (char === "'") {
    const end = singleQuotedEnd(text, index);
    return end === undefined
      ? { next: index + 1, previous: char, verdict: false }
      : {
          next: end,
          previous: char,
          verdict: isMalformedSingleVerdictLiteral(text, index, end, position),
        };
  }
  return undefined;
}

/** Key-position literals in malformed objects cannot hide behind missing colons. */
function hasMalformedVerdictKeySyntax(text: string): boolean {
  const containers: string[] = [];
  let previous: string | undefined;
  let index = 0;
  while (index < text.length) {
    const char = text.charAt(index);
    if (/\s/u.test(char)) {
      index += 1;
      continue;
    }
    const position = {
      keyPosition: isObjectKeyPosition(containers, previous),
      eofAllowed: allowsMalformedEof(containers, previous),
    };
    const quoted = malformedQuotedStep(text, index, position);
    if (quoted !== undefined) {
      if (quoted.verdict) {
        return true;
      }
      previous = quoted.previous;
      index = quoted.next;
      continue;
    }
    if (hasMalformedBareVerdictKey(text, index, position.keyPosition)) {
      return true;
    }
    trackContainer(char, containers);
    previous = char;
    index += 1;
  }
  return false;
}

function hasQuotedVerdictKey(text: string): boolean {
  let index = 0;
  while (index < text.length) {
    if (text.charAt(index) !== '"') {
      index += 1;
      continue;
    }
    const end = jsonStringEnd(text, index);
    if (end === -1) {
      index += 1;
      continue;
    }
    if (isQuotedVerdictKey(text, index, end)) {
      return true;
    }
    index = end;
  }
  return false;
}

function spanHasVerdict(span: string): boolean {
  const parsed = parseJsonObject(span);
  return parsed.ok ? isVerdictCandidate(parsed.value) : hasMalformedVerdictKeySyntax(span);
}

function hasUnparsedVerdict(text: string): boolean {
  return (
    objectSpans(text).some(spanHasVerdict) || text.split(/\r?\n\r?\n/u).some(hasQuotedVerdictKey)
  );
}

const FENCE_OPEN = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)$/u;
const FENCE_CLOSE = /^[ \t]*(`{3,}|~{3,})[ \t]*$/u;

function parseFenceOpen(
  line: string,
): { readonly char: string; readonly length: number; readonly lines: string[] } | undefined {
  const start = FENCE_OPEN.exec(line);
  const marker = start?.[1];
  const info = start?.[2] ?? "";
  if (marker === undefined || (marker[0] === "`" && info.includes("`"))) {
    return undefined;
  }
  return { char: marker[0] ?? "`", length: marker.length, lines: [] };
}

function isFenceClose(
  line: string,
  open: { readonly char: string; readonly length: number },
): boolean {
  const marker = FENCE_CLOSE.exec(line)?.[1];
  return marker !== undefined && marker[0] === open.char && marker.length >= open.length;
}

function extractFences(text: string): { readonly fences: string[]; readonly valid: boolean } {
  const fences: string[] = [];
  let prose: string[] = [];
  let open:
    | { readonly char: string; readonly length: number; readonly lines: string[] }
    | undefined;
  const flushProse = (): boolean => {
    const chunk = prose.join("\n");
    prose = [];
    return !hasUnparsedVerdict(chunk);
  };
  for (const line of text.split(/\r?\n/u)) {
    if (open !== undefined) {
      if (isFenceClose(line, open)) {
        fences.push(open.lines.join("\n"));
        open = undefined;
      } else {
        open.lines.push(line);
      }
      continue;
    }
    const nextOpen = parseFenceOpen(line);
    if (nextOpen !== undefined) {
      if (!flushProse()) {
        return { fences: [], valid: false };
      }
      open = nextOpen;
      continue;
    }
    prose.push(line);
  }
  if (open !== undefined || !flushProse() || fences.length === 0) {
    // Never scrape unfenced JSON out of narrative prose or accept unclosed fences.
    return { fences: [], valid: false };
  }
  return { fences, valid: true };
}

function isVerdictCandidate(value: unknown): boolean {
  const stack: unknown[] = [value];
  while (stack.length > 0) {
    const current = stack.pop();
    if (isUnknownArray(current)) {
      for (const item of current) {
        stack.push(item);
      }
      continue;
    }
    if (!isRecord(current)) {
      continue;
    }
    if ("action" in current || "findings" in current) {
      return true;
    }
    for (const nested of Object.values(current)) {
      stack.push(nested);
    }
  }
  return false;
}

function parseJsonObject(
  source: string,
): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(source) };
  } catch {
    return { ok: false };
  }
}

function checkEarlierFences(fences: readonly string[], initialCount: number): string | undefined {
  let verdictCount = initialCount;
  for (const fence of fences) {
    const parsed = parseJsonObject(fence);
    if (!parsed.ok) {
      if (hasMalformedVerdictKeySyntax(fence)) {
        return "response did not contain valid JSON";
      }
      continue;
    }
    if (isVerdictCandidate(parsed.value)) {
      verdictCount += 1;
      if (verdictCount > 1) {
        return "response contained multiple reviewer verdicts";
      }
    }
  }
  return undefined;
}

function reviewObjects(
  text: string,
):
  | { readonly ok: true; readonly object: unknown }
  | { readonly ok: false; readonly reason: string } {
  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    const raw = parseJsonObject(trimmed);
    return raw.ok
      ? { ok: true, object: raw.value }
      : { ok: false, reason: "response did not contain valid JSON" };
  }
  const { fences, valid } = extractFences(text);
  const lastFence = fences.at(-1);
  const lastParsed = valid && lastFence !== undefined ? parseJsonObject(lastFence) : undefined;
  if (lastParsed === undefined || !lastParsed.ok) {
    return { ok: false, reason: "response did not contain valid JSON" };
  }
  const conflict = checkEarlierFences(
    fences.slice(0, -1),
    isVerdictCandidate(lastParsed.value) ? 1 : 0,
  );
  return conflict === undefined
    ? { ok: true, object: lastParsed.value }
    : { ok: false, reason: conflict };
}

export function parseReviewerVerdict<T>(
  input: unknown,
  schema: CoercingValidator<T>,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string } {
  let candidate: unknown = input;
  if (typeof input === "string") {
    const extracted = reviewObjects(input);
    if (!extracted.ok) {
      return extracted;
    }
    candidate = extracted.object;
  }
  const parsed = schema.parse(candidate);
  return parsed.ok
    ? parsed
    : { ok: false, reason: "response JSON did not match the Overseer reviewer schema" };
}

interface PendingReview<T> {
  readonly controller: AbortController;
  readonly result: Promise<T>;
  waiters: number;
}

/** One branch projection owns these evaluations. Never retain a settled verdict. */
export class InFlightReviews<T> {
  private readonly pending = new Map<string, PendingReview<T>>();

  async run(
    key: string,
    signal: AbortSignal,
    evaluate: (shared: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted();
    const review = this.pending.get(key) ?? this.start(key, evaluate);
    review.waiters += 1;
    const cancelled = Promise.withResolvers<never>();
    using _abort = addAbortListener(signal, () => {
      cancelled.reject(signal.reason);
      review.waiters -= 1;
      if (review.waiters === 0 && this.pending.get(key) === review) {
        this.pending.delete(key);
        review.controller.abort();
      }
    });
    return await Promise.race([review.result, cancelled.promise]);
  }

  private start(key: string, evaluate: (shared: AbortSignal) => Promise<T>): PendingReview<T> {
    const controller = new AbortController();
    const result = evaluate(controller.signal).finally(() => {
      if (this.pending.get(key)?.controller === controller) {
        this.pending.delete(key);
      }
    });
    const review = { controller, result, waiters: 0 };
    this.pending.set(key, review);
    return review;
  }
}

export interface SkepticModelRegistry {
  readonly getAvailable: () => readonly Model<Api>[];
  readonly find: (provider: string, modelId: string) => Model<Api> | undefined;
  readonly isUsingOAuth?: (model: Model<Api>) => boolean;
  readonly streamSimple: (
    model: Model<Api>,
    context: Context,
    options?: ModelsSimpleStreamOptions,
  ) => { readonly result: () => Promise<AssistantMessage> };
}

export interface SkepticCandidate {
  readonly model: Model<Api>;
  readonly thinking: ThinkingLevel | undefined;
}

function resolvedThinking({ model, thinking }: SkepticCandidate) {
  return model.reasoning ? (thinking ?? "off") : "off";
}

export class ReviewMetrics {
  readonly start = performance.now();
  attempts = 0;
  thinking: string | undefined;

  attempt(candidate: SkepticCandidate): void {
    this.attempts++;
    this.thinking = resolvedThinking(candidate);
  }

  checkpoint(): { attempts: number; durationMs: number; thinking?: string } {
    return {
      attempts: this.attempts,
      durationMs: Math.round(performance.now() - this.start),
      ...(this.thinking === undefined ? {} : { thinking: this.thinking }),
    };
  }
}

function reviewOutcome(action: ParentAction["kind"], verdict: GroundedVerdict | undefined) {
  if (!verdict) {
    return "unavailable";
  }
  if (verdict.blocking.length > 0) {
    return action === "bash" ? "blocked" : "flagged";
  }
  return verdict.notes.length > 0 ? "notes" : "ok";
}

export function reviewSummary(
  actionKind: ParentAction["kind"],
  outcome: ReviewOutcome,
  start: number,
  attempts: readonly SkepticCandidate[],
): {
  version: number;
  actionKind: ParentAction["kind"];
  model: string | null;
  thinking: ThinkingLevel | null;
  outcome: string;
  durationMs: number;
  attempts: number;
  blockingCount: number;
  noteCount: number;
  droppedUngrounded: number;
} {
  const candidate = attempts.at(-1);
  const verdict = outcome.kind === "verdict" ? outcome.verdict : undefined;
  const findings = verdict ?? { blocking: [], notes: [], droppedUngrounded: 0 };
  return {
    version: 1,
    actionKind,
    model: candidate === undefined ? null : `${candidate.model.provider}/${candidate.model.id}`,
    thinking: candidate?.thinking ?? null,
    outcome: reviewOutcome(actionKind, verdict),
    durationMs: Math.round(performance.now() - start),
    attempts: attempts.length,
    blockingCount: findings.blocking.length,
    noteCount: findings.notes.length,
    droppedUngrounded: findings.droppedUngrounded,
  };
}

export interface ReviewerPrompt {
  readonly prefix: string;
  readonly sharedPrefixLength?: number;
  readonly tail: string;
}

const REVIEWER_OVERFLOWS = [
  /\b(?:(?:input|prompt)(?:[ _-]is)?[ _-]too[ _-]long|context[ _-]length[ _-]exceeded|(?:input|request) exceeds (?:the )?(?:maximum )?context (?:length|window)|maximum context length is \d+ tokens)\b/iu,
  // Responses can reject a single text field before checking the model's token budget.
  /\bstring_above_max_length\b|\bInvalid 'input\[\d+\]\.content\[\d+\]\.text': string too long\b/iu,
];

interface ReviewerAI {
  getOverflowPatterns: typeof getOverflowPatterns;
  isContextOverflow: typeof isContextOverflow;
  normalizeContext: typeof normalizeContext;
  getSystemMessageText: typeof getSystemMessageText;
  contentText: typeof contentText;
}

let reviewerAI: Promise<ReviewerAI | undefined> | undefined;

function hasReviewerAI(ai: unknown): ai is ReviewerAI {
  return (
    isRecord(ai) &&
    typeof ai.normalizeContext === "function" &&
    typeof ai.getSystemMessageText === "function" &&
    typeof ai.contentText === "function" &&
    typeof ai.getOverflowPatterns === "function" &&
    typeof ai.isContextOverflow === "function"
  );
}

async function loadReviewerAI(): Promise<ReviewerAI | undefined> {
  try {
    const ai = await loadHostAI(packageRoot());
    if (hasReviewerAI(ai)) {
      return ai;
    }
  } catch {
    // Bundled hosts may expose pi-ai only through the extension loader.
  }
  const ai = await import("@earendil-works/pi-ai").catch(() => undefined);
  return hasReviewerAI(ai) ? ai : undefined;
}

// The raw patterns omit Pi's rate-limit exclusions. Bedrock also exposes
// "ThrottlingException: Too many tokens" before Pi formats the error.
const transientError =
  /ThrottlingException|^(?:Throttling error|Service unavailable):|rate limit|too many requests/iu;

function overflowText(ai: ReviewerAI | undefined, reason: string, code = ""): boolean {
  const patterns = [...(ai?.getOverflowPatterns() ?? []), ...REVIEWER_OVERFLOWS];
  return (
    !transientError.test(reason) &&
    !transientError.test(code) &&
    patterns.some((pattern) => pattern.test(reason) || pattern.test(code))
  );
}

export async function oversizedRequest(failure: string | AssistantMessage): Promise<boolean> {
  reviewerAI ??= loadReviewerAI();
  const ai = await reviewerAI;
  if (typeof failure === "string") {
    return overflowText(ai, failure);
  }
  const reason = failure.errorMessage ?? "";
  if (failure.stopReason !== "error" || transientError.test(reason)) {
    return false;
  }
  return (
    ai?.isContextOverflow(failure) === true ||
    REVIEWER_OVERFLOWS.some((pattern) => pattern.test(reason)) ||
    failure.diagnostics?.some(
      ({ error }) =>
        error !== undefined && overflowText(ai, error.message, String(error.code ?? "")),
    ) === true
  );
}

// Pi marks the last content block. A trailing effort message can carry the
// marker itself or have empty content and leave it on the user tail.
function cacheReviewerPrefix(payload: unknown, sharedLength: number | undefined): unknown {
  if (!isRecord(payload) || !isUnknownArray(payload.messages)) {
    return;
  }
  const breakpoint = takeBreakpoint(payload.messages);
  if (!breakpoint) {
    return;
  }
  const { messages, cache_control } = breakpoint;
  const [user] = messages;
  if (
    !isRecord(user) ||
    user.role !== "user" ||
    !isUnknownArray(user.content) ||
    user.content.length !== 2
  ) {
    return;
  }
  const [prefix, tail] = user.content;
  if (!isTextBlock(prefix) || !isTextBlock(tail)) {
    return;
  }
  const blocks = cachedPrefixBlocks(payload, { ...prefix, cache_control }, sharedLength);
  messages[0] = { ...user, content: [...blocks, tail] };
  return { ...payload, messages };
}

// Claude allows four breakpoints. OAuth can already use all four (tool, identity, system, user).
// https://platform.claude.com/docs/en/build-with-claude/prompt-caching
function cachedPrefixBlocks(
  payload: Record<string, unknown>,
  prefix: Record<string, unknown>,
  sharedLength: number | undefined,
) {
  if (sharedLength === undefined || sharedLength === 0 || typeof prefix.text !== "string") {
    return [prefix];
  }
  const count = (blocks: unknown) =>
    isUnknownArray(blocks)
      ? blocks.filter((block) => isRecord(block) && block.cache_control !== undefined).length
      : 0;
  const used =
    count(payload.system) + count(payload.tools) + Number(payload.cache_control !== undefined) + 1;
  if (used >= 4) {
    return [prefix];
  }
  return [
    { type: "text", text: prefix.text.slice(0, sharedLength), cache_control: prefix.cache_control },
    { ...prefix, text: prefix.text.slice(sharedLength) },
  ];
}

function isTextBlock(block: unknown): block is Record<string, unknown> {
  return isRecord(block) && block.type === "text";
}

function takeBreakpoint(messages: readonly unknown[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const last = messages[index];
    if (!isRecord(last) || !isUnknownArray(last.content) || last.content.length === 0) {
      continue;
    }
    const block = last.content.at(-1);
    if (!isRecord(block) || !isRecord(block.cache_control)) {
      return;
    }
    const { cache_control, ...rest } = block;
    const content = last.content.with(last.content.length - 1, rest);
    return { cache_control, messages: messages.with(index, { ...last, content }) };
  }
  return;
}

// A changing tail misses Responses' implicit end-of-message breakpoint.
function cacheResponsesPrefix(payload: unknown): unknown {
  if (!isRecord(payload) || !isUnknownArray(payload.input)) {
    return;
  }
  const index = payload.input.findIndex((item) => isRecord(item) && item.role === "user");
  const user = payload.input[index];
  if (!isRecord(user) || !isUnknownArray(user.content) || user.content.length !== 2) {
    return;
  }
  const [prefix, tail] = user.content;
  if (!isRecord(prefix) || prefix.type !== "input_text") {
    return;
  }
  const breakpoint = { mode: "explicit" };
  return {
    ...payload,
    prompt_cache_options: breakpoint,
    input: payload.input.with(index, {
      ...user,
      content: [{ ...prefix, prompt_cache_breakpoint: breakpoint }, tail],
    }),
  };
}

type ReviewerInput = {
  readonly modelRegistry: SkepticModelRegistry;
  readonly signal: AbortSignal | undefined;
  readonly measurement?: ReviewMeasurement | undefined;
} & ({ readonly sessionId: string } | { readonly runId: string });

function reviewerCacheKey(owner: ReviewerInput): string {
  return "runId" in owner
    ? `overseer:child:${hash("sha256", owner.runId, "base64url")}`
    : `overseer:parent:${hash("sha256", owner.sessionId, "base64url")}`;
}

function isResponsesModel(
  model: Model<Api>,
): model is Model<"openai-responses" | "azure-openai-responses" | "openai-codex-responses"> {
  return (
    model.api === "openai-responses" ||
    model.api === "azure-openai-responses" ||
    model.api === "openai-codex-responses"
  );
}

function reviewerCacheOptions(
  model: Model<Api>,
  input: ReviewerInput,
  sharedPrefixLength: number | undefined,
): Pick<ModelsSimpleStreamOptions, "sessionId" | "onPayload"> {
  // Other APIs can use sessionId for stateful threads rather than cache routing.
  if (!isResponsesModel(model)) {
    return model.api === "anthropic-messages"
      ? { onPayload: (payload) => cacheReviewerPrefix(payload, sharedPrefixLength) }
      : {};
  }
  const key = reviewerCacheKey(input);
  const sessionId = input.measurement?.shadow === true ? `shadow:${key}` : key;
  // Sign in with ChatGPT rejects prompt_cache_options even on capable models.
  if (
    model.api === "openai-codex-responses" ||
    model.provider === "chatgpt-rotate" ||
    model.compat?.supportsExplicitPromptCacheMode !== true ||
    (model.provider === "openai" && input.modelRegistry.isUsingOAuth?.(model) === true)
  ) {
    return { sessionId };
  }
  return { sessionId, onPayload: cacheResponsesPrefix };
}

function recordInference(measurement: ReviewMeasurement | undefined, start: number): void {
  if (measurement?.shadow !== true) {
    recordPhase("inference", start);
  }
}

interface ReviewRequest {
  systemPrompt: string;
  tool: Tool;
  prompt: ReviewerPrompt;
}

function reviewerContext(
  model: Model<Api>,
  input: ReviewerInput,
  { systemPrompt, tool, prompt }: ReviewRequest,
) {
  const { prefix, tail } = prompt;
  const suffix = tail === "" ? "" : "\n\n" + tail;
  const { onPayload, ...cache } = reviewerCacheOptions(model, input, prompt.sharedPrefixLength);
  const split = onPayload !== undefined && suffix !== "";
  const timestamp = Date.now();
  const messages: Context["messages"] = [];
  if (isResponsesModel(model) && onPayload === undefined && prefix !== "" && tail !== "") {
    // Implicit Responses caching needs a message boundary after the stable prefix.
    messages.push(
      { role: "user", content: prefix, timestamp },
      { role: "user", content: tail, timestamp },
    );
  } else {
    messages.push({
      role: "user",
      content: split
        ? [
            { type: "text", text: prefix },
            { type: "text", text: suffix },
          ]
        : prefix + suffix,
      timestamp,
    });
  }
  return {
    context: { systemPrompt, tools: [tool], messages },
    cache: split ? { ...cache, onPayload } : cache,
  };
}

// Match pi-ai/utils/estimate for normalized text-only requests; the extension loader
// does not expose that subpath. Use api/simple-options' near-full output ceiling and safety margin.
const CHARS_PER_TOKEN = 3.5;
const MIN_OUTPUT_WITH_RATIO_MARGIN = 32_768;
const CONTEXT_SAFETY_TOKENS = 4_096;

export async function remainingReviewChars(
  { model }: SkepticCandidate,
  input: ReviewerInput,
  request: ReviewRequest,
): Promise<number> {
  reviewerAI ??= loadReviewerAI();
  const ai = await reviewerAI;
  if (!ai) {
    throw new Error("Pi AI is unavailable for reviewer prompt estimation.");
  }
  const { context } = reviewerContext(model, input, request);
  const normalized = ai.normalizeContext(context);
  const estimate = (text: string) => Math.ceil(text.length / CHARS_PER_TOKEN);
  const tokens = normalized.messages.reduce((sum, message) => {
    if (message.role === "system") {
      return (
        sum +
        estimate(ai.getSystemMessageText(message)) +
        estimate(JSON.stringify(message.toolsAdded))
      );
    }
    return sum + estimate(ai.contentText(message.content, ""));
  }, 0);
  const window = model.contextWindow;
  const output =
    model.maxTokens > 0
      ? Math.min(model.maxTokens, MIN_OUTPUT_WITH_RATIO_MARGIN)
      : MIN_OUTPUT_WITH_RATIO_MARGIN;
  const reserve = Math.min(output + CONTEXT_SAFETY_TOKENS, Math.floor(window / 4));
  return Math.floor((window - reserve - tokens) * CHARS_PER_TOKEN);
}

export async function requestReviewer(
  candidate: SkepticCandidate,
  input: ReviewerInput,
  request: ReviewRequest,
): Promise<AssistantMessage> {
  const { model } = candidate;
  const { context, cache } = reviewerContext(model, input, request);
  const start = performance.now();
  input.measurement?.attempt(`${model.provider}/${model.id}`, resolvedThinking(candidate));
  try {
    const message = await input.modelRegistry
      .streamSimple(model, context, {
        maxRetries: REVIEWER_REQUEST_MAX_RETRIES,
        cacheRetention: "short",
        ...cache,
        ...(candidate.thinking !== undefined && model.reasoning
          ? { reasoning: candidate.thinking }
          : {}),
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      })
      .result();
    input.measurement?.record(message);
    return message;
  } finally {
    recordInference(input.measurement, start);
  }
}
