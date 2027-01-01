import { localSendRequestId, recordLocalAdmission } from "./intercom-sent.ts";
import type { Attributed, MessageOrigin } from "../shared/message-origin.ts";
import {
  agentLineage,
  NAME,
  pageBytes,
  runLineage,
  trackSecondary,
  utf8,
  type BeforeSubmission,
  type Group,
  type Member,
  type PendingMessage,
  type Placement,
  type Run,
  type Secondary,
  type UsageTotals,
} from "./state.ts";
import { formatUsageSummary, formatUsageTag } from "./usage.ts";
import type {
  ChildModelSync,
  ConversationHandle,
  Doc,
  Json,
  LiveRun,
  Next,
  SignalToken,
  Submission,
  SubmissionDraft,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  Task,
  TaskOptions,
  Tx,
} from "./types.ts";

export type Report = {
  runId: number;
  conversationId: number;
  prompt: string;
  origin?: MessageOrigin;
  message: boolean;
  sendTaskId?: number;
  placement?: Placement;
  adopt?: true;
};
export type MoveCheckpoint = { phase: "move"; attempted?: true };
export type LiveBaseline = {
  taskId?: number;
  inputs: number[];
  yieldAnswer?: number;
  yieldTaskCount: number;
};
export type WatchBaseline = {
  live: LiveBaseline;
  status: Run["status"];
  successor?: number;
  inbox?: number[];
  reservations?: number[];
};
export type ReporterCheckpoint = {
  submissionId: number;
  stopping?: true;
  abortedYield?: true;
  usageStart?: UsageTotals | undefined;
};
export type SecondaryRecord = { entry: Secondary; record: Submission | undefined };
export type ReporterState =
  | MoveCheckpoint
  | {
      phase: "dispatch";
      before?: BeforeSubmission;
      abortBefore?: true;
      usageStart?: UsageTotals | undefined;
      hostSync?: ChildModelSync | undefined;
    }
  | { phase: "drainBefore"; abortedNotified: true; before?: BeforeSubmission }
  | {
      phase: "flush";
      submissionId: number;
      flushed?: number;
      usageStart?: UsageTotals | undefined;
    }
  | {
      phase: "settled";
      submissionId: number;
      stopping?: true;
      abortedYield?: true;
      usageStart?: UsageTotals | undefined;
    }
  | {
      phase: "watch";
      submissionId?: number;
      stopping?: true;
      abortedYield?: true;
      before?: BeforeSubmission;
      draining?: true;
      adopt?: true;
      baseline?: WatchBaseline;
      usageStart?: UsageTotals | undefined;
    };

const MAX_NOTICE_BYTES = 32_768;

export function liveBaseline(run: {
  taskId?: number;
  inputs: readonly number[];
  yield?: { readonly answer: number; readonly tasks: readonly number[] };
}): LiveBaseline {
  return {
    inputs: [...run.inputs],
    yieldTaskCount: run.yield?.tasks.length ?? 0,
    ...(run.taskId === undefined ? {} : { taskId: run.taskId }),
    ...(run.yield === undefined ? {} : { yieldAnswer: run.yield.answer }),
  };
}

export function reporterWatchBaseline(
  run: Run,
  live: LiveRun,
  inbox: readonly number[],
): WatchBaseline {
  return {
    live: liveBaseline(live),
    status: run.status,
    ...(run.successor === undefined ? {} : { successor: run.successor }),
    inbox: [...inbox],
  };
}

export const completed = (result: Json = null) =>
  ({ status: "terminal", outcome: { status: "completed", result } }) as const;
export const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

export function inputEntry(
  origin: MessageOrigin = { kind: "unknown" },
): Attributed<{ kind: "pi.user" }> {
  return { kind: "pi.user", origin };
}

export async function admitPendingMessage(
  child: ConversationHandle,
  tx: Tx,
  group: Group,
  run: Run,
  message: PendingMessage,
): Promise<void> {
  const key = `secondary:${message.operationId}`;
  const submissionId = await child.admit(tx, {
    type: "input",
    content: message.content,
    entry: inputEntry(message.origin),
    whenBusy: "steer",
    whenIdle: "reject",
    onAbort: message.keep ? "keep" : "withdraw",
    requestId: message.keep
      ? localSendRequestId(message.operationId)
      : `${NAME}:steer:${message.operationId}`,
    notify: { taskId: run.reporterId, key },
  });
  if (message.keep) {
    recordLocalAdmission(group, message.operationId, run.conversationId, submissionId);
  }
  trackSecondary(run, {
    submissionId,
    key,
    keep: message.keep,
    ...(message.sibling === undefined ? {} : { sibling: message.sibling }),
  });
}

export async function secondaryRecords(tx: Tx, run: Run): Promise<SecondaryRecord[]> {
  const records: SecondaryRecord[] = [];
  for (const entry of run.secondary ?? []) {
    records.push({ entry, record: await tx.submission(entry.submissionId) });
  }
  return records;
}

export function settledCheckpoint(
  submissionId: number,
  options: {
    stopping?: boolean;
    abortedYield?: boolean;
    usageStart?: UsageTotals | undefined;
  } = {},
): ReporterCheckpoint & { phase: "settled" } {
  const checkpoint: ReporterCheckpoint & { phase: "settled" } = {
    phase: "settled",
    submissionId,
    ...(options.stopping === true ? { stopping: true } : {}),
    ...(options.abortedYield === true ? { abortedYield: true } : {}),
  };
  if (options.usageStart !== undefined) {
    checkpoint.usageStart = options.usageStart;
  }
  return checkpoint;
}

export function settledNext(
  submissionId: number,
  options: {
    stopping?: boolean;
    abortedYield?: boolean;
    usageStart?: UsageTotals | undefined;
  } = {},
): Next<ReporterState> {
  return {
    status: "running",
    checkpoint: settledCheckpoint(submissionId, options),
  };
}

export function flushNext(
  submissionId: number,
  flushed: number | undefined,
  usageStart?: UsageTotals,
): Next<ReporterState> {
  const checkpoint: Extract<ReporterState, { phase: "flush" }> = {
    phase: "flush",
    submissionId,
    ...(flushed === undefined ? {} : { flushed }),
  };
  if (usageStart !== undefined) {
    checkpoint.usageStart = usageStart;
  }
  return { status: "running", checkpoint };
}

export function settlement(record: Submission): Pick<Run, "status" | "answerEntryId" | "reason"> {
  if (record.status === "done" && record.answer !== undefined) {
    return { status: "answered", answerEntryId: record.answer };
  }
  if (record.status !== "unanswered") {
    throw new Error("Input has not settled");
  }
  const { reason } = record;
  if (reason === "aborted") {
    const detail =
      typeof record.detail === "string" &&
      record.detail.trim() !== "" &&
      record.detail !== "aborted"
        ? record.detail
        : undefined;
    return { status: "aborted", ...(detail === undefined ? {} : { reason: detail }) };
  }
  const unanswered = ["nothing_to_answer", "reset", "turn_limit"].includes(reason);
  return {
    status: unanswered ? "unanswered" : "failed",
    reason: typeof record.detail === "string" ? `${reason}: ${record.detail}` : reason,
  };
}

export function background(conversationId: number): TaskOptions {
  return { conversationId, ownership: { kind: "conversation" }, background: true } as const;
}

export function pending(group: Group, runId: number): PendingMessage[] {
  return (group.pendingMessages[runId] ?? []).map(
    ({ beforePrimary: _beforePrimary, ...message }) => message,
  );
}

function truncateNoticeText(value: string): {
  text: string;
  truncated: boolean;
  page: ReturnType<typeof pageBytes>;
} {
  const bytes = utf8.encode(value);
  if (bytes.length <= MAX_NOTICE_BYTES) {
    return {
      text: value,
      truncated: false,
      page: { offset: 0, endOffset: bytes.length, length: bytes.length, text: value },
    };
  }
  const page = pageBytes(bytes, { length: MAX_NOTICE_BYTES });
  return { text: `${page.text}…`, truncated: true, page };
}

function noticePreview(
  runId: number,
  status: Run["status"],
  text: string | undefined,
  agentRuns: string,
): { preview: string | undefined; body: string } {
  if (text === undefined) {
    return { preview: undefined, body: "" };
  }
  const clipped = truncateNoticeText(text);
  if (status !== "answered") {
    return { preview: clipped.text, body: "" };
  }
  const preview = clipped.truncated
    ? `${clipped.page.text}\n[Truncated: bytes 0-${clipped.page.endOffset - 1} of ${clipped.page.length}; continue with ${agentRuns} inspect runId=${runId} offset=${clipped.page.endOffset}]`
    : text;
  return { preview, body: clipped.text };
}

export function noticeDraft(
  run: Run,
  status: Run["status"],
  text: string | undefined,
  record: { reason: string; detail?: Json } | undefined,
  agentRuns: string,
  inputDraft: SubagentsDurableOptions["inputDraft"],
  usage?: UsageTotals,
): SubmissionDraft {
  const { preview, body } = noticePreview(run.runId, status, text, agentRuns);
  const failureDetail =
    typeof record?.detail === "string" ? truncateNoticeText(record.detail).text : undefined;
  const usageSummary = formatUsageSummary(usage);
  const usageTag = formatUsageTag(usageSummary);
  const unsuccessful = status === "aborted" ? "stopped" : "failed";
  const outcome = status === "answered" ? "answered" : unsuccessful;
  const input = inputDraft?.({
    kind: "report",
    conversation: String(run.conversationId),
    label: run.label ?? "Subagent",
    outcome,
    text: `Subagent ${run.name} (runId ${run.runId}) ${status}${usageTag}${preview === undefined ? "" : `: ${preview}`}`,
    body,
    ...runLineage(run),
    ...(usageSummary === undefined ? {} : { usage: usageSummary }),
    ...(outcome === "failed" && record !== undefined
      ? {
          failure: {
            reason: record.reason,
            ...(failureDetail === undefined ? {} : { detail: failureDetail }),
          },
        }
      : {}),
  });
  return {
    type: "input",
    ...(input ?? {
      content: `Subagent ${run.name} (run ${run.runId}) ${status}${usageTag}${preview === undefined ? "" : `: ${preview}`}`,
    }),
    entry: {
      kind: "pi.user",
      ...input?.entry,
      origin: { kind: "agent", name: run.name },
    },
    whenBusy: "steer",
    onAbort: "keep",
    requestId: `${NAME}:report:${run.reporterId}`,
  };
}

async function inheritedSecondary(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  predecessor: Run,
  conversationId: number,
): Promise<Secondary[] | undefined> {
  const entries = predecessor.secondary;
  if (entries === undefined || entries.length === 0) {
    if (entries !== undefined) {
      delete predecessor.secondary;
    }
    return undefined;
  }
  const queued = new Set((await tx.doc(p.InboxDoc, conversationId)).items.map((item) => item.id));
  const secondary: Secondary[] = [];
  const remaining: Secondary[] = [];
  for (const entry of entries) {
    if (queued.has(entry.submissionId)) {
      secondary.push({ ...entry, inherited: true });
    } else {
      remaining.push(entry);
    }
  }
  if (remaining.length > 0) {
    predecessor.secondary = remaining;
  } else {
    delete predecessor.secondary;
  }
  return secondary.length === 0 ? undefined : secondary;
}

function transferPending(group: Group, predecessor: Run, runId: number, message: boolean): void {
  // A tool can see an idle child before its prior reporter has drained the queue.
  const remaining = pending(group, predecessor.runId);
  if (remaining.length > 0) {
    for (const item of remaining) {
      item.beforePrimary = true;
    }
    group.pendingMessages[runId] = remaining;
    delete group.pendingMessages[predecessor.runId];
  }
  if (!message) {
    predecessor.handled = true;
  }
}

export function interruptedPlacement(
  group: Group,
  run: Run,
  placement: Placement,
  status: "placed" | "failed" | "skipped" | "unknown",
): void {
  delete run.pendingPlacement;
  const entry = group.children[run.conversationId];
  if (entry?.latestRunId !== run.runId) {
    return;
  }
  if (placement.fresh) {
    // An unplaced new child must never wake at the inherited location.
    if (status !== "placed") {
      delete group.children[run.conversationId];
      delete group.pendingMessages[run.runId];
    }
  } else if (status === "placed" || status === "unknown") {
    // The host may have moved the child without the new permissions taking effect.
    entry.placementIncomplete = true;
  }
}

function rootRunId(group: Group, runId: number, predecessor: Run | undefined): number {
  if (predecessor === undefined) {
    return runId;
  }
  let prior = predecessor;
  while (prior.rootId === undefined && prior.predecessor !== undefined) {
    const previous: Run | undefined = group.runs[prior.predecessor];
    if (previous === undefined) {
      break;
    }
    prior = previous;
  }
  return prior.rootId ?? prior.runId;
}

function pendingPlacementOf(placement: Placement | undefined): Pick<Run, "pendingPlacement"> {
  return placement === undefined ? {} : { pendingPlacement: placement.fresh ? "fresh" : "move" };
}

async function withdrawPredecessorPrimary(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  predecessor: Run | undefined,
  conversationId: number,
): Promise<void> {
  if (predecessor?.submissionId === undefined) {
    return;
  }
  const inbox = await tx.doc(p.InboxDoc, conversationId);
  const index = inbox.items.findIndex(
    (item) => item.id === predecessor.submissionId && item.reserved === undefined,
  );
  if (index >= 0) {
    inbox.items.splice(index, 1);
    tx.settleSubmission(predecessor.submissionId, { status: "unanswered", reason: "aborted" });
  }
}

export async function startRun(
  p: Pick<SubagentsDurablePrimitives, "AgentDoc" | "InboxDoc">,
  reporter: Task<Report, ReporterState>,
  tx: Tx,
  group: Group,
  member: Member,
  input: Omit<Report, "runId"> & {
    anchorId: number;
    startedAt: number;
    context?: Run["context"];
    inheritedCwd?: string | undefined;
  },
  predecessor?: Run,
): Promise<Run> {
  const runId = member.latestRunId;
  const {
    anchorId,
    startedAt,
    context = predecessor?.context,
    inheritedCwd = predecessor?.cwd,
    ...report
  } = input;
  const { conversationId, message } = report;
  const origin =
    report.origin ??
    (message ? { kind: "unknown" } : { kind: "parent", name: String(member.parentId) });
  const secondary =
    predecessor === undefined
      ? undefined
      : await inheritedSecondary(p, tx, predecessor, conversationId);
  await withdrawPredecessorPrimary(p, tx, predecessor, conversationId);
  const reporterId = await tx.createTask(
    reporter,
    { runId, ...report, origin },
    background(member.parentId),
  );
  const lineage = agentLineage(await tx.doc(p.AgentDoc, conversationId));
  const run: Run = {
    runId,
    conversationId,
    anchorId,
    reporterId,
    name: member.name,
    ...(member.label === undefined ? {} : { label: member.label }),
    status: "pending",
    readOnly: member.readOnly,
    handled: false,
    startedAt,
    rootId: rootRunId(group, runId, predecessor),
    ...(context === undefined ? {} : { context }),
    ...(inheritedCwd === undefined ? {} : { cwd: inheritedCwd }),
    ...lineage,
    ...pendingPlacementOf(report.placement),
    ...(secondary === undefined ? {} : { secondary }),
  };
  if (predecessor !== undefined) {
    transferPending(group, predecessor, runId, message);
    run.predecessor = predecessor.runId;
    run.beforeSubmission = null;
    predecessor.successor = runId;
  }
  group.runs[runId] = run;
  // Starting a retry must not lift a placement fence before its move commits.
  group.children[conversationId] = {
    ...group.children[conversationId],
    latestRunId: runId,
    name: member.name,
  };
  return run;
}

export async function admitBeforeMessage(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc" | "SubmissionSettled">;
  stop: SignalToken<{ runId: number }>;
  tx: Tx;
  child: ConversationHandle;
  group: Group;
  input: Report;
  queue: NonNullable<Group["pendingMessages"][string]>;
  index: number;
  earlier: PendingMessage;
  run: Run;
  taskId: number;
  usageStart?: UsageTotals | undefined;
}): Promise<Next<ReporterState>> {
  const { p, stop, tx, child, group, input, queue, index, earlier, run, taskId, usageStart } = args;
  const key = `before:${earlier.operationId}`;
  const submissionId = await child.admit(tx, {
    type: "input",
    content: earlier.content,
    entry: inputEntry(earlier.origin),
    requestId: earlier.keep
      ? localSendRequestId(earlier.operationId)
      : `${NAME}:steer:${earlier.operationId}`,
    notify: { taskId, key },
    whenBusy: "steer",
    onAbort: earlier.keep ? "keep" : "withdraw",
  });
  if (earlier.keep) {
    recordLocalAdmission(group, earlier.operationId, run.conversationId, submissionId);
  }
  queue.splice(index, 1);
  if (queue.length === 0) {
    delete group.pendingMessages[input.runId];
  }
  const before: BeforeSubmission = { submissionId, key, keep: earlier.keep };
  run.beforeSubmission = before;
  const live = (await tx.doc(p.LiveDoc, input.conversationId)).run;
  const inbox = (await tx.doc(p.InboxDoc, input.conversationId)).items;
  const checkpoint = {
    phase: "dispatch" as const,
    before,
    ...(usageStart === undefined ? {} : { usageStart }),
  };
  if (
    inbox.some((item) => item.id === submissionId) &&
    live?.inputs.includes(submissionId) !== true
  ) {
    if (live !== undefined) {
      return watchBeforeNext(
        before,
        run,
        live,
        inbox.map((item) => item.id),
        false,
        usageStart,
      );
    }
    return { status: "running", checkpoint };
  }
  return {
    status: "sleeping",
    checkpoint,
    signals: [p.SubmissionSettled.key(key), stop.key("stop")],
  };
}

export function watchBeforeNext(
  before: BeforeSubmission,
  run: Run,
  live: LiveRun,
  inbox: readonly number[],
  draining = false,
  usageStart?: UsageTotals,
): Next<ReporterState> {
  return {
    status: "running",
    checkpoint: {
      phase: "watch",
      before,
      ...(draining ? { draining: true } : {}),
      ...(usageStart === undefined ? {} : { usageStart }),
      baseline: reporterWatchBaseline(run, live, inbox),
    },
  };
}

export function watchAdoptNext(
  run: Run,
  live: LiveRun,
  inbox: readonly number[],
  usageStart?: UsageTotals,
): Next<ReporterState> {
  const checkpoint: Extract<ReporterState, { phase: "watch" }> = {
    phase: "watch",
    adopt: true,
    baseline: reporterWatchBaseline(run, live, inbox),
  };
  if (usageStart !== undefined) {
    checkpoint.usageStart = usageStart;
  }
  return { status: "running", checkpoint };
}

export type NoticeDraft = (
  endedAt: number,
  run: Run,
  status: Run["status"],
  text?: string,
  record?: { reason: string; detail?: Json },
  usage?: UsageTotals,
) => SubmissionDraft;
export type FinishRun = (
  tx: Tx,
  group: Group,
  run: Run,
  adopt: boolean,
  stopping: boolean,
  at: number,
) => Promise<void>;

async function settleAdoptWithoutWork(args: {
  tx: Tx;
  group: Group;
  run: Run;
  parent: ConversationHandle;
  at: number;
  notice: NoticeDraft;
  finish: FinishRun;
  usageStart?: UsageTotals | undefined;
}): Promise<Next<ReporterState>> {
  const { tx, group, run, parent, at, notice, finish, usageStart } = args;
  const settled = (await secondaryRecords(tx, run)).filter(({ record }) => {
    if (record === undefined || record.conversationId !== run.conversationId) {
      return false;
    }
    if (record.type !== "input" && record.type !== "continue") {
      return false;
    }
    return (
      record.status === "unanswered" || (record.status === "done" && record.answer !== undefined)
    );
  });
  let chosen: SecondaryRecord | undefined;
  for (const item of settled) {
    const record = item.record;
    if (record?.status !== "done" || record.answer === undefined) {
      continue;
    }
    const best = chosen?.record;
    if (best?.status === "done" && best.answer !== undefined && best.answer >= record.answer) {
      continue;
    }
    chosen = item;
  }
  chosen ??= settled.at(-1);
  if (chosen !== undefined) {
    return settledNext(chosen.entry.submissionId, { usageStart });
  }
  await parent.admit(tx, notice(at, run, "aborted"));
  run.status = "aborted";
  await finish(tx, group, run, false, false, at);
  return completed({ status: "aborted" });
}

export async function adoptDispatch(args: {
  p: Pick<SubagentsDurablePrimitives, "InboxDoc" | "LiveDoc">;
  tx: Tx;
  group: Group;
  run: Run;
  adopt: boolean;
  parent: ConversationHandle;
  at: number;
  notice: NoticeDraft;
  finish: FinishRun;
  usageStart?: UsageTotals | undefined;
}): Promise<Next<ReporterState> | undefined> {
  const { p, tx, group, run, adopt, parent, at, notice, finish, usageStart } = args;
  if (!adopt) {
    return undefined;
  }
  const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
  const inbox = (await tx.doc(p.InboxDoc, run.conversationId)).items;
  if (live !== undefined) {
    return watchAdoptNext(
      run,
      live,
      inbox.map((item) => item.id),
      usageStart,
    );
  }
  const queued = new Set(inbox.map((item) => item.id));
  const ownedQueued = (run.secondary ?? []).some((entry) => queued.has(entry.submissionId));
  if (ownedQueued) {
    return undefined;
  }
  return settleAdoptWithoutWork({
    tx,
    group,
    run,
    parent,
    at,
    notice,
    finish,
    usageStart,
  });
}

type HandoffSource = { run: Run; startedAt: number };

export async function handoff(
  p: Pick<SubagentsDurablePrimitives, "AgentDoc" | "InboxDoc">,
  reporter: Task<Report, ReporterState>,
  memberDoc: Doc<{ child?: Member }>,
  tx: Tx,
  group: Group,
  { run, startedAt }: HandoffSource,
  remaining: PendingMessage[],
): Promise<void> {
  const [first, ...rest] = remaining;
  delete group.pendingMessages[run.runId];
  if (first === undefined) {
    return;
  }
  const member = (await tx.doc(memberDoc, run.conversationId)).child;
  if (member?.latestRunId !== run.runId) {
    throw new Error("Stale child run");
  }
  // The previous reporter's ID uniquely identifies a wake without a new tool call.
  member.latestRunId = run.reporterId;
  await startRun(
    p,
    reporter,
    tx,
    group,
    member,
    {
      conversationId: run.conversationId,
      anchorId: run.anchorId,
      startedAt,
      prompt: first.content,
      message: first.keep,
      ...(first.origin === undefined ? {} : { origin: first.origin }),
      ...(first.keep && group.receipts[first.operationId]?.["conversationId"] === run.conversationId
        ? { sendTaskId: first.operationId }
        : {}),
    },
    run,
  );
  if (rest.length > 0) {
    group.pendingMessages[member.latestRunId] = rest;
  }
}

export async function adoptKept(
  p: Pick<SubagentsDurablePrimitives, "AgentDoc" | "InboxDoc">,
  reporter: Task<Report, ReporterState>,
  memberDoc: Doc<{ child?: Member }>,
  tx: Tx,
  group: Group,
  { run, startedAt }: HandoffSource,
  messages: PendingMessage[],
): Promise<void> {
  const member = (await tx.doc(memberDoc, run.conversationId)).child;
  if (member?.latestRunId !== run.runId) {
    throw new Error("Stale child run");
  }
  member.latestRunId = run.reporterId;
  if (messages.length > 0) {
    group.pendingMessages[run.runId] = messages;
  } else {
    delete group.pendingMessages[run.runId];
  }
  const next = await startRun(
    p,
    reporter,
    tx,
    group,
    member,
    {
      conversationId: run.conversationId,
      anchorId: run.anchorId,
      startedAt,
      prompt: "",
      message: true,
      adopt: true,
    },
    run,
  );
  // Queued messages follow the adopted continue rather than running ahead of it.
  for (const item of group.pendingMessages[next.runId] ?? []) {
    delete item.beforePrimary;
  }
}

export async function admitPrimary(args: {
  tx: Tx;
  child: ConversationHandle;
  group: Group;
  input: Report;
  taskId: number;
  parentId: number;
}): Promise<number> {
  const { tx, child, group, input, taskId } = args;
  if (input.adopt === true) {
    return child.admit(tx, {
      type: "continue",
      requestId: `${NAME}:adopt:${taskId}`,
      notify: { taskId, key: "settled" },
    });
  }
  const { sendTaskId } = input;
  const submissionId = await child.admit(tx, {
    type: "input",
    content: input.prompt,
    entry: inputEntry(
      input.origin ?? (input.message ? undefined : { kind: "parent", name: String(args.parentId) }),
    ),
    requestId:
      sendTaskId === undefined ? `${NAME}:input:${taskId}` : localSendRequestId(sendTaskId),
    notify: { taskId, key: "settled" },
    whenBusy: "steer",
    // Once admitted, this is the tracked run's own input, even for an Intercom wake.
    onAbort: "withdraw",
  });
  if (sendTaskId !== undefined) {
    recordLocalAdmission(group, sendTaskId, input.conversationId, submissionId);
  }
  return submissionId;
}
