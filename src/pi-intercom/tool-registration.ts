import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { IntercomTools } from "./tools.ts";
import { intercomSchema } from "./tool-schemas.ts";
import type { CompactCards } from "../shared/compact-cards.ts";

export function registerIntercomTools(
  pi: ExtensionAPI,
  tools: Readonly<Pick<IntercomTools, "execute">>,
  compactCards?: CompactCards,
): void {
  compactCards?.registerCompactMessages(pi, ["intercom_message", "subagent-human-message"]);
  pi.registerTool({
    name: "intercom",
    label: "Intercom",
    description:
      "Message connected local, cross-device (`@device`), Antigravity (`agy`), Claude Code (`claude`), and Codex (`codex`) peers on Intercom. Send requests steering: it wakes dormant or idle peers and steers busy peers at their next tool boundary. Delivery waits through prompt preparation or standalone compaction. Do not send acknowledgements: a send wakes an idle peer. List shows mains with target IDs, git repo/branch, optional workingOn claims, and counts children (`device` lists mains on other devices; `to` filters by name or ID). Claim sets or clears (empty message) your 1-line workingOn note in list without waking peers. Status shows connection and inbound queue. Last pages a local peer's last completed response without waking it; skip peers marked no last reader. Broker acceptance is not recipient persistence, consumption or completion.",
    parameters: intercomSchema,
    ...(compactCards !== undefined ? { renderResult: compactCards.renderCompactResult } : {}),
    async execute(...[, params, signal, , ctx]) {
      const result = await tools.execute(params, signal, ctx);
      return { ...result, content: [...result.content], details: result.details };
    },
  });
}
