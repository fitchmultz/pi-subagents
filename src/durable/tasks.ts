import { int, obj, opt, str } from "@earendil-works/pi-schema";
import {
  answerText,
  handle,
  isLatest,
  NAME,
  requireRun,
  type Documents,
  type Fence,
  type Run,
} from "./state.ts";
import type {
  Json,
  Task,
  SignalToken,
  Next,
  Submission,
  SubagentsDurablePrimitives,
  TaskRuntime,
  Tx,
} from "./types.ts";

type Report = { runId: number; conversationId: number; prompt: string; message: boolean };
type ReporterState = { phase: "dispatch" } | { phase: "settled"; submissionId: number };
type Checkpoint = {
  parentId: number;
  runId: number;
  prompt: string;
  stage: "yield" | "afterTools";
};
type ReviewState = { phase: "pause" } | { phase: "decide"; key: string };
const completed = (result: Json = null) =>
  ({ status: "terminal", outcome: { status: "completed", result } }) as const;
const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

function settlement(record: Submission): Pick<Run, "status" | "answerEntryId" | "reason"> {
  if (record.status === "done" && record.answer !== undefined) {
    return { status: "answered", answerEntryId: record.answer };
  }
  if (record.status !== "unanswered") {
    throw new Error("Input has not settled");
  }
  const { reason } = record;
  if (reason === "aborted") {
    return { status: "aborted", reason };
  }
  const unanswered = ["nothing_to_answer", "reset", "turn_limit"].includes(reason);
  return {
    status: unanswered ? "unanswered" : "failed",
    reason: typeof record.detail === "string" ? `${reason}: ${record.detail}` : reason,
  };
}

export function tasks(p: SubagentsDurablePrimitives, docs: Documents): Tasks {
  const stop = p.defineSignal({ name: `${NAME}.stop`, version: 1, schema: obj({ runId: int() }) });
  const decision = p.defineSignal({
    name: `${NAME}.decision`,
    version: 1,
    schema: obj({ checkpointId: int(), runId: int(), prompt: opt(str({ minLength: 1 })) }),
  });
  const anchor = p.defineTask<null, { phase: "done" }>({
    name: `${NAME}.anchor`,
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: (_task, runtime, context) => runtime.commit(() => completed(), context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
  });

  async function current(tx: Tx, runtime: TaskRuntime<ReporterState>, input: Report) {
    const run = requireRun(await tx.doc(docs.group, runtime.conversationId), input.runId);
    if (run.reporterId !== runtime.taskId || run.conversationId !== input.conversationId) {
      throw new Error("Stale reporter");
    }
    return run;
  }
  const reporter = p.defineTask<Report, ReporterState>({
    name: `${NAME}.reporter`,
    version: 1,
    initial: () => ({ phase: "dispatch" }),
    phases: {
      dispatch: async ({ input }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const run = await current(tx, runtime, input);
          const group = await tx.doc(docs.group, runtime.conversationId);
          const messages = group.pendingMessages[input.runId] ?? [];
          // Stop and dispatch serialize on the group document. No input exists to withdraw yet.
          if (run.status === "stopping") {
            delete group.pendingMessages[input.runId];
            run.status = "aborted";
            return completed({ status: "aborted" });
          }
          const submissionId = await child.admit(tx, {
            type: "input",
            content: [input.prompt, ...messages].join("\n\n"),
            requestId: `${NAME}:input:${runtime.taskId}`,
            notify: { taskId: runtime.taskId, key: "settled" },
            whenBusy: "steer",
            onAbort: input.message || messages.length > 0 ? "keep" : "withdraw",
          });
          delete group.pendingMessages[input.runId];
          run.submissionId = submissionId;
          run.status = "running";
          return {
            status: "sleeping",
            checkpoint: { phase: "settled", submissionId },
            signals: [p.SubmissionSettled.key("settled"), stop.key("stop")],
          };
        }, context);
      },
      settled: async ({ input, state }, runtime, context) => {
        const stopped = await runtime.readSignal(stop, "stop", context);
        const settled = await runtime.readSignal(p.SubmissionSettled, "settled", context);
        if (
          stopped?.kind === "value" &&
          stopped.value.runId === input.runId &&
          settled === undefined
        ) {
          // Recheck after reacquiring the handle. Only the latest run's stopping
          // state prevents a concurrent continuation from reusing this conversation.
          const child = await handle(runtime, input.conversationId, context);
          const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
          if (group !== undefined) {
            const run = requireRun(group, input.runId);
            if (
              run.status === "stopping" &&
              run.reporterId === runtime.taskId &&
              run.conversationId === child.id &&
              isLatest(group, run)
            ) {
              await child.abort(context);
            }
          }
        }
        const parent = await handle(runtime, runtime.conversationId, context);
        return runtime.commit(async (tx) => {
          const run = await current(tx, runtime, input);
          const record = await tx.submission(state.checkpoint.submissionId);
          if (record?.type !== "input" || record.conversationId !== run.conversationId) {
            throw new Error("Missing child submission");
          }
          const result = settlement(record);
          const text =
            result.answerEntryId === undefined
              ? result.reason
              : await answerText(p, tx, run.conversationId, result.answerEntryId);
          await parent.admit(tx, {
            type: "input",
            content: `Subagent ${run.name} (run ${run.runId}) ${result.status}: ${text ?? ""}`,
            whenBusy: "followUp",
            onAbort: "keep",
            requestId: `${NAME}:report:${runtime.taskId}`,
          });
          Object.assign(run, result);
          delete run.checkpoint;
          return completed(result);
        }, context);
      },
    },
    abort: ({ input }, runtime, context) =>
      runtime.commit(async (tx) => {
        const run = await current(tx, runtime, input);
        run.status = "failed";
        run.reason = "Reporter aborted";
        delete run.checkpoint;
        return aborted;
      }, context),
  });

  async function matching(tx: Tx, input: Checkpoint, checkpointId: number) {
    const group = await tx.doc(docs.group, input.parentId);
    const run = group.runs[input.runId];
    return run?.checkpoint?.checkpointId === checkpointId ? run : undefined;
  }
  const checkpoint = p.defineTask<Checkpoint, ReviewState>({
    name: `${NAME}.checkpoint`,
    version: 1,
    initial: () => ({ phase: "pause" }),
    phases: {
      pause: async ({ input }, runtime, context) => {
        const parent = await handle(runtime, input.parentId, context);
        return runtime.commit(async (tx): Promise<Next<ReviewState>> => {
          const run = requireRun(await tx.doc(docs.group, input.parentId), input.runId);
          if (
            run.conversationId !== runtime.conversationId ||
            run.status !== "running" ||
            run.checkpoint !== undefined
          ) {
            return completed({});
          }
          const checkpointId = runtime.taskId;
          const key = `review:${input.runId}:${checkpointId}`;
          const fence: Fence = { checkpointId, runId: input.runId, key };
          await parent.admit(tx, {
            type: "input",
            content: `Review ${run.name}, runId ${run.runId}, checkpointId ${checkpointId}. Continue with both IDs to approve, or include a correction.\n${input.prompt}`,
            requestId: `${NAME}:review:${checkpointId}`,
            whenBusy: "followUp",
            onAbort: "keep",
          });
          run.checkpoint = fence;
          return {
            status: "sleeping",
            checkpoint: { phase: "decide", key },
            signals: [decision.key(key)],
          };
        }, context);
      },
      decide: async ({ input, state }, runtime, context) => {
        const key = state.checkpoint.key;
        const signal = await runtime.readSignal(decision, key, context);
        const correction =
          input.stage === "afterTools"
            ? await handle(runtime, runtime.conversationId, context)
            : undefined;
        return runtime.commit(async (tx) => {
          const run = await matching(tx, input, runtime.taskId);
          if (run?.checkpoint?.key !== key) {
            return aborted;
          }
          if (
            signal?.kind !== "value" ||
            signal.value.runId !== input.runId ||
            signal.value.checkpointId !== runtime.taskId
          ) {
            throw new Error("Mismatched checkpoint decision");
          }
          const { prompt } = signal.value;
          if (correction !== undefined && prompt !== undefined) {
            await correction.admit(tx, {
              type: "input",
              content: prompt,
              requestId: `${NAME}:correction:${runtime.taskId}`,
              whenBusy: "steer",
              whenIdle: "reject",
            });
          }
          delete run.checkpoint;
          return completed(
            prompt === undefined || correction !== undefined ? {} : { continue: prompt },
          );
        }, context);
      },
    },
    abort: ({ input }, runtime, context) =>
      runtime.commit(async (tx) => {
        const run = await matching(tx, input, runtime.taskId);
        if (run !== undefined) {
          delete run.checkpoint;
        }
        return aborted;
      }, context),
  });
  return { anchor, reporter, checkpoint, stop, decision };
}
export type Tasks = {
  anchor: Task<null, { phase: "done" }>;
  reporter: Task<Report, ReporterState>;
  checkpoint: Task<Checkpoint, ReviewState>;
  stop: SignalToken<{ runId: number }>;
  decision: SignalToken<{ runId: number; checkpointId: number; prompt?: string }>;
};
