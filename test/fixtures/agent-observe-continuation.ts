import type { AgentMessage } from "@earendil-works/pi-agent-core";
import * as ai from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const { contentText, createFauxCore, createProvider, fauxAssistantMessage } = ai;
const projectsSenders = typeof Reflect.get(ai, "projectUserMessage") === "function";

function userText(message: AgentMessage | undefined): string | undefined {
  return message?.role === "user" ? contentText(message.content, "") : undefined;
}

function isSiblingCue(text: string): boolean {
  const inner = projectsSenders
    ? text.match(/^\[extension:pi-subagents\] ([\s\S]*) \[\/extension\]$/u)?.[1]
    : text;
  return inner !== undefined && inner.startsWith("Intercom: ");
}

export default function fixture(pi: ExtensionAPI): void {
  const parent = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  const core = createFauxCore({
    provider: "observe-continuation",
    models: [{ id: "native-observe", reasoning: false }],
  });
  core.setResponses(
    Array.from({ length: 10 }, () => (context) => {
      if (parent !== undefined) {
        const parentPrompt = (prompt: string): string =>
          projectsSenders ? `[parent:${parent}] ${prompt} [/parent]` : prompt;
        const assignment =
          context.messages
            .map(userText)
            .findLast((text) => text !== undefined && !isSiblingCue(text)) ?? "";
        switch (assignment) {
          case parentPrompt("FIRST_ASSIGNMENT"):
            return fauxAssistantMessage("FIRST_ATTEMPT_REPORT", {
              stopReason: "error",
              errorMessage: "First attempt did not complete",
            });
          case parentPrompt("UNRELATED_ASSIGNMENT"):
            return fauxAssistantMessage("UNRELATED_FAILURE_REPORT", {
              stopReason: "error",
              errorMessage: "Unrelated work did not complete",
            });
          case parentPrompt("RETRY_ASSIGNMENT"):
            return fauxAssistantMessage("RETRY_SUCCEEDED");
          default:
            throw new Error(`Unexpected delegated prompt: ${JSON.stringify(assignment)}`);
        }
      }
      const last = userText(context.messages.at(-1));
      const retryId = last?.match(/^retry (\S+)$/u)?.[1];
      if (last === "launch") {
        return fauxAssistantMessage(
          [
            { name: "retry-child", prompt: "FIRST_ASSIGNMENT" },
            { name: "unrelated-child", prompt: "UNRELATED_ASSIGNMENT" },
          ].map((args) => ({
            type: "toolCall",
            id: `launch-${args.name}`,
            name: "delegate",
            arguments: args,
          })),
          { stopReason: "toolUse" },
        );
      }
      if (retryId !== undefined) {
        return fauxAssistantMessage(
          [
            {
              type: "toolCall",
              id: "continue-attempt",
              name: "agent_runs",
              arguments: { action: "continue", id: retryId, prompt: "RETRY_ASSIGNMENT" },
            },
          ],
          { stopReason: "toolUse" },
        );
      }
      return fauxAssistantMessage("Acknowledged");
    }),
  );
  pi.registerProvider(
    createProvider({
      id: core.provider,
      auth: { apiKey: { name: "Observe", resolve: () => Promise.resolve({ auth: {} }) } },
      models: core.models,
      api: { stream: core.stream, streamSimple: core.streamSimple },
    }),
  );
}
