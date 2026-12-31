import {
  active,
  answerText,
  handle,
  isLatest,
  NAME,
  runActivity,
  type Documents,
  type Group,
  type PendingMessage,
  type Run,
  type Secondary,
  type UsageTotals,
} from "./state.ts";
import {
  completed,
  flushNext,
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
  type FinishRun,
  type NoticeDraft,
  type ReporterState,
  type WatchBaseline,
} from "./reporter.ts";
import { settledRunUsage } from "./usage.ts";
import { watchReporterChange } from "./watch.ts";
import type {
  ConversationHandle,
  DurableContext,
  InboxItem,
  LiveRun,
  Next,
  SignalToken,
  Submission,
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
  if (!(run.secondary ?? []).some((entry) => entry.keep)) {
    return false;
  }
  const records = await secondaryRecords(tx, run);
  if (!hasUnsettledKept(records)) {
    return false;
  }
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
  readonly inbox: { items: InboxItem[] };
};

export async function prepareAbandonUnkept(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<AbandonedEntries | undefined> {
  const entries = run.secondary;
  if (entries === undefined || !entries.some((entry) => !entry.keep)) {
    return undefined;
  }
  const inbox = await tx.doc(p.InboxDoc, run.conversationId);
  const queued = new Set(
    inbox.items.filter((item) => item.reserved === undefined).map((item) => item.id),
  );
  const dropped = new Set<number>();
  for (const entry of entries) {
    if (!entry.keep && queued.has(entry.submissionId)) {
      dropped.add(entry.submissionId);
    }
  }
  if (dropped.size === 0) {
    return undefined;
  }
  const remaining = entries.filter((entry) => !dropped.has(entry.submissionId));
  if (remaining.length > 0) {
    run.secondary = remaining;
  } else {
    delete run.secondary;
  }
  return { ids: [...dropped], inbox };
}

export function settleAbandoned(tx: Tx, abandoned: AbandonedEntries): void {
  if (abandoned.ids.length === 0) {
    return;
  }
  const dropped = new Set(abandoned.ids);
  const removed = new Set<number>();
  for (let index = abandoned.inbox.items.length - 1; index >= 0; index--) {
    const item = abandoned.inbox.items[index];
    if (item !== undefined && item.reserved === undefined && dropped.has(item.id)) {
      abandoned.inbox.items.splice(index, 1);
      removed.add(item.id);
    }
  }
  for (const id of abandoned.ids) {
    if (removed.has(id)) {
      tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
    }
  }
}

export async function abandonUnkeptEntries(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<void> {
  const abandoned = await prepareAbandonUnkept(p, tx, run);
  if (abandoned !== undefined) {
    settleAbandoned(tx, abandoned);
  }
}

export function waitForSettlement(
  p: Pick<SubagentsDurablePrimitives, "SubmissionSettled">,
  stop: SignalToken<{ runId: number }>,
  submissionId: number,
  options: {
    secondary?: readonly Secondary[] | undefined;
    primaryPending?: boolean;
    stopping?: boolean;
    abortedYield?: boolean;
    usageStart?: UsageTotals | undefined;
  } = {},
): Next<ReporterState> {
  const {
    secondary = [],
    primaryPending = true,
    stopping = false,
    abortedYield = false,
    usageStart,
  } = options;
  return {
    status: "sleeping",
    checkpoint: settledCheckpoint(submissionId, { stopping, abortedYield, usageStart }),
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
      ...(checkpoint.usageStart === undefined ? {} : { usageStart: checkpoint.usageStart }),
      ...(abortedYield ? { abortedYield: true } : {}),
      baseline: reporterWatchBaseline(run, live, inbox),
    },
  };
}

export function nextWhileUnsettled(args: {
  p: Pick<SubagentsDurablePrimitives, "SubmissionSettled">;
  stop: SignalToken<{ runId: number }>;
  checkpoint: ReporterCheckpoint;
  run: Run;
  record: Submission;
  secondary: readonly SecondaryRecord[];
  live: LiveRun | undefined;
  inbox: readonly number[];
  pendingMessages: boolean;
}): Next<ReporterState> | undefined {
  const { p, stop, checkpoint, run, record, secondary, live, inbox } = args;
  const stopping = checkpoint.stopping === true || run.status === "stopping";
  const abortedYield = checkpoint.abortedYield === true || run.yieldAborted === true;
  // Dispatch can leave a backlog waiting for the primary to join the live generation.
  if (
    args.pendingMessages &&
    !stopping &&
    record.status === "placed" &&
    live !== undefined &&
    live.yield === undefined &&
    live.inputs.includes(checkpoint.submissionId)
  ) {
    return flushNext(checkpoint.submissionId, undefined, checkpoint.usageStart);
  }
  const outstandingPairs = unsettledSecondary(secondary, stopping);
  const primaryPending = unsettledRecord(record);
  const queuedPrimary = record.status === "queued" && inbox.includes(record.id);
  if (!primaryPending && (outstandingPairs.length === 0 || live === undefined)) {
    return undefined;
  }
  if (
    live !== undefined &&
    canWatch(outstandingPairs, primaryPending, live, stopping, run, queuedPrimary)
  ) {
    return watchNext(checkpoint, run, live, inbox, abortedYield);
  }
  return waitForSettlement(p, stop, checkpoint.submissionId, {
    secondary: outstandingPairs.map(({ entry }) => entry),
    primaryPending,
    stopping,
    abortedYield,
    usageStart: checkpoint.usageStart,
  });
}

export function hasOwnedParkedYield(live: LiveRun | undefined, run: Run): boolean {
  if (live?.yield === undefined) {
    return false;
  }
  const owned = withdrawalIds(run, []);
  return live.inputs.some((id) => owned.has(id));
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
  return stopping && hasOwnedParkedYield(live, run);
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

function hasReservedOwnedInput(
  items: readonly InboxItem[],
  run: Run,
  extraOwned: readonly number[],
): boolean {
  const owned = withdrawalIds(run, extraOwned);
  return items.some((item) => item.reserved !== undefined && owned.has(item.id));
}

function ownsGeneration(opener: number | undefined, owned: ReadonlySet<number>, run: Run): boolean {
  return (
    opener !== undefined &&
    (owned.has(opener) || run.secondary?.some((item) => item.submissionId === opener) === true)
  );
}

function stopOwnedInputs(
  tx: Tx,
  run: Run,
  live: LiveRun | undefined,
  inbox: { items: InboxItem[] },
  extraOwned: readonly number[],
): "abort" | WatchBaseline | undefined {
  const owned = withdrawalIds(run, extraOwned);
  const reservations: number[] = [];
  for (let index = inbox.items.length - 1; index >= 0; index--) {
    const item = inbox.items[index];
    if (item === undefined || !owned.has(item.id)) {
      continue;
    }
    if (item.reserved !== undefined) {
      reservations.push(item.id);
      continue;
    }
    inbox.items.splice(index, 1);
    tx.settleSubmission(item.id, { status: "unanswered", reason: "aborted" });
  }
  const placed = live?.inputs.filter((id) => owned.has(id)) ?? [];
  if (placed.length > 0 && ownsGeneration(live?.inputs[0], owned, run)) {
    return "abort";
  }
  // A placed steer may be part of someone else's run. Cancel its tracked input
  // without aborting the shared generation or withdrawing the host's own queue.
  for (const id of placed) {
    tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
  }
  if (live !== undefined && reservations.length > 0) {
    return {
      ...reporterWatchBaseline(
        run,
        live,
        inbox.items.map((item) => item.id),
      ),
      reservations,
    };
  }
  return undefined;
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
  for (;;) {
    const outcome: { action?: "abort" | WatchBaseline | undefined } = {};
    await runtime.commit(async (tx): Promise<undefined> => {
      const group = await tx.doc(docs.group, runtime.conversationId);
      const run = group.runs[input.runId];
      if (
        run === undefined ||
        !(stopping ? run.status === "stopping" : active(run) || run.drainingBefore === true) ||
        run.reporterId !== runtime.taskId ||
        run.conversationId !== child.id ||
        !isLatest(group, run) ||
        (await tx.doc(docs.member, child.id)).child?.latestRunId !== run.runId
      ) {
        outcome.action = undefined;
        return;
      }
      const live = (await tx.doc(p.LiveDoc, child.id)).run;
      const inbox = await tx.doc(p.InboxDoc, child.id);
      outcome.action = stopOwnedInputs(tx, run, live, inbox, extraOwned);
      return;
    }, context);
    if (outcome.action === undefined) {
      return;
    }
    if (outcome.action === "abort") {
      await child.abort(context);
      return;
    }
    // An offer is still queued, but the provider might already have accepted it.
    // Reconcile after the host confirms placement or makes it withdrawable again.
    if (
      !(await watchReporterChange(
        p,
        docs.group,
        runtime,
        child.id,
        runtime.conversationId,
        input.runId,
        outcome.action,
        context,
      ))
    ) {
      return;
    }
  }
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

function queuedOwnedSubmissionId(
  record: Submission,
  secondary: readonly SecondaryRecord[],
  queued: ReadonlySet<number>,
): number | undefined {
  if (unsettledRecord(record) && queued.has(record.id)) {
    return record.id;
  }
  return secondary.findLast(
    ({ entry, record: item }) => unsettledRecord(item) && queued.has(entry.submissionId),
  )?.entry.submissionId;
}

async function resumeChildInbox(args: {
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
  usageStart?: UsageTotals | undefined;
}): Promise<Next<ReporterState> | undefined> {
  const { p, stop, tx, child, run, before, draining = false, usageStart } = args;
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
    return watchBeforeNext(before, run, live, inboxIds, draining, usageStart);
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
    checkpoint: {
      phase: "dispatch",
      before,
      ...(usageStart === undefined ? {} : { usageStart }),
    },
    signals: [p.SubmissionSettled.key(before.key), stop.key("stop")],
  };
}

export function abortedBeforeStop(
  before: BeforeSubmission | undefined,
  prior: Submission | undefined,
  live: LiveRun | undefined,
  run: Run,
  inbox: readonly InboxItem[],
): Next<ReporterState> | undefined {
  if (
    hasReservedOwnedInput(inbox, run, before?.keep === false ? [before.submissionId] : []) ||
    (before !== undefined &&
      before.keep === false &&
      prior?.status === "placed" &&
      live?.inputs.includes(before.submissionId) === true)
  ) {
    return {
      status: "running",
      checkpoint: {
        phase: "dispatch",
        ...(before === undefined ? {} : { before }),
        abortBefore: true,
      },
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
  usageStart?: UsageTotals,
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
    return latest ? settledNext(submissionId, { usageStart }) : undefined;
  }
  if (live.inputs.includes(submissionId)) {
    return undefined;
  }
  // The primary is queued behind a live host generation. Watch for that
  // generation ending so a kept queue can be resumed instead of sleeping.
  return watchNext(
    { submissionId, usageStart },
    run,
    live,
    inbox.map((item) => item.id),
    false,
  );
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
  queuedIds: ReadonlySet<number>;
  latest: boolean;
  effectiveStopping: boolean;
  effectiveAbortedYield: boolean;
  submissionId: number;
  usageStart?: UsageTotals | undefined;
}): Promise<{
  live: LiveRun | undefined;
  inboxIds: number[];
  queuedIds: ReadonlySet<number>;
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
    primaryPending ||
    effectiveOutcome(args.record, args.secondary, args.effectiveStopping).result.status ===
      "answered";
  if (!shouldResume) {
    return unchanged;
  }
  const queuedOwned = queuedOwnedSubmissionId(args.record, args.secondary, args.queuedIds);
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
    queuedOwnedSubmissionId(resumed.record, args.secondary, resumed.queuedIds) === undefined
  ) {
    return updated;
  }
  return {
    ...updated,
    next: waitForSettlement(args.p, args.stop, args.submissionId, {
      secondary: args.secondary
        .filter(({ record: item }) => unsettledRecord(item))
        .map(({ entry }) => entry),
      primaryPending: unsettledRecord(resumed.record),
      stopping: args.effectiveStopping,
      abortedYield: args.effectiveAbortedYield,
      usageStart: args.usageStart,
    }),
  };
}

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
  at: number;
  notice: NoticeDraft;
  finish: FinishRun;
  usageStart?: UsageTotals | undefined;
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
  const runUsage = await settledRunUsage(args.p, args.tx, args.run, args.usageStart);
  Object.assign(args.run, await runActivity(args.p, args.tx, args.run, result.answerEntryId));
  await args.parent.admit(
    args.tx,
    args.notice(
      args.at,
      args.run,
      result.status,
      text,
      outcomeRecord.status === "unanswered" ? outcomeRecord : undefined,
      runUsage,
    ),
  );
  const adopt =
    args.latest &&
    (hasUnsettledKept(args.secondary) ||
      (!args.stopping && hasQueuedSecondary(args.secondary, args.queuedIds)));
  await args.finish(args.tx, args.group, args.run, adopt, args.stopping, args.at);
  Object.assign(args.run, result);
  return completed(result);
}

export async function notifyAbortedRun(
  tx: Tx,
  run: Run,
  parent: ConversationHandle,
  notice: NoticeDraft,
  at: number,
): Promise<void> {
  if (run.status === "stopping") {
    run.status = "aborted";
    await parent.admit(tx, notice(at, run, run.status));
    return;
  }
  run.status = "failed";
  run.reason = "Reporter aborted";
  await parent.admit(tx, notice(at, run, run.status, run.reason, { reason: run.reason }));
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
