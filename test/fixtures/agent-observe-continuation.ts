import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { createFauxCore, createProvider, fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function userText(message: AgentMessage | undefined): string | undefined {
  if (message?.role !== "user") {
    return;
  }
  return typeof message.content === "string"
    ? message.content
    : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");
}

export default function fixture(pi: ExtensionAPI): void {
  const child = process.env["PI_INTERCOM_PARENT_SESSION_ID"] !== undefined;
  const core = createFauxCore({
    provider: "observe-continuation",
    models: [{ id: "native-observe", reasoning: false }],
  });
  core.setResponses(
    Array.from({ length: 10 }, () => (context) => {
      const last = userText(context.messages.at(-1));
      if (child) {
        if (context.messages.some((message) => userText(message) === "UNRELATED_ASSIGNMENT")) {
          return fauxAssistantMessage("UNRELATED_FAILURE_REPORT", {
            stopReason: "error",
            errorMessage: "Unrelated work did not complete",
          });
        }
        return context.messages.some((message) => userText(message) === "RETRY_ASSIGNMENT")
          ? fauxAssistantMessage("RETRY_SUCCEEDED")
          : fauxAssistantMessage("FIRST_ATTEMPT_REPORT", {
              stopReason: "error",
              errorMessage: "First attempt did not complete",
            });
      }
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
