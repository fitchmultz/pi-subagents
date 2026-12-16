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
      "Message local, `@device`, `agy`, `claude`, and `codex` peers. `list`: mains + child count (filter with `to`/`children`/`device`). `send`: wakes idle or steers busy peers (waits through prep/compaction); never send acknowledgements; acceptance ≠ delivery/completion. `last`: page local peer's last reply without waking (skip `no last reader`). `claim`: set/clear 1-line `workingOn` note. `status`: connection & queue.",
    parameters: intercomSchema,
    ...(compactCards !== undefined ? { renderResult: compactCards.renderCompactResult } : {}),
    async execute(...[, params, signal, , ctx]) {
      const result = await tools.execute(params, signal, ctx);
      return { ...result, content: [...result.content], details: result.details };
    },
  });
}
