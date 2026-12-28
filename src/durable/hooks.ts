import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import { assistantText, isPrimaryActive, type Documents } from "./state.ts";
import type { Tasks } from "./tasks.ts";
import { edits, mainOnly } from "./tools.ts";
import type {
  Cursor,
  DurableExtension,
  DurableContext,
  Entry,
  HookApi,
  HookHandlers,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
} from "./types.ts";

function failed(entry: Entry) {
  return (
    entry.model?.some((message) => message.role === "toolResult" && message.isError === true) ===
    true
  );
}
// Generation hooks have a read-only API. The transcript is already the durable error
// ledger, including across tool rounds, generation task replacements, and crashes.
async function evidence(
  p: SubagentsDurablePrimitives,
  api: HookApi,
  context: DurableContext,
  first: number | undefined,
) {
  const errors: number[] = [];
  if (first === undefined) {
    return errors;
  }
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries({ minEntryId: first }, 64, cursor, context);
    for (const entry of page.items) {
      if (entry.kind === p.ToolResultEntry.kind && failed(entry)) {
        errors.push(entry.id);
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return errors.reverse();
}
export function hooks(
  p: SubagentsDurablePrimitives,
  docs: Documents,
  tasks: Tasks,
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
      const notes =
        call.name === "notes" && (call.arguments.op === "write" || call.arguments.op === "append");
      if (child.readOnly && (edits.has(call.name) || notes)) {
        return { block: `${call.name} cannot edit in a read-only child` };
      }
      return;
    },
  });
  const handlers: HookHandlers = {};
  async function reviewTarget(api: HookApi, context: DurableContext) {
    const child = (await api.snapshot(docs.member, api.conversationId, context))?.child;
    if (child === undefined) {
      return;
    }
    const group = await api.snapshot(docs.group, child.parentId, context);
    const run = group?.runs[child.latestRunId];
    const live = (await api.snapshot(p.LiveDoc, api.conversationId, context))?.run;
    if (run?.status !== "running" || !isPrimaryActive(live, run.submissionId)) {
      return;
    }
    return { runId: run.runId, parentId: child.parentId, first: live?.first };
  }
  const { review, reviewAfterTools } = options;
  if (review !== undefined) {
    handlers.onYield = async (answer, api, context) => {
      const child = await reviewTarget(api, context);
      if (child === undefined) {
        return;
      }
      const { runId } = child;
      const result = await review(
        {
          stage: "yield",
          runId,
          conversationId: api.conversationId,
          answer: assistantText(answer),
          toolErrors: await evidence(p, api, context, child.first),
        },
        context,
      );
      if (result === undefined) {
        return;
      }
      return {
        kind: "tasks",
        tasks: [
          p.hookTask(tasks.checkpoint, {
            stage: "yield",
            parentId: child.parentId,
            runId,
            prompt: result.prompt,
          }),
        ],
      };
    };
  }
  if (reviewAfterTools !== undefined) {
    handlers.afterTools = async (_assistant, results, api, context) => {
      const child = await reviewTarget(api, context);
      if (child === undefined) {
        return;
      }
      const { runId } = child;
      const toolErrors: number[] = [];
      for (const id of results) {
        const entry = await api.entry(p.ToolResultEntry, id, context);
        if (entry !== undefined && failed(entry)) {
          toolErrors.push(id);
        }
      }
      const result = await reviewAfterTools(
        { stage: "afterTools", runId, conversationId: api.conversationId, answer: "", toolErrors },
        context,
      );
      if (result === undefined) {
        return;
      }
      return {
        tasks: [
          p.hookTask(tasks.checkpoint, {
            stage: "afterTools",
            parentId: child.parentId,
            runId,
            prompt: result.prompt,
          }),
        ],
      };
    };
  }
  const section = p.section(
    "fitchmultz_subagents",
    async ({ conversationId, read }, context) => {
      const child = (await read.snapshot(docs.member, conversationId, context))?.child;
      if (child === undefined) {
        return `Delegate with ${plan.toolNames.delegate}. Results arrive automatically. Use ${plan.toolNames.agentRuns} for follow-up and ${plan.toolNames.intercom} for peer messages.`;
      }
      return `You are ${child.name}, a ${child.readOnly ? "read-only " : ""}child. Report your result in your answer. Use ${plan.toolNames.intercom} for peer messages.`;
    },
    { tag: true },
  );
  return {
    hooks: Object.keys(handlers).length === 0 ? [gate] : [gate, p.hook(p.GenerationTask, handlers)],
    sections: [section],
  };
}
