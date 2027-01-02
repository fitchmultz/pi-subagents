import { syncReplayedContinue } from "./host-sync.ts";
import type { MessageOrigin } from "../shared/message-origin.ts";
import { inputEntry } from "./reporter.ts";
import {
  appendNestedSend,
  localSendRequestId,
  nestedSendBoundary,
  nestedSendReference,
} from "./intercom-sent.ts";
import { settleAbandoned } from "./settlement.ts";
import { abortOwnedChild, prepareUnboundStop } from "./stop.ts";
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
  trackSecondary,
  type Group,
  type Run,
} from "./state.ts";
import {
  mainGroup,
  prepareRun,
  changesSettings,
  delegate,
  delegatePanel,
  intercomPanel,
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
} from "./tool-core.ts";
import { externalIntercom, externalTransport } from "./tool-external.ts";
import { formatInspect, inspectSnapshot, listRuns, type InspectSnapshot } from "./tool-inspect.ts";
import type {
  ConversationHandle,
  Cursor,
  DurableContext,
  GenerationHarness,
  LiveRun,
  SchemaPrimitives,
  SignalResult,
  Tool,
  ToolExecutionApi,
  ToolExecutionResult,
  Tx,
} from "./types.ts";

type ToolOutcome = ToolExecutionResult | ClosedSignal | InspectSnapshot | SyncedResult;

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
  harness: GenerationHarness | undefined,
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
  const withdrawn = harness === undefined ? await prepareUnboundStop(engine.p, tx, run) : undefined;
  const signal = await tx.signal(run.reporterId, engine.tasks.stop, "stop", {
    runId: run.runId,
  });
  if (signal !== "closed" && (signal !== "duplicate" || run.status !== "stopping")) {
    delivered(signal);
  }
  if (withdrawn !== undefined) {
    settleAbandoned(tx, withdrawn);
  }
  run.status = "stopping";
  if (signal === "closed") {
    run.reason ??= "Reporter closed unexpectedly";
    return {
      closed: {
        runId: run.runId,
        conversationId: run.conversationId,
        reporterId: run.reporterId,
        reason: run.reason,
      },
    };
  }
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
  const { taskId, content, origin, args, recipientName, sibling } = request;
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
  const message = {
    operationId: taskId,
    content,
    origin,
    keep: args === undefined,
    ...(sibling === undefined ? {} : { sibling }),
  };
  if (queue === undefined) {
    group.pendingMessages[run.runId] = [message];
  } else {
    queue.push(message);
  }
  await engine.tasks.reviewGuidance.schedule(tx, run);
  return remember(group, taskId, args === undefined ? "send" : "continue", {
    conversationId: run.conversationId,
    runId: run.runId,
    status: "queued",
    ...(recipientName === undefined ? {} : { recipientName }),
  });
}
type PrepareChild = { modelFor: Pick<Run, "runId" | "conversationId"> };
async function routeIntercomChild(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  request: RouteRequest & { recipientName: string | null },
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
  if (disposition === "restart") {
    const { taskId, recipientName } = request;
    group.receipts[taskId] = {
      conversationId: run.conversationId,
      status: "pending",
      recipientName,
    };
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
  const origin: MessageOrigin = { kind: "parent", name: String(api.conversationId) };
  const routed = await routeChild(engine, tx, group, run, {
    taskId,
    at: api.now(),
    content: args.prompt,
    origin,
    args,
  });
  if (routed !== undefined) {
    return routed;
  }
  const key = `secondary:${taskId}`;
  const submissionId = await child.admit(tx, {
    type: "input",
    content: args.prompt,
    entry: inputEntry(origin),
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
  harness: GenerationHarness | undefined,
): Promise<ToolExecutionResult> {
  const failure = await abortOwnedChild(
    engine.p,
    engine.docs,
    api,
    { ...closed, harness, stopping: true },
    context,
  );
  const parent = await handle(api, api.conversationId, context);
  const reconciled = await api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const run = group.runs[closed.runId];
    const childMember = (await tx.doc(engine.docs.member, closed.conversationId)).child;
    if (
      run?.status !== "stopping" ||
      run.reporterId !== closed.reporterId ||
      run.conversationId !== closed.conversationId ||
      !isLatest(group, run) ||
      childMember?.latestRunId !== run.runId
    ) {
      return false;
    }
    await engine.tasks.failClosed(tx, group, run, parent, failure ?? closed.reason, api.now());
    return true;
  }, context);
  if (!reconciled) {
    throw new Error(`Signal closed: ${closed.reason}; run ${closed.runId} is no longer active`);
  }
  throw new Error(`Signal closed: ${failure ?? closed.reason}; run ${closed.runId} marked failed`);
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
  const harness = args.action === "stop" ? engine.options.harness?.() : undefined;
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
        const stopped = await stop(engine, tx, group, run, harness);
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
    return reconcileClosed(engine, api, context, outcome.closed, harness);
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
function resolve(members: Peer[], to: Intercom["to"]) {
  if (to === undefined) {
    throw new Error("Recipient (to) is required for this action");
  }
  const matches = members.filter((peer) =>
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
function validateActionArgs(args: Intercom) {
  const { action, device, scope, children } = args;
  if (device !== undefined) {
    if (children !== undefined) {
      throw new Error("Omit children with device");
    }
    if (scope !== undefined && action === "status") {
      throw new Error("Omit scope with device for status");
    }
  }
  if (action === "claim" && (args.to !== undefined || args.attachments !== undefined)) {
    throw new Error("to and attachments are not valid for claim");
  }
  if (args.attachments !== undefined && action !== "send") {
    throw new Error("attachments are only valid for send");
  }
  if (
    (args.entryId !== undefined || args.offset !== undefined || args.limit !== undefined) &&
    action !== "last"
  ) {
    throw new Error("entryId, offset, and limit are only valid for last");
  }
}
function validateRecipientShape({ to, action, external, entryId }: Intercom) {
  if (!Array.isArray(to)) {
    return;
  }
  if (external !== true || (action !== "send" && action !== "last")) {
    throw new Error("Recipient arrays require external: true and action send or last");
  }
  if (entryId !== undefined) {
    throw new Error("entryId belongs to one recipient; pass to as a string");
  }
}

function validateBridgeOptions(args: Intercom) {
  const { action, external, device, scope, children, firstMatch, firstReply } = args;
  if (firstMatch === true && (external !== true || action !== "list" || device !== "all")) {
    throw new Error(`'firstMatch: true' requires external: true, action:"list", and device:"all".`);
  }
  if (
    firstReply !== undefined &&
    (external !== true || action !== "last" || !Array.isArray(args.to))
  ) {
    throw new Error(
      `'firstReply' requires external: true, action:"last", and an array of targets for to.`,
    );
  }
  const options = {
    scope,
    children,
    device,
    exact: args.exact,
    entryId: typeof args.entryId === "string" ? args.entryId : undefined,
    attachments: args.attachments,
  };
  if (external !== true && Object.values(options).some((value) => value !== undefined)) {
    throw new Error("Bridge options require external: true");
  }
}
function validateRouting(args: Intercom) {
  const { action, device, scope, children } = args;
  validateBridgeOptions(args);
  if (scope !== undefined && action !== "list" && action !== "status") {
    throw new Error("Scope is only valid for list and status");
  }
  if (children !== undefined && action !== "list") {
    throw new Error("Children is only valid for list");
  }
  if (device !== undefined && action === "claim") {
    throw new Error("Claims apply to this session; omit device");
  }
  validateRecipientShape(args);
  validateActionArgs(args);
  if (args.exact !== undefined && action !== "send" && action !== "last") {
    throw new Error("exact is only valid for send and last");
  }
}
function localStatus(
  engine: Engine,
  conversationId: number,
  parentId: number,
): ToolExecutionResult {
  const connected = externalTransport(engine.options) !== undefined;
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

async function recordLocalSend(
  tx: Tx,
  api: ToolExecutionApi,
  { to, message }: Intercom,
  target: { conversationId: number; recipientName: string | null },
  dispatch: () => Promise<ToolExecutionResult | PrepareChild>,
): Promise<ToolExecutionResult | PrepareChild> {
  const reference = nestedSendReference(api, message);
  if (reference === undefined || (typeof to !== "string" && typeof to !== "number")) {
    return dispatch();
  }
  const after = await nestedSendBoundary(tx, api.conversationId);
  const result = await dispatch();
  if (after !== undefined && !("modelFor" in result) && result.isError !== true) {
    // The local admission (or queue/restart receipt) and marker commit together.
    await appendNestedSend(tx, api.conversationId, {
      reference,
      after,
      requests: [{ to: String(to), ...target }],
    });
  }
  return result;
}

async function intercom(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  validateRouting(args);
  if (args.external === true) {
    return externalIntercom(engine, args, api, context);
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
      ? await handle(api, resolve(peers(view, parentId), args.to).conversationId, context)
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
        return last(
          engine,
          tx,
          group,
          resolve(peers(group, parentId), args.to).conversationId,
          args,
        );
      case "send": {
        const members = peers(group, parentId);
        const target = resolve(members, args.to);
        if (recipient?.id !== target.conversationId) {
          throw new Error(`Unknown child conversation ${target.conversationId}`);
        }
        const { conversationId, name } = target;
        const recipientName = members.some(
          (peer) => peer.conversationId !== conversationId && peer.name === name,
        )
          ? null
          : name;
        return recordLocalSend(tx, api, args, { conversationId, recipientName }, async () => {
          if (args.message === undefined) {
            throw new Error("Send requires a message");
          }
          const content = `Intercom from ${api.conversationId}: ${args.message}`;
          const origin: MessageOrigin = {
            kind: member === undefined && target.latestRunId !== undefined ? "parent" : "agent",
            name: member?.name ?? String(api.conversationId),
          };
          if (target.latestRunId !== undefined) {
            const run = requireRun(group, target.latestRunId);
            const provenance =
              member === undefined || api.conversationId === conversationId
                ? {}
                : { sibling: true as const };
            const routed = await routeIntercomChild(
              engine,
              tx,
              group,
              run,
              {
                taskId: api.taskId,
                at: api.now(),
                content,
                origin,
                fromChild: member !== undefined,
                recipientName,
                ...provenance,
              },
              preparedRunId,
            );
            if (routed !== undefined) {
              return routed;
            }
            const key = `secondary:${api.taskId}`;
            const submissionId = await recipient.admit(tx, {
              type: "input",
              content,
              entry: inputEntry(origin),
              whenBusy: "steer",
              whenIdle: "reject",
              onAbort: "keep",
              requestId: localSendRequestId(api.taskId),
              notify: { taskId: run.reporterId, key },
            });
            trackSecondary(run, { submissionId, key, keep: true, ...provenance });
            return remember(group, api.taskId, args.action, {
              conversationId,
              submissionId,
              status: "sent",
              recipientName,
            });
          }
          const submissionId = await recipient.admit(tx, {
            type: "input",
            content,
            entry: inputEntry(origin),
            whenBusy: "steer",
            onAbort: "keep",
            requestId: localSendRequestId(api.taskId),
          });
          return remember(group, api.taskId, args.action, {
            conversationId,
            submissionId,
            status: "sent",
            recipientName,
          });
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
      description: `List group peers. Send or read last by numeric conversation ID or unique name. Claim sets or clears workingOn (e.g. repo, PR or branch you own) so peers and reviewers can route without searching; message stands in for workingOn when omitted. Status reports connection and external transport availability. Use external:true for bridge peers, list with scope and device (alias or all), or send and last with name@device, ID@device, or an array of targets. Omit children with device. Last pages in UTF-16 units. With external last and a target array, pass firstReply:true to return on the first page with reply text and skip unfinished reads. For the next external page, use the canonical ID with exact:true and pin entryId on a single target string. Attachments are for external sends. Check each batch receipt; never automatically retry when delivery is uncertain.`,
      parameters: intercomSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details ?? intercomPanel(args)),
      execute: (args, api, context) => intercom(engine, args, api, context),
    }),
  ];
}
