import { hash } from "node:crypto";
import { addAbortListener } from "node:events";
import type { CoercingValidator } from "@earendil-works/pi-schema";
import type {
  Api,
  AssistantMessage,
  Context,
  getOverflowPatterns,
  isContextOverflow,
  Model,
  ModelsSimpleStreamOptions,
  ThinkingLevel,
  Tool,
} from "@earendil-works/pi-ai";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { loadHostAI, packageRoot } from "./host.ts";
import type { ParentAction } from "./overseer-parent-prompt-budget.ts";
import type { ReviewMeasurement, ReviewOutcome, GroundedVerdict } from "./overseer-shadow.ts";
import { recordPhase } from "./timing.ts";

const REVIEWER_REQUEST_MAX_RETRIES = 2;

/** Ignore prose braces. Inside an object, quoted braces and backticks are data. */
function* proseObjects(text: string): Generator<string> {
  let depth = 0;
  let start = 0;
  for (const token of text.matchAll(/"(?:[^"\\\r\n]|\\.)*"|(\{)(?=\s*")|[{}]/gu)) {
    if (depth === 0 && token[1] === undefined) {
      continue;
    }
    if (token[0] === "{") {
      if (depth === 0) {
        start = token.index;
      }
      depth++;
    } else if (token[0] === "}") {
      depth--;
      // An extra closing brace attached to the verdict is malformed JSON.
      if (depth === 0 && text[token.index + 1] !== "}") {
        yield text.slice(start, token.index + 1);
      }
    }
  }
}

function reviewObjects(text: string): unknown[] {
  const objects: unknown[] = [];
  const prose: string[] = [];
  // Captured fence bodies alternate with prose, regardless of the language label.
  const parts = text.split(/^[ \t]*```[^`\r\n]*\r?\n([\s\S]*?)^[ \t]*```[ \t]*\r?$/mu);
  for (const [index, part] of parts.entries()) {
    if (index % 2 === 0) {
      prose.push(part);
      continue;
    }
    try {
      objects.push(JSON.parse(part));
    } catch {
      if (/"(?:action|findings)"|['"]?\b(?:action|findings)['"]?\s*:/u.test(part)) {
        return [];
      }
    }
  }
  for (const candidate of proseObjects(prose.join("\n"))) {
    try {
      objects.push(JSON.parse(candidate));
    } catch {
      // A balanced code example need not be JSON.
    }
  }
  return objects;
}

export function parseReviewerVerdict<T>(
  input: unknown,
  schema: CoercingValidator<T>,
): { readonly ok: true; readonly value: T } | { readonly ok: false; readonly reason: string } {
  const objects = typeof input === "string" ? reviewObjects(input) : [input];
  // Count even malformed reports before validation. A prose example must never
  // become the verdict just because the actual report fails its schema.
  const candidates = objects.filter(
    (raw) => isRecord(raw) && ("action" in raw || "findings" in raw),
  );
  if (candidates.length > 1) {
    return { ok: false, reason: "response contained multiple reviewer verdicts" };
  }
  if (objects.length === 0) {
    return { ok: false, reason: "response did not contain valid JSON" };
  }
  const parsed = schema.parse(candidates[0]);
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

interface OverflowAI {
  getOverflowPatterns: typeof getOverflowPatterns;
  isContextOverflow: typeof isContextOverflow;
}

let overflowAI: Promise<OverflowAI | undefined> | undefined;

function hasOverflowAI(ai: unknown): ai is OverflowAI {
  return (
    isRecord(ai) &&
    typeof ai.getOverflowPatterns === "function" &&
    typeof ai.isContextOverflow === "function"
  );
}

async function loadOverflowAI(): Promise<OverflowAI | undefined> {
  try {
    const ai = await loadHostAI(packageRoot());
    if (hasOverflowAI(ai)) {
      return ai;
    }
  } catch {
    // Bundled hosts may expose pi-ai only through the extension loader.
  }
  const ai = await import("@earendil-works/pi-ai").catch(() => undefined);
  return hasOverflowAI(ai) ? ai : undefined;
}

// The raw patterns omit Pi's rate-limit exclusions. Bedrock also exposes
// "ThrottlingException: Too many tokens" before Pi formats the error.
const transientError =
  /ThrottlingException|^(?:Throttling error|Service unavailable):|rate limit|too many requests/iu;

function overflowText(ai: OverflowAI | undefined, reason: string, code = ""): boolean {
  const patterns = [...(ai?.getOverflowPatterns() ?? []), ...REVIEWER_OVERFLOWS];
  return (
    !transientError.test(reason) &&
    !transientError.test(code) &&
    patterns.some((pattern) => pattern.test(reason) || pattern.test(code))
  );
}

export async function oversizedRequest(failure: string | AssistantMessage): Promise<boolean> {
  overflowAI ??= loadOverflowAI();
  const ai = await overflowAI;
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
): model is Model<"openai-responses" | "azure-openai-responses"> {
  return model.api === "openai-responses" || model.api === "azure-openai-responses";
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

export async function requestReviewer(
  candidate: SkepticCandidate,
  input: ReviewerInput,
  { systemPrompt, tool, prompt }: { systemPrompt: string; tool: Tool; prompt: ReviewerPrompt },
): Promise<AssistantMessage> {
  const { prefix, tail } = prompt;
  const suffix = tail === "" ? "" : "\n\n" + tail;
  const { model } = candidate;
  const { onPayload, ...cache } = reviewerCacheOptions(model, input, prompt.sharedPrefixLength);
  const split = onPayload !== undefined && suffix !== "";
  const start = performance.now();
  input.measurement?.attempt(`${model.provider}/${model.id}`, resolvedThinking(candidate));
  try {
    const message = await input.modelRegistry
      .streamSimple(
        model,
        {
          systemPrompt,
          tools: [tool],
          messages: [
            {
              role: "user",
              content: split
                ? [
                    { type: "text", text: prefix },
                    { type: "text", text: suffix },
                  ]
                : prefix + suffix,
              timestamp: Date.now(),
            },
          ],
        },
        {
          maxRetries: REVIEWER_REQUEST_MAX_RETRIES,
          cacheRetention: "short",
          ...cache,
          ...(split ? { onPayload } : {}),
          ...(candidate.thinking !== undefined && model.reasoning
            ? { reasoning: candidate.thinking }
            : {}),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
      )
      .result();
    input.measurement?.record(message);
    return message;
  } finally {
    recordInference(input.measurement, start);
  }
}
