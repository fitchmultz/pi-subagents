import { humanLabel } from "./peer-contract.ts";
import {
  active,
  answerText,
  entryText,
  handle,
  isLatest,
  isPrimaryActive,
  NAME,
  normalizeLine,
  pageBytes,
  pageText,
  requireRun,
  type Group,
  type Run,
} from "./state.ts";
import { startRun } from "./tasks.ts";
import {
  mainGroup,
  preparePlacement,
  configure,
  creation,
  delegate,
  identity,
  remember,
  replay,
  reply,
  sent,
  snapshot,
  toolSchemas,
  type ClosedSignal,
  type Control,
  type Delegate,
  type Engine,
  type Intercom,
  type ToolOutcome,
} from "./tool-core.ts";
import type {
  ConversationHandle,
  Cursor,
  DurableContext,
  Json,
  LiveRun,
  SchemaPrimitives,
  SignalResult,
  SubagentsDurableOptions,
  Tool,
  ToolExecutionApi,
  ToolExecutionResult,
  Tx,
} from "./types.ts";

function delivered(result: SignalResult) {
  switch (result) {
    case "delivered":
      return;
    case "duplicate":
    case "closed":
    case "not_found":
    case "invalid":
      throw new Error(`Signal ${result}; inspect the current run before retrying`);
  }
}
function holdClosed(run: Run, reason: string): ClosedSignal {
  // Keep the child fenced while reconciliation aborts it; only the final commit marks it failed.
  run.status = "stopping";
  return { closed: { reason, runId: run.runId, conversationId: run.conversationId } };
}
async function stop(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  taskId: number,
): Promise<ToolOutcome> {
  if (!isLatest(group, run)) {
    if (run.successor !== undefined) {
      throw new Error(`Cannot stop a superseded run; use run ${run.successor}`);
    }
    throw new Error(
      `Cannot stop run ${run.runId}: its unplaced child was retired; start a new delegate`,
    );
  }
  if (run.status === "stopping") {
    const signal = await tx.signal(run.reporterId, engine.tasks.stop, "stop", {
      runId: run.runId,
    });
    if (signal === "closed") {
      return holdClosed(run, "Reporter closed unexpectedly");
    }
    throw new Error(`Run is already ${run.status}`);
  }
  if (!active(run)) {
    throw new Error(`Run is already ${run.status}`);
  }
  const checkpoint = run.checkpoint;
  const reporterSignal = tx.signal(run.reporterId, engine.tasks.stop, "stop", {
    runId: run.runId,
  });
  const checkpointSignal =
    checkpoint === undefined
      ? undefined
      : tx.signal(checkpoint.checkpointId, engine.tasks.stop, "stop", { runId: run.runId });
  const [signal] = await Promise.all([reporterSignal, checkpointSignal]);
  if (signal === "closed") {
    return holdClosed(run, "Reporter closed unexpectedly");
  }
  delivered(signal);
  if (checkpoint !== undefined) {
    delete run.checkpoint;
    delete run.reviewing;
  }
  run.status = "stopping";
  return remember(group, taskId, "stop", { runId: run.runId, status: run.status });
}
async function decide(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  args: Control,
  taskId: number,
): Promise<ToolOutcome> {
  const fence = run.checkpoint;
  if (
    fence === undefined ||
    args.checkpointId !== fence.checkpointId ||
    fence.runId !== run.runId ||
    run.status !== "running"
  ) {
    throw new Error("Stale or missing checkpointId; inspect the current run");
  }
  const { checkpointId, runId, key } = fence;
  const result = await tx.signal(checkpointId, engine.tasks.decision, key, {
    runId,
    checkpointId,
    ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
  });
  if (result === "closed") {
    return holdClosed(run, "Checkpoint task closed unexpectedly");
  }
  delivered(result);
  return remember(group, taskId, "continue", {
    runId,
    checkpointId,
    status: args.prompt === undefined ? "approved" : "corrected",
  });
}
function requirePlacement(
  engine: Engine,
  group: Group,
  run: Run,
  args?: Control,
  fromChild = false,
) {
  if (group.children[run.conversationId]?.placementIncomplete === true && args?.cwd === undefined) {
    const name = run.label ?? run.name;
    const instruction = fromChild
      ? `Ask main to continue run ${name} (runId ${run.runId}) with cwd and a prompt before messaging it.`
      : `Use ${engine.plan.toolNames.agentRuns} continue runId=${run.runId} with cwd and a prompt before messaging or resuming ${name}.`;
    throw new Error(
      `Child placement for ${name} (runId ${run.runId}) was interrupted. ${instruction}`,
    );
  }
}
// Submission settlement and the reporter's notice are separate commits. Decide
// whether to wake, queue, or steer on the same transaction line as the input.
type RouteRequest = {
  readonly taskId: number;
  readonly content: string;
  readonly args?: Control;
  readonly fromChild?: boolean;
  readonly extra?: Record<string, string | number | boolean>;
};
function routeDisposition(
  run: Run,
  queue: Group["pendingMessages"][string] | undefined,
  changes: boolean,
  live: LiveRun | undefined,
): "restart" | "stopping" | "settings" | "queue" | "steer" {
  // Inbox items take precedence over Durable's onYield continuation.
  const draining =
    run.checkpoint !== undefined ||
    run.drainingBefore === true ||
    run.reviewing === true ||
    queue !== undefined;
  if (
    (!active(run) && run.drainingBefore !== true) ||
    (run.status === "running" && (!draining || changes) && live === undefined)
  ) {
    return "restart";
  }
  if (run.status === "stopping") {
    return "stopping";
  }
  if (changes) {
    return "settings";
  }
  if (draining || !isPrimaryActive(live, run.submissionId)) {
    return "queue";
  }
  return "steer";
}
async function routeChild(engine: Engine, tx: Tx, group: Group, run: Run, request: RouteRequest) {
  const { taskId, content, args, fromChild = false, extra } = request;
  requirePlacement(engine, group, run, args, fromChild);
  const queue = group.pendingMessages[run.runId];
  const changes = changesSettings(args);
  const live = (await tx.doc(engine.p.LiveDoc, run.conversationId)).run;
  const disposition = routeDisposition(run, queue, changes, live);
  if (disposition === "restart") {
    return restart(engine, tx, group, run, taskId, content, args);
  }
  if (disposition === "stopping") {
    throw new Error("Run is stopping");
  }
  if (disposition === "settings") {
    throw new Error("Only settled runs can change settings");
  }
  if (disposition === "steer") {
    return;
  }
  const message = { operationId: taskId, content, keep: args === undefined };
  if (queue === undefined) {
    group.pendingMessages[run.runId] = [message];
  } else {
    queue.push(message);
  }
  return remember(group, taskId, args === undefined ? "send" : "continue", {
    conversationId: run.conversationId,
    runId: run.runId,
    status: "queued",
    ...extra,
  });
}
function changesSettings(args: Control | undefined) {
  if (args === undefined) {
    return false;
  }
  return (
    args.readOnly !== undefined ||
    args.cwd !== undefined ||
    args.model !== undefined ||
    args.thinking !== undefined
  );
}
async function resume(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  taskId: number,
  args: Control,
  child: ConversationHandle,
): Promise<ToolOutcome> {
  if (run.successor !== undefined) {
    throw new Error(`Stale child run ${run.runId}: superseded by run ${run.successor}`);
  }
  if (args.checkpointId !== undefined) {
    if (changesSettings(args)) {
      throw new Error("Only settled runs can change settings");
    }
    return decide(engine, tx, group, run, args, taskId);
  }
  if (run.checkpoint !== undefined) {
    if (changesSettings(args)) {
      throw new Error("Only settled runs can change settings");
    }
    if (args.prompt === undefined) {
      throw new Error("Continue requires a prompt or checkpointId");
    }
    const checkpointId = run.checkpoint.checkpointId;
    const routed = await routeChild(engine, tx, group, run, {
      taskId,
      content: args.prompt,
      args,
      extra: {
        checkpointId,
        awaitingReview: true,
        guidance: `Run is awaiting review at checkpointId ${checkpointId}; prompt queued as guidance. Include checkpointId to approve or correct it.`,
      },
    });
    if (routed === undefined) {
      throw new Error("Run is not accepting guidance while awaiting review");
    }
    return routed;
  }
  if (args.prompt === undefined) {
    throw new Error("Continue requires a prompt or checkpointId");
  }
  const routed = await routeChild(engine, tx, group, run, {
    taskId,
    content: args.prompt,
    args,
  });
  if (routed !== undefined) {
    return routed;
  }
  const key = `secondary:${taskId}`;
  const submissionId = await child.admit(tx, {
    type: "input",
    content: args.prompt,
    requestId: `${NAME}:steer:${taskId}`,
    whenBusy: "steer",
    whenIdle: "reject",
    onAbort: "withdraw",
    notify: { taskId: run.reporterId, key },
  });
  run.secondary ??= [];
  run.secondary.push({ submissionId, key, keep: false });
  return remember(group, taskId, "continue", {
    runId: run.runId,
    submissionId,
    status: "steered",
  });
}
async function restart(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  taskId: number,
  prompt: string,
  args?: Control,
) {
  const { conversationId, anchorId } = run;
  const member = (await tx.doc(engine.docs.member, conversationId)).child;
  if (member?.latestRunId !== run.runId) {
    throw new Error(`Stale child run ${run.runId}: a newer run owns this child`);
  }
  if (!isLatest(group, run)) {
    if (run.successor !== undefined) {
      throw new Error(`Stale child run ${run.runId}: superseded by run ${run.successor}`);
    }
    if (group.children[conversationId] === undefined) {
      throw new Error(
        `Stale child run ${run.runId}: the unplaced child was retired; delegate a new child instead`,
      );
    }
    throw new Error(`Stale child run ${run.runId}: no longer current`);
  }
  member.latestRunId = taskId;
  if (args !== undefined && args.placement === undefined && changesSettings(args)) {
    await configure(engine, tx, conversationId, member, args);
  }
  return creation(
    group,
    await startRun(
      engine.tasks.reporter,
      tx,
      group,
      member,
      {
        conversationId,
        anchorId,
        prompt,
        message: args === undefined,
        ...(args?.placement === undefined ? {} : { placement: args.placement }),
      },
      run,
    ),
    args ?? { action: "send" },
  );
}
const DEFAULT_LIST_PAGE = 50;

async function reconcileClosed(
  engine: Engine,
  api: ToolExecutionApi,
  context: DurableContext,
  closed: ClosedSignal["closed"],
): Promise<ToolExecutionResult> {
  const before = await api.snapshot(engine.docs.group, api.conversationId, context);
  const member = (await api.snapshot(engine.docs.member, closed.conversationId, context))?.child;
  const current = before?.runs[closed.runId];
  if (current === undefined || !active(current) || member?.latestRunId !== current.runId) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is no longer active`);
  }
  const child = await handle(api, closed.conversationId, context);
  await child.abort(context);
  const parent = await handle(api, api.conversationId, context);
  const reconciled = await api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const run = group.runs[closed.runId];
    const childMember = (await tx.doc(engine.docs.member, closed.conversationId)).child;
    if (run === undefined || !active(run) || childMember?.latestRunId !== run.runId) {
      return false;
    }
    if (run.checkpoint !== undefined) {
      await tx.signal(run.checkpoint.checkpointId, engine.tasks.stop, "stop", {
        runId: closed.runId,
      });
    }
    run.status = "failed";
    run.reason = closed.reason;
    delete run.checkpoint;
    delete run.reviewing;
    delete run.drainingBefore;
    delete run.secondary;
    return true;
  }, context);
  if (!reconciled) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is no longer active`);
  }
  await api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const run = group.runs[closed.runId];
    if (run === undefined) {
      return;
    }
    await parent.admit(
      tx,
      engine.tasks.notice(run, "failed", closed.reason, { reason: closed.reason }),
    );
  }, context);
  throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} marked failed`);
}

function listRuns(group: Group, action: "list" | "unhandled", args: Control): ToolExecutionResult {
  const runs = Object.values(group.runs)
    .filter((run) => action === "list" || (!active(run) && !run.handled))
    .sort((left, right) => {
      const activeDiff = Number(active(right)) - Number(active(left));
      return activeDiff === 0 ? right.runId - left.runId : activeDiff;
    });
  const offset = args.offset ?? 0;
  const length = Math.min(200, Math.max(1, args.length ?? DEFAULT_LIST_PAGE));
  const end = offset + length;
  const nextOffset = end < runs.length ? end : undefined;
  return reply(
    {
      runs: runs.slice(offset, end).map(snapshot),
      offset,
      total: runs.length,
      ...(nextOffset === undefined ? {} : { nextOffset }),
    },
    { action, total: runs.length },
  );
}
async function inspectRun(
  engine: Engine,
  tx: Tx,
  run: Run,
  args: Control,
): Promise<ToolExecutionResult> {
  const value =
    run.answerEntryId === undefined
      ? ""
      : await answerText(engine.p, tx, run.conversationId, run.answerEntryId);
  const page = pageBytes(value, args);
  const truncated = page.endOffset < page.length;
  const nextOffset = truncated ? page.endOffset : undefined;
  const guidance = truncated
    ? `Text truncated at byte ${page.endOffset} of ${page.length}; continue with ${engine.plan.toolNames.agentRuns} inspect runId=${run.runId} offset=${page.endOffset}.`
    : undefined;
  return reply(
    {
      ...snapshot(run),
      offset: page.offset,
      endOffset: page.endOffset,
      length: page.length,
      text: page.text,
      truncated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(guidance === undefined ? {} : { guidance }),
    },
    {
      action: "inspect",
      ...identity(run),
      status: run.status,
      awaitingReview: run.checkpoint !== undefined,
      offset: page.offset,
      endOffset: page.endOffset,
      length: page.length,
      truncated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(guidance === undefined ? {} : { guidance }),
      ...(page.text === "" ? {} : { text: page.text }),
    },
  );
}
async function controls(
  engine: Engine,
  args: Control,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const prepared =
    args.action === "continue" ? await preparePlacement(engine, args, api, context) : {};
  if ("output" in prepared) {
    return prepared;
  }
  const prior =
    args.action === "continue" && args.runId !== undefined
      ? (await api.snapshot(engine.docs.group, api.conversationId, context))?.runs[args.runId]
      : undefined;
  const child = prior === undefined ? undefined : await handle(api, prior.conversationId, context);
  const outcome = await api.commit(async (tx): Promise<ToolOutcome> => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return receipt;
    }
    if (args.action === "list" || args.action === "unhandled") {
      return listRuns(group, args.action, args);
    }
    const run = requireRun(group, args.runId);
    switch (args.action) {
      case "inspect":
        return inspectRun(engine, tx, run, args);
      case "handled":
        if (active(run)) {
          throw new Error("Run has not settled");
        }
        run.handled = true;
        return remember(group, api.taskId, args.action, { runId: run.runId, handled: true });
      case "stop":
        return stop(engine, tx, group, run, api.taskId);
      case "continue":
        if (child?.id !== run.conversationId) {
          throw new Error(`Child conversation ${run.conversationId} is unavailable`);
        }
        return resume(engine, tx, group, run, api.taskId, { ...args, ...prepared }, child);
    }
  }, context);
  return "closed" in outcome ? reconcileClosed(engine, api, context, outcome.closed) : outcome;
}

type Peer = { conversationId: number; name: string; latestRunId?: number; workingOn?: string };
function peers(group: Group, parentId: number) {
  const members: Peer[] = [
    { conversationId: parentId, name: "main" },
    ...Object.entries(group.children).map(([key, value]) => ({
      conversationId: Number(key),
      name: value.name,
      latestRunId: value.latestRunId,
    })),
  ];
  for (const peer of members) {
    const claim = group.claims[peer.conversationId];
    if (claim !== undefined) {
      peer.workingOn = claim;
    }
  }
  return members;
}
function resolve(group: Group, parentId: number, to: Intercom["to"]) {
  if (to === undefined) {
    throw new Error("Recipient (to) is required for this action");
  }
  const matches = peers(group, parentId).filter((peer) =>
    typeof to === "number" ? peer.conversationId === to : peer.name === to,
  );
  const target = matches[0];
  if (target === undefined) {
    throw new Error(`Unknown recipient ${String(to)} in this group`);
  }
  if (matches.length > 1) {
    throw new Error("Ambiguous name; use a numeric conversation ID");
  }
  return target;
}
function lastReply(
  engine: Engine,
  group: Group,
  conversationId: number,
  entry: { readonly id: number; readonly conversationId: number; readonly kind: string },
  text: string,
  args: Intercom,
): ToolExecutionResult {
  const page = pageText(text, args);
  const nextOffset = page.nextOffset;
  const guidance =
    nextOffset === undefined
      ? undefined
      : `Text truncated at UTF-16 offset ${page.endOffset} of ${page.length}; continue with ${engine.plan.toolNames.intercom} last to=${conversationId} entryId=${entry.id} offset=${page.endOffset}.`;
  return reply(
    {
      conversationId,
      entryId: entry.id,
      text: page.text,
      offset: page.offset,
      endOffset: page.endOffset,
      length: page.length,
      truncated: page.truncated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(guidance === undefined ? {} : { guidance }),
    },
    {
      action: "last",
      ...sent(group, conversationId, "read"),
      offset: page.offset,
      endOffset: page.endOffset,
      length: page.length,
      truncated: page.truncated,
      ...(nextOffset === undefined ? {} : { nextOffset }),
      ...(guidance === undefined ? {} : { guidance }),
      ...(page.text === "" ? {} : { text: page.text }),
    },
  );
}
async function last(engine: Engine, tx: Tx, group: Group, conversationId: number, args: Intercom) {
  if (args.entryId !== undefined) {
    const entry = await tx.entry(engine.p.AssistantEntry, args.entryId);
    if (entry === undefined || entry.conversationId !== conversationId) {
      throw new Error(`Assistant entry ${args.entryId} was not found in this conversation`);
    }
    return lastReply(engine, group, conversationId, entry, entryText(entry, conversationId), args);
  }
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId }, 32, cursor);
    for (const entry of page.items) {
      if (entry.conversationId !== conversationId || entry.kind !== engine.p.AssistantEntry.kind) {
        continue;
      }
      const value = entryText(entry, conversationId);
      if (value.trim() === "") {
        continue;
      }
      return lastReply(engine, group, conversationId, entry, value, args);
    }
    cursor = page.next;
  } while (cursor !== undefined);
  throw new Error("No assistant reply yet");
}
function transport({ hostAdapters, externalTransport }: SubagentsDurableOptions) {
  return hostAdapters?.()?.externalTransport ?? externalTransport;
}
const FAILED_GUIDANCE = "Delivery failed. Check the refusal reason and recipient before retrying.";
const UNCERTAIN_GUIDANCE =
  "Delivery uncertain: the message may have been sent. Do not retry automatically; check the recipient or delivery status first.";
async function external(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  if (args.action !== "send") {
    throw new Error("Only send supports external: true");
  }
  if (typeof args.to !== "string" || args.to.trim() === "") {
    throw new Error("External send requires a recipient name (to)");
  }
  if (args.message === undefined || normalizeLine(args.message) === undefined) {
    throw new Error("External send requires a non-empty message");
  }
  const receipt = await api.memo("external.receipt", context);
  const targetLabel = humanLabel(args.to);
  const details = {
    action: "send",
    ...(targetLabel === undefined ? {} : { targetLabel }),
  };
  const uncertain = (): ToolExecutionResult => ({
    ...reply(
      { status: "uncertain", operationId: api.taskId, guidance: UNCERTAIN_GUIDANCE },
      { ...details, status: "uncertain", guidance: UNCERTAIN_GUIDANCE },
    ),
    isError: true,
  });
  function received(value: Json) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (value.accepted === false) {
        const failed: Json = { ...value, guidance: FAILED_GUIDANCE };
        return {
          ...reply(failed, { ...details, status: "failed", guidance: FAILED_GUIDANCE }),
          isError: true,
        };
      }
      if (value.accepted === true && value.delivered === false && value.queued === true) {
        return reply(value, { ...details, status: "queued" });
      }
    }
    return reply(value, { ...details, status: "sent" });
  }
  if (receipt !== undefined) {
    return received(receipt);
  }
  if ((await api.memo("external.intent", context)) !== undefined) {
    return uncertain();
  }
  const adapter = transport(engine.options);
  if (adapter === undefined) {
    throw new Error("External transport is not available for this conversation");
  }
  const intent = {
    operationId: api.taskId,
    conversationId: api.conversationId,
    to: args.to,
    message: args.message,
  };
  await api.memo("external.intent", intent, context);
  let result: Json;
  try {
    result = await adapter.send(intent, context);
  } catch {
    return uncertain();
  }
  return received(await api.memo("external.receipt", result, context));
}
async function intercom(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  if (args.external === true) {
    return external(engine, args, api, context);
  }
  const member = (await api.snapshot(engine.docs.member, api.conversationId, context))?.child;
  const parentId = member?.parentId ?? api.conversationId;
  const view =
    (await api.snapshot(engine.docs.group, parentId, context)) ??
    engine.docs.group.definition.initial();
  const saved = replay(view, api.taskId, args);
  if (saved !== undefined) {
    return saved;
  }
  if (args.action === "send") {
    if (args.to === undefined) {
      throw new Error("Send requires a recipient (to)");
    }
    if (args.message === undefined || normalizeLine(args.message) === undefined) {
      throw new Error("Send requires a non-empty message");
    }
  }
  const recipient =
    args.action === "send"
      ? await handle(api, resolve(view, parentId, args.to).conversationId, context)
      : undefined;
  return api.commit(async (tx) => {
    const group = await tx.doc(engine.docs.group, parentId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return receipt;
    }
    switch (args.action) {
      case "list": {
        const members = peers(group, parentId);
        return reply(
          { peers: members },
          { action: args.action, count: members.length, status: "listed" },
        );
      }
      case "status": {
        const connected = transport(engine.options) !== undefined;
        return reply(
          {
            conversationId: api.conversationId,
            parentId,
            externalTransport: connected,
          },
          { action: args.action, status: connected ? "connected" : "local" },
        );
      }
      case "claim": {
        const claim = args.workingOn ?? normalizeLine(args.message) ?? "";
        if (claim === "") {
          delete group.claims[api.conversationId];
        } else {
          group.claims[api.conversationId] = claim;
        }
        return remember(group, api.taskId, args.action, { workingOn: claim });
      }
      case "last":
        return last(engine, tx, group, resolve(group, parentId, args.to).conversationId, args);
      case "send": {
        const target = resolve(group, parentId, args.to);
        if (recipient?.id !== target.conversationId) {
          throw new Error(`Unknown child conversation ${target.conversationId}`);
        }
        if (args.message === undefined) {
          throw new Error("Send requires a message");
        }
        const content = `Intercom from ${api.conversationId}: ${args.message}`;
        if (target.latestRunId !== undefined) {
          const run = requireRun(group, target.latestRunId);
          const routed = await routeChild(engine, tx, group, run, {
            taskId: api.taskId,
            content,
            fromChild: member !== undefined,
          });
          if (routed !== undefined) {
            return routed;
          }
          const key = `secondary:${api.taskId}`;
          const submissionId = await recipient.admit(tx, {
            type: "input",
            content,
            whenBusy: "steer",
            whenIdle: "reject",
            onAbort: "keep",
            requestId: `${NAME}:send:${api.taskId}`,
            notify: { taskId: run.reporterId, key },
          });
          run.secondary ??= [];
          run.secondary.push({ submissionId, key, keep: true });
          return remember(group, api.taskId, args.action, {
            conversationId: target.conversationId,
            submissionId,
            status: "sent",
          });
        }
        const submissionId = await recipient.admit(tx, {
          type: "input",
          content,
          whenBusy: "steer",
          onAbort: "keep",
          requestId: `${NAME}:send:${api.taskId}`,
        });
        return remember(group, api.taskId, args.action, {
          conversationId: target.conversationId,
          submissionId,
          status: "sent",
        });
      }
    }
  }, context);
}
// A settled script keeps only this subject. Copy scalars in priority order,
// measuring escaped JSON, and omit optional fields rather than lose the subject.
function subject(action: string, details: unknown) {
  const result: Record<string, unknown> = { action };
  if (typeof details !== "object" || details === null) {
    return result;
  }
  for (const key of [
    "conversation",
    "label",
    "targetLabel",
    "status",
    "decision",
    "awaitingReview",
    "checkpointId",
    "forked",
    "readOnly",
    "total",
    "count",
    "model",
  ]) {
    const value: unknown = Reflect.get(details, key);
    if (
      typeof value === "boolean" ||
      (typeof value === "number" && Number.isFinite(value)) ||
      (typeof value === "string" && value.isWellFormed())
    ) {
      result[key] = value;
      if (JSON.stringify(result).length > 1024) {
        delete result[key];
      }
    }
  }
  return result;
}
function delegatePanel(args: Delegate): Record<string, unknown> {
  const label = humanLabel(args.name, args.task);
  return {
    action: "delegate",
    ...(label === undefined ? {} : { label }),
    forked: args.context === "fork" || args.forkEntryId !== undefined,
    readOnly: args.readOnly === true,
    ...(args.model === undefined ? {} : { model: args.model }),
  };
}
function intercomPanel(args: Intercom): Record<string, unknown> {
  const target = typeof args.to === "string" ? humanLabel(args.to) : undefined;
  return {
    action: args.action,
    ...((args.action === "send" || args.action === "last") && target !== undefined
      ? { targetLabel: target }
      : {}),
  };
}
export function registrations(engine: Engine, schema: SchemaPrimitives): Tool<never>[] {
  const { p, plan } = engine;
  const { delegateSchema, runsSchema, intercomSchema } = toolSchemas(schema);
  const common = { replay: "safe", ...(plan.direct ? { direct: true as const } : {}) } as const;
  const main = {
    ...common,
    ...(plan.mainToolScope === undefined ? {} : { scope: plan.mainToolScope }),
  };
  return [
    p.defineTool({
      ...main,
      name: plan.toolNames.delegate,
      description:
        "Delegate a task to a background child. Fork before this run or start fresh. Returns a runId.",
      parameters: delegateSchema,
      subject: (args, outcome) => subject("delegate", outcome?.details ?? delegatePanel(args)),
      execute: (args, api, context) => delegate(engine, args, api, context),
    }),
    p.defineTool({
      ...main,
      name: plan.toolNames.agentRuns,
      description:
        "Page list/unhandled active first, then newest by runId, with offset/length (default 50, max 200). Inspect by runId with UTF-8 byte offset/endOffset/length (default 32768); truncated replies return nextOffset and guidance. Stop or continue by runId; without checkpointId, prompt queues guidance behind a review. Include checkpointId to approve or correct a review. Mark settled runs handled.",
      parameters: runsSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details),
      execute: (args, api, context) => controls(engine, args, api, context),
    }),
    p.defineTool({
      ...common,
      name: plan.toolNames.intercom,
      description: `List group peers. Send or read last by numeric conversation ID or unique name; pin entryId and page last in UTF-16 units. Acceptance is not delivery: check uncertain delivery before retrying. Claim sets or clears workingOn; message stands in for workingOn when omitted. status reports connection and external transport availability; external sends through the host transport when available.`,
      parameters: intercomSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details ?? intercomPanel(args)),
      execute: (args, api, context) => intercom(engine, args, api, context),
    }),
  ];
}
