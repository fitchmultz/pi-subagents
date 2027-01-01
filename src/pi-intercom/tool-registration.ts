import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { intercomToolHelp } from "../agent/tool-help.ts";
import type { IntercomTools } from "./tools.ts";
import { intercomSchema } from "./tool-schemas.ts";
import type { CompactCards } from "../shared/compact-cards.ts";
import type { ToolResultLike } from "./runtime-types.ts";

function publishable(result: ToolResultLike) {
  return { ...result, content: [...result.content], details: result.details };
}

export function registerIntercomTools(
  pi: ExtensionAPI,
  tools: Readonly<Pick<IntercomTools, "execute">>,
  compactCards?: CompactCards,
): void {
  compactCards?.registerCompactMessages(pi, ["intercom_message", "subagent-human-message"]);
  pi.registerTool({
    name: "intercom",
    label: "Intercom",
    description: intercomToolHelp,
    parameters: intercomSchema,
    ...(compactCards !== undefined
      ? {
          renderCall: compactCards.renderIntercomCall,
          renderResult: compactCards.renderCompactResult,
        }
      : {}),
    async execute(...[, params, signal, onUpdate, ctx]) {
      return publishable(
        await tools.execute(
          params,
          signal,
          ctx,
          onUpdate === undefined ? undefined : (result) => onUpdate(publishable(result)),
        ),
      );
    },
  });
}
