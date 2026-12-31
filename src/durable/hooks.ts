import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import { isLatest, mutatingTool, type Documents, type Run } from "./state.ts";
import { mainOnly } from "./tool-core.ts";
import type {
  DurableExtension,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
} from "./types.ts";

function ownsRetryGeneration(run: Run, opener: number): boolean {
  if (run.status === "pending") {
    // Dispatch records the transferred message before it admits the successor's primary.
    return run.beforeSubmission?.submissionId === opener;
  }
  // A placed steer can share a host-started generation without owning it.
  return (
    run.status === "running" &&
    (run.submissionId === opener ||
      run.secondary?.some((item) => item.submissionId === opener) === true)
  );
}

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
  const retry = p.hook(p.GenerationTask, {
    async onRetryExhausted(_, api, context) {
      const { conversationId, taskId } = api;
      const child = (await api.snapshot(docs.member, conversationId, context))?.child;
      if (child === undefined) {
        return;
      }
      const live = (await api.snapshot(p.LiveDoc, conversationId, context))?.run;
      if (live?.taskId !== taskId) {
        return;
      }
      const [opener] = live.inputs;
      if (opener === undefined) {
        return;
      }
      const group = await api.snapshot(docs.group, child.parentId, context);
      if (group === undefined) {
        return;
      }
      const run = group.runs[child.latestRunId];
      if (run === undefined || run.conversationId !== conversationId || !isLatest(group, run)) {
        return;
      }
      if (ownsRetryGeneration(run, opener)) {
        return { retry: true };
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
          parts.push(
            `Delegate with ${plan.toolNames.delegate}. Each child's final reply arrives automatically as its report.`,
          );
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
      const role = `You are ${child.name}, a ${child.readOnly ? "read-only " : ""}child. Your final reply is your report and reaches your parent automatically, even if you sent updates.`;
      return offered.has(plan.toolNames.intercom)
        ? `${role} Use ${plan.toolNames.intercom} for peer messages.`
        : role;
    },
    { tag: true },
  );
  return {
    hooks: [gate, retry],
    sections: [section],
  };
}
