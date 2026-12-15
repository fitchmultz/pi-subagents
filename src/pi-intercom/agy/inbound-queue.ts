import type { HookDispatchOutcome } from "../harness/daemon-protocol.ts";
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

export function applyHookTransition(
  input: AgyHookInput,
  queue: InboundQueue,
): HookDispatchOutcome & { readonly status?: string } {
  const event = input.hookEventName ?? "";
  switch (event) {
    case "SessionStart":
      return { status: "working", response: {} };
    case "PreInvocation":
    case "PostInvocation": {
      const batch = queue.take();
      if (!batch) {
        return { status: "working", response: {} };
      }
      return {
        status: "working",
        batch,
        response: { injectSteps: [{ systemMessage: { systemMessage: batch.text } }] },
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
      const batch =
        input.terminationReason === "USER_CANCELED" ? undefined : queue.take({ requireWake: true });
      if (batch !== undefined) {
        return { status: "working", batch, response: { decision: "continue", reason: batch.text } };
      }
      return { status: "idle", response: {} };
    }
    default:
      return { response: {} };
  }
}
