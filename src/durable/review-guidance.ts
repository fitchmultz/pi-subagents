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
                await admitPendingMessage(child, tx, group, run, message);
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
  const hook = p.hook(p.GenerationTask, {
    async afterResponse({ stopReason }, api, context) {
      // Both 1.12 GenerationTask implementations pass TaskRuntime, whose wait is
      // cancelled with this invocation, despite HookApi's narrower surface.
      if (
        !["stop", "length", "toolUse"].includes(stopReason) ||
        typeof api.waitForTask !== "function"
      ) {
        return;
      }
      const member = (await api.snapshot(docs.member, api.conversationId, context))?.child;
      if (member === undefined) {
        return;
      }
      const guidance = member.reviewGuidance;
      if (guidance === undefined || guidance.runId !== member.latestRunId) {
        return;
      }
      const group = await api.snapshot(docs.group, member.parentId, context);
      const run = group?.runs[guidance.runId];
      const live = (await api.snapshot(p.LiveDoc, api.conversationId, context))?.run;
      if (
        live?.taskId !== api.taskId ||
        live.yield !== undefined ||
        run?.status !== "running" ||
        !isRunActive(live, run)
      ) {
        return;
      }
      // The guidance task only waits on a parked generation, never this response.
      await api.waitForTask(guidance.taskId, context);
    },
  });
  return { tasks: [task], hooks: [hook], schedule };
}
