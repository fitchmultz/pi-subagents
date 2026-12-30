import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import { mutatingTool, type Documents } from "./state.ts";
import { mainOnly } from "./tool-core.ts";
import type {
  DurableExtension,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
} from "./types.ts";

export function hooks(
  p: SubagentsDurablePrimitives,
  docs: Documents,
  plan: SubagentsCompositionPlan,
  options: SubagentsDurableOptions,
): Pick<DurableExtension, "hooks" | "sections"> {
  const blocked = mainOnly(plan, options);
  const gate = p.hook(p.ToolTask, {
    async beforeTool(call, api, context) {
      const child = (await api.snapshot(docs.member, api.conversationId, context))?.child;
      if (child === undefined) {
        return;
      }
      if (blocked.has(call.name)) {
        return { block: `${call.name} is for main conversations only` };
      }
      if (child.readOnly && mutatingTool(call.name, call.arguments["op"])) {
        return { block: `${call.name} cannot edit in a read-only child` };
      }
      return;
    },
  });
  const section = p.section(
    "fitchmultz_subagents",
    async ({ conversationId, read, agent }, context) => {
      const offered = new Set(agent?.tools.map((tool) => tool.name) ?? []);
      const child = (await read.snapshot(docs.member, conversationId, context))?.child;
      if (child === undefined) {
        const parts: string[] = [];
        if (offered.has(plan.toolNames.delegate)) {
          parts.push(`Delegate with ${plan.toolNames.delegate}. Results arrive automatically.`);
        }
        const hasRuns = offered.has(plan.toolNames.agentRuns);
        const hasIntercom = offered.has(plan.toolNames.intercom);
        if (hasRuns && hasIntercom) {
          parts.push(
            `Use ${plan.toolNames.agentRuns} for follow-up and ${plan.toolNames.intercom} for peer messages.`,
          );
        } else if (hasRuns) {
          parts.push(`Use ${plan.toolNames.agentRuns} for follow-up.`);
        } else if (hasIntercom) {
          parts.push(`Use ${plan.toolNames.intercom} for peer messages.`);
        }
        return parts.length === 0 ? undefined : parts.join(" ");
      }
      if (!offered.has(plan.toolNames.intercom)) {
        return;
      }
      return `You are ${child.name}, a ${child.readOnly ? "read-only " : ""}child. Report your result in your answer. Use ${plan.toolNames.intercom} for peer messages.`;
    },
    { tag: true },
  );
  return {
    hooks: [gate],
    sections: [section],
  };
}
