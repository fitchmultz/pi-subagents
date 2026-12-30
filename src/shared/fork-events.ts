import type { Usage } from "@earendil-works/pi-ai";
import type {
  ContextEventResult,
  ContextWithSystemEvent,
  ExtensionAPI,
  ExtensionHandler,
  MessageUpdateEvent,
} from "@earendil-works/pi-coding-agent";

type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };
// Fitch Pi can give read-only listeners a shared transcript instead of a copy.
type BorrowedContext = DeepReadonly<ContextWithSystemEvent>;
export type BorrowedMessages = BorrowedContext["messages"];

interface WorkingSessionSaveEvent {
  type: "working_session_save";
  boundary: "turn" | "settled";
  signal: AbortSignal;
  invalidate: (reason: string) => void;
  appendEntry: (customType: string, data?: unknown) => void;
}

interface BackgroundWork {
  id: string;
  description: string;
  survivesRestart?: boolean;
  cancel: () => Promise<void>;
}

interface SessionUsageSource {
  id: string;
  label: string;
  rows: readonly { provider: string; model: string; usage: Usage }[];
  runs?: number;
  activeRuns?: number;
  partial?: boolean;
  note?: string;
}

// These contracts mirror Fitch Pi's extension overloads. The official SDK does not declare them.
interface ForkEventArgs {
  working_session_save: [
    event: "working_session_save",
    handler: ExtensionHandler<WorkingSessionSaveEvent, { blockers?: string[] }>,
  ];
  background_work: [
    event: "background_work",
    handler: ExtensionHandler<{ type: "background_work" }, { work: BackgroundWork[] }>,
  ];
  session_usage: [
    event: "session_usage",
    handler: ExtensionHandler<
      { type: "session_usage" },
      { sources: readonly SessionUsageSource[] }
    >,
  ];
  message_update: [
    event: "message_update",
    handler: ExtensionHandler<MessageUpdateEvent>,
    options: {
      assistantMessageEventTypes: readonly MessageUpdateEvent["assistantMessageEvent"]["type"][];
    },
  ];
  context_with_system: [
    event: "context_with_system",
    handler: ExtensionHandler<BorrowedContext, DeepReadonly<ContextEventResult>>,
    options: { readOnly: true },
  ];
}

type ForkTurnOn = {
  (...args: ForkEventArgs["message_update"]): void;
  (...args: ForkEventArgs["context_with_system"]): void;
};

type ForkRegistration = ForkEventArgs[keyof ForkEventArgs];

export function registerForkEvent(
  pi: ExtensionAPI,
  ...args: ForkEventArgs["working_session_save"]
): void;
export function registerForkEvent(
  pi: ExtensionAPI,
  ...args: ForkEventArgs["background_work"]
): void;
export function registerForkEvent(pi: ExtensionAPI, ...args: ForkEventArgs["session_usage"]): void;
export function registerForkEvent(pi: ExtensionAPI, ...args: ForkEventArgs["message_update"]): void;
export function registerForkEvent(
  pi: ExtensionAPI,
  ...args: ForkEventArgs["context_with_system"]
): void;
export function registerForkEvent(pi: ExtensionAPI, ...args: ForkRegistration): void;
export function registerForkEvent(pi: ExtensionAPI, ...args: ForkRegistration): void {
  // Official Pi does not emit fork-only events and ignores the extra subscription options.
  Reflect.apply(pi.on.bind(pi), undefined, args);
}

export function turnEvents(pi: ExtensionAPI): { readonly on: ForkTurnOn } {
  return {
    on(...args: ForkEventArgs["message_update" | "context_with_system"]) {
      registerForkEvent(pi, ...args);
    },
  };
}
