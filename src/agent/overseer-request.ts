import type {
  Api,
  AssistantMessage,
  Context,
  Model,
  ModelsSimpleStreamOptions,
  ThinkingLevel,
  Tool,
} from "@earendil-works/pi-ai";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { recordPhase } from "./timing.ts";

export interface SkepticModelRegistry {
  readonly getAvailable: () => readonly Model<Api>[];
  readonly find: (provider: string, modelId: string) => Model<Api> | undefined;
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

export interface ReviewerPrompt {
  readonly prefix: string;
  readonly tail: string;
}

const OVERFLOW =
  /\b(?:(?:input|prompt)(?:[ _-]is)?[ _-]too[ _-]long|context[ _-]length[ _-]exceeded|(?:input|request) exceeds (?:the )?(?:maximum )?context (?:length|window)|maximum context length is \d+ tokens)\b/iu;

export function oversizedRequest(
  reason: string,
  diagnostics?: AssistantMessage["diagnostics"],
): boolean {
  return (
    OVERFLOW.test(reason) ||
    diagnostics?.some(
      ({ error }) =>
        error !== undefined && (OVERFLOW.test(String(error.code)) || OVERFLOW.test(error.message)),
    ) === true
  );
}

// Pi marks the final user block by default. Move that exact marker (including
// its provider-selected TTL), leaving disabled caches and other payloads alone.
function cacheReviewerPrefix(payload: unknown): unknown {
  if (!isRecord(payload) || !isUnknownArray(payload.messages) || payload.messages.length !== 1) {
    return;
  }
  const [user] = payload.messages;
  if (
    !isRecord(user) ||
    user.role !== "user" ||
    !isUnknownArray(user.content) ||
    user.content.length !== 2
  ) {
    return;
  }
  return moveBreakpoint(payload, user, user.content);
}

function moveBreakpoint(
  payload: Record<string, unknown>,
  user: Record<string, unknown>,
  content: readonly unknown[],
) {
  const [prefix, tail] = content;
  if (
    !isRecord(prefix) ||
    prefix.type !== "text" ||
    !isRecord(tail) ||
    tail.type !== "text" ||
    !isRecord(tail.cache_control)
  ) {
    return;
  }
  const { cache_control, ...rest } = tail;
  return { ...payload, messages: [{ ...user, content: [{ ...prefix, cache_control }, rest] }] };
}

export async function requestReviewer(
  candidate: SkepticCandidate,
  input: { readonly modelRegistry: SkepticModelRegistry; readonly signal: AbortSignal | undefined },
  { systemPrompt, tool, prompt }: { systemPrompt: string; tool: Tool; prompt: ReviewerPrompt },
): Promise<AssistantMessage> {
  const { prefix, tail } = prompt;
  const suffix = tail === "" ? "" : "\n\n" + tail;
  const split = candidate.model.api === "anthropic-messages" && suffix !== "";
  const start = performance.now();
  try {
    return await input.modelRegistry
      .streamSimple(
        candidate.model,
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
          maxRetries: 2,
          ...(split ? { onPayload: cacheReviewerPrefix } : {}),
          ...(candidate.thinking !== undefined && candidate.model.reasoning
            ? { reasoning: candidate.thinking }
            : {}),
          ...(input.signal === undefined ? {} : { signal: input.signal }),
        },
      )
      .result();
  } finally {
    recordPhase("inference", start);
  }
}
