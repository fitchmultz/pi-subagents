import type { Static } from "@earendil-works/pi-schema";
import { humanLabel, type SubagentsCompositionPlan } from "./peer-contract.ts";
import {
  active,
  agentSettings,
  isLatest,
  isPrimaryActive,
  answerText,
  entryText,
  handle,
  NAME,
  modelRef,
  pageBytes,
  requireRun,
  type Documents,
  type Group,
  type Member,
  type Placement,
  type Run,
} from "./state.ts";
import { background, freezePredecessorUsage, startRun, type Tasks } from "./tasks.ts";
import type {
  Agent,
  AgentChange,
  ConversationHandle,
  Cursor,
  DurableContext,
  Json,
  SchemaPrimitives,
  SignalResult,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  Tool,
  ToolExecutionApi,
  ToolExecutionResult,
  Tx,
} from "./types.ts";

function toolSchemas({ arr, bool, int, obj, oneOf, opt, str, union }: SchemaPrimitives) {
  const text = str({ minLength: 1 });
  const id = int({ minimum: 1 });
  const offset = opt(int({ minimum: 0 }));
  const settings = {
    model: opt(str({ pattern: "^[^/]+/.+$" })),
    thinking: opt(oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"])),
    readOnly: opt(bool()),
    cwd: opt(text),
  };
  const delegateSchema = obj({
    task: text,
    name: opt(text),
    context: opt(oneOf(["fresh", "fork"])),
    forkEntryId: opt(id),
    ...settings,
  });
  const runsSchema = obj({
    action: oneOf(["list", "inspect", "continue", "stop", "unhandled", "handled"]),
    runId: opt(id),
    prompt: opt(text),
    checkpointId: opt(id),
    offset,
    endOffset: opt(id),
    length: opt(id),
    ...settings,
  });
  const intercomSchema = obj({
    action: oneOf(["list", "send", "last", "claim", "status"]),
    scope: opt(oneOf(["project", "all"])),
    children: opt(bool()),
    device: opt(text),
    exact: opt(bool()),
    entryId: opt(text),
    attachments: opt(
      arr(
        obj({
          type: oneOf(["file", "snippet", "context"]),
          name: text,
          content: str(),
          language: opt(text),
        }),
      ),
    ),
    to: opt(union([id, text])),
    message: opt(text),
    workingOn: opt(str()),
    offset,
    limit: opt(id),
    external: opt(bool()),
  });
  return { delegateSchema, runsSchema, intercomSchema };
}
type Schemas = ReturnType<typeof toolSchemas>;
type Delegate = Static<Schemas["delegateSchema"]>;
type Control = Static<Schemas["runsSchema"]> & { placement?: Placement };
type Intercom = Static<Schemas["intercomSchema"]>;
type Engine = {
  p: SubagentsDurablePrimitives;
  docs: Documents;
  tasks: Tasks;
  plan: SubagentsCompositionPlan;
  options: SubagentsDurableOptions;
};
export function mainOnly(
  plan: SubagentsCompositionPlan,
  options: SubagentsDurableOptions,
): Set<string> {
  return new Set([
    "ask_question",
    plan.toolNames.delegate,
    plan.toolNames.agentRuns,
    ...(options.mainOnlyTools ?? []),
  ]);
}
function reply(value: Json, details: Json): ToolExecutionResult {
  return { output: [{ type: "text", text: JSON.stringify(value) }], details };
}
// Keep private presentation state out of the existing model-facing protocol.
function snapshot({ label: _label, ...run }: Run): Run {
  return { ...run, ...(run.checkpoint === undefined ? {} : { checkpoint: { ...run.checkpoint } }) };
}
function identity(run: Run) {
  return {
    conversation: String(run.conversationId),
    ...(run.label === undefined ? {} : { label: run.label }),
  };
}
type Receipt = Group["receipts"][string];
type Operation = Control["action"] | Intercom["action"];
function sent(group: Group, conversationId: number, status: string) {
  const child = group.children[conversationId];
  const targetLabel = child === undefined ? "main" : group.runs[child.latestRunId]?.label;
  return { status, ...(targetLabel === undefined ? {} : { targetLabel }) };
}
function operation(group: Group, action: Operation, value: Receipt) {
  if (action === "claim") {
    return reply(value, { action, status: value.workingOn === "" ? "cleared" : "updated" });
  }
  if (action === "send") {
    return reply(value, {
      action,
      ...sent(group, Number(value.conversationId), String(value.status)),
    });
  }
  const run = requireRun(group, Number(value.runId));
  const status = value.status ?? run.status;
  return reply(value, {
    action,
    ...identity(run),
    status,
    ...(action === "continue" ? { decision: status === "pending" ? "continued" : status } : {}),
  });
}
function remember(group: Group, taskId: number, action: Operation, value: Receipt) {
  group.receipts[taskId] = value;
  return operation(group, action, value);
}
function creation(group: Group, run: Run, args: Delegate | Control | Intercom, replayed = false) {
  const { runId, conversationId, anchorId, reporterId, name, readOnly, predecessor } = run;
  const value = {
    runId,
    conversationId,
    anchorId,
    reporterId,
    name,
    // Creation originally returned the run; replay reconstructed its receipt in this order.
    ...(replayed ? { readOnly, status: "pending" } : { status: "pending", readOnly }),
    handled: false,
    ...(predecessor === undefined ? {} : { predecessor }),
  };
  if ("action" in args) {
    // The receipt describes the request. The member still uses its old settings until placement.
    if (args.action === "continue" && args.placement !== undefined) {
      return remember(group, runId, args.action, { ...value, readOnly: args.readOnly ?? readOnly });
    }
    return operation(group, args.action, value);
  }
  return reply(value, {
    action: "delegate",
    ...identity(run),
    forked: args.context === "fork" || args.forkEntryId !== undefined,
    readOnly,
    ...(args.model === undefined ? {} : { model: args.model }),
  });
}
function replay(group: Group, taskId: number, args: Delegate | Control | Intercom) {
  const receipt = group.receipts[taskId];
  if (receipt !== undefined && "action" in args) {
    return operation(group, args.action, { ...receipt });
  }
  // A run stores its creation receipt already. Return the original fields even
  // when a later reporter or continuation has changed its mutable state.
  const run = group.runs[taskId];
  if (run === undefined) {
    return;
  }
  return creation(group, run, args, true);
}
async function mainGroup(tx: Tx, docs: Documents, conversationId: number) {
  const conversation = await tx.conversation(conversationId);
  if (conversation === undefined || conversation.owner !== undefined) {
    throw new Error("Only a main conversation can manage runs");
  }
  return tx.doc(docs.group, conversationId);
}
function baseline(agent: Agent, engine: Engine) {
  const blocked = mainOnly(engine.plan, engine.options);
  const tools = new Set<string>();
  for (const tool of [...agent.tools, ...agent.callable, ...agent.deferred]) {
    if (tool.scope !== "main" && !blocked.has(tool.name)) {
      tools.add(tool.name);
    }
  }
  return {
    tools: [...tools],
    modelTools: agent.tools.map((tool) => tool.name).filter((name) => tools.has(name)),
  };
}
async function preparePlacement(
  engine: Engine,
  args: Delegate | Control,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult | { placement?: Placement }> {
  const { hostLocation, moveLocation } = engine.options;
  const { cwd, model, readOnly, thinking } = args;
  if (
    cwd === undefined ||
    engine.plan.locationPolicy !== "host-adapter" ||
    moveLocation !== undefined ||
    hostLocation === undefined
  ) {
    return {};
  }
  const group = await api.snapshot(engine.docs.group, api.conversationId, context);
  const prior = group === undefined ? undefined : replay(group, api.taskId, args);
  if (prior !== undefined) {
    return prior;
  }
  if (model !== undefined) {
    modelRef(model);
  }
  const target = await hostLocation.prepare(
    { parentConversationId: api.conversationId, cwd },
    context,
  );
  const fresh = !("action" in args);
  const settings = {
    ...(readOnly === undefined ? {} : { readOnly }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
  };
  return { placement: { target, fresh, ...(fresh ? {} : { settings }) } };
}
async function configure(
  engine: Engine,
  tx: Tx,
  conversationId: number,
  member: Member,
  args: Delegate | Control,
  parent?: Agent,
) {
  const change: AgentChange = {
    ...(parent === undefined
      ? {}
      : { extensions: parent.extensions, thinkingLevel: parent.thinkingLevel }),
    ...(parent?.model === undefined ? {} : { model: parent.model }),
    ...agentSettings(member, args),
  };
  if (engine.plan.locationPolicy === "agent-cwd") {
    const cwd = args.cwd ?? parent?.cwd;
    if (cwd !== undefined) {
      change.cwd = cwd;
    }
  } else if (args.cwd !== undefined) {
    if (engine.plan.locationPolicy !== "host-adapter") {
      throw new Error("This host inherits its location. Omit cwd.");
    }
    await engine.options.moveLocation?.(tx, conversationId, args.cwd);
  }
  await engine.p.configure(tx, conversationId, change);
}
async function forkPoint(engine: Engine, tx: Tx, parentId: number, args: Delegate) {
  if (args.context !== "fork" && args.forkEntryId === undefined) {
    return;
  }
  if (args.forkEntryId !== undefined && args.context === "fresh") {
    throw new Error("forkEntryId needs fork context");
  }
  const first = (await tx.doc(engine.p.LiveDoc, parentId)).run?.first;
  const maxEntryId = args.forkEntryId ?? (first === undefined ? undefined : first - 1);
  const query = { conversationId: parentId, ...(maxEntryId === undefined ? {} : { maxEntryId }) };
  const at = (await tx.scanEntries(query, 1)).items[0]?.id;
  if (at === undefined || (args.forkEntryId !== undefined && at !== args.forkEntryId)) {
    throw new Error("No visible fork entry. Use fresh context or a visible forkEntryId.");
  }
  return at;
}
async function delegate(
  engine: Engine,
  args: Delegate,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const prepared = await preparePlacement(engine, args, api, context);
  if ("output" in prepared) {
    return prepared;
  }
  const agent = await api.agent(context);
  return api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const prior = replay(group, api.taskId, args);
    if (prior !== undefined) {
      return prior;
    }
    const at = await forkPoint(engine, tx, api.conversationId, args);
    const anchorId = await tx.createTask(engine.tasks.anchor, null, background(api.conversationId));
    const options = { ownership: { kind: "task", taskId: anchorId } } as const;
    const child =
      at === undefined
        ? await tx.createConversation(options)
        : await tx.forkConversation(api.conversationId, at, options);
    const label = humanLabel(args.name, args.task);
    const member: Member = {
      parentId: api.conversationId,
      latestRunId: api.taskId,
      name: args.name ?? `agent-${child.id}`,
      ...(label === undefined ? {} : { label }),
      readOnly: args.readOnly ?? false,
      ...baseline(agent, engine),
    };
    await configure(engine, tx, child.id, member, args, agent);
    const doc = await tx.doc(engine.docs.member, child.id);
    doc.child = member;
    return creation(
      group,
      await startRun(engine.tasks.reporter, tx, group, member, {
        conversationId: child.id,
        anchorId,
        prompt: args.task,
        message: false,
        ...prepared,
      }),
      args,
    );
  }, context);
}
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
async function stop(engine: Engine, tx: Tx, group: Group, run: Run, taskId: number) {
  if (!isLatest(group, run)) {
    throw new Error("Cannot stop a superseded run");
  }
  if (!active(run) || run.status === "stopping") {
    throw new Error(`Run is already ${run.status}`);
  }
  delivered(await tx.signal(run.reporterId, engine.tasks.stop, "stop", { runId: run.runId }));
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
) {
  const fence = run.checkpoint;
  if (
    fence === undefined ||
    args.checkpointId !== fence.checkpointId ||
    fence.runId !== run.runId ||
    run.status !== "running"
  ) {
    throw new Error("Stale or missing checkpointId; inspect this run");
  }
  const { checkpointId, runId, key } = fence;
  delivered(
    await tx.signal(checkpointId, engine.tasks.decision, key, {
      runId,
      checkpointId,
      ...(args.prompt === undefined ? {} : { prompt: args.prompt }),
    }),
  );
  return remember(group, taskId, "continue", {
    runId,
    checkpointId,
    status: args.prompt === undefined ? "approved" : "corrected",
  });
}
function requirePlacement(engine: Engine, group: Group, run: Run, args?: Control) {
  if (group.children[run.conversationId]?.placementIncomplete === true && args?.cwd === undefined) {
    throw new Error(
      `Child placement was interrupted. Use ${engine.plan.toolNames.agentRuns} continue with cwd before sending messages or resuming.`,
    );
  }
}
// Submission settlement and the reporter's notice are separate commits. Decide
// whether to wake, queue, or steer on the same transaction line as the input.
async function routeChild(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  taskId: number,
  content: string,
  args?: Control,
) {
  requirePlacement(engine, group, run, args);
  const queue = group.pendingMessages[run.runId];
  // Inbox items take precedence over Durable's onYield continuation.
  const draining =
    run.checkpoint !== undefined || run.drainingBefore === true || queue !== undefined;
  const changes = changesSettings(args);
  const live = (await tx.doc(engine.p.LiveDoc, run.conversationId)).run;
  if (
    (!active(run) && run.drainingBefore !== true) ||
    (run.status === "running" && (!draining || changes) && live === undefined)
  ) {
    return restart(engine, tx, group, run, taskId, content, args);
  }
  if (run.status === "stopping") {
    throw new Error("Run is stopping");
  }
  if (changes) {
    throw new Error("Only settled runs can change settings");
  }
  if (draining || !isPrimaryActive(live, run.submissionId)) {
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
  return;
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
) {
  if (run.successor !== undefined) {
    throw new Error(`Use latest run ${run.successor}`);
  }
  if (run.checkpoint !== undefined || args.checkpointId !== undefined) {
    if (changesSettings(args)) {
      throw new Error("Only settled runs can change settings");
    }
    return decide(engine, tx, group, run, args, taskId);
  }
  if (args.prompt === undefined) {
    throw new Error("Continue requires a prompt");
  }
  const routed = await routeChild(engine, tx, group, run, taskId, args.prompt, args);
  if (routed !== undefined) {
    return routed;
  }
  const submissionId = await child.admit(tx, {
    type: "input",
    content: args.prompt,
    requestId: `${NAME}:steer:${taskId}`,
    whenBusy: "steer",
    whenIdle: "reject",
  });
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
  if (member?.latestRunId !== run.runId || !isLatest(group, run)) {
    throw new Error("Stale child run");
  }
  await freezePredecessorUsage(engine.p, tx, run);
  member.latestRunId = taskId;
  if (args !== undefined && args.placement === undefined) {
    await configure(engine, tx, conversationId, member, args);
  }
  const placement = args?.placement === undefined ? {} : { placement: args.placement };
  const input = { conversationId, anchorId, prompt, message: args === undefined, ...placement };
  const next = await startRun(engine.tasks.reporter, tx, group, member, input, run);
  return creation(group, next, args ?? { action: "send" });
}
const DEFAULT_LIST_PAGE = 50;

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
  return api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const receipt = replay(group, api.taskId, args);
    if (receipt !== undefined) {
      return receipt;
    }
    if (args.action === "list" || args.action === "unhandled") {
      const runs = Object.values(group.runs).filter(
        (run) => args.action === "list" || (!active(run) && !run.handled),
      );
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
        { action: args.action, total: runs.length },
      );
    }
    const run = requireRun(group, args.runId);
    switch (args.action) {
      case "inspect": {
        const value =
          run.answerEntryId === undefined
            ? ""
            : await answerText(engine.p, tx, run.conversationId, run.answerEntryId);
        const page = pageBytes(value, args);
        return reply(
          { ...snapshot(run), ...page },
          {
            action: args.action,
            ...identity(run),
            status: run.status,
            awaitingReview: run.checkpoint !== undefined,
            ...(page.text === "" ? {} : { text: page.text }),
          },
        );
      }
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
          throw new Error("Unknown child");
        }
        return resume(engine, tx, group, run, api.taskId, { ...args, ...prepared }, child);
    }
  }, context);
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
  const matches = peers(group, parentId).filter((peer) =>
    typeof to === "number" ? peer.conversationId === to : peer.name === to,
  );
  const target = matches[0];
  if (target === undefined) {
    throw new Error("Unknown recipient in this group");
  }
  if (matches.length > 1) {
    throw new Error("Ambiguous name; use a numeric conversation ID");
  }
  return target;
}
async function last(engine: Engine, tx: Tx, group: Group, conversationId: number, args: Intercom) {
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries({ conversationId }, 32, cursor);
    const entry = page.items.find(
      (item) =>
        item.conversationId === conversationId && item.kind === engine.p.AssistantEntry.kind,
    );
    if (entry !== undefined) {
      const value = entryText(entry, conversationId);
      const start = args.offset ?? 0;
      const endOffset = Math.min(value.length, start + (args.limit ?? 16384));
      if (start > value.length) {
        throw new Error("Offset exceeds the reply length");
      }
      const text = value.slice(start, endOffset);
      return reply(
        {
          conversationId,
          entryId: entry.id,
          text,
          offset: start,
          endOffset,
          length: value.length,
        },
        {
          action: "last",
          ...sent(group, conversationId, "read"),
          ...(text === "" ? {} : { text }),
        },
      );
    }
    cursor = page.next;
  } while (cursor !== undefined);
  throw new Error("No assistant reply yet");
}
function transport({ hostAdapters, externalTransport }: SubagentsDurableOptions) {
  return hostAdapters?.()?.externalTransport ?? externalTransport;
}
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
  if (typeof to !== "string") {
    throw new Error("External last requires a recipient");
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
  let result: Json | undefined;
  switch (action) {
    case "list":
      result = await adapter?.list?.(listInput(args), context);
      break;
    case "last":
      result = await adapter?.last?.(lastInput(args), context);
      break;
    case "status":
      result = await adapter?.status?.(context, statusInput(args));
      break;
    case "claim":
      result = await adapter?.claim?.({ workingOn: args.workingOn ?? args.message ?? "" }, context);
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
function sendOptions({ device, exact, attachments }: Intercom) {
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
  if (typeof args.to !== "string" || args.message === undefined) {
    throw new Error("External send requires a transport, recipient, and message");
  }
  const receipt = await api.memo("external.receipt", context);
  const targetLabel = humanLabel(args.to);
  const details = {
    action: "send",
    ...(targetLabel === undefined ? {} : { targetLabel }),
  };
  function received(value: Json) {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
      if (value.accepted === false || value.ok === false) {
        return { ...reply(value, { ...details, status: "failed" }), isError: true };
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
    return {
      ...reply(
        { status: "uncertain", operationId: api.taskId },
        { ...details, status: "uncertain" },
      ),
      isError: true,
    };
  }
  const adapter = transport(engine.options);
  if (adapter === undefined) {
    throw new Error("External send requires a transport, recipient, and message");
  }
  if (
    adapter.sendMessage === undefined &&
    (args.device !== undefined || args.exact === true || args.attachments !== undefined)
  ) {
    throw new Error("External device, exact, and attachment sends require sendMessage support");
  }
  const intent = {
    operationId: api.taskId,
    conversationId: api.conversationId,
    to: args.to,
    message: args.message,
    ...(adapter.sendMessage === undefined ? {} : sendOptions(args)),
  };
  await api.memo("external.intent", intent, context);
  const result =
    adapter.sendMessage === undefined
      ? await adapter.send(intent, context)
      : await adapter.sendMessage(intent, context);
  return received(await api.memo("external.receipt", result, context));
}
function validateRouting(args: Intercom) {
  const { action, device, scope, children } = args;
  const options = {
    scope,
    children,
    device,
    exact: args.exact,
    entryId: args.entryId,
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
      case "status":
        return reply(
          {
            conversationId: api.conversationId,
            parentId,
            externalTransport: transport(engine.options) !== undefined,
          },
          { action: args.action, status: "connected" },
        );
      case "claim": {
        const claim = args.workingOn ?? "";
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
        if (recipient?.id !== target.conversationId || args.message === undefined) {
          throw new Error("Send requires a recipient and message");
        }
        const content = `Intercom from ${api.conversationId}: ${args.message}`;
        if (target.latestRunId !== undefined) {
          const run = requireRun(group, target.latestRunId);
          const routed = await routeChild(engine, tx, group, run, api.taskId, content);
          if (routed !== undefined) {
            return routed;
          }
        }
        const submissionId = await recipient.admit(tx, {
          type: "input",
          content,
          whenBusy: "steer",
          onAbort: "keep",
          requestId: `${NAME}:send:${api.taskId}`,
          ...(target.latestRunId === undefined ? {} : { whenIdle: "reject" }),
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
      subject: (_args, outcome) => subject("delegate", outcome?.details),
      execute: (args, api, context) => delegate(engine, args, api, context),
    }),
    p.defineTool({
      ...main,
      name: plan.toolNames.agentRuns,
      description:
        "Page list/unhandled by rows with offset/length (default 50, max 200). Inspect by runId with UTF-8 byte offset/endOffset/length. Stop or continue by runId. Include checkpointId to approve a review, and prompt to correct it. Mark settled runs handled.",
      parameters: runsSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details),
      execute: (args, api, context) => controls(engine, args, api, context),
    }),
    p.defineTool({
      ...common,
      name: plan.toolNames.intercom,
      description:
        "List group peers. Send or read last by numeric conversation ID or unique name. Page last in UTF-16 units. Set or clear workingOn with claim. Use external:true for bridge peers, device (alias or all for list), scope, children, exact sends, attachments, and last by entryId.",
      parameters: intercomSchema,
      subject: (args, outcome) => subject(args.action, outcome?.details),
      execute: (args, api, context) => intercom(engine, args, api, context),
    }),
  ];
}
