import {
  active,
  answerText,
  handle,
  isLatest,
  NAME,
  requireRun,
  trackCorrection,
  trackSecondary,
  type Documents,
  type Group,
  type PendingMessage,
  type PendingCorrection,
  type Run,
  type Secondary,
} from "./state.ts";
import {
  completed,
  reporterWatchBaseline,
  type Report,
  secondaryRecords,
  settlement,
  settledCheckpoint,
  settledNext,
  watchBeforeNext,
  type ReporterCheckpoint,
  type SecondaryRecord,
  type BeforeSubmission,
  type ReporterState,
} from "./reporter.ts";
import type {
  ConversationHandle,
  DurableContext,
  Json,
  LiveRun,
  Next,
  SignalToken,
  Submission,
  SubmissionDraft,
  SubagentsDurablePrimitives,
  TaskRuntime,
  Tx,
} from "./types.ts";

export function unsettledRecord(record: Submission | undefined): boolean {
  return record !== undefined && (record.status === "queued" || record.status === "placed");
}

export function requireSettledRecord(record: Submission | undefined, run: Run): Submission {
  if (
    (record?.type !== "input" && record?.type !== "continue") ||
    record.conversationId !== run.conversationId
  ) {
    throw new Error("Missing child submission");
  }
  return record;
}

export function hasUnsettledKept(records: readonly SecondaryRecord[]): boolean {
  return records.some(
    ({ entry, record }) =>
      entry.keep && record !== undefined && record.type === "input" && record.status === "queued",
  );
}

export function hasQueuedKept(
  records: readonly SecondaryRecord[],
  queued: ReadonlySet<number>,
): boolean {
  return records.some(
    ({ entry, record }) =>
      entry.keep &&
      record?.type === "input" &&
      record.status === "queued" &&
      queued.has(entry.submissionId),
  );
}

export async function hasKeptEntries(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<boolean> {
  const records = await secondaryRecords(tx, run);
  const queued = new Set(
    (await tx.doc(p.InboxDoc, run.conversationId)).items.map((item) => item.id),
  );
  return hasQueuedKept(records, queued);
}

export function hasQueuedSecondary(
  records: readonly SecondaryRecord[],
  queued: ReadonlySet<number>,
): boolean {
  return records.some(
    ({ entry, record }) => record?.status === "queued" && queued.has(entry.submissionId),
  );
}

function supersedesPrimary(
  primary: Submission,
  entry: Secondary,
  record: Submission,
  stopping: boolean,
): boolean {
  if (entry.inherited !== true) {
    return true;
  }
  if (stopping && record.status === "unanswered" && record.reason === "aborted") {
    return true;
  }
  if (
    primary.status === "done" &&
    primary.answer !== undefined &&
    record.status === "done" &&
    record.answer !== undefined
  ) {
    return record.answer > primary.answer;
  }
  if (primary.entry !== undefined && record.entry !== undefined) {
    return record.entry > primary.entry;
  }
  return false;
}

export function effectiveOutcome(
  primary: Submission,
  secondary: readonly SecondaryRecord[],
  stopping = false,
): { outcomeRecord: Submission; result: ReturnType<typeof settlement> } {
  let outcomeRecord = primary;
  for (const { entry, record } of secondary) {
    if (
      record === undefined ||
      unsettledRecord(record) ||
      record.type !== "input" ||
      record.conversationId !== primary.conversationId ||
      !supersedesPrimary(primary, entry, record, stopping)
    ) {
      continue;
    }
    outcomeRecord = record;
  }
  return { outcomeRecord, result: settlement(outcomeRecord) };
}

export type AbandonedEntries = {
  readonly ids: readonly number[];
  readonly inbox: { items: { readonly id: number }[] };
};

export async function prepareAbandonUnkept(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<AbandonedEntries> {
  const entries = run.secondary ?? [];
  const inbox = await tx.doc(p.InboxDoc, run.conversationId);
  if (entries.length === 0) {
    return { ids: [], inbox };
  }
  const queued = new Set(inbox.items.map((item) => item.id));
  const dropped = new Set<number>();
  for (const entry of entries) {
    if (!entry.keep && queued.has(entry.submissionId)) {
      dropped.add(entry.submissionId);
    }
  }
  if (dropped.size === 0) {
    return { ids: [], inbox };
  }
  const remaining = entries.filter((entry) => !dropped.has(entry.submissionId));
  if (remaining.length > 0) {
    run.secondary = remaining;
  } else {
    delete run.secondary;
  }
  if (run.corrections !== undefined) {
    const corrections = run.corrections.filter((id) => !dropped.has(id));
    if (corrections.length > 0) {
      run.corrections = corrections;
    } else {
      delete run.corrections;
    }
  }
  return { ids: [...dropped], inbox };
}

export function settleAbandoned(tx: Tx, abandoned: AbandonedEntries): void {
  if (abandoned.ids.length === 0) {
    return;
  }
  const dropped = new Set(abandoned.ids);
  for (let index = abandoned.inbox.items.length - 1; index >= 0; index--) {
    const item = abandoned.inbox.items[index];
    if (item !== undefined && dropped.has(item.id)) {
      abandoned.inbox.items.splice(index, 1);
    }
  }
  for (const id of abandoned.ids) {
    tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
  }
}

export async function abandonUnkeptEntries(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<void> {
  settleAbandoned(tx, await prepareAbandonUnkept(p, tx, run));
}

export function waitForSettlement(
  p: Pick<SubagentsDurablePrimitives, "SubmissionSettled">,
  stop: SignalToken<{ runId: number }>,
  submissionId: number,
  secondary: readonly Secondary[] = [],
  primaryPending = true,
  stopping = false,
  abortedYield = false,
): Next<ReporterState> {
  return {
    status: "sleeping",
    checkpoint: settledCheckpoint(submissionId, { stopping, abortedYield }),
    signals: [
      ...(primaryPending ? [p.SubmissionSettled.key("settled")] : []),
      ...(stopping ? [] : [stop.key("stop")]),
      ...secondary.map((entry) => p.SubmissionSettled.key(entry.key)),
    ],
  };
}

function unsettledSecondary(
  secondary: readonly SecondaryRecord[],
  stopping: boolean,
): SecondaryRecord[] {
  return secondary.filter(
    ({ entry, record }) => unsettledRecord(record) && (!stopping || !entry.keep),
  );
}

function allQueued(records: readonly SecondaryRecord[]): boolean {
  if (records.length === 0) {
    return false;
  }
  return records.every(({ record }) => record?.status === "queued");
}

function canWatch(
  outstanding: readonly SecondaryRecord[],
  primaryPending: boolean,
  live: LiveRun | undefined,
  stopping: boolean,
  run: Run,
  queuedOwned: boolean,
): boolean {
  if (live === undefined || stopping || run.status === "stopping") {
    return false;
  }
  if (queuedOwned) {
    return true;
  }
  if (primaryPending) {
    return false;
  }
  if (outstanding.some(({ entry }) => entry.inherited === true)) {
    return true;
  }
  return allQueued(outstanding);
}

export function watchNext(
  checkpoint: ReporterCheckpoint,
  run: Run,
  live: LiveRun,
  inbox: readonly number[],
  abortedYield: boolean,
): Next<ReporterState> {
  return {
    status: "running",
    checkpoint: {
      phase: "watch",
      submissionId: checkpoint.submissionId,
      ...(abortedYield ? { abortedYield: true } : {}),
      baseline: reporterWatchBaseline(run, live, inbox),
    },
  };
}

export function waitOrWatch(args: {
  p: Pick<SubagentsDurablePrimitives, "SubmissionSettled">;
  stop: SignalToken<{ runId: number }>;
  checkpoint: ReporterCheckpoint;
  run: Run;
  record: Submission;
  secondary: readonly SecondaryRecord[];
  live: LiveRun | undefined;
  inbox: readonly number[];
}): Next<ReporterState> | undefined {
  const { p, stop, checkpoint, run, record, secondary, live, inbox } = args;
  const stopping = checkpoint.stopping === true || run.status === "stopping";
  const abortedYield = checkpoint.abortedYield === true || run.yieldAborted === true;
  const outstandingPairs = unsettledSecondary(secondary, stopping);
  const primaryPending = unsettledRecord(record);
  const corrections = new Set(run.corrections ?? []);
  const queuedOwned =
    (record.status === "queued" && inbox.includes(record.id)) ||
    outstandingPairs.some(
      ({ entry, record: item }) =>
        corrections.has(entry.submissionId) &&
        item?.status === "queued" &&
        inbox.includes(entry.submissionId),
    );
  const stalled = !primaryPending && live === undefined && outstandingPairs.length > 0;
  if (!primaryPending && (outstandingPairs.length === 0 || stalled)) {
    return undefined;
  }
  if (
    live !== undefined &&
    canWatch(outstandingPairs, primaryPending, live, stopping, run, queuedOwned)
  ) {
    return watchNext(checkpoint, run, live, inbox, abortedYield);
  }
  return waitForSettlement(
    p,
    stop,
    checkpoint.submissionId,
    outstandingPairs.map(({ entry }) => entry),
    primaryPending,
    stopping,
    abortedYield,
  );
}

export function isAbortedYield(
  abortedYield: boolean,
  run: Run,
  stopping: boolean,
  live: LiveRun | undefined,
): boolean {
  if (abortedYield || run.yieldAborted === true) {
    return true;
  }
  return stopping && live?.yield !== undefined;
}

export function lateStop(stopping: boolean, run: Run): boolean {
  return !stopping && run.status === "stopping";
}

function withdrawalIds(run: Run, extraOwned: readonly number[]): Set<number> {
  return new Set([
    ...extraOwned,
    ...(run.submissionId === undefined ? [] : [run.submissionId]),
    ...(run.secondary ?? []).filter((entry) => !entry.keep).map((entry) => entry.submissionId),
  ]);
}

async function withdrawOwnedSubmissions(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  runtime: TaskRuntime<ReporterState>,
  conversationId: number,
  ids: ReadonlySet<number>,
  context: DurableContext,
): Promise<void> {
  if (ids.size === 0) {
    return;
  }
  const inbox = await runtime.snapshot(p.InboxDoc, conversationId, context);
  if (inbox === undefined || !inbox.items.some((item) => ids.has(item.id))) {
    return;
  }
  await runtime.commit(async (tx): Promise<undefined> => {
    const current = await tx.doc(p.InboxDoc, conversationId);
    for (let index = current.items.length - 1; index >= 0; index--) {
      const item = current.items[index];
      if (item !== undefined && ids.has(item.id)) {
        current.items.splice(index, 1);
        tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
      }
    }
    return;
  }, context);
}

export async function abortOwnedChild(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc" | "InboxDoc">,
  docs: Pick<Documents, "group" | "member">,
  runtime: TaskRuntime<ReporterState>,
  input: Pick<Report, "runId" | "conversationId">,
  context: DurableContext,
  stopping: boolean,
  extraOwned: readonly number[] = [],
): Promise<void> {
  const child = await handle(runtime, input.conversationId, context);
  const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
  if (group === undefined) {
    return;
  }
  const run = requireRun(group, input.runId);
  if (!(stopping ? run.status === "stopping" : active(run) || run.drainingBefore === true)) {
    return;
  }
  if (
    run.reporterId !== runtime.taskId ||
    run.conversationId !== child.id ||
    !isLatest(group, run) ||
    (await runtime.snapshot(docs.member, child.id, context))?.child?.latestRunId !== run.runId
  ) {
    return;
  }
  const owned = withdrawalIds(run, extraOwned);
  const live = (await runtime.snapshot(p.LiveDoc, child.id, context))?.run;
  if (live !== undefined && [...owned].some((id) => live.inputs.includes(id))) {
    await child.abort(context);
    return;
  }
  await withdrawOwnedSubmissions(p, runtime, child.id, owned, context);
}

export type PendingResolution =
  | { preempted: true; correction: PendingCorrection }
  | { preempted: false };

function matchesRejectedDraft(
  parked: Submission | undefined,
  correction: PendingCorrection,
): boolean {
  if (parked?.status !== "done") {
    return false;
  }
  return correction.answer !== undefined && parked.answer === correction.answer;
}

function canForgetPending(parked: Submission | undefined): boolean {
  if (parked === undefined) {
    return true;
  }
  return parked.status === "done" || parked.status === "unanswered";
}

export async function resolvePendingCorrection(
  tx: Tx,
  args: {
    run: Run;
    submissionId: number;
    record: Submission;
    latest: boolean;
    stopping: boolean;
  },
): Promise<PendingResolution> {
  const correction = args.run.pendingCorrection;
  if (correction === undefined) {
    return { preempted: false };
  }
  const parked =
    correction.submissionId === args.submissionId
      ? args.record
      : await tx.submission(correction.submissionId);
  if (matchesRejectedDraft(parked, correction)) {
    if (args.stopping || !args.latest) {
      args.run.yieldAborted = true;
      delete args.run.pendingCorrection;
      return { preempted: false };
    }
    return { preempted: true, correction };
  }
  if (canForgetPending(parked)) {
    delete args.run.pendingCorrection;
  }
  return { preempted: false };
}

export async function admitPreemptedCorrection(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  tx: Tx;
  child: ConversationHandle;
  run: Run;
  taskId: number;
  correction: PendingCorrection;
  secondary: SecondaryRecord[];
}): Promise<{
  admitted: number;
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: Set<number>;
}> {
  delete args.run.pendingCorrection;
  const key = `correction:${args.correction.checkpointId}`;
  const admitted = await args.child.admit(args.tx, {
    type: "input",
    content: args.correction.prompt,
    requestId: `${NAME}:correction:${args.correction.checkpointId}`,
    whenBusy: "steer",
    onAbort: "withdraw",
    notify: { taskId: args.taskId, key },
  });
  const entry: Secondary = { submissionId: admitted, key, keep: false };
  trackSecondary(args.run, entry);
  trackCorrection(args.run, admitted);
  const live = (await args.tx.doc(args.p.LiveDoc, args.run.conversationId)).run;
  const inboxIds = (await args.tx.doc(args.p.InboxDoc, args.run.conversationId)).items.map(
    (item) => item.id,
  );
  const synthetic: Submission = {
    id: admitted,
    conversationId: args.run.conversationId,
    type: "input",
    status: live?.inputs.includes(admitted) === true ? "placed" : "queued",
  };
  args.secondary.push({ entry, record: synthetic });
  return { admitted, live, inboxIds, queuedIds: new Set(inboxIds) };
}

function setUnsettledStatus(
  record: Submission & { status: "queued" | "placed" },
  status: "queued" | "placed",
): Submission {
  return {
    id: record.id,
    conversationId: record.conversationId,
    type: record.type,
    status,
  };
}

function updatedUnsettledStatus(
  record: Submission,
  live: LiveRun | undefined,
  queued: ReadonlySet<number>,
): Submission {
  if (record.status !== "queued" && record.status !== "placed") {
    return record;
  }
  if (live?.inputs.includes(record.id) === true) {
    return setUnsettledStatus(record, "placed");
  }
  if (queued.has(record.id)) {
    return setUnsettledStatus(record, "queued");
  }
  return record;
}

export function queuedCorrectionId(
  run: Run,
  secondary: readonly SecondaryRecord[],
  queued: ReadonlySet<number>,
  preferred: number | undefined,
  latest: boolean,
): number | undefined {
  const ids = new Set<number>(run.corrections ?? []);
  if (preferred !== undefined) {
    ids.add(preferred);
  }
  for (const id of [...ids].reverse()) {
    const record = secondary.find(({ entry }) => entry.submissionId === id)?.record;
    if (!unsettledRecord(record)) {
      continue;
    }
    if (latest && !queued.has(id)) {
      continue;
    }
    return id;
  }
  return undefined;
}

export function queuedOwnedSubmissionId(
  run: Run,
  record: Submission,
  secondary: readonly SecondaryRecord[],
  queued: ReadonlySet<number>,
  preferred: number | undefined,
): number | undefined {
  const ids: number[] = [];
  if (preferred !== undefined) {
    ids.push(preferred);
  }
  for (const id of [...(run.corrections ?? [])].reverse()) {
    ids.push(id);
  }
  if (run.submissionId !== undefined) {
    ids.push(run.submissionId);
  }
  for (const { entry } of [...secondary].reverse()) {
    ids.push(entry.submissionId);
  }
  const seen = new Set<number>();
  for (const id of ids) {
    if (seen.has(id)) {
      continue;
    }
    seen.add(id);
    const candidate =
      id === run.submissionId
        ? record
        : secondary.find(({ entry }) => entry.submissionId === id)?.record;
    if (!unsettledRecord(candidate) || !queued.has(id)) {
      continue;
    }
    return id;
  }
  return undefined;
}

export async function resumeChildInbox(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  tx: Tx;
  child: ConversationHandle;
  run: Run;
  submissionId: number;
  record: Submission;
  secondary: SecondaryRecord[];
}): Promise<{
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: Set<number>;
  record: Submission;
}> {
  const { live, inboxIds } = await admitInboxContinuation({
    p: args.p,
    tx: args.tx,
    child: args.child,
    conversationId: args.run.conversationId,
    resumeKey: args.submissionId,
  });
  const queued = new Set(inboxIds);
  for (const item of args.secondary) {
    const current = item.record;
    if (current?.status !== "queued" && current?.status !== "placed") {
      continue;
    }
    item.record = updatedUnsettledStatus(current, live, queued);
  }
  return {
    live,
    inboxIds,
    queuedIds: queued,
    record: updatedUnsettledStatus(args.record, live, queued),
  };
}

export async function admitInboxContinuation(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  tx: Tx;
  child: ConversationHandle;
  conversationId: number;
  resumeKey: number;
}): Promise<{ live: LiveRun | undefined; inboxIds: number[] }> {
  const { p, tx, child, conversationId, resumeKey } = args;
  const boundary = (await tx.doc(p.InboxDoc, conversationId)).items
    .map((item) => item.id)
    .join(".");
  await child.admit(tx, {
    type: "continue",
    requestId: `${NAME}:resume:${resumeKey}:${boundary}`,
  });
  const live = (await tx.doc(p.LiveDoc, conversationId)).run;
  const inboxIds = (await tx.doc(p.InboxDoc, conversationId)).items.map((item) => item.id);
  return { live, inboxIds };
}

export async function nextBeforeSubmission(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc" | "SubmissionSettled">;
  stop: SignalToken<{ runId: number }>;
  tx: Tx;
  child: ConversationHandle;
  run: Run;
  before: BeforeSubmission;
  draining?: boolean;
}): Promise<Next<ReporterState> | undefined> {
  const { p, stop, tx, child, run, before, draining = false } = args;
  let record = await tx.submission(before.submissionId);
  if (record === undefined || !unsettledRecord(record)) {
    return undefined;
  }
  let live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
  let inboxIds: number[];
  if (record.status === "queued" && live === undefined) {
    const resumed = await admitInboxContinuation({
      p,
      tx,
      child,
      conversationId: run.conversationId,
      resumeKey: before.submissionId,
    });
    live = resumed.live;
    inboxIds = resumed.inboxIds;
    record = updatedUnsettledStatus(record, live, new Set(inboxIds));
  } else {
    inboxIds = (await tx.doc(p.InboxDoc, run.conversationId)).items.map((item) => item.id);
  }
  if (record.status === "queued" && live !== undefined) {
    return watchBeforeNext(before, run, live, inboxIds, draining);
  }
  if (draining) {
    return {
      status: "sleeping",
      checkpoint: { phase: "drainBefore", abortedNotified: true, before },
      signals: [p.SubmissionSettled.key(before.key)],
    };
  }
  return {
    status: "sleeping",
    checkpoint: { phase: "dispatch", before },
    signals: [p.SubmissionSettled.key(before.key), stop.key("stop")],
  };
}

export function abortedBeforeStop(
  before: BeforeSubmission | undefined,
  prior: Submission | undefined,
): Next<ReporterState> | undefined {
  if (before !== undefined && before.keep === false && prior?.status === "placed") {
    return {
      status: "running",
      checkpoint: { phase: "dispatch", before, abortBefore: true },
    };
  }
  return undefined;
}

export async function stopBeforeOutcome(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc" | "SubmissionSettled">;
  tx: Tx;
  group: Group;
  run: Run;
  runId: number;
  before: BeforeSubmission;
  prior: Submission;
  kept: PendingMessage[];
}): Promise<Next<ReporterState> | undefined> {
  const { p, tx, group, run, runId, before, prior, kept } = args;
  if (prior.status !== "queued" && prior.status !== "placed") {
    return undefined;
  }
  if (before.keep === false && prior.status === "queued") {
    settleAbandoned(tx, {
      ids: [before.submissionId],
      inbox: await tx.doc(p.InboxDoc, run.conversationId),
    });
    return undefined;
  }
  await abandonUnkeptEntries(p, tx, run);
  run.drainingBefore = true;
  group.pendingMessages[runId] = kept;
  if (prior.status === "queued") {
    const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
    if (live !== undefined) {
      const inboxIds = (await tx.doc(p.InboxDoc, run.conversationId)).items.map((item) => item.id);
      return watchBeforeNext(before, run, live, inboxIds, true);
    }
    return {
      status: "running",
      checkpoint: { phase: "drainBefore", abortedNotified: true, before },
    };
  }
  return {
    status: "sleeping",
    checkpoint: { phase: "drainBefore", abortedNotified: true, before },
    signals: [p.SubmissionSettled.key(before.key)],
  };
}

export async function watchQueuedPrimary(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">,
  tx: Tx,
  run: Run,
  submissionId: number,
  latest: boolean,
): Promise<Next<ReporterState> | undefined> {
  if (run.status === "stopping") {
    return undefined;
  }
  const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
  const inbox = (await tx.doc(p.InboxDoc, run.conversationId)).items;
  if (!inbox.some((item) => item.id === submissionId)) {
    return undefined;
  }
  if (live === undefined) {
    return latest ? settledNext(submissionId) : undefined;
  }
  if (live.inputs.includes(submissionId)) {
    return undefined;
  }
  // The primary is queued behind a live host generation. Watch for that
  // generation ending so a kept queue can be resumed instead of sleeping.
  return watchNext(
    { submissionId },
    run,
    live,
    inbox.map((item) => item.id),
    false,
  );
}

export function markQueuedCorrectionYield(
  run: Run,
  queuedCorrection: number | undefined,
  effectiveStopping: boolean,
  latest: boolean,
  abortedYield: boolean,
): boolean {
  if (queuedCorrection === undefined || (!effectiveStopping && latest)) {
    return abortedYield;
  }
  run.yieldAborted = true;
  return true;
}

export async function preemptSettledCorrection(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  tx: Tx;
  child: ConversationHandle;
  run: Run;
  taskId: number;
  correction: PendingCorrection;
  secondary: SecondaryRecord[];
  submissionId: number;
  abortedYield: boolean;
}): Promise<{
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: Set<number>;
  resuming?: number;
  next?: Next<ReporterState>;
}> {
  const admitted = await admitPreemptedCorrection({
    p: args.p,
    tx: args.tx,
    child: args.child,
    run: args.run,
    taskId: args.taskId,
    correction: args.correction,
    secondary: args.secondary,
  });
  if (admitted.live !== undefined) {
    return {
      live: admitted.live,
      inboxIds: admitted.inboxIds,
      queuedIds: admitted.queuedIds,
    };
  }
  return {
    live: admitted.live,
    inboxIds: admitted.inboxIds,
    queuedIds: admitted.queuedIds,
    resuming: admitted.admitted,
    next: settledNext(args.submissionId, {
      abortedYield: args.abortedYield,
      resumeCorrection: admitted.admitted,
    }),
  };
}

export async function resumeSettledOwned(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc" | "SubmissionSettled">;
  stop: SignalToken<{ runId: number }>;
  tx: Tx;
  child: ConversationHandle;
  run: Run;
  record: Submission;
  secondary: SecondaryRecord[];
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: Set<number>;
  queuedCorrection: number | undefined;
  latest: boolean;
  effectiveStopping: boolean;
  effectiveAbortedYield: boolean;
  submissionId: number;
}): Promise<{
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: Set<number>;
  record: Submission;
  next?: Next<ReporterState>;
}> {
  const unchanged = {
    live: args.live,
    inboxIds: args.inboxIds,
    queuedIds: args.queuedIds,
    record: args.record,
  };
  if (!args.latest || args.effectiveStopping || args.live !== undefined) {
    return unchanged;
  }
  const primaryPending = args.record.status === "queued" || args.record.status === "placed";
  const shouldResume =
    args.queuedCorrection !== undefined ||
    primaryPending ||
    effectiveOutcome(args.record, args.secondary, args.effectiveStopping).result.status ===
      "answered";
  if (!shouldResume) {
    return unchanged;
  }
  const queuedOwned = queuedOwnedSubmissionId(
    args.run,
    args.record,
    args.secondary,
    args.queuedIds,
    args.queuedCorrection,
  );
  if (queuedOwned === undefined) {
    return unchanged;
  }
  const resumed = await resumeChildInbox({
    p: args.p,
    tx: args.tx,
    child: args.child,
    run: args.run,
    submissionId: queuedOwned,
    record: args.record,
    secondary: args.secondary,
  });
  const updated = {
    live: resumed.live,
    inboxIds: resumed.inboxIds,
    queuedIds: resumed.queuedIds,
    record: resumed.record,
  };
  if (
    resumed.live !== undefined ||
    queuedOwnedSubmissionId(
      args.run,
      resumed.record,
      args.secondary,
      resumed.queuedIds,
      undefined,
    ) === undefined
  ) {
    return updated;
  }
  return {
    ...updated,
    next: waitForUnsettledInbox(
      args.p,
      args.stop,
      args.submissionId,
      resumed.record,
      args.secondary,
      args.effectiveStopping,
      args.effectiveAbortedYield,
    ),
  };
}

export function waitForUnsettledInbox(
  p: Pick<SubagentsDurablePrimitives, "SubmissionSettled">,
  stop: SignalToken<{ runId: number }>,
  submissionId: number,
  record: Submission,
  secondary: readonly SecondaryRecord[],
  stopping: boolean,
  abortedYield: boolean,
): Next<ReporterState> {
  return waitForSettlement(
    p,
    stop,
    submissionId,
    secondary.filter(({ record: item }) => unsettledRecord(item)).map(({ entry }) => entry),
    unsettledRecord(record),
    stopping,
    abortedYield,
  );
}

type Notice = (
  run: Run,
  status: Run["status"],
  text?: string,
  record?: { reason: string; detail?: Json },
) => SubmissionDraft;

export async function publishSettlement(args: {
  p: SubagentsDurablePrimitives;
  tx: Tx;
  group: Group;
  run: Run;
  parent: ConversationHandle;
  record: Submission;
  secondary: SecondaryRecord[];
  latest: boolean;
  stopping: boolean;
  abortedYield: boolean;
  queuedIds: ReadonlySet<number>;
  notice: Notice;
  finish: (tx: Tx, group: Group, run: Run, adopt: boolean, stopping: boolean) => Promise<void>;
}): Promise<Next<ReporterState>> {
  const outcome = effectiveOutcome(args.record, args.secondary, args.stopping);
  let outcomeRecord: Submission;
  let result: ReturnType<typeof settlement>;
  if (args.abortedYield) {
    outcomeRecord = args.record;
    result = { status: "aborted" };
  } else {
    outcomeRecord = outcome.outcomeRecord;
    result = outcome.result;
  }
  const text =
    result.answerEntryId !== undefined
      ? await answerText(args.p, args.tx, args.run.conversationId, result.answerEntryId)
      : result.reason;
  await args.parent.admit(
    args.tx,
    args.notice(
      args.run,
      result.status,
      text,
      outcomeRecord.status === "unanswered" ? outcomeRecord : undefined,
    ),
  );
  const adopt =
    args.latest &&
    (hasUnsettledKept(args.secondary) ||
      (!args.stopping && hasQueuedSecondary(args.secondary, args.queuedIds)));
  await args.finish(args.tx, args.group, args.run, adopt, args.stopping);
  Object.assign(args.run, result);
  return completed(result);
}

export async function notifyAbortedRun(
  tx: Tx,
  run: Run,
  parent: ConversationHandle,
  notice: Notice,
): Promise<void> {
  if (run.status === "stopping") {
    run.status = "aborted";
    await parent.admit(tx, notice(run, run.status));
    return;
  }
  run.status = "failed";
  run.reason = "Reporter aborted";
  await parent.admit(tx, notice(run, run.status, run.reason, { reason: run.reason }));
}

export function shouldAdoptAborted(
  adoptRequested: boolean,
  run: Run,
  secondary: readonly SecondaryRecord[] | undefined,
): boolean {
  if (adoptRequested && run.submissionId === undefined) {
    return true;
  }
  return secondary !== undefined && hasUnsettledKept(secondary);
}
