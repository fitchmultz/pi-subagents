import { setTimeout as delay } from "node:timers/promises";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type {
  AgentBeforeSettleEvent,
  AgentBeforeSettleEventResult,
  AgentSession,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Launch } from "./contracts.ts";
import { loadHostAI } from "./host.ts";
import { deadlineExceeded } from "./persistent.ts";

function interruptedRequest(event: AgentBeforeSettleEvent, session: AgentSession) {
  if (event.outcome !== "error" || event.continue) {
    return;
  }
  const failed = session.messages.findLast((message) => message.role === "assistant");
  if (failed?.stopReason !== "error" || deadlineExceeded(failed)) {
    return;
  }
  const { llmMessages, contextEntries } = event.context;
  const index = contextEntries.findLastIndex(({ messages }) => messages.includes(failed));
  const targetId = contextEntries[index]?.sourceEntry.id;
  if (
    targetId === undefined ||
    event.entries.some((entry) => entry.type === "context_edit" && entry.targetId === targetId)
  ) {
    return;
  }
  const remaining = llmMessages.filter((message) => message !== failed);
  if (
    remaining.at(-1)?.role === "assistant" ||
    !remaining.some((message) => message.role !== "system")
  ) {
    return;
  }
  const predecessor = contextEntries.slice(0, index).findLast(({ messages }) => messages.length > 0)
    ?.sourceEntry.id;
  return { failed, targetId, predecessor };
}

function isRetryable(
  ai: Awaited<ReturnType<typeof loadHostAI>>,
  session: AgentSession,
  failed: AssistantMessage,
): boolean {
  const { isContextOverflow, isRetryableAssistantError } = ai;
  const model =
    session.modelRuntime.getPhysicalModel(failed.provider, failed.model) ?? session.model;
  return (
    typeof isContextOverflow === "function" &&
    typeof isRetryableAssistantError === "function" &&
    Reflect.apply(isContextOverflow, undefined, [failed, model?.contextWindow ?? 0]) !== true &&
    Reflect.apply(isRetryableAssistantError, undefined, [failed]) === true
  );
}

export function createTurnRecovery({
  launch,
  session,
  signal: stopping,
  onBackoff,
}: {
  readonly launch: Pick<Launch, "sdk">;
  readonly session: AgentSession;
  readonly signal: AbortSignal;
  readonly onBackoff: (
    backoff:
      | { readonly controller: AbortController; readonly failed: AssistantMessage }
      | undefined,
  ) => void;
}): (
  event: AgentBeforeSettleEvent,
  ctx: ExtensionContext,
) => Promise<AgentBeforeSettleEventResult | undefined> {
  let ai: ReturnType<typeof loadHostAI> | undefined;
  let anchor: string | undefined;
  let retries = 0;

  return async (event, ctx) => {
    const activity = ctx.signal;
    const signal = activity === undefined ? stopping : AbortSignal.any([stopping, activity]);
    const preempted = (abort: AbortSignal) => abort.aborted || session.agent.hasQueuedMessages();
    const settings = session.settingsManager.getRetrySettings();
    if (preempted(signal) || !settings.enabled || settings.maxRetries <= 0) {
      return;
    }
    const request = interruptedRequest(event, session);
    if (request === undefined) {
      return;
    }
    const { failed, targetId, predecessor } = request;
    const hostAI = await (ai ??= loadHostAI(launch.sdk));
    const { retryDelayMs } = hostAI;
    if (
      typeof retryDelayMs !== "function" ||
      preempted(signal) ||
      !isRetryable(hostAI, session, failed)
    ) {
      return;
    }

    if (predecessor !== anchor) {
      anchor = predecessor;
      retries = 0;
    }
    // Native retries for this request are exhausted at this boundary.
    const ms: unknown = Reflect.apply(retryDelayMs, undefined, [
      settings,
      settings.maxRetries + ++retries,
      Reflect.get(failed, "recoveryDurationMs"),
    ]);
    if (typeof ms !== "number") {
      return;
    }
    const backoff = new AbortController();
    const waiting = AbortSignal.any([signal, backoff.signal]);
    try {
      onBackoff({ controller: backoff, failed });
      await delay(ms, undefined, { signal: waiting });
    } catch (error) {
      if (!waiting.aborted) {
        throw error;
      }
    } finally {
      onBackoff(undefined);
    }
    if (preempted(waiting)) {
      return;
    }

    // Pi commits the omission before continuing the same session; the raw
    // failed attempt, assignment, and completed tool results stay in the journal.
    return {
      entries: [...event.entries, { type: "context_edit", targetId, replacement: null }],
      continue: true,
    };
  };
}
