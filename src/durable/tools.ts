import { humanLabel } from "./peer-contract.ts";
import { syncReplayedContinue } from "./host-sync.ts";
import {
  active,
  completedAssistantText,
  handle,
  hasVisibleText,
  isLatest,
  isRunActive,
  NAME,
  normalizeLine,
  pageText,
  requireRun,
  safeLabel,
  sendContentProblem,
  type Group,
  type Run,
} from "./state.ts";
import {
  mainGroup,
  prepareRun,
  changesSettings,
  delegate,
  delegatePanel,
  externalLastReply,
  formatInspect,
  intercomPanel,
  inspectSnapshot,
  isJsonRecord,
  listRuns,
  parseRunId,
  remember,
  replay,
  reply,
  restart,
  sent,
  subject,
  toolSchemas,
  validateControlArgs,
  validatedClaim,
  type ClosedSignal,
  type Control,
  type Engine,
  type Intercom,
  type Resume,
  type RouteRequest,
  type SyncedResult,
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
  const signal = await tx.signal(run.reporterId, engine.tasks.stop, "stop", {
    runId: run.runId,
  });
  if (signal === "closed") {
    run.status = "stopping";
    run.reason ??= "Reporter closed unexpectedly";
    return { closed: { runId: run.runId, conversationId: run.conversationId, reason: run.reason } };
  }
  if (signal !== "duplicate" || run.status !== "stopping") {
    delivered(signal);
  }
  run.status = "stopping";
  return { runId: run.runId, status: run.status };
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
  primaryQueued = false,
): "restart" | "stopping" | "settings" | "queue" | "steer" {
  // Inbox items take precedence over Durable's onYield continuation.
  const draining =
    run.drainingBefore === true ||
    live?.yield !== undefined ||
    queue !== undefined ||
    primaryQueued;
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
async function childRoute(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  { args, fromChild = false }: RouteRequest,
) {
  requirePlacement(engine, group, run, args, fromChild);
  const live = (await tx.doc(engine.p.LiveDoc, run.conversationId)).run;
  const primaryQueued =
    run.submissionId !== undefined &&
    (await tx.doc(engine.p.InboxDoc, run.conversationId)).items.some(
      (item) => item.id === run.submissionId,
    ) &&
    (await tx.submission(run.submissionId))?.status === "queued";
  return routeDisposition(
    run,
    group.pendingMessages[run.runId],
    changesSettings(args),
    live,
    primaryQueued,
  );
}
async function routeChild(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  request: RouteRequest,
  route?: Awaited<ReturnType<typeof childRoute>>,
): Promise<ToolExecutionResult | SyncedResult | undefined> {
  const { taskId, content, args } = request;
  const disposition = route ?? (await childRoute(engine, tx, group, run, request));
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
  const queue = group.pendingMessages[run.runId];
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
  });
}
type PrepareChild = { modelFor: Pick<Run, "runId" | "conversationId"> };
async function routeIntercomChild(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  request: RouteRequest,
  preparedRunId: number | undefined,
): Promise<ToolExecutionResult | PrepareChild | undefined> {
  const disposition = await childRoute(engine, tx, group, run, request);
  if (
    disposition === "restart" &&
    engine.options.prepareModels !== undefined &&
    preparedRunId !== run.runId
  ) {
    return { modelFor: { runId: run.runId, conversationId: run.conversationId } };
  }
  const routed = await routeChild(engine, tx, group, run, request, disposition);
  return routed !== undefined && "synced" in routed ? routed.synced.result : routed;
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
  if (args.prompt === undefined) {
    throw new Error("Continue requires a prompt");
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
async function reconcileClosed(
  engine: Engine,
  api: ToolExecutionApi,
  context: DurableContext,
  closed: ClosedSignal["closed"],
): Promise<ToolExecutionResult> {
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

function controlRunId({ runId, id }: Control): number | undefined {
  if (runId !== undefined && id !== undefined) {
    throw new Error("Pass runId or id, not both");
  }
  if (runId !== undefined) {
    return parseRunId(runId, "runId");
  }
  return id === undefined ? undefined : parseRunId(id, "id");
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
  const runs = [...new Set(args.ids.map((item) => parseRunId(item, "ids")))].map((id) =>
    requireRun(group, id),
  );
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
async function prepareContinue(
  engine: Engine,
  args: Control,
  runId: number | undefined,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const saved = await api.snapshot(engine.docs.group, api.conversationId, context);
  const replayed = saved === undefined ? undefined : replay(saved, api.taskId, args);
  if (replayed !== undefined) {
    return { result: replayed } as const;
  }
  if (runId === undefined) {
    throw new Error("runId is required for this action");
  }
  if (args.prompt === undefined) {
    throw new Error("Continue requires a prompt");
  }
  const prior = saved?.runs[runId];
  if (prior === undefined) {
    throw new Error(`Unknown runId ${runId} in this group`);
  }
  if (prior.successor !== undefined) {
    throw new Error(`Stale child run ${prior.runId}: superseded by run ${prior.successor}`);
  }
  const prepared = await prepareRun(engine, args, api, context, saved, prior.conversationId);
  if ("output" in prepared) {
    return { result: prepared } as const;
  }
  return { prior, prepared } as const;
}

async function controls(
  engine: Engine,
  args: Control,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  validateControlArgs(args);
  const runId = controlRunId(args);
  const continued =
    args.action === "continue"
      ? await prepareContinue(engine, args, runId, api, context)
      : undefined;
  if (continued !== undefined && "result" in continued) {
    await syncReplayedContinue(engine, args, api, context);
    return continued.result;
  }
  const child =
    continued === undefined
      ? undefined
      : await handle(api, continued.prior.conversationId, context);
  const outcome = await api.commit<
    ToolOutcome | { readonly replayedContinue: ToolExecutionResult }
  >(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return args.action === "continue" ? { replayedContinue: receipt } : receipt;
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
        return inspectSnapshot(engine, tx, run, api.now());
      case "stop": {
        const stopped = await stop(engine, tx, group, run);
        return "closed" in stopped ? stopped : remember(group, api.taskId, "stop", stopped);
      }
      case "continue":
        if (continued === undefined || child?.id !== run.conversationId) {
          throw new Error(`Child conversation ${run.conversationId} is unavailable`);
        }
        return resume(engine, tx, group, run, api, { ...args, ...continued.prepared }, child);
    }
  }, context);
  if ("closed" in outcome) {
    return reconcileClosed(engine, api, context, outcome.closed);
  }
  if ("inspect" in outcome) {
    return formatInspect(engine, outcome.inspect, args);
  }
  if ("replayedContinue" in outcome) {
    await syncReplayedContinue(engine, args, api, context);
    return outcome.replayedContinue;
  }
  if ("synced" in outcome) {
    await engine.options.syncChildModel?.(outcome.synced.sync, context);
    return outcome.synced.result;
  }
  return outcome;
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
  const limitSuffix = args.limit === undefined ? "" : ` limit=${args.limit}`;
  const guidance =
    nextOffset === undefined
      ? undefined
      : `Text truncated at UTF-16 offset ${page.endOffset} of ${page.length}; continue with ${engine.plan.toolNames.intercom} last to=${conversationId} entryId=${entry.id} offset=${page.endOffset}${limitSuffix}.`;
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
    const text = completedAssistantText(entry, conversationId);
    if (text === undefined) {
      throw new Error(`Assistant entry ${args.entryId} has no completed assistant message`);
    }
    return lastReply(engine, group, conversationId, entry, text, args);
  }
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId }, 32, cursor);
    for (const entry of page.items) {
      if (entry.conversationId !== conversationId || entry.kind !== engine.p.AssistantEntry.kind) {
        continue;
      }
      const value = completedAssistantText(entry, conversationId);
      if (value === undefined || !hasVisibleText(value)) {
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
  let claimValue: string | undefined;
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
      claimValue = validatedClaim(args);
      result = await adapter?.claim?.({ workingOn: claimValue, ...source }, context);
      break;
  }
  if (result === undefined) {
    throw new Error(`External ${action} requires a transport supporting ${action}`);
  }
  return externalReply(args, result, claimValue);
}
function externalReply(args: Intercom, result: Json, claimValue?: string) {
  const { action } = args;
  if (action === "last") {
    return externalLastReply(result);
  }
  if (isJsonRecord(result) && result.ok === false) {
    return { ...reply(result, { action, status: "failed" }), isError: true };
  }
  if (action === "claim") {
    const claim = claimValue ?? validatedClaim(args);
    return reply(result, {
      action,
      status: claim === "" ? "cleared" : "updated",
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
  if (!safeLabel(args.to)) {
    throw new Error(
      "External send recipient (to) must be single-line text without control characters",
    );
  }
  if (args.message === undefined || normalizeLine(args.message) === undefined) {
    throw new Error("External send requires a non-empty message");
  }
  const problem = sendContentProblem(args.message, args.attachments);
  if (problem !== undefined) {
    throw new Error(problem);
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
function validateActionArgs(args: Intercom) {
  const { action } = args;
  if (action === "claim" && (args.to !== undefined || args.attachments !== undefined)) {
    throw new Error("to and attachments are not valid for claim");
  }
  if ((args.exact !== undefined || args.attachments !== undefined) && action !== "send") {
    throw new Error("exact and attachments are only valid for send");
  }
  if (
    (args.entryId !== undefined || args.offset !== undefined || args.limit !== undefined) &&
    action !== "last"
  ) {
    throw new Error("entryId, offset, and limit are only valid for last");
  }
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
  validateActionArgs(args);
}
function localStatus(
  engine: Engine,
  conversationId: number,
  parentId: number,
): ToolExecutionResult {
  const connected = transport(engine.options) !== undefined;
  return reply(
    {
      conversationId,
      parentId,
      externalTransport: connected,
    },
    { action: "status", status: connected ? "connected" : "local" },
  );
}
function validateLocalSend(args: Intercom) {
  if (args.to === undefined) {
    throw new Error("Send requires a recipient (to)");
  }
  if (typeof args.to === "string" && !safeLabel(args.to)) {
    throw new Error("Send recipient (to) must be single-line text without control characters");
  }
  if (args.message === undefined || normalizeLine(args.message) === undefined) {
    throw new Error("Send requires a non-empty message");
  }
  const problem = sendContentProblem(args.message, args.attachments);
  if (problem !== undefined) {
    throw new Error(problem);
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
  const action = args.action;
  if (action === "status") {
    return localStatus(engine, api.conversationId, parentId);
  }
  const view =
    (await api.snapshot(engine.docs.group, parentId, context)) ??
    engine.docs.group.definition.initial();
  const saved = replay(view, api.taskId, args);
  if (saved !== undefined) {
    return saved;
  }
  if (action === "send") {
    validateLocalSend(args);
  }
  const recipient =
    action === "send"
      ? await handle(api, resolve(view, parentId, args.to).conversationId, context)
      : undefined;
  const { prepareModels } = engine.options;
  let preparedRunId: number | undefined;
  const route = async (tx: Tx): Promise<ToolExecutionResult | PrepareChild> => {
    const group = await tx.doc(engine.docs.group, parentId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return receipt;
    }
    switch (action) {
      case "list": {
        const members = peers(group, parentId);
        return reply({ peers: members }, { action, count: members.length, status: "listed" });
      }
      case "claim": {
        const claim = validatedClaim(args);
        if (claim === "") {
          delete group.claims[api.conversationId];
        } else {
          group.claims[api.conversationId] = claim;
        }
        return remember(group, api.taskId, action, { workingOn: claim });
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
          const routed = await routeIntercomChild(
            engine,
            tx,
            group,
            run,
            { taskId: api.taskId, at: api.now(), content, fromChild: member !== undefined },
            preparedRunId,
          );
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
  };
  for (;;) {
    const outcome = await api.commit(route, context);
    if (!("modelFor" in outcome)) {
      return outcome;
    }
    // A provider can call the host or update saved settings. Do not hold a
    // Durable transaction across that work; check the current run again after.
    await prepareModels?.(outcome.modelFor.conversationId, context, api.models);
    preparedRunId = outcome.modelFor.runId;
  }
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
        "Use list for compact run summaries, active first then newest by runId. Use unhandled for settled runs not yet marked handled. Both accept offset/length (default 50, max 200). Inspect run details and text by runId with UTF-8 byte offset/endOffset/length (default 32768, output capped at 50 KiB); truncated replies return nextOffset and guidance. Stop by runId or continue by runId with a prompt to steer or resume. Mark settled runs handled by runId, id, or ids.",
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
