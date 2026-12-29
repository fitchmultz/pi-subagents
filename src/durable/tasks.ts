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
  yieldReviewing,
  type Documents,
  type Fence,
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
  type BeforeSubmission,
  type FinishRun,
  type MoveCheckpoint,
  type NoticeDraft,
  type Report,
  type ReporterState,
  type SecondaryRecord,
} from "./reporter.ts";
import {
  abortCheckpoint,
  recordCheckpoint,
  resolveCheckpointDecision,
  stopCheckpointDecision,
  type Checkpoint,
  type ReviewState,
} from "./checkpoint.ts";
import {
  abandonUnkeptEntries,
  abortOwnedChild,
  abortedBeforeStop,
  prepareAbandonUnkept,
  settleAbandoned,
  hasKeptEntries,
  hasUnsettledKept,
  nextBeforeSubmission,
  notifyAbortedRun,
  queuedCorrectionId,
  publishSettlement,
  isAbortedYield,
  lateStop,
  markQueuedCorrectionYield,
  preemptSettledCorrection,
  requireSettledRecord,
  resolvePendingCorrection,
  resumeSettledOwned,
  shouldAdoptAborted,
  stopBeforeOutcome,
  unsettledRecord,
  waitForSettlement,
  waitOrWatch,
  watchQueuedPrimary,
} from "./settlement.ts";
import { beginRunUsage, freezePredecessorUsage, readRunUsage } from "./usage.ts";
import { watchReporterChange } from "./watch.ts";
import type {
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

export function tasks(
  p: SubagentsDurablePrimitives,
  docs: Documents,
  { int, obj, opt, str }: SchemaPrimitives,
  agentRuns: string,
  inputDraft: SubagentsDurableOptions["inputDraft"],
  hostLocation: SubagentsDurableOptions["hostLocation"],
): Tasks {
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
    const raced = abortedBeforeStop(before, prior);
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
    const keptEntries = await hasKeptEntries(p, tx, run);
    const fenced = group.children[run.conversationId]?.placementIncomplete === true;
    if (kept.length > 0) {
      group.pendingMessages[run.runId] = kept;
    } else {
      delete group.pendingMessages[run.runId];
    }
    run.status = "aborted";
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
  ) {
    if (placement.settings === undefined) {
      return;
    }
    const member = (await tx.doc(docs.member, conversationId)).child;
    if (member?.latestRunId !== run.runId) {
      throw new Error("Stale child run");
    }
    const existing = await tx.doc(p.AgentDoc, conversationId);
    const change = agentSettings(member, placement.settings, existing);
    if (Object.keys(change).length === 0) {
      return;
    }
    await p.configure(tx, conversationId, change);
    Object.assign(run, agentLineage(await tx.doc(p.AgentDoc, conversationId)));
    run.readOnly = member.readOnly;
  }
  async function markParkedYield(tx: Tx, run: Run) {
    const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
    if (live?.yield !== undefined) {
      run.yieldAborted = true;
    }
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
  ): Promise<{ stopping: boolean; abortedYield: boolean }> {
    let stopping = checkpoint.stopping === true;
    let abortedYield = checkpoint.abortedYield === true;
    if (stopping) {
      return { stopping, abortedYield };
    }
    const stopped = await runtime.readSignal(stop, "stop", context);
    stopping = stopped?.kind === "value" && stopped.value.runId === input.runId;
    if (!stopping) {
      return { stopping, abortedYield };
    }
    const groupRun = (await runtime.snapshot(docs.group, runtime.conversationId, context))?.runs[
      input.runId
    ];
    const live = (await runtime.snapshot(p.LiveDoc, input.conversationId, context))?.run;
    if (groupRun?.status === "stopping") {
      abortedYield = live?.yield !== undefined || groupRun.yieldAborted === true;
    }
    if (live?.yield !== undefined) {
      abortedYield = true;
      await runtime.commit(async (tx) => {
        const group = await tx.doc(docs.group, runtime.conversationId);
        const run = group.runs[input.runId];
        if (run !== undefined) {
          await markParkedYield(tx, run);
        }
        return settledNext(checkpoint.submissionId, {
          abortedYield: true,
          usageStart: checkpoint.usageStart,
        });
      }, context);
    }
    await abortOwnedChild(p, docs, runtime, input, context, true);
    return { stopping, abortedYield };
  }
  const finish: FinishRun = async (tx, group, run, adopt, stopping, at) => {
    const remaining = pending(group, run.runId);
    const messages = stopping ? remaining.filter((message) => message.keep) : remaining;
    if (isLatest(group, run)) {
      await handOff(tx, group, run, adopt, messages, stopping, at);
    } else {
      if (stopping) {
        await abandonUnkeptEntries(p, tx, run);
      }
      delete group.pendingMessages[run.runId];
    }
    delete run.checkpoint;
    delete run.drainingBefore;
    delete run.secondary;
    delete run.pendingCorrection;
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
          if (result.status !== "placed" || run.status === "stopping") {
            const status = priorAttempt && result.status !== "placed" ? "unknown" : result.status;
            interruptedPlacement(group, run, placement, status);
            if (run.status === "stopping" || result.status === "skipped") {
              return stopMove(tx, group, run, parent, runtime.now());
            }
            if (result.status === "failed") {
              run.status = "failed";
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
          await applyPlacementSettings(tx, run, conversationId, placement);
          if (result.cwd !== undefined) {
            run.cwd = result.cwd;
          }
          delete entry.placementIncomplete;
          return { status: "running", checkpoint: { phase: "dispatch" } };
        }, context);
      },
      dispatch: async ({ input, state }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        const parent = await handle(runtime, runtime.conversationId, context);
        const storedBefore = state.checkpoint.before;
        if (storedBefore !== undefined && storedBefore.keep === false) {
          const live = await runtime.snapshot(p.LiveDoc, input.conversationId, context);
          const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
          if (
            state.checkpoint.abortBefore === true ||
            (live?.run?.inputs.includes(storedBefore.submissionId) === true &&
              group?.runs[input.runId]?.status === "stopping")
          ) {
            await abortOwnedChild(p, docs, runtime, input, context, true, [
              storedBefore.submissionId,
            ]);
          }
        }
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          // Stop and dispatch serialize on the group document. The primary is not admitted yet.
          if (run.status === "stopping") {
            return stopBeforeDispatch(tx, group, run, input, parent, storedBefore, runtime.now());
          }
          const usageNow = await readRunUsage(p, tx, run.conversationId);
          const pred = group.runs[String(run.predecessor)];
          if (storedBefore !== undefined) {
            const waiting = await nextBeforeSubmission({
              p,
              stop,
              tx,
              child,
              run,
              before: storedBefore,
            });
            if (waiting !== undefined) {
              return waiting;
            }
          }
          const queue = group.pendingMessages[input.runId];
          const index = queue?.findIndex((item) => item.beforePrimary === true) ?? -1;
          const earlier = queue?.[index];
          if (queue !== undefined && earlier !== undefined) {
            await freezePredecessorUsage(p, tx, pred, { usageNow, markOverlapped: true });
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
            });
          }
          const usageStart = await beginRunUsage(p, tx, pred, usageNow);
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
            run,
            taskId: runtime.taskId,
          });
          run.submissionId = submissionId;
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
          const reviewing = await yieldReviewing(tx, live);
          if (
            queue === undefined ||
            message === undefined ||
            run.status === "stopping" ||
            run.checkpoint !== undefined ||
            live?.yield !== undefined ||
            reviewing ||
            !isRunActive(live, run)
          ) {
            // Leave unsent work for a successor rather than steering an older
            // input or competing with a pending checkpoint correction.
            const latest = isLatest(group, run);
            const queued = await watchQueuedPrimary(p, tx, run, submissionId, latest, usageStart);
            if (queued !== undefined) {
              return queued;
            }
            return waitForSettlement(p, stop, submissionId, {
              secondary: run.secondary,
              usageStart,
            });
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
          return waitForSettlement(p, stop, submissionId, {
            secondary: run.secondary,
            usageStart,
          });
        }, context);
      },
      settled: async ({ input, state }, runtime, context) => {
        const race = await stopRace(state.checkpoint, runtime, input, context);
        let stopping = race.stopping;
        const abortedYield = race.abortedYield;
        let resuming = state.checkpoint.resumeCorrection;
        const parent = await handle(runtime, runtime.conversationId, context);
        const child = await handle(runtime, input.conversationId, context);
        const submissionId = state.checkpoint.submissionId;
        const usageStart = state.checkpoint.usageStart;
        for (;;) {
          const progress = { stopDetected: false, rerun: false };
          await runtime.commit(async (tx): Promise<Next<ReporterState>> => {
            const { group, run } = await current(tx, runtime, input);
            if (lateStop(stopping, run)) {
              await markParkedYield(tx, run);
              progress.stopDetected = true;
              return settledNext(submissionId, { abortedYield, usageStart });
            }
            let record = requireSettledRecord(await tx.submission(submissionId), run);
            const secondary = await secondaryRecords(tx, run);
            let live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
            const effectiveStopping = stopping || run.status === "stopping";
            const latest = isLatest(group, run);
            const inbox = await tx.doc(p.InboxDoc, run.conversationId);
            let inboxIds = inbox.items.map((item) => item.id);
            let queuedIds = new Set(inboxIds);
            const resolution = await resolvePendingCorrection(tx, {
              run,
              submissionId,
              record,
              latest,
              stopping: effectiveStopping,
            });
            let effectiveAbortedYield = isAbortedYield(abortedYield, run, effectiveStopping, live);
            if (resolution.preempted) {
              const preempted = await preemptSettledCorrection({
                p,
                tx,
                child,
                run,
                taskId: runtime.taskId,
                correction: resolution.correction,
                secondary,
                submissionId,
                abortedYield: effectiveAbortedYield,
                usageStart,
              });
              live = preempted.live;
              inboxIds = preempted.inboxIds;
              queuedIds = preempted.queuedIds;
              if (preempted.next !== undefined) {
                resuming = preempted.resuming;
                progress.rerun = true;
                return preempted.next;
              }
            }
            const queuedCorrection = queuedCorrectionId(
              run,
              secondary,
              queuedIds,
              resuming,
              latest,
            );
            resuming = undefined;
            effectiveAbortedYield = markQueuedCorrectionYield(
              run,
              queuedCorrection,
              effectiveStopping,
              latest,
              effectiveAbortedYield,
            );
            const resumed = await resumeSettledOwned({
              p,
              stop,
              tx,
              child,
              run,
              record,
              secondary,
              live,
              inboxIds,
              queuedIds,
              queuedCorrection,
              latest,
              effectiveStopping,
              effectiveAbortedYield,
              submissionId,
              usageStart,
            });
            live = resumed.live;
            inboxIds = resumed.inboxIds;
            queuedIds = resumed.queuedIds;
            record = resumed.record;
            if (resumed.next !== undefined) {
              return resumed.next;
            }
            const pendingNext = latest
              ? waitOrWatch({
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
          if (progress.rerun) {
            continue;
          }
          if (!progress.stopDetected) {
            return;
          }
          await abortOwnedChild(p, docs, runtime, input, context, true);
          stopping = true;
        }
      },
      watch: async ({ input, state }, runtime, context) => {
        const checkpoint = state.checkpoint;
        const next = (): Next<ReporterState> => {
          if (checkpoint.adopt === true) {
            return { status: "running", checkpoint: { phase: "dispatch" } };
          }
          if (checkpoint.before !== undefined) {
            const { before, draining } = checkpoint;
            return {
              status: "running",
              checkpoint:
                draining === true
                  ? { phase: "drainBefore", abortedNotified: true, before }
                  : { phase: "dispatch", before },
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
      if (!moving) {
        const before = "before" in state.checkpoint ? state.checkpoint.before : undefined;
        const extraOwned = before?.keep === false ? [before.submissionId] : [];
        await abortOwnedChild(p, docs, runtime, input, context, false, extraOwned);
      }
      const parent = await handle(runtime, runtime.conversationId, context);
      let deferredCheckpoint: Fence | undefined;
      await runtime.commit(async (tx): Promise<Next<ReporterState>> => {
        const { group, run } = await reporterRun(tx, runtime, input);
        if (!active(run) && !run.drainingBefore) {
          return aborted;
        }
        const at = runtime.now();
        if (run.status === "stopping" && run.reason !== undefined) {
          await failClosed(tx, group, run, parent, run.reason, at);
          return aborted;
        }
        if (state.checkpoint.phase === "move" && input.placement !== undefined) {
          interruptedPlacement(
            group,
            run,
            input.placement,
            state.checkpoint.attempted === true ? "unknown" : "skipped",
          );
        }
        if (state.checkpoint.phase === "drainBefore") {
          if (run.checkpoint !== undefined) {
            await tx.signal(run.checkpoint.checkpointId, stop, "stop", { runId: input.runId });
          }
          await finish(tx, group, run, false, true, at);
          return aborted;
        }
        deferredCheckpoint = run.checkpoint;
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
        }
        delete run.secondary;
        delete run.pendingCorrection;
        delete run.drainingBefore;
        if (deferredCheckpoint === undefined) {
          delete run.checkpoint;
          return aborted;
        }
        return { status: "running", checkpoint: state.checkpoint };
      }, context);
      if (deferredCheckpoint === undefined) {
        return;
      }
      return runtime.commit(async (tx) => {
        const { run } = await reporterRun(tx, runtime, input);
        if (run.checkpoint !== undefined) {
          await tx.signal(run.checkpoint.checkpointId, stop, "stop", { runId: input.runId });
          delete run.checkpoint;
        }
        return aborted;
      }, context);
    },
  });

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
            if (
              input.stage === "yield" &&
              run.conversationId === runtime.conversationId &&
              (run.status === "stopping" || run.status === "aborted" || run.status === "failed")
            ) {
              run.yieldAborted = true;
            }
            return completed({});
          }
          if (input.stage === "yield") {
            const live = (await tx.doc(p.LiveDoc, runtime.conversationId)).run;
            if (live?.yield === undefined) {
              run.yieldAborted = true;
              return completed({});
            }
          }
          const checkpointId = runtime.taskId;
          const key = `review:${input.runId}:${checkpointId}`;
          const fence: Fence = { checkpointId, runId: input.runId, key };
          const observation = recordCheckpoint(run, input, checkpointId);
          await parent.admit(tx, {
            type: "input",
            ...(inputDraft?.(observation) ?? { content: observation.text }),
            requestId: `${NAME}:review:${checkpointId}`,
            whenBusy: "followUp",
            onAbort: "keep",
          });
          run.checkpoint = fence;
          return {
            status: "sleeping",
            checkpoint: { phase: "decide", key },
            signals: [decision.key(key), stop.key("stop")],
          };
        }, context);
      },
      decide: async ({ input, state }, runtime, context) => {
        const key = state.checkpoint.key;
        const stopped = await runtime.readSignal(stop, "stop", context);
        if (stopped?.kind === "value" && stopped.value.runId === input.runId) {
          return runtime.commit(
            async (tx) => stopCheckpointDecision(tx, docs.group, input, runtime.taskId),
            context,
          );
        }
        const signal = await runtime.readSignal(decision, key, context);
        const correction = await handle(runtime, runtime.conversationId, context);
        return runtime.commit(
          async (tx) =>
            resolveCheckpointDecision({
              p,
              docs,
              tx,
              input,
              taskId: runtime.taskId,
              key,
              signal,
              correction,
              conversationId: runtime.conversationId,
            }),
          context,
        );
      },
    },
    abort: ({ input }, runtime, context) =>
      runtime.commit(
        async (tx) =>
          abortCheckpoint(tx, docs.group, input, runtime.taskId, runtime.conversationId),
        context,
      ),
  });
  return { anchor, reporter, checkpoint, stop, decision, failClosed };
}
export type Tasks = {
  anchor: Task<null, { phase: "done" }>;
  reporter: Task<Report, ReporterState>;
  checkpoint: Task<Checkpoint, ReviewState>;
  stop: SignalToken<{ runId: number }>;
  decision: SignalToken<{ runId: number; checkpointId: number; prompt?: string }>;
  failClosed: (
    tx: Tx,
    group: Group,
    run: Run,
    parent: ConversationHandle,
    reason: string,
    at: number,
  ) => Promise<void>;
};
