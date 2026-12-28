import {
  active,
  agentSettings,
  answerText,
  handle,
  isLatest,
  isPrimaryActive,
  NAME,
  pageBytes,
  requireRun,
  type Documents,
  type Fence,
  type Member,
  type PendingMessage,
  type Placement,
  type Group,
  type Run,
  type Secondary,
} from "./state.ts";
import type {
  Json,
  ConversationHandle,
  DurableContext,
  Task,
  SchemaPrimitives,
  SignalToken,
  Next,
  Submission,
  SubmissionDraft,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  TaskRuntime,
  TaskOptions,
  Tx,
} from "./types.ts";

type Report = {
  runId: number;
  conversationId: number;
  prompt: string;
  message: boolean;
  placement?: Placement;
  adopt?: true;
};
type BeforeSubmission = { submissionId: number; key: string };
type MoveCheckpoint = { phase: "move"; attempted?: true };
type ReporterState =
  | MoveCheckpoint
  | { phase: "dispatch"; before?: BeforeSubmission }
  | { phase: "drainBefore"; abortedNotified: true }
  | { phase: "flush"; submissionId: number; flushed?: number }
  | { phase: "settled"; submissionId: number; stopping?: true };
type Checkpoint = {
  parentId: number;
  runId: number;
  prompt: string;
  stage: "yield" | "afterTools";
  afterEntryId?: number;
};
type ReviewState = { phase: "pause" } | { phase: "decide"; key: string };
const completed = (result: Json = null) =>
  ({ status: "terminal", outcome: { status: "completed", result } }) as const;
const aborted = { status: "terminal", outcome: { status: "aborted" } } as const;

const MAX_NOTICE_BYTES = 32_768;

function settlement(record: Submission): Pick<Run, "status" | "answerEntryId" | "reason"> {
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
function pending(group: Group, runId: number): PendingMessage[] {
  return (group.pendingMessages[runId] ?? []).map(({ operationId, content, keep }) => ({
    operationId,
    content,
    keep,
  }));
}
export async function startRun(
  reporter: Tasks["reporter"],
  tx: Tx,
  group: Group,
  member: Member,
  input: Omit<Report, "runId"> & { anchorId: number },
  predecessor?: Run,
): Promise<Run> {
  const runId = member.latestRunId;
  const { anchorId, ...report } = input;
  const { conversationId, message } = report;
  const reporterId = await tx.createTask(
    reporter,
    { runId, ...report },
    background(member.parentId),
  );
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
  };
  if (predecessor !== undefined) {
    // A tool can see an idle child before its prior reporter has drained the queue.
    const remaining = pending(group, predecessor.runId);
    if (remaining.length > 0) {
      for (const item of remaining) {
        item.beforePrimary = true;
      }
      group.pendingMessages[runId] = remaining;
      delete group.pendingMessages[predecessor.runId];
    }
    run.predecessor = predecessor.runId;
    predecessor.successor = runId;
    if (!message) {
      predecessor.handled = true;
    }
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

  function notice(
    run: Run,
    status: Run["status"],
    text?: string,
    record?: { reason: string; detail?: Json },
  ): SubmissionDraft {
    let preview = text;
    let body = "";
    if (status === "answered" && text !== undefined) {
      const page = pageBytes(text, { length: MAX_NOTICE_BYTES });
      body = page.text;
      if (page.endOffset < page.length) {
        body += "…";
        preview = `${page.text}\n[Truncated: bytes 0-${page.endOffset - 1} of ${page.length}; continue with ${agentRuns} inspect runId=${run.runId} offset=${page.endOffset}]`;
      }
    }
    const unsuccessful = status === "aborted" ? "stopped" : "failed";
    const outcome = status === "answered" ? "answered" : unsuccessful;
    const input = inputDraft?.({
      kind: "report",
      conversation: String(run.conversationId),
      label: run.label ?? "Subagent",
      outcome,
      text: `Subagent ${run.name} (runId ${run.runId}) ${status}${preview === undefined ? "" : `: ${preview}`}`,
      body,
      ...(outcome === "failed" && record !== undefined
        ? {
            failure: {
              reason: record.reason,
              ...(typeof record.detail === "string" ? { detail: record.detail } : {}),
            },
          }
        : {}),
    });
    return {
      type: "input",
      ...(input ?? {
        content: `Subagent ${run.name} (run ${run.runId}) ${status}${preview === undefined ? "" : `: ${preview}`}`,
      }),
      whenBusy: "followUp",
      onAbort: "keep",
      requestId: `${NAME}:report:${run.reporterId}`,
    };
  }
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
  function waitForSettlement(
    submissionId: number,
    secondary: readonly Secondary[] = [],
    primaryPending = true,
    stopping = false,
  ): Next<ReporterState> {
    return {
      status: "sleeping",
      checkpoint: { phase: "settled", submissionId, ...(stopping ? { stopping: true } : {}) },
      signals: [
        ...(primaryPending ? [p.SubmissionSettled.key("settled")] : []),
        ...(stopping ? [] : [stop.key("stop")]),
        ...secondary.map((entry) => p.SubmissionSettled.key(entry.key)),
      ],
    };
  }
  function trackSecondary(run: Run, secondary: Secondary) {
    run.secondary ??= [];
    run.secondary.push(secondary);
  }
  async function handoff(tx: Tx, group: Group, run: Run, remaining: PendingMessage[]) {
    const [first, ...rest] = remaining;
    delete group.pendingMessages[run.runId];
    if (first === undefined) {
      return;
    }
    const member = (await tx.doc(docs.member, run.conversationId)).child;
    if (member?.latestRunId !== run.runId) {
      throw new Error("Stale child run");
    }
    // The previous reporter's ID uniquely identifies a wake without a new tool call.
    member.latestRunId = run.reporterId;
    await startRun(
      reporter,
      tx,
      group,
      member,
      {
        conversationId: run.conversationId,
        anchorId: run.anchorId,
        prompt: first.content,
        message: first.keep,
      },
      run,
    );
    if (rest.length > 0) {
      group.pendingMessages[member.latestRunId] = rest;
    }
  }
  async function adoptKept(tx: Tx, group: Group, run: Run, messages: PendingMessage[]) {
    const member = (await tx.doc(docs.member, run.conversationId)).child;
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
      reporter,
      tx,
      group,
      member,
      {
        conversationId: run.conversationId,
        anchorId: run.anchorId,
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
  async function stopBeforeDispatch(
    tx: Tx,
    group: Group,
    run: Run,
    input: Report,
    parent: ConversationHandle,
    before: BeforeSubmission | undefined,
  ): Promise<Next<ReporterState>> {
    const messages = pending(group, input.runId);
    const prior = before === undefined ? undefined : await tx.submission(before.submissionId);
    await parent.admit(tx, notice(run, "aborted"));
    run.status = "aborted";
    if (input.message) {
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
    if (before !== undefined && (prior?.status === "queued" || prior?.status === "placed")) {
      run.drainingBefore = true;
      group.pendingMessages[input.runId] = kept;
      return {
        status: "sleeping",
        checkpoint: { phase: "drainBefore", abortedNotified: true },
        signals: [p.SubmissionSettled.key(before.key)],
      };
    }
    await handoff(tx, group, run, kept);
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
      await hostLocation.apply(
        { conversationId: input.conversationId, target: placement.target },
        context,
      );
      return { status: "placed" } as const;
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
  function interruptedPlacement(
    group: Group,
    run: Run,
    placement: Placement,
    status: Awaited<ReturnType<typeof place>>["status"] | "unknown",
  ) {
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
  async function stopMove(tx: Tx, group: Group, run: Run, parent: ConversationHandle) {
    const kept = pending(group, run.runId).filter((message) => message.keep);
    if (kept.length > 0) {
      group.pendingMessages[run.runId] = kept;
    } else {
      delete group.pendingMessages[run.runId];
    }
    run.status = "aborted";
    await parent.admit(tx, notice(run, run.status));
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
    run.readOnly = member.readOnly;
  }
  async function abortOwnedChild(
    runtime: TaskRuntime<ReporterState>,
    input: Report,
    context: DurableContext,
    stopping: boolean,
  ) {
    const child = await handle(runtime, input.conversationId, context);
    const group = await runtime.snapshot(docs.group, runtime.conversationId, context);
    if (group === undefined) {
      return;
    }
    const run = requireRun(group, input.runId);
    if (
      (stopping ? run.status === "stopping" : active(run) || run.drainingBefore === true) &&
      run.reporterId === runtime.taskId &&
      run.conversationId === child.id &&
      isLatest(group, run) &&
      (await runtime.snapshot(docs.member, child.id, context))?.child?.latestRunId === run.runId
    ) {
      await child.abort(context);
    }
  }
  function unsettledRecord(record: Submission | undefined): boolean {
    return record !== undefined && (record.status === "queued" || record.status === "placed");
  }
  function requireSettledRecord(record: Submission | undefined, run: Run): Submission {
    if (
      (record?.type !== "input" && record?.type !== "continue") ||
      record.conversationId !== run.conversationId
    ) {
      throw new Error("Missing child submission");
    }
    return record;
  }
  async function secondaryRecords(tx: Tx, run: Run) {
    const records: { entry: Secondary; record: Submission | undefined }[] = [];
    for (const entry of run.secondary ?? []) {
      records.push({ entry, record: await tx.submission(entry.submissionId) });
    }
    return records;
  }
  function hasUnsettledKept(records: { entry: Secondary; record: Submission | undefined }[]) {
    return records.some(
      ({ entry, record }) =>
        entry.keep && record !== undefined && record.type === "input" && unsettledRecord(record),
    );
  }
  async function finish(tx: Tx, group: Group, run: Run, adopt: boolean, stopping: boolean) {
    const remaining = pending(group, run.runId);
    const messages = stopping ? remaining.filter((message) => message.keep) : remaining;
    if (adopt) {
      await adoptKept(tx, group, run, messages);
    } else {
      await handoff(tx, group, run, messages);
    }
    delete run.checkpoint;
    delete run.reviewing;
    delete run.drainingBefore;
    delete run.secondary;
  }
  async function failClosed(
    tx: Tx,
    group: Group,
    run: Run,
    parent: ConversationHandle,
    reason: string,
    secondary?: Awaited<ReturnType<typeof secondaryRecords>>,
  ) {
    const adopt = hasUnsettledKept(secondary ?? (await secondaryRecords(tx, run)));
    await parent.admit(tx, notice(run, "failed", reason, { reason }));
    await finish(tx, group, run, adopt, true);
    run.status = "failed";
    run.reason = reason;
  }
  function effectiveOutcome(
    primary: Submission,
    secondary: { entry: Secondary; record: Submission | undefined }[],
  ) {
    let outcomeRecord = primary;
    for (const { record } of secondary) {
      if (
        record === undefined ||
        unsettledRecord(record) ||
        record.type !== "input" ||
        record.conversationId !== primary.conversationId
      ) {
        continue;
      }
      outcomeRecord = record;
    }
    return { outcomeRecord, result: settlement(outcomeRecord) };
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
              return stopMove(tx, group, run, parent);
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
              return stopMove(tx, group, run, parent);
            }
            if (result.status === "failed") {
              run.status = "failed";
              run.reason = result.detail;
              await parent.admit(
                tx,
                notice(run, run.status, result.detail, { reason: "failed", detail: result.detail }),
              );
            }
            return completed({ status: run.status });
          }
          await applyPlacementSettings(tx, run, conversationId, placement);
          delete entry.placementIncomplete;
          return { status: "running", checkpoint: { phase: "dispatch" } };
        }, context);
      },
      dispatch: async ({ input, state }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        const parent = await handle(runtime, runtime.conversationId, context);
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          // Stop and dispatch serialize on the group document. The primary is not admitted yet.
          if (run.status === "stopping") {
            return stopBeforeDispatch(tx, group, run, input, parent, state.checkpoint.before);
          }
          const queue = group.pendingMessages[input.runId];
          const index = queue?.findIndex((item) => item.beforePrimary === true) ?? -1;
          const earlier = queue?.[index];
          if (queue !== undefined && earlier !== undefined) {
            const key = `before:${earlier.operationId}`;
            const submissionId = await child.admit(tx, {
              type: "input",
              content: earlier.content,
              requestId: `${NAME}:${earlier.keep ? "send" : "steer"}:${earlier.operationId}`,
              notify: { taskId: runtime.taskId, key },
              whenBusy: "followUp",
              onAbort: earlier.keep ? "keep" : "withdraw",
            });
            queue.splice(index, 1);
            if (queue.length === 0) {
              delete group.pendingMessages[input.runId];
            }
            return {
              status: "sleeping",
              checkpoint: { phase: "dispatch", before: { submissionId, key } },
              signals: [p.SubmissionSettled.key(key), stop.key("stop")],
            };
          }
          const submissionId =
            input.adopt === true
              ? await child.admit(tx, {
                  type: "continue",
                  requestId: `${NAME}:adopt:${runtime.taskId}`,
                  notify: { taskId: runtime.taskId, key: "settled" },
                })
              : await child.admit(tx, {
                  type: "input",
                  content: input.prompt,
                  requestId: `${NAME}:input:${runtime.taskId}`,
                  notify: { taskId: runtime.taskId, key: "settled" },
                  whenBusy: run.predecessor !== undefined ? "followUp" : "steer",
                  // Once admitted, this is the tracked run's own input, even for an Intercom wake.
                  onAbort: "withdraw",
                });
          run.submissionId = submissionId;
          run.status = "running";
          if (queue === undefined || queue.length === 0) {
            return waitForSettlement(submissionId, run.secondary);
          }
          return { status: "running", checkpoint: { phase: "flush", submissionId } };
        }, context);
      },
      drainBefore: ({ input }, runtime, context) =>
        runtime.commit(async (tx) => {
          const { group, run } = await reporterRun(tx, runtime, input);
          if (!run.drainingBefore) {
            return aborted;
          }
          await handoff(tx, group, run, pending(group, input.runId));
          delete run.drainingBefore;
          return completed({ status: "aborted" });
        }, context),
      flush: async ({ input, state }, runtime, context) => {
        const child = await handle(runtime, input.conversationId, context);
        const { submissionId, flushed = 0 } = state.checkpoint;
        return runtime.commit(async (tx): Promise<Next<ReporterState>> => {
          const { group, run } = await current(tx, runtime, input);
          const queue = group.pendingMessages[input.runId];
          const message = queue?.[0];
          const live = (await tx.doc(p.LiveDoc, run.conversationId)).run;
          if (
            queue === undefined ||
            message === undefined ||
            run.status === "stopping" ||
            run.checkpoint !== undefined ||
            run.reviewing === true ||
            !isPrimaryActive(live, submissionId)
          ) {
            // Leave unsent work for a successor rather than steering an older
            // input or competing with a pending checkpoint correction.
            return waitForSettlement(submissionId, run.secondary);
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
            return {
              status: "running",
              checkpoint: { phase: "flush", submissionId, flushed: flushed + 1 },
            };
          }
          delete group.pendingMessages[input.runId];
          return waitForSettlement(submissionId, run.secondary);
        }, context);
      },
      settled: async ({ input, state }, runtime, context) => {
        let stopping = state.checkpoint.stopping === true;
        if (!stopping) {
          const stopped = await runtime.readSignal(stop, "stop", context);
          stopping = stopped?.kind === "value" && stopped.value.runId === input.runId;
          if (stopping) {
            await abortOwnedChild(runtime, input, context, true);
          }
        }
        const parent = await handle(runtime, runtime.conversationId, context);
        return runtime.commit(async (tx) => {
          const { group, run } = await current(tx, runtime, input);
          const record = requireSettledRecord(
            await tx.submission(state.checkpoint.submissionId),
            run,
          );
          const secondary = await secondaryRecords(tx, run);
          const outstanding = secondary.flatMap(({ entry, record: item }) =>
            unsettledRecord(item) && !(stopping && entry.keep) ? [entry] : [],
          );
          const primaryPending = unsettledRecord(record);
          if (primaryPending || outstanding.length > 0) {
            return waitForSettlement(
              state.checkpoint.submissionId,
              outstanding,
              primaryPending,
              stopping,
            );
          }
          if (run.status === "stopping" && run.reason !== undefined) {
            await failClosed(tx, group, run, parent, run.reason, secondary);
            return completed({ status: "failed", reason: run.reason });
          }
          const { outcomeRecord, result } = effectiveOutcome(record, secondary);
          const text =
            result.answerEntryId !== undefined
              ? await answerText(p, tx, run.conversationId, result.answerEntryId)
              : result.reason;
          await parent.admit(
            tx,
            notice(
              run,
              result.status,
              text,
              outcomeRecord.status === "unanswered" ? outcomeRecord : undefined,
            ),
          );
          await finish(
            tx,
            group,
            run,
            hasUnsettledKept(secondary),
            stopping || run.status === "stopping",
          );
          Object.assign(run, result);
          return completed(result);
        }, context);
      },
    },
    abort: async ({ input, state }, runtime, context) => {
      const moving = state.checkpoint.phase === "move" && input.placement !== undefined;
      if (!moving) {
        await abortOwnedChild(runtime, input, context, false);
      }
      const parent = await handle(runtime, runtime.conversationId, context);
      let deferredCheckpoint: Fence | undefined;
      await runtime.commit(async (tx): Promise<Next<ReporterState>> => {
        const { group, run } = await reporterRun(tx, runtime, input);
        if (!active(run) && !run.drainingBefore) {
          return aborted;
        }
        if (run.status === "stopping" && run.reason !== undefined) {
          await failClosed(tx, group, run, parent, run.reason);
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
          await finish(tx, group, run, false, true);
          return aborted;
        }
        deferredCheckpoint = run.checkpoint;
        if (run.status === "stopping") {
          run.status = "aborted";
          await parent.admit(tx, notice(run, run.status));
        } else {
          run.status = "failed";
          run.reason = "Reporter aborted";
          await parent.admit(tx, notice(run, run.status, run.reason, { reason: run.reason }));
        }
        // A placement-only abort leaves the existing child's inbox intact for retry.
        if (!moving) {
          await handoff(
            tx,
            group,
            run,
            pending(group, input.runId).filter((message) => message.keep),
          );
        }
        delete run.reviewing;
        delete run.secondary;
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
          const text = `Review ${run.name}, runId ${run.runId}, checkpointId ${checkpointId}. Continue with both IDs to approve, or include a correction.\n${input.prompt}`;
          await parent.admit(tx, {
            type: "input",
            ...(inputDraft?.({
              kind: "checkpoint",
              label: run.label ?? "Subagent",
              reason: input.prompt,
              text,
            }) ?? { content: text }),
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
          return runtime.commit(async (tx) => {
            const run = await matching(tx, input, runtime.taskId);
            if (run !== undefined) {
              delete run.checkpoint;
              delete run.reviewing;
            }
            return aborted;
          }, context);
        }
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
            const correctionKey = `correction:${runtime.taskId}`;
            const submissionId = await correction.admit(tx, {
              type: "input",
              content: prompt,
              requestId: `${NAME}:correction:${runtime.taskId}`,
              whenBusy: "steer",
              whenIdle: "reject",
              onAbort: "withdraw",
              notify: { taskId: run.reporterId, key: correctionKey },
            });
            trackSecondary(run, { submissionId, key: correctionKey, keep: false });
          }
          if (input.afterEntryId !== undefined) {
            run.lastErrorCheckpointEntryId = Math.max(
              run.lastErrorCheckpointEntryId ?? 0,
              input.afterEntryId,
            );
          }
          delete run.checkpoint;
          delete run.reviewing;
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
          delete run.reviewing;
        }
        return aborted;
      }, context),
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
  ) => Promise<void>;
};
