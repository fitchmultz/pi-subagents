import { buildChildSync, sameModel } from "./host-sync.ts";
import {
  active,
  agentLineage,
  agentSettings,
  handle,
  isLatest,
  isRunActive,
  NAME,
  requireRun,
  trackSecondary,
  type BeforeSubmission,
  type Documents,
  type Placement,
  type PendingMessage,
  type Group,
  type Run,
  type UsageTotals,
} from "./state.ts";
import {
  aborted,
  adoptDispatch,
  completed,
  adoptKept,
  flushNext,
  interruptedPlacement,
  admitBeforeMessage,
  admitPrimary,
  handoff,
  noticeDraft,
  pending,
  secondaryRecords,
  settledCheckpoint,
  settledNext,
  startRun,
  type FinishRun,
  type MoveCheckpoint,
  type NoticeDraft,
  type Report,
  type ReporterState,
  type SecondaryRecord,
} from "./reporter.ts";
import {
  abandonUnkeptEntries,
  prepareAbandonUnkept,
  settleAbandoned,
  hasKeptEntries,
  hasUnsettledKept,
  nextBeforeSubmission,
  nextWhileUnsettled,
  notifyAbortedRun,
  publishSettlement,
  requireSettledRecord,
  resumeSettledOwned,
  shouldAdoptAborted,
  stopBeforeOutcome,
  unsettledRecord,
  waitForSettlement,
  watchQueuedPrimary,
} from "./settlement.ts";
import {
  abortOwnedChild,
  abortedBeforeStop,
  hasOwnedParkedYield,
  isAbortedYield,
  lateStop,
  markParkedYield,
  resolveBeforeSubmission,
  stoppingReporter,
} from "./stop.ts";
import { beginRunUsage, readRunUsage } from "./usage.ts";
import { watchReporterChange } from "./watch.ts";
import type {
  ChildModelSync,
  ConversationHandle,
  DurableContext,
  Task,
  SchemaPrimitives,
  SignalToken,
  Next,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  TaskRuntime,
  Tx,
} from "./types.ts";

export { background } from "./reporter.ts";
export { freezePredecessorUsage } from "./usage.ts";
export { startRun };

const EMPTY_IDS: ReadonlySet<number> = new Set();

function dispatchCheckpoint(
  hostSync: ChildModelSync | undefined,
  enabled: boolean,
): Next<ReporterState> {
  return {
    status: "running",
    checkpoint: { phase: "dispatch", ...(enabled && hostSync !== undefined ? { hostSync } : {}) },
  };
}

function isDrainingBefore(checkpoint: ReporterState): boolean {
  return (
    checkpoint.phase === "drainBefore" ||
    (checkpoint.phase === "watch" && checkpoint.draining === true)
  );
}

async function preserveQueuedBefore(
  p: Pick<SubagentsDurablePrimitives, "InboxDoc">,
  tx: Tx,
  run: Run,
  before: BeforeSubmission | undefined,
): Promise<void> {
  if (
    before === undefined ||
    before.keep === false ||
    run.secondary?.some((entry) => entry.submissionId === before.submissionId) === true
  ) {
    return;
  }
  const record = await tx.submission(before.submissionId);
  if (record?.type !== "input" || record.status !== "queued") {
    return;
  }
  const inbox = await tx.doc(p.InboxDoc, run.conversationId);
  if (inbox.items.some((item) => item.id === before.submissionId)) {
    trackSecondary(run, {
      submissionId: before.submissionId,
      key: before.key,
      keep: true,
      inherited: true,
    });
  }
}

export function tasks(
  p: SubagentsDurablePrimitives,
  docs: Documents,
  { int, obj }: SchemaPrimitives,
  agentRuns: string,
  {
    harness,
    inputDraft,
    hostLocation,
    syncChildModel,
  }: Pick<SubagentsDurableOptions, "harness" | "inputDraft" | "hostLocation" | "syncChildModel">,
): Tasks {
  const stop = p.defineSignal({ name: `${NAME}.stop`, version: 1, schema: obj({ runId: int() }) });
  const anchor = p.defineTask<null, { phase: "done" }>({
    name: `${NAME}.anchor`,
    version: 1,
    initial: () => ({ phase: "done" }),
    phases: {
      done: (_task, runtime, context) => runtime.commit(() => completed(), context),
    },
    abort: (_task, runtime, context) => runtime.commit(() => aborted, context),
  });

  const notice: NoticeDraft = (at, run, status, text, record, usage) => {
    run.endedAt ??= at;
    return noticeDraft(run, status, text, record, agentRuns, inputDraft, usage);
  };
  async function reporterRun(tx: Tx, runtime: TaskRuntime<ReporterState>, input: Report) {
    const group = await tx.doc(docs.group, runtime.conversationId);
    const run = requireRun(group, input.runId);
    if (run.reporterId !== runtime.taskId || run.conversationId !== input.conversationId) {
      throw new Error("Stale reporter");
    }
    return { group, run };
  }
  async function current(tx: Tx, runtime: TaskRuntime<ReporterState>, input: Report) {
    const owner = await reporterRun(tx, runtime, input);
    if (!active(owner.run)) {
      throw new Error("Stale reporter");
    }
    return owner;
  }
  async function handOff(
    tx: Tx,
    group: Group,
    run: Run,
    adopt: boolean,
    messages: PendingMessage[],
    stopping: boolean,
    at: number,
  ) {
    const abandoned = stopping ? await prepareAbandonUnkept(p, tx, run) : undefined;
    if (isLatest(group, run)) {
      const source = { run, startedAt: at };
      if (adopt) {
        await adoptKept(p, reporter, docs.member, tx, group, source, messages);
      } else {
        await handoff(p, reporter, docs.member, tx, group, source, messages);
      }
    }
    if (abandoned !== undefined) {
      settleAbandoned(tx, abandoned);
    }
  }
  async function stopBeforeDispatch(
    tx: Tx,
    group: Group,
    run: Run,
    input: Report,
    parent: ConversationHandle,
    before: BeforeSubmission | undefined,
    at: number,
  ): Promise<Next<ReporterState>> {
    const messages = pending(group, input.runId);
    const prior = before === undefined ? undefined : await tx.submission(before.submissionId);
    const live =
      before !== undefined && before.keep === false && prior?.status === "placed"
        ? (await tx.doc(p.LiveDoc, run.conversationId)).run
        : undefined;
    const inbox = (await tx.doc(p.InboxDoc, run.conversationId)).items;
    const raced = abortedBeforeStop(before, prior, live, run, inbox);
    if (raced !== undefined) {
      return raced;
    }
    const keptEntries = await hasKeptEntries(p, tx, run);
    await parent.admit(tx, notice(at, run, "aborted"));
    run.status = "aborted";
    // An adopted continuation has no user prompt of its own; its successor keeps the
    // adoption and queued keep items instead of manufacturing an empty user message.
    if (input.message && input.adopt !== true) {
      const lastBefore =
        group.pendingMessages[input.runId]?.findLastIndex((item) => item.beforePrimary === true) ??
        -1;
      messages.splice(lastBefore + 1, 0, {
        operationId: input.runId,
        content: input.prompt,
        keep: true,
      });
    }
    const kept = messages.filter((message) => message.keep);
    // The stop may race settlement. Only wait again if the submission
    // is still open: a settled key may have already woken dispatch.
    if (before !== undefined && prior !== undefined) {
      const outcome = await stopBeforeOutcome({
        p,
        tx,
        group,
        run,
        runId: input.runId,
        before,
        prior,
        kept,
      });
      if (outcome !== undefined) {
        return outcome;
      }
    }
    await handOff(tx, group, run, keptEntries, kept, true, at);
    delete run.beforeSubmission;
    return completed({ status: "aborted" });
  }
  async function place(
    input: Report,
    placement: Placement,
    runtime: TaskRuntime<ReporterState>,
    context: DurableContext,
  ) {
    const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
    const run = group?.runs[input.runId];
    if (
      group === undefined ||
      run?.status !== "pending" ||
      !isLatest(group, run) ||
      run.reporterId !== runtime.taskId ||
      run.conversationId !== input.conversationId
    ) {
      return { status: "skipped" } as const;
    }
    try {
      if (hostLocation === undefined) {
        throw new Error("This host inherits its location. Omit cwd.");
      }
      const cwd = await hostLocation.apply(
        { conversationId: input.conversationId, target: placement.target },
        context,
      );
      return { status: "placed", cwd } as const;
    } catch (error) {
      if (context.abortSignal?.aborted === true) {
        throw error;
      }
      return {
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      } as const;
    }
  }
  async function stopMove(tx: Tx, group: Group, run: Run, parent: ConversationHandle, at: number) {
    const kept = pending(group, run.runId).filter((message) => message.keep);
    const fenced = group.children[run.conversationId]?.placementIncomplete === true;
    const keptEntries = fenced ? false : await hasKeptEntries(p, tx, run);
    if (kept.length > 0) {
      group.pendingMessages[run.runId] = kept;
    } else {
      delete group.pendingMessages[run.runId];
    }
    run.status = "aborted";
    delete run.beforeSubmission;
    await parent.admit(tx, notice(at, run, run.status));
    if (!fenced && (keptEntries || kept.length > 0)) {
      await handOff(tx, group, run, keptEntries, kept, true, at);
    } else {
      await abandonUnkeptEntries(p, tx, run);
    }
    return completed({ status: run.status });
  }
  async function applyPlacementSettings(
    tx: Tx,
    run: Run,
    conversationId: number,
    placement: Placement,
  ): Promise<ChildModelSync | undefined> {
    if (placement.settings === undefined) {
      return;
    }
    const member = (await tx.doc(docs.member, conversationId)).child;
    if (member?.latestRunId !== run.runId) {
      throw new Error("Stale child run");
    }
    const prior = { ...(await tx.doc(p.AgentDoc, conversationId)) };
    const change = agentSettings(member, placement.settings, prior);
    if (Object.keys(change).length === 0) {
      return;
    }
    await p.configure(tx, conversationId, change);
    Object.assign(run, agentLineage(await tx.doc(p.AgentDoc, conversationId)));
    run.readOnly = member.readOnly;
    const switched = change.model !== undefined && !sameModel(change.model, prior.model);
    return buildChildSync(conversationId, member, {
      model: change.model ?? prior.model,
      thinking: change.thinkingLevel ?? prior.thinkingLevel,
      ...(switched
        ? {}
        : {
            persistence: prior.persistence,
            renewPersistentDeadline: prior.renewPersistentDeadline,
          }),
      ...(change.tools === undefined ? {} : { tools: change.tools.map((tool) => tool.name) }),
      modelChanged: change.model !== undefined || change.thinkingLevel !== undefined,
      toolsChanged: change.tools !== undefined,
    });
  }
  async function abortChild(
    runtime: TaskRuntime<ReporterState>,
    input: Report,
    context: DurableContext,
    stopping: boolean,
    extraOwned?: readonly number[],
  ) {
    const reason = await abortOwnedChild(
      p,
      docs,
      runtime,
      { ...input, reporterId: runtime.taskId, harness: harness?.(), stopping, extraOwned },
      context,
    );
    if (reason === undefined) {
      return false;
    }
    const parent = await handle(runtime, runtime.conversationId, context);
    await runtime.commit(async (tx) => {
      const { group, run } = await reporterRun(tx, runtime, input);
      if (!isLatest(group, run) || (!active(run) && run.drainingBefore !== true)) {
        return aborted;
      }
      await failClosed(tx, group, run, parent, reason, runtime.now());
      return stopping ? completed({ status: "failed", reason }) : aborted;
    }, context);
    return true;
  }
  async function applyBeforeStop(
    input: Report,
    checkpoint: Extract<ReporterState, { phase: "dispatch" }>,
    runtime: TaskRuntime<ReporterState>,
    context: DurableContext,
  ) {
    const before = checkpoint.before;
    const owned = before?.keep === false ? [before.submissionId] : [];
    let abortBefore = checkpoint.abortBefore === true;
    if (!abortBefore && before?.keep === false) {
      const live = await runtime.snapshot(p.LiveDoc, input.conversationId, context);
      const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
      abortBefore =
        live?.run?.inputs.includes(before.submissionId) === true &&
        group?.runs[input.runId]?.status === "stopping";
    }
    return abortBefore && abortChild(runtime, input, context, true, owned);
  }
  async function stopRace(
    checkpoint: {
      submissionId: number;
      stopping?: true;
      abortedYield?: true;
      usageStart?: UsageTotals | undefined;
    },
    runtime: TaskRuntime<ReporterState>,
    input: Report,
    context: DurableContext,
  ): Promise<{ stopping: boolean; abortedYield: boolean } | undefined> {
    let stopping = checkpoint.stopping === true;
    let abortedYield = checkpoint.abortedYield === true;
    if (stopping) {
      return { stopping, abortedYield };
    }
    const stopped = await runtime.readSignal(stop, "stop", context);
    if (stopped?.kind !== "value" || stopped.value.runId !== input.runId) {
      return { stopping, abortedYield };
    }
    const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
    const groupRun = stoppingReporter(group, input, runtime.taskId);
    if (groupRun === undefined) {
      return { stopping, abortedYield };
    }
    stopping = true;
    const live = (await runtime.snapshot(p.LiveDoc, input.conversationId, context))?.run;
    const parkedOwned = hasOwnedParkedYield(live, groupRun);
    abortedYield = parkedOwned || groupRun.yieldAborted === true;
    if (parkedOwned) {
      const outcome = { committed: true, marked: false };
      await runtime.commit(async (tx) => {
        const currentGroup = await tx.doc(docs.group, runtime.conversationId);
        const run = stoppingReporter(currentGroup, input, runtime.taskId);
        if (run === undefined) {
          outcome.committed = false;
          return;
        }
        outcome.marked = await markParkedYield(p, tx, run);
        return settledNext(checkpoint.submissionId, {
          abortedYield: outcome.marked || run.yieldAborted === true,
          usageStart: checkpoint.usageStart,
        });
      }, context);
      if (!outcome.committed) {
        return { stopping: false, abortedYield: checkpoint.abortedYield === true };
      }
      abortedYield = outcome.marked || groupRun.yieldAborted === true;
    }
    return (await abortChild(runtime, input, context, true))
      ? undefined
      : { stopping, abortedYield };
  }
  const finish: FinishRun = async (tx, group, run, adopt, stopping, at) => {
    const remaining = pending(group, run.runId);
    const messages = stopping ? remaining.filter((message) => message.keep) : remaining;
    const fenced = group.children[run.conversationId]?.placementIncomplete === true;
    if (isLatest(group, run) && !fenced) {
      await handOff(tx, group, run, adopt, messages, stopping, at);
    } else {
      if (stopping) {
        await abandonUnkeptEntries(p, tx, run);
      }
      if (fenced && messages.length > 0) {
        group.pendingMessages[run.runId] = messages;
      } else {
        delete group.pendingMessages[run.runId];
      }
    }
    delete run.drainingBefore;
    // A fenced child cannot hand off now. An explicit retry inherits only receipts still queued.
    const kept =
      fenced && isLatest(group, run) ? run.secondary?.filter((entry) => entry.keep) : undefined;
    if (kept !== undefined && kept.length > 0) {
      run.secondary = kept;
    } else {
      delete run.secondary;
    }
    delete run.beforeSubmission;
  };
  async function failClosed(
    tx: Tx,
    group: Group,
    run: Run,
    parent: ConversationHandle,
    reason: string,
    at: number,
    secondary?: SecondaryRecord[],
  ) {
    const before = await resolveBeforeSubmission(tx, run, async () =>
      (await tx.doc(p.InboxDoc, run.conversationId)).items.map((item) => item.id),
    );
    await preserveQueuedBefore(p, tx, run, before);
    if (run.pendingPlacement !== undefined) {
      interruptedPlacement(
        group,
        run,
        { target: null, fresh: run.pendingPlacement === "fresh" },
        run.pendingPlacement === "attempted" ? "unknown" : "skipped",
      );
    }
    const adopt = hasUnsettledKept(secondary ?? (await secondaryRecords(tx, run)));
    await parent.admit(tx, notice(at, run, "failed", reason, { reason }));
    await finish(tx, group, run, adopt, true, at);
    run.status = "failed";
    run.reason = reason;
  }
  const reporter: Tasks["reporter"] = p.defineTask<Report, ReporterState>({
    name: `${NAME}.reporter`,
    version: 1,
    initial: ({ placement }) =>
      placement === undefined ? { phase: "dispatch" } : { phase: "move" },
    phases: {
      move: async ({ input, state }, runtime, context) => {
        const { placement, conversationId } = input;
        if (placement === undefined) {
          throw new Error("Missing child placement");
        }
        const priorAttempt = state.checkpoint.attempted === true;
        const parent = await handle(runtime, runtime.conversationId, context);
        if (!priorAttempt) {
          // The host can commit its move before Durable records the outcome. Persist
          // intent first so a skipped or failed replay cannot erase that uncertainty.
          const intent: MoveCheckpoint = { phase: "move" };
          await runtime.commit(async (tx): Promise<Next<ReporterState>> => {
            const { group, run } = await current(tx, runtime, input);
            if (!isLatest(group, run) || (run.status !== "pending" && run.status !== "stopping")) {
              return aborted;
            }
            if (run.status === "stopping") {
              interruptedPlacement(group, run, placement, "skipped");
              return stopMove(tx, group, run, parent, runtime.now());
            }
            if (!placement.fresh) {
              run.pendingPlacement = "attempted";
            }
            intent.attempted = true;
            return { status: "running", checkpoint: intent };
          }, context);
          if (intent.attempted !== true) {
            return;
          }
        }
        const result = await place(input, placement, runtime, context);
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          const entry = group.children[conversationId];
          if (
            entry === undefined ||
            !isLatest(group, run) ||
            (run.status !== "pending" && run.status !== "stopping")
          ) {
            return aborted;
          }
          if (result.status === "placed" && result.cwd !== undefined) {
            run.cwd = result.cwd;
          }
          if (result.status !== "placed" || run.status === "stopping") {
            const status = priorAttempt && result.status !== "placed" ? "unknown" : result.status;
            interruptedPlacement(group, run, placement, status);
            if (run.status === "stopping" || result.status === "skipped") {
              return stopMove(tx, group, run, parent, runtime.now());
            }
            if (result.status === "failed") {
              run.status = "failed";
              delete run.beforeSubmission;
              run.reason = result.detail;
              await parent.admit(
                tx,
                notice(runtime.now(), run, run.status, result.detail, {
                  reason: "failed",
                  detail: result.detail,
                }),
              );
            }
            return completed({ status: run.status });
          }
          const synced = await applyPlacementSettings(tx, run, conversationId, placement);
          if (result.cwd !== undefined) {
            run.cwd = result.cwd;
          }
          delete run.pendingPlacement;
          delete entry.placementIncomplete;
          return dispatchCheckpoint(synced, syncChildModel !== undefined);
        }, context);
      },
      dispatch: async ({ input, state }, runtime, context) => {
        if (state.checkpoint.hostSync !== undefined) {
          await syncChildModel?.(state.checkpoint.hostSync, context);
        }
        const child = await handle(runtime, input.conversationId, context);
        const parent = await handle(runtime, runtime.conversationId, context);
        const storedBefore = state.checkpoint.before;
        if (await applyBeforeStop(input, state.checkpoint, runtime, context)) {
          return;
        }
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          // Stop and dispatch serialize on the group document. The primary is not admitted yet.
          if (run.status === "stopping") {
            return stopBeforeDispatch(tx, group, run, input, parent, storedBefore, runtime.now());
          }
          if (storedBefore !== undefined) {
            const waiting = await nextBeforeSubmission({
              p,
              stop,
              tx,
              child,
              run,
              before: storedBefore,
              usageStart: state.checkpoint.usageStart,
            });
            if (waiting !== undefined) {
              run.beforeSubmission = storedBefore;
              return waiting;
            }
            run.beforeSubmission = null;
          }
          const pred = run.predecessor === undefined ? undefined : group.runs[run.predecessor];
          const usageStart =
            state.checkpoint.usageStart ??
            (await beginRunUsage(p, tx, pred, await readRunUsage(p, tx, run.conversationId)));
          const queue = group.pendingMessages[input.runId];
          const index = queue?.findIndex((item) => item.beforePrimary === true) ?? -1;
          const earlier = queue?.[index];
          if (queue !== undefined && earlier !== undefined) {
            return admitBeforeMessage({
              p,
              stop,
              tx,
              child,
              group,
              input,
              queue,
              index,
              earlier,
              run,
              taskId: runtime.taskId,
              usageStart,
            });
          }
          const adopt = await adoptDispatch({
            p,
            tx,
            group,
            run,
            adopt: input.adopt === true,
            parent,
            at: runtime.now(),
            notice,
            finish,
            usageStart,
          });
          if (adopt !== undefined) {
            return adopt;
          }
          const submissionId = await admitPrimary({
            tx,
            child,
            input,
            taskId: runtime.taskId,
          });
          run.submissionId = submissionId;
          delete run.beforeSubmission;
          run.status = "running";
          if (queue !== undefined && queue.length > 0) {
            return flushNext(submissionId, undefined, usageStart);
          }
          const latest = isLatest(group, run);
          const queued = await watchQueuedPrimary(p, tx, run, submissionId, latest, usageStart);
          if (queued !== undefined) {
            return queued;
          }
          return waitForSettlement(p, stop, submissionId, {
            secondary: run.secondary,
            usageStart,
          });
        }, context);
      },
      drainBefore: async ({ input, state }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await reporterRun(tx, runtime, input);
          if (!run.drainingBefore) {
            return aborted;
          }
          const before = state.checkpoint.before;
          if (before !== undefined) {
            const waiting = await nextBeforeSubmission({
              p,
              stop,
              tx,
              child,
              run,
              before,
              draining: true,
            });
            if (waiting !== undefined) {
              return waiting;
            }
          }
          const messages = pending(group, input.runId);
          const adopt =
            (input.adopt === true && messages.length > 0) || (await hasKeptEntries(p, tx, run));
          await handOff(tx, group, run, adopt, messages, true, runtime.now());
          delete run.drainingBefore;
          delete run.beforeSubmission;
          return completed({ status: "aborted" });
        }, context);
      },
      flush: async ({ input, state }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        const { submissionId, flushed = 0, usageStart } = state.checkpoint;
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          const queue = group.pendingMessages[input.runId];
          const message = queue?.[0];
          const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
          if (
            queue === undefined ||
            message === undefined ||
            run.status === "stopping" ||
            live?.yield !== undefined ||
            !isRunActive(live, run)
          ) {
            // Leave unsent work for a successor rather than steering an older input.
            const latest = isLatest(group, run);
            const queued = await watchQueuedPrimary(p, tx, run, submissionId, latest, usageStart);
            if (queued !== undefined) {
              return queued;
            }
            // The settled phase owns waits and excludes already-consumed keys.
            return settledNext(submissionId, { usageStart });
          }
          const key = `secondary:${message.operationId}`;
          const admitted = await child.admit(tx, {
            type: "input",
            content: message.content,
            whenBusy: "steer",
            whenIdle: "reject",
            onAbort: message.keep ? "keep" : "withdraw",
            requestId: `${NAME}:${message.keep ? "send" : "steer"}:${message.operationId}`,
            notify: { taskId: runtime.taskId, key },
          });
          trackSecondary(run, { submissionId: admitted, key, keep: message.keep });
          queue.shift();
          if (queue.length > 0) {
            return flushNext(submissionId, flushed + 1, usageStart);
          }
          delete group.pendingMessages[input.runId];
          const latest = isLatest(group, run);
          const queued = await watchQueuedPrimary(p, tx, run, submissionId, latest, usageStart);
          if (queued !== undefined) {
            return queued;
          }
          return settledNext(submissionId, { usageStart });
        }, context);
      },
      settled: async ({ input, state }, runtime, context) => {
        const race = await stopRace(state.checkpoint, runtime, input, context);
        if (race === undefined) {
          return;
        }
        let stopping = race.stopping;
        const abortedYield = race.abortedYield;
        const parent = await handle(runtime, runtime.conversationId, context);
        const child = await handle(runtime, input.conversationId, context);
        const submissionId = state.checkpoint.submissionId;
        const usageStart = state.checkpoint.usageStart;
        for (;;) {
          const progress = { stopDetected: false };
          await runtime.commit(async (tx): Promise<Next<ReporterState>> => {
            const { group, run } = await current(tx, runtime, input);
            if (lateStop(stopping, run) && isLatest(group, run)) {
              await markParkedYield(p, tx, run);
              progress.stopDetected = true;
              return settledNext(submissionId, { abortedYield, usageStart });
            }
            const initialRecord = requireSettledRecord(await tx.submission(submissionId), run);
            const secondary = await secondaryRecords(tx, run);
            const initialLive = (await tx.doc(p.LiveDoc, run.conversationId)).run;
            const effectiveStopping = stopping || run.status === "stopping";
            const latest = isLatest(group, run);
            const initialInbox = latest
              ? (await tx.doc(p.InboxDoc, run.conversationId)).items.map((item) => item.id)
              : [];
            const initialQueued = latest ? new Set(initialInbox) : EMPTY_IDS;
            const effectiveAbortedYield = isAbortedYield(
              abortedYield,
              run,
              effectiveStopping,
              initialLive,
            );
            const resumed = await resumeSettledOwned({
              p,
              stop,
              tx,
              child,
              run,
              record: initialRecord,
              secondary,
              live: initialLive,
              inboxIds: initialInbox,
              queuedIds: initialQueued,
              latest,
              effectiveStopping,
              effectiveAbortedYield,
              submissionId,
              usageStart,
            });
            const { live, inboxIds, queuedIds, record } = resumed;
            if (resumed.next !== undefined) {
              return resumed.next;
            }
            const pendingNext = latest
              ? nextWhileUnsettled({
                  p,
                  stop,
                  checkpoint: settledCheckpoint(submissionId, {
                    stopping: effectiveStopping,
                    abortedYield: effectiveAbortedYield,
                    usageStart,
                  }),
                  run,
                  record,
                  secondary,
                  live,
                  inbox: inboxIds,
                  pendingMessages: (group.pendingMessages[run.runId]?.length ?? 0) > 0,
                })
              : undefined;
            if (pendingNext !== undefined) {
              return pendingNext;
            }
            if (run.status === "stopping" && run.reason !== undefined) {
              await failClosed(tx, group, run, parent, run.reason, runtime.now(), secondary);
              return completed({ status: "failed", reason: run.reason });
            }
            if (unsettledRecord(record)) {
              return waitForSettlement(p, stop, submissionId, {
                primaryPending: true,
                stopping: effectiveStopping,
                abortedYield: effectiveAbortedYield,
                usageStart,
              });
            }
            return publishSettlement({
              p,
              tx,
              group,
              run,
              parent,
              record,
              secondary,
              latest,
              stopping: effectiveStopping,
              abortedYield: effectiveAbortedYield,
              queuedIds,
              at: runtime.now(),
              notice,
              finish,
              usageStart,
            });
          }, context);
          if (!progress.stopDetected) {
            return;
          }
          if (await abortChild(runtime, input, context, true)) {
            return;
          }
          stopping = true;
        }
      },
      watch: async ({ input, state }, runtime, context) => {
        const checkpoint = state.checkpoint;
        const next = (): Next<ReporterState> => {
          if (checkpoint.adopt === true) {
            return {
              status: "running",
              checkpoint: {
                phase: "dispatch",
                ...(checkpoint.usageStart === undefined
                  ? {}
                  : { usageStart: checkpoint.usageStart }),
              },
            };
          }
          if (checkpoint.before !== undefined) {
            const { before, draining, usageStart } = checkpoint;
            return {
              status: "running",
              checkpoint:
                draining === true
                  ? { phase: "drainBefore", abortedNotified: true, before }
                  : {
                      phase: "dispatch",
                      before,
                      ...(usageStart === undefined ? {} : { usageStart }),
                    },
            };
          }
          if (checkpoint.submissionId === undefined) {
            return aborted;
          }
          return settledNext(checkpoint.submissionId, {
            stopping: checkpoint.stopping === true,
            abortedYield: checkpoint.abortedYield === true,
            usageStart: checkpoint.usageStart,
          });
        };
        const baseline = checkpoint.baseline;
        if (baseline === undefined) {
          return runtime.commit(async () => next(), context);
        }
        const changed = await watchReporterChange(
          p,
          docs.group,
          runtime,
          input.conversationId,
          runtime.conversationId,
          input.runId,
          baseline,
          context,
        );
        if (!changed) {
          return;
        }
        return runtime.commit(async () => next(), context);
      },
    },
    abort: async ({ input, state }, runtime, context) => {
      const moving = state.checkpoint.phase === "move" && input.placement !== undefined;
      const before = "before" in state.checkpoint ? state.checkpoint.before : undefined;
      if (!moving) {
        const extraOwned = before?.keep === false ? [before.submissionId] : [];
        if (await abortChild(runtime, input, context, false, extraOwned)) {
          return;
        }
      }
      const parent = await handle(runtime, runtime.conversationId, context);
      return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
        const { group, run } = await reporterRun(tx, runtime, input);
        if (!active(run) && !run.drainingBefore) {
          return aborted;
        }
        const at = runtime.now();
        if (state.checkpoint.phase === "move" && input.placement !== undefined) {
          interruptedPlacement(
            group,
            run,
            input.placement,
            state.checkpoint.attempted === true ? "unknown" : "skipped",
          );
        } else {
          await preserveQueuedBefore(p, tx, run, before);
        }
        if (run.status === "stopping" && run.reason !== undefined) {
          await failClosed(tx, group, run, parent, run.reason, at);
          return aborted;
        }
        if (isDrainingBefore(state.checkpoint)) {
          const adopt =
            (input.adopt === true && pending(group, input.runId).length > 0) ||
            (await hasKeptEntries(p, tx, run));
          await finish(tx, group, run, adopt, true, at);
          return aborted;
        }
        const secondary = moving ? undefined : await secondaryRecords(tx, run);
        await notifyAbortedRun(tx, run, parent, notice, at);
        // A placement-only abort leaves the existing child's inbox intact for retry.
        if (!moving) {
          const kept = pending(group, input.runId).filter((message) => message.keep);
          await handOff(
            tx,
            group,
            run,
            shouldAdoptAborted(input.adopt === true, run, secondary),
            kept,
            true,
            at,
          );
          delete run.secondary;
        }
        delete run.drainingBefore;
        delete run.beforeSubmission;
        return aborted;
      }, context);
    },
  });
  return { anchor, reporter, stop, failClosed };
}
export type Tasks = {
  anchor: Task<null, { phase: "done" }>;
  reporter: Task<Report, ReporterState>;
  stop: SignalToken<{ runId: number }>;
  failClosed: (
    tx: Tx,
    group: Group,
    run: Run,
    parent: ConversationHandle,
    reason: string,
    at: number,
  ) => Promise<void>;
};
