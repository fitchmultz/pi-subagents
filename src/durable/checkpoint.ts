import {
  NAME,
  trackCorrection,
  trackSecondary,
  type Documents,
  type Group,
  type Run,
} from "./state.ts";
import { aborted, completed } from "./reporter.ts";
import type {
  ConversationHandle,
  InputNotice,
  Next,
  ReviewEvidence,
  Submission,
  SubagentsDurablePrimitives,
  Tx,
} from "./types.ts";

export type Checkpoint = {
  parentId: number;
  runId: number;
  prompt: string;
  stage: "yield" | "afterTools";
  afterEntryId?: number;
  evidence?: ReviewEvidence;
};
export type ReviewState = { phase: "pause" } | { phase: "decide"; key: string };
export type CheckpointDecision = { runId: number; checkpointId: number; prompt?: string };
export type DecisionSignal =
  | { kind: "value"; value: CheckpointDecision }
  | { kind: "expired" }
  | undefined;

export function recordCheckpoint(
  run: Run,
  { prompt, stage, evidence }: Checkpoint,
  checkpointId: number,
): Extract<InputNotice, { kind: "checkpoint" }> {
  const model = evidence?.model ?? run.model;
  run.judgeCheckpoints ??= [];
  run.judgeCheckpoints.push({
    checkpointId,
    stage,
    ...(evidence?.model === undefined ? {} : { model: evidence.model }),
  });
  if (evidence?.changedFiles !== undefined) {
    run.changedFiles = [...evidence.changedFiles];
  }
  if (evidence?.judgeUnavailable !== undefined) {
    run.judgeUnavailable = evidence.judgeUnavailable;
  }
  if (evidence?.overseerNotes !== undefined) {
    run.overseerNotes = [...new Set([...(run.overseerNotes ?? []), ...evidence.overseerNotes])];
  }
  return {
    ...evidence,
    kind: "checkpoint",
    label: run.label ?? "Subagent",
    reason: prompt,
    runId: run.runId,
    checkpointId,
    ...(model === undefined ? {} : { model }),
    text: `Review ${run.name}, runId ${run.runId}, checkpointId ${checkpointId}. Continue with both IDs to approve, or include a correction.\n${prompt}`,
  };
}

export async function stopCheckpointDecision(
  tx: Tx,
  groupDoc: Documents["group"],
  input: Checkpoint,
  taskId: number,
): Promise<Next<ReviewState>> {
  const group = await tx.doc(groupDoc, input.parentId);
  const run = group.runs[input.runId];
  if (run !== undefined) {
    if (input.stage === "yield") {
      run.yieldAborted = true;
    }
    if (run.checkpoint?.checkpointId === taskId) {
      delete run.checkpoint;
    }
  }
  return aborted;
}

async function admitsCorrection(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  stage: Checkpoint["stage"],
  prompt: string | undefined,
  conversationId: number,
): Promise<boolean> {
  if (stage === "afterTools") {
    return true;
  }
  if (prompt === undefined) {
    return false;
  }
  const inbox = await tx.doc(p.InboxDoc, conversationId);
  return inbox.items.some(
    (item) =>
      item.mode === "steer" ||
      item.mode === "followUp" ||
      (item.mode === "write" && item.entry?.head === "self"),
  );
}

function decisionRun(candidate: Run | undefined, taskId: number, key: string): Run | undefined {
  const fence = candidate?.checkpoint;
  if (fence?.checkpointId !== taskId || fence.key !== key) {
    return undefined;
  }
  return candidate;
}

function markClosedYield(candidate: Run | undefined, stage: Checkpoint["stage"]): void {
  if (
    candidate !== undefined &&
    stage === "yield" &&
    (candidate.status === "stopping" ||
      candidate.status === "aborted" ||
      candidate.status === "failed")
  ) {
    candidate.yieldAborted = true;
  }
}

function decisionValue(
  signal: DecisionSignal,
  input: Checkpoint,
  taskId: number,
): CheckpointDecision | undefined {
  if (signal?.kind !== "value") {
    return undefined;
  }
  if (signal.value.runId !== input.runId || signal.value.checkpointId !== taskId) {
    return undefined;
  }
  return signal.value;
}

function trackedSubmissions(run: Run): Set<number> {
  const tracked = new Set<number>();
  if (run.submissionId !== undefined) {
    tracked.add(run.submissionId);
  }
  for (const id of run.corrections ?? []) {
    tracked.add(id);
  }
  for (const entry of run.secondary ?? []) {
    tracked.add(entry.submissionId);
  }
  return tracked;
}

async function unsettledSubmission(
  tx: Tx,
  inputs: readonly number[],
  tracked: ReadonlySet<number>,
): Promise<number | undefined> {
  for (const id of [...inputs].reverse()) {
    if (!tracked.has(id)) {
      continue;
    }
    const record: Submission | undefined = await tx.submission(id);
    if (record?.status === "placed" || record?.status === "queued") {
      return id;
    }
  }
  return undefined;
}

async function parkedSubmissionFor(
  tx: Tx,
  run: Run,
  live: {
    readonly run?: {
      readonly inputs: readonly number[];
      readonly yield?: { readonly answer: number };
    };
  },
): Promise<number | undefined> {
  const inputs = live.run?.inputs ?? [];
  const settled = await unsettledSubmission(tx, inputs, trackedSubmissions(run));
  return settled ?? inputs.at(-1) ?? run.submissionId;
}

async function decisionLive(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc">,
  tx: Tx,
  stage: Checkpoint["stage"],
  prompt: string | undefined,
  admitCorrection: boolean,
  conversationId: number,
) {
  if (prompt === undefined || stage !== "yield" || admitCorrection) {
    return;
  }
  return await tx.doc(p.LiveDoc, conversationId);
}

async function admitDecisionCorrection(
  tx: Tx,
  correction: ConversationHandle,
  run: Run,
  taskId: number,
  prompt: string,
): Promise<void> {
  const key = `correction:${taskId}`;
  const submissionId = await correction.admit(tx, {
    type: "input",
    content: prompt,
    requestId: `${NAME}:correction:${taskId}`,
    whenBusy: "steer",
    whenIdle: "reject",
    onAbort: "withdraw",
    notify: { taskId: run.reporterId, key },
  });
  trackSecondary(run, { submissionId, key, keep: false });
  trackCorrection(run, submissionId);
}

function persistPendingCorrection(
  run: Run,
  prompt: string,
  taskId: number,
  parkedSubmissionId: number,
  live: Awaited<ReturnType<typeof decisionLive>>,
): void {
  const answer = live?.run?.yield?.answer;
  run.pendingCorrection = {
    prompt,
    checkpointId: taskId,
    submissionId: parkedSubmissionId,
    ...(answer === undefined ? {} : { answer }),
  };
}

function decisionResult(prompt: string | undefined, admitCorrection: boolean) {
  if (prompt === undefined || admitCorrection) {
    return completed({});
  }
  return completed({ continue: prompt });
}

export async function resolveCheckpointDecision(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  docs: Pick<Documents, "group">;
  tx: Tx;
  input: Checkpoint;
  taskId: number;
  key: string;
  signal: DecisionSignal;
  correction: ConversationHandle;
  conversationId: number;
}): Promise<Next<ReviewState>> {
  const { p, docs, tx, input, taskId, key, signal, correction, conversationId } = args;
  const group: Group = await tx.doc(docs.group, input.parentId);
  const candidate = group.runs[input.runId];
  const run = decisionRun(candidate, taskId, key);
  if (run === undefined) {
    markClosedYield(candidate, input.stage);
    return aborted;
  }
  const decided = decisionValue(signal, input, taskId);
  if (decided === undefined) {
    throw new Error("Mismatched checkpoint decision");
  }
  const { prompt } = decided;
  const admitCorrection = await admitsCorrection(p, tx, input.stage, prompt, conversationId);
  const live = await decisionLive(p, tx, input.stage, prompt, admitCorrection, conversationId);
  const parked = live === undefined ? undefined : await parkedSubmissionFor(tx, run, live);
  delete run.pendingCorrection;
  if (admitCorrection && prompt !== undefined) {
    await admitDecisionCorrection(tx, correction, run, taskId, prompt);
  } else if (input.stage === "yield" && prompt !== undefined && parked !== undefined) {
    persistPendingCorrection(run, prompt, taskId, parked, live);
  }
  if (input.afterEntryId !== undefined) {
    run.lastErrorCheckpointEntryId = Math.max(
      run.lastErrorCheckpointEntryId ?? 0,
      input.afterEntryId,
    );
  }
  delete run.checkpoint;
  return decisionResult(prompt, admitCorrection);
}

export async function abortCheckpoint(
  tx: Tx,
  groupDoc: Documents["group"],
  input: Checkpoint,
  taskId: number,
  conversationId: number,
): Promise<Next<ReviewState>> {
  const group = await tx.doc(groupDoc, input.parentId);
  const candidate = group.runs[input.runId];
  if (candidate !== undefined) {
    if (input.stage === "yield" && candidate.conversationId === conversationId) {
      candidate.yieldAborted = true;
    }
    if (candidate.checkpoint?.checkpointId === taskId) {
      delete candidate.checkpoint;
    }
  }
  return aborted;
}
