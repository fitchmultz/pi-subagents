import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import { assistantText, edits, isPrimaryActive, type Documents } from "./state.ts";
import type { Tasks } from "./tasks.ts";
import { mainOnly } from "./tools.ts";
import type {
  Cursor,
  DurableExtension,
  DurableContext,
  Entry,
  EntryQuery,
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
async function* newestFirst(
  api: HookApi,
  context: DurableContext,
  query: Omit<EntryQuery, "conversationId">,
) {
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(query, 64, cursor, context);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}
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
  for await (const entry of newestFirst(api, context, { minEntryId: first })) {
    if (entry.kind === p.ToolResultEntry.kind && failed(entry)) {
      errors.push(entry.id);
    }
  }
  return errors.reverse();
}

async function reachedStreak(
  p: SubagentsDurablePrimitives,
  api: HookApi,
  context: DurableContext,
  minEntryId: number,
  assistant: number,
  threshold: number,
) {
  // The current failing round is already committed. Count it once, then scan only older turns.
  if (assistant < minEntryId) {
    return false;
  }
  if (threshold === 1) {
    return true;
  }
  let streak = 1;
  let turnFailed: boolean | undefined;
  for await (const entry of newestFirst(api, context, { minEntryId, maxEntryId: assistant - 1 })) {
    if (entry.kind === p.ToolResultEntry.kind) {
      turnFailed ||= failed(entry);
    } else if (entry.kind === p.AssistantEntry.kind && turnFailed !== undefined) {
      if (!turnFailed) {
        return false;
      }
      streak += 1;
      if (streak === threshold) {
        return true;
      }
      turnFailed = undefined;
    }
  }
  return false;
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
    return {
      runId: run.runId,
      parentId: child.parentId,
      first: live?.first,
      lastErrorCheckpointEntryId: run.lastErrorCheckpointEntryId,
    };
  }
  const { hostAdapters, toolErrorStreak: fallback = 3 } = options;
  function toolReview() {
    const live = hostAdapters?.();
    const reviewAfterTools = live?.reviewAfterTools ?? options.reviewAfterTools;
    const threshold = live?.toolErrorStreak;
    const toolErrorStreak =
      threshold === false ||
      (threshold !== undefined && Number.isInteger(threshold) && threshold > 0)
        ? threshold
        : fallback;
    return toolErrorStreak === false && reviewAfterTools === undefined
      ? undefined
      : { reviewAfterTools, toolErrorStreak };
  }
  if (hostAdapters !== undefined || options.review !== undefined) {
    handlers.onYield = async (answer, api, context) => {
      const review = hostAdapters?.()?.review ?? options.review;
      if (review === undefined) {
        return;
      }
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
  if (hostAdapters !== undefined || options.reviewAfterTools !== undefined || fallback !== false) {
    handlers.afterTools = async (assistant, results, api, context) => {
      const current = toolReview();
      if (current === undefined) {
        return;
      }
      const { reviewAfterTools, toolErrorStreak } = current;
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
          if (reviewAfterTools === undefined) {
            break;
          }
        }
      }
      const result = await reviewAfterTools?.(
        { stage: "afterTools", runId, conversationId: api.conversationId, answer: "", toolErrors },
        context,
      );
      const target = { stage: "afterTools", parentId: child.parentId, runId } as const;
      if (result !== undefined) {
        return { tasks: [p.hookTask(tasks.checkpoint, { ...target, prompt: result.prompt })] };
      }
      if (toolErrorStreak === false || toolErrors.length === 0 || child.first === undefined) {
        return;
      }
      const first = Math.max(child.first, (child.lastErrorCheckpointEntryId ?? 0) + 1);
      if (!(await reachedStreak(p, api, context, first, assistant, toolErrorStreak))) {
        return;
      }
      return {
        tasks: [
          p.hookTask(tasks.checkpoint, {
            ...target,
            prompt: `${toolErrorStreak} consecutive turns reported tool errors.`,
            afterEntryId: Math.max(...results),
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
