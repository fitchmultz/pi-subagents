import { bool, int, obj, oneOf, opt, str, union, type Static } from "@earendil-works/pi-schema";
import type { SubagentsCompositionPlan } from "./peer-contract.ts";
import {
  active,
  isLatest,
  answerText,
  entryText,
  handle,
  NAME,
  requireRun,
  type Documents,
  type Group,
  type Member,
  type Run,
} from "./state.ts";
import type { Tasks } from "./tasks.ts";
import type {
  Agent,
  AgentChange,
  ConversationHandle,
  Cursor,
  DurableContext,
  Json,
  SignalResult,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  Tool,
  ToolExecutionApi,
  ToolExecutionResult,
  Tx,
} from "./types.ts";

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
  to: opt(union([id, text])),
  message: opt(text),
  workingOn: opt(str()),
  offset,
  limit: opt(id),
  external: opt(bool()),
});
type Delegate = Static<typeof delegateSchema>;
type Control = Static<typeof runsSchema>;
type Intercom = Static<typeof intercomSchema>;
type Engine = {
  p: SubagentsDurablePrimitives;
  docs: Documents;
  tasks: Tasks;
  plan: SubagentsCompositionPlan;
  options: SubagentsDurableOptions;
};
export const edits = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);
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
function reply(details: Json): ToolExecutionResult {
  return { output: [{ type: "text", text: JSON.stringify(details) }], details };
}
function snapshot(run: Run): Run {
  return { ...run, ...(run.checkpoint === undefined ? {} : { checkpoint: { ...run.checkpoint } }) };
}
function remember(group: Group, taskId: number, value: Record<string, string | number | boolean>) {
  group.receipts[taskId] = value;
  return reply(value);
}
function replay(group: Group, taskId: number) {
  const receipt = group.receipts[taskId];
  if (receipt !== undefined) {
    return reply({ ...receipt });
  }
  // A run stores its creation receipt already. Return the original fields even
  // when a later reporter or continuation has changed its mutable state.
  const run = group.runs[taskId];
  if (run === undefined) {
    return;
  }
  const { runId, conversationId, anchorId, reporterId, name, readOnly, predecessor } = run;
  return reply({
    runId,
    conversationId,
    anchorId,
    reporterId,
    name,
    readOnly,
    status: "pending",
    handled: false,
    ...(predecessor === undefined ? {} : { predecessor }),
  });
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
function modelRef(model: string) {
  const split = model.indexOf("/");
  if (split <= 0 || split === model.length - 1) {
    throw new Error("Expected model provider/modelId");
  }
  return { provider: model.slice(0, split), modelId: model.slice(split + 1) };
}
async function configure(
  engine: Engine,
  tx: Tx,
  conversationId: number,
  member: Member,
  args: Delegate | Control,
  parent?: Agent,
) {
  const allowed = (name: string) => !member.readOnly || !edits.has(name);
  const change: AgentChange = {
    tools: member.tools.filter(allowed).map((name) => ({ name })),
    modelTools: member.modelTools.filter(allowed).map((name) => ({ name })),
  };
  if (parent !== undefined) {
    change.extensions = parent.extensions;
    change.thinkingLevel = parent.thinkingLevel;
    if (parent.model !== undefined) {
      change.model = parent.model;
    }
  }
  if (args.model !== undefined) {
    change.model = modelRef(args.model);
  }
  if (args.thinking !== undefined) {
    change.thinkingLevel = args.thinking;
  }
  if (engine.plan.locationPolicy === "agent-cwd") {
    const cwd = args.cwd ?? parent?.cwd;
    if (cwd !== undefined) {
      change.cwd = cwd;
    }
  } else if (args.cwd !== undefined) {
    if (
      engine.plan.locationPolicy !== "host-adapter" ||
      engine.options.moveLocation === undefined
    ) {
      throw new Error("This host inherits its location. Omit cwd.");
    }
    await engine.options.moveLocation(tx, conversationId, args.cwd);
  }
  await engine.p.configure(tx, conversationId, change);
}
function background(conversationId: number) {
  return { conversationId, ownership: { kind: "conversation" }, background: true } as const;
}
async function startRun(
  engine: Engine,
  tx: Tx,
  group: Group,
  member: Member,
  input: { conversationId: number; anchorId: number; prompt: string; message: boolean },
  predecessor?: Run,
) {
  const runId = member.latestRunId;
  const { conversationId, anchorId, prompt, message } = input;
  const reporterId = await tx.createTask(
    engine.tasks.reporter,
    { runId, conversationId, prompt, message },
    background(member.parentId),
  );
  const run: Run = {
    runId,
    conversationId,
    anchorId,
    reporterId,
    name: member.name,
    status: "pending",
    readOnly: member.readOnly,
    handled: false,
  };
  if (predecessor !== undefined) {
    run.predecessor = predecessor.runId;
    predecessor.successor = runId;
    if (!message) {
      predecessor.handled = true;
    }
  }
  group.runs[runId] = run;
  group.children[conversationId] = { latestRunId: runId, name: member.name };
  return reply(run);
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
  const agent = await api.agent(context);
  return api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const prior = replay(group, api.taskId);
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
    const member: Member = {
      parentId: api.conversationId,
      latestRunId: api.taskId,
      name: args.name ?? `agent-${child.id}`,
      readOnly: args.readOnly ?? false,
      ...baseline(agent, engine),
    };
    await configure(engine, tx, child.id, member, args, agent);
    const doc = await tx.doc(engine.docs.member, child.id);
    doc.child = member;
    return startRun(engine, tx, group, member, {
      conversationId: child.id,
      anchorId,
      prompt: args.task,
      message: false,
    });
  }, context);
}
function pageBytes(value: string, args: Control) {
  const bytes = new TextEncoder().encode(value);
  const start = args.offset ?? 0;
  if (start > bytes.length || (args.endOffset !== undefined && args.endOffset <= start)) {
    throw new Error("Invalid byte range");
  }
  const continuation = (index: number) => ((bytes[index] ?? 0) & 192) === 128;
  if (continuation(start)) {
    throw new Error("Use a UTF-8 character boundary for offset");
  }
  let end = Math.min(bytes.length, args.endOffset ?? bytes.length, start + (args.length ?? 16384));
  while (end > start && continuation(end)) {
    end--;
  }
  if (end === start && start !== bytes.length) {
    // A length budget can be smaller than a single code point. Always advance
    // one complete character, without crossing an explicit exclusive end.
    do {
      end++;
    } while (continuation(end));
    if (args.endOffset !== undefined && end > args.endOffset) {
      throw new Error("endOffset must include at least one complete UTF-8 character");
    }
  }
  return {
    offset: start,
    endOffset: end,
    length: bytes.length,
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start, end)),
  };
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
  return remember(group, taskId, { runId: run.runId, status: run.status });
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
  return remember(group, taskId, {
    runId,
    checkpointId,
    status: args.prompt === undefined ? "approved" : "corrected",
  });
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
  if (
    !active(run) ||
    (run.status === "running" &&
      (await tx.doc(engine.p.LiveDoc, run.conversationId)).run === undefined)
  ) {
    return restart(engine, tx, group, run, taskId, content, args);
  }
  if (args !== undefined && changesSettings(args)) {
    throw new Error("Only settled runs can change settings");
  }
  if (run.status === "pending") {
    const queued = group.pendingMessages[run.runId] ?? [];
    group.pendingMessages[run.runId] = [...queued, content];
    return remember(group, taskId, {
      conversationId: run.conversationId,
      runId: run.runId,
      status: "queued",
    });
  }
  if (run.status !== "running") {
    throw new Error(`Run is ${run.status}`);
  }
  return;
}
function changesSettings(args: Control) {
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
  return remember(group, taskId, { runId: run.runId, submissionId, status: "steered" });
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
    throw new Error("Stale child run");
  }
  member.latestRunId = taskId;
  if (args !== undefined) {
    member.readOnly = args.readOnly ?? member.readOnly;
    await configure(engine, tx, conversationId, member, args);
  }
  return startRun(
    engine,
    tx,
    group,
    member,
    { conversationId, anchorId, prompt, message: args === undefined },
    run,
  );
}
async function controls(
  engine: Engine,
  args: Control,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const prior =
    args.action === "continue" && args.runId !== undefined
      ? (await api.snapshot(engine.docs.group, api.conversationId, context))?.runs[args.runId]
      : undefined;
  const child = prior === undefined ? undefined : await handle(api, prior.conversationId, context);
  return api.commit(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const receipt = replay(group, api.taskId);
    if (receipt !== undefined) {
      return receipt;
    }
    if (args.action === "list" || args.action === "unhandled") {
      const runs = Object.values(group.runs).filter(
        (run) => args.action === "list" || (!active(run) && !run.handled),
      );
      return reply({ runs: runs.slice(args.offset ?? 0).map(snapshot) });
    }
    const run = requireRun(group, args.runId);
    switch (args.action) {
      case "inspect": {
        const value =
          run.answerEntryId === undefined
            ? ""
            : await answerText(engine.p, tx, run.conversationId, run.answerEntryId);
        return reply({ ...snapshot(run), ...pageBytes(value, args) });
      }
      case "handled":
        if (active(run)) {
          throw new Error("Run has not settled");
        }
        run.handled = true;
        return remember(group, api.taskId, { runId: run.runId, handled: true });
      case "stop":
        return stop(engine, tx, group, run, api.taskId);
      case "continue":
        if (child?.id !== run.conversationId) {
          throw new Error("Unknown child");
        }
        return resume(engine, tx, group, run, api.taskId, args, child);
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
async function last(engine: Engine, tx: Tx, conversationId: number, args: Intercom) {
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
      return reply({
        conversationId,
        entryId: entry.id,
        text: value.slice(start, endOffset),
        offset: start,
        endOffset,
        length: value.length,
      });
    }
    cursor = page.next;
  } while (cursor !== undefined);
  throw new Error("No assistant reply yet");
}
async function external(
  engine: Engine,
  args: Intercom,
  api: ToolExecutionApi,
  context: DurableContext,
) {
  const adapter = engine.options.externalTransport;
  if (
    adapter === undefined ||
    args.action !== "send" ||
    typeof args.to !== "string" ||
    args.message === undefined
  ) {
    throw new Error("External send requires a transport, recipient, and message");
  }
  const receipt = await api.memo("external.receipt", context);
  if (receipt !== undefined) {
    return reply(receipt);
  }
  if ((await api.memo("external.intent", context)) !== undefined) {
    return { ...reply({ status: "uncertain", operationId: api.taskId }), isError: true };
  }
  const intent = {
    operationId: api.taskId,
    conversationId: api.conversationId,
    to: args.to,
    message: args.message,
  };
  await api.memo("external.intent", intent, context);
  const result = await adapter.send(intent, context);
  return reply(await api.memo("external.receipt", result, context));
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
  const saved = replay(view, api.taskId);
  if (saved !== undefined) {
    return saved;
  }
  const recipient =
    args.action === "send"
      ? await handle(api, resolve(view, parentId, args.to).conversationId, context)
      : undefined;
  return api.commit(async (tx) => {
    const group = await tx.doc(engine.docs.group, parentId);
    const receipt = replay(group, api.taskId);
    if (receipt !== undefined) {
      return receipt;
    }
    switch (args.action) {
      case "list":
        return reply({ peers: peers(group, parentId) });
      case "status":
        return reply({
          conversationId: api.conversationId,
          parentId,
          externalTransport: engine.plan.externalTransport,
        });
      case "claim": {
        const claim = args.workingOn ?? "";
        if (claim === "") {
          delete group.claims[api.conversationId];
        } else {
          group.claims[api.conversationId] = claim;
        }
        return remember(group, api.taskId, { workingOn: claim });
      }
      case "last":
        return last(engine, tx, resolve(group, parentId, args.to).conversationId, args);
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
        return remember(group, api.taskId, {
          conversationId: target.conversationId,
          submissionId,
          status: "sent",
        });
      }
    }
  }, context);
}
export function registrations(engine: Engine): Tool<never>[] {
  const { p, plan } = engine;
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
      execute: (args, api, context) => delegate(engine, args, api, context),
    }),
    p.defineTool({
      ...main,
      name: plan.toolNames.agentRuns,
      description:
        "List runs, inspect UTF-8 byte ranges, stop, or continue by runId. Include checkpointId to approve a review, and prompt to correct it. Mark settled runs handled.",
      parameters: runsSchema,
      execute: (args, api, context) => controls(engine, args, api, context),
    }),
    p.defineTool({
      ...common,
      name: plan.toolNames.intercom,
      description:
        "List group peers. Send or read last by numeric conversation ID or unique name. Page last in UTF-16 units. Set or clear workingOn with claim.",
      parameters: intercomSchema,
      execute: (args, api, context) => intercom(engine, args, api, context),
    }),
  ];
}
