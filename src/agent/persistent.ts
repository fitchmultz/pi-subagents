import type { AgentSession, SessionContext } from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray, recordAt } from "../shared/unknown.ts";
import type { Launch, ProcessIdentity } from "./contracts.ts";
import type { loadSDK } from "./host.ts";

const HOST_REQUIRED =
  "persistent: true requires Fitch Pi persistent mode support on the active host.";

export interface ReasoningModel {
  readonly id: string;
  readonly provider: string;
  readonly api: string;
  readonly compat?: object | undefined;
}

function advertisesPersistentMode(model: ReasoningModel): boolean {
  return Reflect.get(model.compat ?? {}, "supportsPersistentMode") === true;
}

/** Keep the child's loaded model identity and capability, never provider secrets. */
export function reasoningSnapshot(model: ReasoningModel): NonNullable<ProcessIdentity["model"]> {
  return {
    provider: model.provider,
    id: model.id,
    api: model.api,
    compat: { supportsPersistentMode: advertisesPersistentMode(model) },
  };
}

export function assertReasoningChoice(
  input: { persistent?: boolean | undefined; thinking?: string | undefined },
  inherited = false,
): void {
  if (input.thinking === undefined || !(input.persistent ?? inherited)) {
    return;
  }
  const hint =
    input.persistent === true
      ? "omit thinking so persistent mode manages reasoning"
      : "pass persistent: false to select fixed thinking";
  throw new Error(
    `persistent: true cannot be combined with thinking (received "${input.thinking}"); ${hint}.`,
  );
}

export function assertPersistentModel(
  sdk: Awaited<ReturnType<typeof loadSDK>>,
  ai: object,
  model: ReasoningModel,
): void {
  const supports: unknown = Reflect.get(ai, "supportsPersistentMode");
  const advertised = advertisesPersistentMode(model);
  if (
    (typeof supports !== "function" && !advertised) ||
    typeof Reflect.get(sdk.AgentSession.prototype, "setPersistent") !== "function"
  ) {
    throw new Error(HOST_REQUIRED);
  }
  if (
    !advertised ||
    (typeof supports === "function" && Reflect.apply(supports, ai, [model]) !== true)
  ) {
    throw new Error(
      `${model.provider}/${model.id} does not support persistent mode; use model: "chatgpt-rotate/gpt-6.3-astra".`,
    );
  }
}

function replaysDeadline(message: object): boolean {
  const timing = recordAt(message, "openaiResponsesReplay")?.timingItems;
  return (
    isUnknownArray(timing) &&
    timing.some((entry) => recordAt(entry, "item")?.type === "reasoning_deadline")
  );
}

/** Only the projected context counts: compaction or branch selection may remove a deadline. */
export function hasHostedDeadline(
  ai: object,
  model: ReasoningModel,
  messages: Readonly<SessionContext["messages"]>,
): boolean {
  const history: unknown = Reflect.get(ai, "persistentHistory");
  if (typeof history === "function") {
    return Reflect.apply(history, ai, [model, messages]) === "hosted";
  }
  const matches = (item: unknown) =>
    isRecord(item) &&
    item.provider === model.provider &&
    item.model === model.id &&
    item.api === model.api;
  return messages.some((message) => {
    if (message.role === "system") {
      const windows: unknown = Reflect.get(message, "hostedPersistentModels");
      return isUnknownArray(windows) && windows.some(matches);
    }
    if (
      message.role !== "assistant" ||
      !matches(message) ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    ) {
      return false;
    }
    return (
      message.providerThinkingLevel === "persistent" ||
      Reflect.get(message, "persistentDeadline") !== undefined ||
      replaysDeadline(message)
    );
  });
}

export function assertFixedMode(hostedDeadline: boolean): void {
  if (hostedDeadline) {
    throw new Error(
      'This context has a hosted reasoning deadline; pass persistent: true or start a new child with context: "fresh".',
    );
  }
}

export function assertLaunchModel(
  launch: Pick<Launch, "provider" | "model">,
  model: Pick<ReasoningModel, "provider" | "id"> | undefined,
): void {
  if (model?.provider !== launch.provider || model.id !== launch.model) {
    throw new Error("Continuation model snapshot changed unexpectedly.");
  }
}

export function deadlineExceeded(message: { rawStopReason?: string }): boolean {
  return message.rawStopReason === "incomplete.reasoning_deadline_exceeded";
}

function hasExhaustedDeadline(session: AgentSession): boolean {
  const model = session.model;
  const last = session.messages.findLast(
    (message) =>
      message.role === "assistant" &&
      message.provider === model?.provider &&
      message.model === model.id &&
      message.api === model.api &&
      message.stopReason !== "aborted" &&
      message.stopReason !== "error",
  );
  return last?.role === "assistant" && deadlineExceeded(last);
}

function renewalMethod(session: AgentSession) {
  const renew: unknown = Reflect.get(session, "queuePersistentDeadlineRenewal");
  if (typeof renew !== "function") {
    throw new Error(
      "This Pi host cannot renew the expired persistent deadline; start a fresh child.",
    );
  }
  return renew;
}

/** Reject an unsupported host before prompt admission without reserving its next request. */
export function assertDeadlineRenewable(session: AgentSession): void {
  if (hasExhaustedDeadline(session)) {
    renewalMethod(session);
  }
}

/** Only the admitted prompt owns the next request. Recheck the projected history
 * after input hooks, competing wakes and pre-prompt compaction. */
export function renewExhaustedDeadline(session: AgentSession): void {
  if (hasExhaustedDeadline(session)) {
    Reflect.apply(renewalMethod(session), session, []);
  }
}

/** A resumed journal or resident actor may still be in the predecessor's mode. */
export function applyPersistentMode(session: AgentSession, persistent: boolean): void {
  const active: unknown = Reflect.get(session, "persistent");
  if (!persistent && active !== true) {
    return;
  }
  const setPersistent: unknown = Reflect.get(session, "setPersistent");
  if (typeof setPersistent !== "function") {
    throw new Error(HOST_REQUIRED);
  }
  if (persistent !== active) {
    Reflect.apply(setPersistent, session, [persistent]);
    if (Reflect.get(session, "persistent") !== persistent) {
      throw new Error(HOST_REQUIRED);
    }
  }
}
