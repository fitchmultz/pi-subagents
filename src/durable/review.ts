import { entryText, isRunActive, toolErrorEvidence, type Documents } from "./state.ts";
import type {
  DurableContext,
  Review,
  ReviewDecision,
  SubagentsDurablePrimitives,
  TaskRuntime,
} from "./types.ts";

export async function reviewYield(
  p: Pick<SubagentsDurablePrimitives, "AssistantEntry" | "ToolResultEntry" | "LiveDoc">,
  docs: Pick<Documents, "group">,
  runtime: Pick<TaskRuntime<never>, "conversationId" | "snapshot" | "entry" | "entries">,
  input: { readonly parentId: number; readonly runId: number },
  resolveReview: () => Review | undefined,
  context: DurableContext,
): Promise<ReviewDecision | undefined> {
  const review = resolveReview();
  if (review === undefined) {
    return;
  }
  const run = (await runtime.snapshot(docs.group, input.parentId, context))?.runs[input.runId];
  const live = (await runtime.snapshot(p.LiveDoc, runtime.conversationId, context))?.run;
  const answerEntryId = live?.yield?.answer;
  if (
    run?.conversationId !== runtime.conversationId ||
    run.status !== "running" ||
    !isRunActive(live, run) ||
    answerEntryId === undefined
  ) {
    return;
  }
  return review(
    {
      stage: "yield",
      runId: input.runId,
      conversationId: runtime.conversationId,
      answer: entryText(
        await runtime.entry(p.AssistantEntry, answerEntryId, context),
        runtime.conversationId,
      ),
      toolErrors: await toolErrorEvidence(p, runtime, context, live?.first),
    },
    context,
  );
}
