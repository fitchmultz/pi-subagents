import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";

export type PromptDisposition = "started" | "handled";
interface NativeTurnHandlers {
  readonly onStarted: () => void;
  readonly onSettled: () => void;
  readonly refreshUsage: () => void;
}

export interface NativeTurnObserver {
  close: () => void;
  readonly busy: boolean;
  watch: (next: NativeTurnHandlers) => () => void;
  waiting: () => Promise<void> | undefined;
}

export function observeNativeTurn(
  session: AgentSession,
  wake: () => void,
  stopping: () => boolean,
): NativeTurnObserver {
  let settled: PromiseWithResolvers<undefined> | undefined;
  let turnWait: PromiseWithResolvers<undefined> | undefined;
  let activeTurns = 0;
  let handlers: NativeTurnHandlers | undefined;
  const agent = session.agent;
  const agentPrompt = agent.prompt.bind(agent);
  const guardedAgentPrompt: typeof agent.prompt = async (
    input: string | AgentMessage | AgentMessage[],
    images?: ImageContent[],
  ) => {
    if (stopping()) {
      throw new DOMException(
        "Delegated prompt stopped before the native run started.",
        "AbortError",
      );
    }
    if (typeof input === "string") {
      return agentPrompt(input, images);
    }
    return agentPrompt(input);
  };
  agent.prompt = guardedAgentPrompt;
  const beginTurn = (): void => {
    activeTurns++;
  };
  const endTurn = (): void => {
    activeTurns--;
    if (activeTurns === 0) {
      turnWait?.resolve(undefined);
      turnWait = undefined;
    }
    wake();
  };
  // Both hosts await every deferred settlement action inside the outer run's
  // finally block, so tracking all three public turn entry points holds
  // admission through preflight, runs, settlement, and deferred actions.
  const wrapTurn = async (run: () => Promise<void>): Promise<void> => {
    beginTurn();
    try {
      await run();
    } finally {
      endTurn();
    }
  };
  const prompt = session.prompt.bind(session);
  const sendCustomMessage = session.sendCustomMessage.bind(session);
  const sendUserMessage = session.sendUserMessage.bind(session);
  const observedPrompt: typeof session.prompt = (...args) => wrapTurn(() => prompt(...args));
  const observedSendCustomMessage: typeof session.sendCustomMessage = (message, options) =>
    wrapTurn(() => sendCustomMessage(message, options));
  const observedSendUserMessage: typeof session.sendUserMessage = (content, options) =>
    wrapTurn(() => sendUserMessage(content, options));
  session.prompt = observedPrompt;
  session.sendCustomMessage = observedSendCustomMessage;
  session.sendUserMessage = observedSendUserMessage;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "agent_start") {
      settled ??= Promise.withResolvers<undefined>();
      handlers?.onStarted();
    } else if (event.type === "tool_execution_start" || event.type === "turn_end") {
      // Both hosts persist after message_end. Refresh before a long tool or a background wait.
      handlers?.refreshUsage();
    } else if (event.type === "agent_settled") {
      handlers?.onSettled();
      settled?.resolve(undefined);
      settled = undefined;
      wake();
    }
  });
  return {
    close(): void {
      unsubscribe();
      if (agent.prompt === guardedAgentPrompt) {
        Reflect.deleteProperty(agent, "prompt");
      }
      for (const [key, value] of [
        ["prompt", observedPrompt],
        ["sendCustomMessage", observedSendCustomMessage],
        ["sendUserMessage", observedSendUserMessage],
      ] as const) {
        if (Reflect.get(session, key) === value) {
          Reflect.deleteProperty(session, key);
        }
      }
    },
    get busy(): boolean {
      return !session.isIdle || settled !== undefined || activeTurns > 0;
    },
    watch(next: NativeTurnHandlers): () => void {
      handlers = next;
      return () => {
        if (handlers === next) {
          handlers = undefined;
        }
      };
    },
    // Join an active native turn via session.waitForIdle() first, then hold
    // through agent_settled and any deferred turn preflight/settlement work.
    waiting: (): Promise<void> | undefined => {
      if (!session.isIdle) {
        return session.waitForIdle();
      }
      if (settled !== undefined) {
        return settled.promise;
      }
      if (activeTurns > 0) {
        turnWait ??= Promise.withResolvers<undefined>();
        return turnWait.promise;
      }
      return;
    },
  };
}
