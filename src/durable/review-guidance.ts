import { admitPendingMessage, aborted, background, completed } from "./reporter.ts";
import { handle, isLatest, isRunActive, NAME, type Documents, type Run } from "./state.ts";
import type { DurableExtension, Next, SubagentsDurablePrimitives, Tx } from "./types.ts";

export function reviewGuidanceTasks(
  p: SubagentsDurablePrimitives,
  docs: Documents,
): Pick<DurableExtension, "tasks" | "hooks"> & { schedule: (tx: Tx, run: Run) => Promise<void> } {
  type Checkpoint = { phase: "flush"; flushed: number };
  const task = p.defineTask<Pick<Run, "runId" | "conversationId">, Checkpoint>({
    name: `${NAME}.review-guidance`,
    version: 1,
    initial: () => ({ phase: "flush", flushed: 0 }),
    phases: {
      flush: async ({ input, state: { checkpoint } }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        return runtime.commit(async (tx): Promise<Next<Checkpoint>> => {
          const member = (await tx.doc(docs.member, input.conversationId)).child;
          if (member?.reviewGuidance?.taskId !== runtime.taskId) {
            return completed();
          }
          const group = await tx.doc(docs.group, runtime.conversationId);
          const run = group.runs[input.runId];
          const queue = group.pendingMessages[input.runId];
          const message = queue?.[0];
          if (
            run?.status === "running" &&
            isLatest(group, run) &&
            queue !== undefined &&
            message !== undefined
          ) {
            const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
            if (live !== undefined && isRunActive(live, run)) {
              if (live.yield === undefined) {
                await admitPendingMessage(child, tx, run, message);
                queue.shift();
                if (queue.length > 0) {
                  return {
                    status: "running",
                    checkpoint: { phase: "flush", flushed: checkpoint.flushed + 1 },
                  };
                }
                delete group.pendingMessages[run.runId];
              } else if (live.taskId !== undefined) {
                // The native generation publishes the decision and successor before it ends.
                return { status: "waiting", checkpoint, on: [live.taskId], policy: "allSettled" };
              }
            }
          }
          delete member.reviewGuidance;
          return completed();
        }, context);
      },
    },
    abort: async ({ input }, runtime, context) =>
      runtime.commit(async (tx) => {
        const member = (await tx.doc(docs.member, input.conversationId)).child;
        if (member?.reviewGuidance?.taskId === runtime.taskId) {
          delete member.reviewGuidance;
        }
        return aborted;
      }, context),
  });
  async function schedule(tx: Tx, run: Run): Promise<void> {
    if (run.status !== "running") {
      return;
    }
    const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
    if (live?.yield === undefined || !isRunActive(live, run)) {
      return;
    }
    const member = (await tx.doc(docs.member, run.conversationId)).child;
    if (member?.latestRunId === run.runId && member.reviewGuidance?.runId !== run.runId) {
      const { runId, conversationId } = run;
      const taskId = await tx.createTask(
        task,
        { runId, conversationId },
        background(member.parentId),
      );
      member.reviewGuidance = { runId, taskId };
    }
  }
  const { GenerationTask, hookTask } = p;
  if (GenerationTask === undefined || hookTask === undefined) {
    return { tasks: [task], hooks: [], schedule };
  }
  const boundary = p.defineTask<number, { phase: "wait" } | { phase: "done" }>({
    name: `${NAME}.review-boundary`,
    version: 1,
    initial: () => ({ phase: "wait" }),
    phases: {
      wait: ({ input }, runtime, context) =>
        runtime.commit(
          () => ({
            status: "waiting",
            checkpoint: { phase: "done" },
            on: [input],
            policy: "allSettled",
          }),
          context,
        ),
      done: (_task, runtime, context) => runtime.commit(() => completed(), context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
  });
  const hook = p.hook(GenerationTask, {
    async afterTools(_assistant, _results, api, context) {
      const member = (await api.snapshot(docs.member, api.conversationId, context))?.child;
      const guidance = member?.reviewGuidance;
      if (member === undefined || guidance === undefined || guidance.runId !== member.latestRunId) {
        return;
      }
      const group = await api.snapshot(docs.group, member.parentId, context);
      const run = group?.runs[guidance.runId];
      const live = (await api.snapshot(p.LiveDoc, api.conversationId, context))?.run;
      if (live?.taskId !== api.taskId || run?.status !== "running" || !isRunActive(live, run)) {
        return;
      }
      // A fast round can reach its boundary before the standalone task drains its FIFO.
      return { tasks: [hookTask(boundary, guidance.taskId)] };
    },
  });
  return { tasks: [task, boundary], hooks: [hook], schedule };
}
