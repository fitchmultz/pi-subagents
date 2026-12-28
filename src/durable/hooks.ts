import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import { assistantText, isPrimaryActive, mutatingTool, type Documents } from "./state.ts";
import type { Tasks } from "./tasks.ts";
import { mainOnly } from "./tool-core.ts";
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

function assistantMessage(entry: Entry) {
  return entry.model?.find((message) => message.role === "assistant");
}
function retryNoise(entry: Entry): boolean {
  const message = assistantMessage(entry);
  return (
    message?.isError === true ||
    message?.stopReason === "error" ||
    message?.stopReason === "aborted"
  );
}
function toolTurn(entry: Entry): boolean {
  const message = assistantMessage(entry);
  if (message === undefined || typeof message.content === "string") {
    return false;
  }
  return message.content.some((block) => block.type === "toolCall");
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
    } else if (entry.kind === p.AssistantEntry.kind) {
      if (retryNoise(entry)) {
        continue;
      }
      if (assistantMessage(entry) !== undefined && !toolTurn(entry)) {
        // A completed answer ends the streak, even if an earlier failed turn predates it.
        return false;
      }
      if (turnFailed !== undefined) {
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
      if (child.readOnly && mutatingTool(call.name, call.arguments.op)) {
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
      const marked = await api.commit(async (tx) => {
        const group = await tx.doc(docs.group, child.parentId);
        const run = group.runs[runId];
        if (run?.status !== "running") {
          return false;
        }
        run.reviewing = true;
        return true;
      }, context);
      if (!marked) {
        return;
      }
      let result: Awaited<ReturnType<typeof review>>;
      try {
        result = await review(
          {
            stage: "yield",
            runId,
            conversationId: api.conversationId,
            answer: assistantText(answer),
            toolErrors: await evidence(p, api, context, child.first),
          },
          context,
        );
      } finally {
        if (result === undefined) {
          await api.commit(async (tx) => {
            const group = await tx.doc(docs.group, child.parentId);
            const run = group.runs[runId];
            if (run !== undefined) {
              delete run.reviewing;
            }
          }, context);
        }
      }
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
    hooks: Object.keys(handlers).length === 0 ? [gate] : [gate, p.hook(p.GenerationTask, handlers)],
    sections: [section],
  };
}
