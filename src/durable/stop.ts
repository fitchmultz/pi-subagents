import {
  reporterWatchBaseline,
  type Report,
  type ReporterState,
  type WatchBaseline,
} from "./reporter.ts";
import { settleAbandoned, unsettledRecord, type AbandonedEntries } from "./settlement.ts";
import {
  active,
  isLatest,
  NAME,
  type BeforeSubmission,
  type Documents,
  type Group,
  type Run,
} from "./state.ts";
import type {
  DurableContext,
  GenerationHarness,
  InboxItem,
  Invocation,
  LiveRun,
  Next,
  Submission,
  SubagentsDurablePrimitives,
  Tx,
} from "./types.ts";
import { watchReporterChange } from "./watch.ts";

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

function ownsLiveGeneration(
  live: LiveRun | undefined,
  owned: ReadonlySet<number>,
  run: Run,
): boolean {
  return (
    live !== undefined &&
    ownsGeneration(live.inputs[0], owned, run) &&
    live.inputs.some((id) => owned.has(id))
  );
}

async function findLegacyBeforeSubmission(
  tx: Tx,
  run: Run,
  ids: Iterable<number>,
): Promise<BeforeSubmission | undefined> {
  // A terminal native task no longer has its checkpoint. Recover only old
  // admissions by matching their durable notification and idempotency key.
  const prefix = "before:";
  for (const id of ids) {
    const record = await tx.submission(id);
    const key = record?.notify?.key;
    if (
      record?.type !== "input" ||
      record.conversationId !== run.conversationId ||
      record.notify?.taskId !== run.reporterId ||
      key?.startsWith(prefix) !== true ||
      !unsettledRecord(record)
    ) {
      continue;
    }
    const operationId = key.slice(prefix.length);
    const keep = record.requestId === `${NAME}:send:${operationId}`;
    if (keep || record.requestId === `${NAME}:steer:${operationId}`) {
      return { submissionId: id, key, keep };
    }
  }
  return undefined;
}

export async function resolveBeforeSubmission(
  tx: Tx,
  run: Run,
  legacyIds: () => Iterable<number> | Promise<Iterable<number>>,
): Promise<BeforeSubmission | undefined> {
  if (
    run.beforeSubmission !== undefined ||
    run.predecessor === undefined ||
    run.submissionId !== undefined ||
    run.pendingPlacement !== undefined
  ) {
    return run.beforeSubmission ?? undefined;
  }
  const before = await findLegacyBeforeSubmission(tx, run, await legacyIds());
  run.beforeSubmission = before ?? null;
  return before;
}

async function ownedInputs(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc" | "InboxDoc">,
  tx: Tx,
  run: Run,
  extraOwned: readonly number[] = [],
) {
  const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
  const inbox = await tx.doc(p.InboxDoc, run.conversationId);
  const owned = withdrawalIds(run, extraOwned);
  if (extraOwned.length === 0) {
    const before = await resolveBeforeSubmission(tx, run, () => [
      ...(live?.inputs ?? []),
      ...inbox.items.map((item) => item.id),
    ]);
    if (before?.keep === false) {
      owned.add(before.submissionId);
    }
  }
  return { live, inbox, owned };
}

const MISSING_HARNESS =
  "Stopping live child work requires a Durable Harness. Set the harness option to return the active Harness and retry.";

export async function prepareUnboundStop(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc" | "InboxDoc">,
  tx: Tx,
  run: Run,
): Promise<AbandonedEntries | undefined> {
  const { live, inbox, owned } = await ownedInputs(p, tx, run);
  if (
    ownsLiveGeneration(live, owned, run) ||
    inbox.items.some((item) => item.reserved !== undefined && owned.has(item.id))
  ) {
    throw new Error(MISSING_HARNESS);
  }
  // Withdraw these on the signal's commit line so they cannot open a run before
  // the reporter gets to Stop, when this host has no way to cancel that task.
  return owned.size === 0 ? undefined : { ids: [...owned], inbox };
}

type StopAction =
  | { taskId: number; harness: GenerationHarness }
  | { watch: WatchBaseline }
  | { failure: string };

function stopOwnedInputs(
  tx: Tx,
  run: Run,
  live: LiveRun | undefined,
  inbox: { items: InboxItem[] },
  owned: ReadonlySet<number>,
  harness: GenerationHarness | undefined,
  joinedTask: number | undefined,
): StopAction | undefined {
  settleAbandoned(tx, { ids: [...owned], inbox });
  if (live === undefined) {
    return undefined;
  }
  const reservations = inbox.items.flatMap((item) =>
    item.reserved !== undefined && owned.has(item.id) ? [item.id] : [],
  );
  const watch =
    reservations.length === 0
      ? undefined
      : {
          watch: {
            ...reporterWatchBaseline(
              run,
              live,
              inbox.items.map((item) => item.id),
            ),
            reservations,
          },
        };
  if (ownsLiveGeneration(live, owned, run)) {
    if (harness === undefined) {
      return watch ?? { failure: MISSING_HARNESS };
    }
    if (live.taskId === undefined) {
      throw new Error(`Missing generation task for child ${run.conversationId}`);
    }
    return live.taskId === joinedTask ? watch : { taskId: live.taskId, harness };
  }
  // A placed steer can share someone else's run. Cancel only its receipt.
  for (const id of live.inputs) {
    if (owned.has(id)) {
      tx.settleSubmission(id, { status: "unanswered", reason: "aborted" });
    }
  }
  return watch;
}

export async function abortOwnedChild(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc" | "InboxDoc">,
  docs: Pick<Documents, "group" | "member">,
  runtime: Pick<Invocation, "conversationId" | "watchDoc"> & {
    readonly signal?: AbortSignal;
    commit: (change: (tx: Tx) => Promise<undefined>, context: DurableContext) => Promise<unknown>;
  },
  input: Pick<Run, "runId" | "conversationId" | "reporterId"> & {
    harness: GenerationHarness | undefined;
    stopping: boolean;
    extraOwned?: readonly number[] | undefined;
  },
  context: DurableContext,
): Promise<string | undefined> {
  const { conversationId, extraOwned = [], harness, reporterId, runId, stopping } = input;
  let joinedTask: number | undefined;
  for (;;) {
    const outcome: { action?: StopAction | undefined } = {};
    await runtime.commit(async (tx): Promise<undefined> => {
      const group = await tx.doc(docs.group, runtime.conversationId);
      const run = group.runs[runId];
      if (
        run === undefined ||
        !(stopping ? run.status === "stopping" : active(run) || run.drainingBefore === true) ||
        run.reporterId !== reporterId ||
        run.conversationId !== conversationId ||
        !isLatest(group, run) ||
        (await tx.doc(docs.member, conversationId)).child?.latestRunId !== runId
      ) {
        return;
      }
      const { live, inbox, owned } = await ownedInputs(p, tx, run, extraOwned);
      outcome.action = stopOwnedInputs(tx, run, live, inbox, owned, harness, joinedTask);
      return;
    }, context);
    if (outcome.action === undefined) {
      return;
    }
    if ("failure" in outcome.action) {
      return outcome.action.failure;
    }
    if ("taskId" in outcome.action) {
      const { taskId, harness: session } = outcome.action;
      await session.abortTask(taskId, context);
      await session.waitForTask(taskId, context);
      // A tool or continuation may have handed the same inputs to a new task
      // before the abort mark committed. Recheck ownership, not just liveness.
      joinedTask = taskId;
      continue;
    }
    // An offer is still queued, but the provider might already have accepted it.
    // Reconcile after the host confirms placement or makes it withdrawable again.
    if (
      !(await watchReporterChange(
        p,
        docs.group,
        runtime,
        conversationId,
        runtime.conversationId,
        runId,
        outcome.action.watch,
        context,
      ))
    ) {
      return;
    }
  }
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

export async function markParkedYield(
  p: Pick<SubagentsDurablePrimitives, "LiveDoc">,
  tx: Tx,
  run: Run,
): Promise<boolean> {
  const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
  if (hasOwnedParkedYield(live, run)) {
    run.yieldAborted = true;
    return true;
  }
  return false;
}
export function stoppingReporter(
  group: Readonly<Group> | undefined,
  input: Report,
  taskId: number,
): Run | undefined {
  const run = group?.runs[input.runId];
  if (
    group === undefined ||
    run?.status !== "stopping" ||
    !isLatest(group, run) ||
    run.reporterId !== taskId ||
    run.conversationId !== input.conversationId
  ) {
    return undefined;
  }
  return run;
}
