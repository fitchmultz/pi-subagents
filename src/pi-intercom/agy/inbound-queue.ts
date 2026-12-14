import { InboundQueue, type InboundQueueCallbacks } from "../harness/inbound-queue.ts";
import { normalizeLine } from "../message-format.ts";

export { InboundQueue as AgyInboundQueue, type InboundQueueCallbacks };

export interface AgyHookInput {
  readonly hookEventName?: string | undefined;
  readonly conversationId?: string | undefined;
  readonly cwd?: string | undefined;
  readonly workspacePaths?: readonly string[] | undefined;
  readonly transcriptPath?: string | undefined;
  readonly modelName?: string | undefined;
  readonly toolName?: string | undefined;
  readonly terminationReason?: string | undefined;
  readonly fullyIdle?: boolean | undefined;
}

export type AgyHookResponse =
  | { readonly decision: "allow" }
  | { readonly decision: "continue"; readonly reason: string }
  | {
      readonly injectSteps: readonly {
        readonly systemMessage: { readonly systemMessage: string };
      }[];
    }
  | Readonly<Record<string, never>>;

export function applyHookTransition(
  input: AgyHookInput,
  queue: InboundQueue,
): { readonly status?: string | undefined; readonly response: AgyHookResponse } {
  const event = input.hookEventName ?? "";
  switch (event) {
    case "SessionStart":
      return { status: "working", response: {} };
    case "PreInvocation":
    case "PostInvocation": {
      const queued = queue.drain();
      return {
        status: "working",
        response:
          queued === undefined
            ? {}
            : { injectSteps: [{ systemMessage: { systemMessage: queued } }] },
      };
    }
    case "PreToolUse": {
      const toolName = normalizeLine(input.toolName);
      return {
        status: toolName === undefined ? "working" : `tool: ${toolName}`,
        response: { decision: "allow" },
      };
    }
    case "PostToolUse":
      return { status: "working", response: {} };
    case "Stop": {
      const queued = input.terminationReason === "USER_CANCELED" ? undefined : queue.drain();
      if (queued !== undefined) {
        return { status: "working", response: { decision: "continue", reason: queued } };
      }
      return { status: "idle", response: {} };
    }
    default:
      return { response: {} };
  }
}
