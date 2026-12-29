import { humanLabel } from "./peer-contract.ts";
import {
  active,
  activeCheckpoint,
  entryText,
  handle,
  isLatest,
  isRunActive,
  NAME,
  normalizeLine,
  pageText,
  requireRun,
  yieldReviewing,
  type Group,
  type Run,
  type Settings,
} from "./state.ts";
import { freezePredecessorUsage, startRun } from "./tasks.ts";
import {
  mainGroup,
  prepareRun,
  configure,
  creation,
  delegate,
  delegatePanel,
  intercomPanel,
  inspectRun,
  listRuns,
  remember,
  replay,
  reply,
  sent,
  subject,
  toolSchemas,
  type ClosedSignal,
  type Control,
  type Engine,
  type Intercom,
  type ToolOutcome,
} from "./tool-core.ts";
import type {
  ConversationHandle,
  Cursor,
  DurableContext,
  ExternalTransport,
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
function holdClosed(run: Run, reason: string, signal: SignalResult): ClosedSignal {
  if (signal !== "closed" && signal !== "duplicate") {
    delivered(signal);
  }
  // A live reporter owns the abort and failure notice. Only replace a closed reporter.
  run.status = "stopping";
  run.reason = reason;
  delete run.checkpoint;
  return {
    closed: {
      reporterClosed: signal === "closed",
      reason,
      runId: run.runId,
      conversationId: run.conversationId,
    },
  };
}
async function stop(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
): Promise<ClosedSignal | { runId: number; status: "stopping" }> {
  if (!isLatest(group, run)) {
    if (run.successor !== undefined) {
      throw new Error(`Cannot stop a superseded run; use run ${run.successor}`);
    }
    throw new Error(
      `Cannot stop run ${run.runId}: its unplaced child was retired; start a new delegate`,
    );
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
    return holdClosed(run, run.reason ?? "Reporter closed unexpectedly", signal);
  }
  if (signal !== "duplicate" || run.status !== "stopping") {
    delivered(signal);
  }
  if (checkpoint !== undefined) {
    delete run.checkpoint;
  }
  run.status = "stopping";
  return { runId: run.runId, status: run.status };
}
async function decide(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  args: { checkpointId?: number | undefined; prompt?: string | undefined },
): Promise<
  ClosedSignal | { runId: number; checkpointId: number; status: "approved" | "corrected" }
> {
  const fence = activeCheckpoint(group, run);
  if (fence === undefined || args.checkpointId !== fence.checkpointId) {
    throw new Error("Stale or missing checkpointId; inspect the current run");
  }
  const { checkpointId, runId, key } = fence;
  const result = await tx.signal(checkpointId, engine.tasks.decision, key, {
    runId,
    checkpointId,
    ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
  });
  if (result === "closed") {
    const signal = await tx.signal(run.reporterId, engine.tasks.stop, "stop", { runId });
    return holdClosed(run, "Checkpoint task closed unexpectedly", signal);
  }
  delivered(result);
  return {
    runId,
    checkpointId,
    status: args.prompt === undefined ? "approved" : "corrected",
  };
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
type Resume = Control & { settings: Settings };
type RouteRequest = {
  readonly taskId: number;
  readonly at: number;
  readonly content: string;
  readonly args?: Resume;
  readonly fromChild?: boolean;
  readonly extra?: Record<string, string | number | boolean>;
};
function mustRestart(
  run: Run,
  live: LiveRun | undefined,
  draining: boolean,
  changes: boolean,
): boolean {
  return (
    (!active(run) && run.drainingBefore !== true) ||
    (run.status === "running" && live === undefined && (!draining || changes))
  );
}
function routeDisposition(
  run: Run,
  queue: Group["pendingMessages"][string] | undefined,
  changes: boolean,
  live: LiveRun | undefined,
  reviewing: boolean,
): "restart" | "stopping" | "settings" | "queue" | "steer" {
  // Inbox items take precedence over Durable's onYield continuation.
  const draining =
    run.checkpoint !== undefined ||
    run.drainingBefore === true ||
    live?.yield !== undefined ||
    reviewing ||
    queue !== undefined;
  if (mustRestart(run, live, draining, changes)) {
    return "restart";
  }
  if (run.status === "stopping") {
    return "stopping";
  }
  if (changes) {
    return "settings";
  }
  if (draining || !isRunActive(live, run)) {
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
  const disposition = routeDisposition(run, queue, changes, live, await yieldReviewing(tx, live));
  if (disposition === "restart") {
    return restart(engine, tx, group, run, request);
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
  api: ToolExecutionApi,
  args: Resume,
  child: ConversationHandle,
): Promise<ToolOutcome> {
  const { taskId } = api;
  if (run.successor !== undefined) {
    throw new Error(`Stale child run ${run.runId}: superseded by run ${run.successor}`);
  }
  if (args.checkpointId !== undefined) {
    if (changesSettings(args)) {
      throw new Error("Only settled runs can change settings");
    }
    const decision = await decide(engine, tx, group, run, args);
    return "closed" in decision ? decision : remember(group, taskId, "continue", decision);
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
      at: api.now(),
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
    at: api.now(),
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
  { taskId, at, content: prompt, args }: RouteRequest,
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
  await freezePredecessorUsage(engine.p, tx, run);
  member.latestRunId = taskId;
  if (args !== undefined && args.placement === undefined && changesSettings(args)) {
    await configure(engine, tx, conversationId, member, args.settings, args.cwd);
  }
  return creation(
    group,
    await startRun(
      engine.p,
      engine.tasks.reporter,
      tx,
      group,
      member,
      {
        conversationId,
        anchorId,
        startedAt: at,
        prompt,
        message: args === undefined,
        ...(args?.placement === undefined ? {} : { placement: args.placement }),
      },
      run,
    ),
    args ?? { action: "send" },
  );
}
async function reconcileClosed(
  engine: Engine,
  api: CheckpointRuntime,
  context: DurableContext,
  closed: ClosedSignal["closed"],
): Promise<ToolExecutionResult> {
  if (!closed.reporterClosed) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is stopping`);
  }
  const child = await handle(api, closed.conversationId, context);
  const before = await api.snapshot(engine.docs.group, api.conversationId, context);
  const member = (await api.snapshot(engine.docs.member, closed.conversationId, context))?.child;
  const current = before?.runs[closed.runId];
  if (current?.status !== "stopping" || member?.latestRunId !== current.runId) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is no longer active`);
  }
  await child.abort(context);
  const parent = await handle(api, api.conversationId, context);
  const reconciled = await api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const run = group.runs[closed.runId];
    const childMember = (await tx.doc(engine.docs.member, closed.conversationId)).child;
    if (run?.status !== "stopping" || childMember?.latestRunId !== run.runId) {
      return false;
    }
    await engine.tasks.failClosed(tx, group, run, parent, closed.reason, api.now());
    return true;
  }, context);
  if (!reconciled) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is no longer active`);
  }
  throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} marked failed`);
}

export type CheckpointRuntime = Pick<
  ToolExecutionApi,
  "commit" | "snapshot" | "conversation" | "now" | "conversationId"
>;
export type CheckpointRequest = {
  runId: number;
  checkpointId: number;
} & ({ action: "stop" } | { action: "continue"; prompt?: string });

/** A person's checkpoint action takes the same signal and fence path as agent_runs. */
export async function controlCheckpoint(
  engine: Engine,
  request: CheckpointRequest,
  api: CheckpointRuntime,
  context: DurableContext,
): Promise<void> {
  const checkFence = (group: Readonly<Group> | undefined) => {
    const run = group?.runs[request.runId];
    if (
      group === undefined ||
      run === undefined ||
      activeCheckpoint(group, run)?.checkpointId !== request.checkpointId
    ) {
      throw new Error("This checkpoint is no longer active.");
    }
    return run;
  };
  if (request.action === "continue" && engine.options.prepareModels !== undefined) {
    const saved = await api.snapshot(engine.docs.group, api.conversationId, context);
    // Stay fenced while the host fetches the paused child's model. A concurrent
    // approval, stop, or later checkpoint must invalidate the following commit.
    await engine.options.prepareModels(checkFence(saved).conversationId, context, undefined);
  }
  const outcome = await api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const run = checkFence(group);
    return request.action === "stop"
      ? stop(engine, tx, group, run)
      : decide(engine, tx, group, run, request);
  }, context);
  if ("closed" in outcome) {
    await reconcileClosed(engine, api, context, outcome.closed);
  }
}

function controlRunId({ runId, id }: Control): number | undefined {
  if (runId !== undefined && id !== undefined) {
    throw new Error("Pass runId or id, not both");
  }
  return runId ?? (id === undefined ? undefined : Number(id));
}

function markHandled(group: Group, args: Control, runId: number | undefined, taskId: number) {
  if (args.ids === undefined) {
    const run = requireRun(group, runId);
    if (active(run)) {
      throw new Error("Run has not settled");
    }
    run.handled = true;
    return remember(group, taskId, "handled", { runId: run.runId, handled: true });
  }
  if (runId !== undefined || args.ids.length === 0) {
    throw new Error("Pass runId, id, or a non-empty ids list");
  }
  const runs = [...new Set(args.ids.map(Number))].map((id) => requireRun(group, id));
  for (const run of runs) {
    if (active(run)) {
      throw new Error(`Run ${run.runId} has not settled`);
    }
  }
  for (const run of runs) {
    run.handled = true;
  }
  return remember(group, taskId, "handled", {
    ids: runs.map((run) => String(run.runId)),
    handled: true,
  });
}
async function controls(
  engine: Engine,
  args: Control,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  if (args.ids !== undefined && args.action !== "handled") {
    throw new Error('ids is only supported with action: "handled"');
  }
  const runId = controlRunId(args);
  const saved =
    args.action === "continue"
      ? await api.snapshot(engine.docs.group, api.conversationId, context)
      : undefined;
  const prior = runId === undefined ? undefined : saved?.runs[runId];
  const prepared =
    args.action === "continue"
      ? await prepareRun(engine, args, api, context, saved, prior?.conversationId)
      : undefined;
  if (prepared !== undefined && "output" in prepared) {
    return prepared;
  }
  const child = prior === undefined ? undefined : await handle(api, prior.conversationId, context);
  const outcome = await api.commit(async (tx): Promise<ToolOutcome> => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return receipt;
    }
    if (args.action === "list" || args.action === "unhandled") {
      return listRuns(group, args.action, args, api.now());
    }
    if (args.action === "handled") {
      return markHandled(group, args, runId, api.taskId);
    }
    const run = requireRun(group, runId);
    switch (args.action) {
      case "inspect":
        return inspectRun(engine, tx, run, args, api.now());
      case "stop": {
        const stopped = await stop(engine, tx, group, run);
        return "closed" in stopped ? stopped : remember(group, api.taskId, "stop", stopped);
      }
      case "continue":
        if (prepared === undefined || child?.id !== run.conversationId) {
          throw new Error(`Child conversation ${run.conversationId} is unavailable`);
        }
        return resume(engine, tx, group, run, api, { ...args, ...prepared }, child);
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
  if (typeof args.entryId === "number") {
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
function statusInput({ device, scope }: Intercom) {
  return {
    ...(device === undefined ? {} : { device }),
    ...(scope === undefined ? {} : { scope }),
  };
}
function listInput(args: Intercom) {
  const { to, children } = args;
  return {
    ...statusInput(args),
    ...(to === undefined ? {} : { resolveTarget: String(to) }),
    ...(children === undefined ? {} : { children }),
  };
}
function lastInput({ device, to, entryId, offset, limit }: Intercom) {
  if (typeof to !== "string" || to.trim() === "") {
    throw new Error("External last requires a recipient");
  }
  if (typeof entryId === "number") {
    throw new Error("External last requires a string entryId");
  }
  return {
    to,
    ...(device === undefined ? {} : { device }),
    ...(entryId === undefined ? {} : { entryId }),
    ...(offset === undefined ? {} : { offset }),
    ...(limit === undefined ? {} : { limit }),
  };
}
async function external(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const { action } = args;
  if (action === "send") {
    return externalSend(engine, args, api, context);
  }
  const adapter = transport(engine.options);
  const source = { conversationId: api.conversationId };
  let result: Json | undefined;
  switch (action) {
    case "list":
      result = await adapter?.list?.({ ...listInput(args), ...source }, context);
      break;
    case "last":
      result = await adapter?.last?.({ ...lastInput(args), ...source }, context);
      break;
    case "status":
      result = await adapter?.status?.(context, { ...statusInput(args), ...source });
      break;
    case "claim":
      result = await adapter?.claim?.(
        { workingOn: args.workingOn ?? args.message ?? "", ...source },
        context,
      );
      break;
  }
  if (result === undefined) {
    throw new Error(`External ${action} requires a transport supporting ${action}`);
  }
  return externalReply(args, result);
}
function externalReply({ action, workingOn, message }: Intercom, result: Json) {
  if (
    typeof result === "object" &&
    result !== null &&
    !Array.isArray(result) &&
    result.ok === false
  ) {
    return { ...reply(result, { action, status: "failed" }), isError: true };
  }
  if (action === "claim") {
    return reply(result, {
      action,
      status: (workingOn ?? message ?? "") === "" ? "cleared" : "updated",
    });
  }
  return reply(result, { action });
}
function sendOptions({ device, exact, attachments }: Intercom, adapter: ExternalTransport) {
  if (adapter.sendMessage === undefined) {
    if (device !== undefined || exact === true || attachments !== undefined) {
      throw new Error("External device, exact, and attachment sends require sendMessage support");
    }
    return {};
  }
  return {
    ...(device === undefined ? {} : { device }),
    ...(exact === undefined ? {} : { exact }),
    ...(attachments === undefined ? {} : { attachments }),
  };
}
async function externalSend(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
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
      if (value.accepted === false || value.ok === false) {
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
    ...sendOptions(args, adapter),
  };
  await api.memo("external.intent", intent, context);
  let result: Json;
  try {
    result =
      adapter.sendMessage === undefined
        ? await adapter.send(intent, context)
        : await adapter.sendMessage(intent, context);
  } catch {
    return uncertain();
  }
  return received(await api.memo("external.receipt", result, context));
}
function validateRouting(args: Intercom) {
  const { action, device, scope, children } = args;
  const options = {
    scope,
    children,
    device,
    exact: args.exact,
    entryId: typeof args.entryId === "string" ? args.entryId : undefined,
    attachments: args.attachments,
  };
  if (args.external !== true && Object.values(options).some((value) => value !== undefined)) {
    throw new Error("Bridge options require external: true");
  }
  if (device !== undefined && (scope !== undefined || children !== undefined)) {
    throw new Error("Omit scope and children with device");
  }
  if (scope !== undefined && action !== "list" && action !== "status") {
    throw new Error("Scope is only valid for list and status");
  }
  if (children !== undefined && action !== "list") {
    throw new Error("Children is only valid for list");
  }
  if (device !== undefined && action === "claim") {
    throw new Error("Claims apply to this session; omit device");
  }
}
async function intercom(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  validateRouting(args);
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
            at: api.now(),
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
        "Use list for compact run summaries, active first then newest by runId. Use unhandled for settled runs not yet marked handled. Both accept offset/length (default 50, max 200). Inspect run details, review evidence, and text by runId with UTF-8 byte offset/endOffset/length (default 32768, output capped at 50 KiB); truncated replies return nextOffset and guidance. Stop or continue by runId; without checkpointId, prompt queues guidance behind a review. Include checkpointId to approve or correct a review. Mark settled runs handled by runId, id, or ids.",
      parameters: runsSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details),
      execute: (args, api, context) => controls(engine, args, api, context),
    }),
    p.defineTool({
      ...common,
      name: plan.toolNames.intercom,
      description: `List group peers. Send or read last by numeric conversation ID or unique name; pin entryId and page last in UTF-16 units. Acceptance is not delivery: check uncertain delivery before retrying. Claim sets or clears workingOn; message stands in for workingOn when omitted. status reports connection and external transport availability; use external:true for bridge peers, device (alias or all for list), scope, children, exact sends, attachments, and last by string entryId.`,
      parameters: intercomSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details ?? intercomPanel(args)),
      execute: (args, api, context) => intercom(engine, args, api, context),
    }),
  ];
}
