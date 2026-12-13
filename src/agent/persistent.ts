import type { AgentSession, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { loadSDK } from "./host.ts";

const HOST_REQUIRED =
  "persistent: true requires Fitch Pi persistent mode support on the active host.";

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
  model: NonNullable<ExtensionContext["model"]>,
): void {
  const supports: unknown = Reflect.get(ai, "supportsPersistentMode");
  const advertised = Reflect.get(model.compat ?? {}, "supportsPersistentMode") === true;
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
