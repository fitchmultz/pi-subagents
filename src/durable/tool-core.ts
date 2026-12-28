import type { Static } from "@earendil-works/pi-schema";
import { humanLabel, type SubagentsCompositionPlan } from "./peer-contract.ts";
import {
  agentSettings,
  modelRef,
  requireRun,
  type Documents,
  type Group,
  type Member,
  type Placement,
  type Run,
} from "./state.ts";
import { background, startRun, type Tasks } from "./tasks.ts";
import type {
  Agent,
  AgentChange,
  DurableContext,
  Json,
  SchemaPrimitives,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
  ToolExecutionApi,
  ToolExecutionResult,
  Tx,
} from "./types.ts";

const help = {
  assignment: "Full assignment: goal, constraints, non-goals, stop boundary.",
  name: "Short task label shared with siblings, e.g. review-parser.",
  forkEntryId:
    'Only with context: "fork". Copy through this session entry ID (default: current tip). Files stay as-is; use cwd for a separate worktree.',
  prompt: "Continue: omit only to approve a checkpoint.",
  checkpointId: "Active pause ID. Without it, guidance queues behind the pause.",
  cwd: "Resume directory.",
  resumeModel: "Exact provider/model ID.",
  editing: "False restores editing tools; true restricts them, not shell writes.",
  thinking: "Changing effort can reduce cache reuse.",
  readOnly: "Disable editing tools; notes list/read/search only. Shell can still write.",
  endOffset: "Inspect up to this exclusive UTF-8 byte offset.",
  length: "List/unhandled rows (default 50, max 200) or inspect UTF-8 bytes (default 32768).",
} as const;
function buildToolSchemas({ arr, bool, int, obj, oneOf, opt, str, union }: SchemaPrimitives) {
  const text = (description: string) => str({ minLength: 1, description });
  const id = (description: string) => int({ minimum: 1, description });
  const model = opt(str({ pattern: "^[^/]+/.+$", description: help.resumeModel }));
  const thinking = opt(
    oneOf(["off", "minimal", "low", "medium", "high", "xhigh", "max"], {
      description: help.thinking,
    }),
  );
  const cwd = opt(text(help.cwd));
  const delegateSchema = obj({
    task: text(help.assignment),
    name: opt(text(help.name)),
    context: opt(
      oneOf(["fresh", "fork"], {
        description: "Default fresh. Fork only for same-model work needing parent history.",
      }),
    ),
    forkEntryId: opt(id(help.forkEntryId)),
    model,
    thinking,
    readOnly: opt(bool({ description: help.readOnly })),
    cwd,
  });
  const runsSchema = obj({
    action: oneOf(["list", "inspect", "continue", "stop", "unhandled", "handled"], {
      description: "List/unhandled page runs; inspect, continue, stop, or handled by runId.",
    }),
    runId: opt(id("Run ID from list or creation receipt; never the display name.")),
    prompt: opt(text(help.prompt)),
    checkpointId: opt(id(help.checkpointId)),
    offset: opt(
      int({ minimum: 0, description: "List/unhandled rows or inspect UTF-8 bytes (default 0)." }),
    ),
    endOffset: opt(id(help.endOffset)),
    length: opt(id(help.length)),
    model,
    thinking,
    readOnly: opt(bool({ description: help.editing })),
    cwd,
  });
  const intercomSchema = obj({
    action: oneOf(["list", "send", "last", "claim", "status"], {
      description: "List group peers; send, last, claim, or status.",
    }),
    to: opt(union([id("Numeric conversation ID of the peer."), text("Unique peer name.")])),
    message: opt(
      str({
        description:
          "Message text for send; claim text when workingOn is omitted. Empty clears a claim.",
      }),
    ),
    workingOn: opt(str({ description: "Claim text to set; empty clears the current claim." })),
    offset: opt(int({ minimum: 0, description: "last: UTF-16 code unit offset (default 0)." })),
    limit: opt(id("last: UTF-16 page size (default 16384).")),
    external: opt(bool({ description: "Use the host's external transport for this action." })),
    scope: opt(oneOf(["project", "all"], { description: "External list or status scope." })),
    children: opt(bool({ description: "Include children in an external list." })),
    device: opt(text("External device alias or all for list; omit scope and children.")),
    exact: opt(bool({ description: "External send: address the exact session ID." })),
    entryId: opt(
      union([
        id("Local last: pin a numeric assistant reply entry ID."),
        text("External last: pin a string reply entry ID."),
      ]),
    ),
    attachments: opt(
      arr(
        obj({
          type: oneOf(["file", "snippet", "context"]),
          name: text("Attachment name."),
          content: str(),
          language: opt(text("Snippet language.")),
        }),
      ),
    ),
  });
  return { delegateSchema, runsSchema, intercomSchema };
}
type Schemas = ReturnType<typeof buildToolSchemas>;
export const toolSchemas: (primitives: SchemaPrimitives) => Schemas = buildToolSchemas;
export type Delegate = Static<Schemas["delegateSchema"]>;
export type Control = Static<Schemas["runsSchema"]> & { placement?: Placement };
export type Intercom = Static<Schemas["intercomSchema"]>;
export type Engine = {
  p: SubagentsDurablePrimitives;
  docs: Documents;
  tasks: Tasks;
  plan: SubagentsCompositionPlan;
  options: SubagentsDurableOptions;
};
export type ClosedSignal = {
  readonly closed: {
    readonly reporterClosed: boolean;
    readonly reason: string;
    readonly runId: number;
    readonly conversationId: number;
  };
};
export type ToolOutcome = ToolExecutionResult | ClosedSignal;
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
export function reply(value: Json, details: Json): ToolExecutionResult {
  return { output: [{ type: "text", text: JSON.stringify(value) }], details };
}
// A settled script keeps only this subject. Copy scalars in priority order,
// measuring escaped JSON, and omit optional fields rather than lose the subject.
export function subject(action: string, details: unknown): Record<string, unknown> {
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
export function delegatePanel(args: Delegate): Record<string, unknown> {
  const label = humanLabel(args.name, args.task);
  return {
    action: "delegate",
    ...(label === undefined ? {} : { label }),
    forked: args.context === "fork" || args.forkEntryId !== undefined,
    readOnly: args.readOnly === true,
    ...(args.model === undefined ? {} : { model: args.model }),
  };
}
export function intercomPanel(args: Intercom): Record<string, unknown> {
  const target = typeof args.to === "string" ? humanLabel(args.to) : undefined;
  return {
    action: args.action,
    ...((args.action === "send" || args.action === "last") && target !== undefined
      ? { targetLabel: target }
      : {}),
  };
}
// Keep private presentation state out of the existing model-facing protocol.
export function snapshot({ label: _label, ...run }: Run): Run {
  return { ...run, ...(run.checkpoint === undefined ? {} : { checkpoint: { ...run.checkpoint } }) };
}
export function identity(run: Run): { conversation: string; label?: string } {
  return {
    conversation: String(run.conversationId),
    ...(run.label === undefined ? {} : { label: run.label }),
  };
}
type Receipt = Group["receipts"][string];
type Operation = Control["action"] | Intercom["action"];
export function sent(
  group: Group,
  conversationId: number,
  status: string,
): { status: string; targetLabel?: string } {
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
    ...(value.awaitingReview === true ? { awaitingReview: true } : {}),
    ...(typeof value.checkpointId === "number" ? { checkpointId: value.checkpointId } : {}),
  });
}
export function remember(
  group: Group,
  taskId: number,
  action: Operation,
  value: Receipt,
): ToolExecutionResult {
  group.receipts[taskId] = value;
  return operation(group, action, value);
}
export function creation(
  group: Group,
  run: Run,
  args: Delegate | Control | Intercom,
  replayed = false,
): ToolExecutionResult {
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
export function replay(
  group: Group,
  taskId: number,
  args: Delegate | Control | Intercom,
): ToolExecutionResult | undefined {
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
export async function mainGroup(tx: Tx, docs: Documents, conversationId: number): Promise<Group> {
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
export async function preparePlacement(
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
export async function configure(
  engine: Engine,
  tx: Tx,
  conversationId: number,
  member: Member,
  args: Delegate | Control,
  parent?: Agent,
): Promise<void> {
  const current = await tx.doc(engine.p.AgentDoc, conversationId);
  const change: AgentChange = {
    ...(parent === undefined
      ? {}
      : { extensions: parent.extensions, thinkingLevel: parent.thinkingLevel }),
    ...(parent?.model === undefined ? {} : { model: parent.model }),
    ...agentSettings(member, args, current, parent !== undefined),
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
export async function delegate(
  engine: Engine,
  args: Delegate,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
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
      await startRun(engine.p, engine.tasks.reporter, tx, group, member, {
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
