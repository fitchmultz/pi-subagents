import type { Static } from "@earendil-works/pi-schema";
import { INSPECT_MAX_BYTES } from "../shared/inspect-limit.ts";
import type { MessageOrigin } from "../shared/message-origin.ts";
import { humanLabel, type SubagentsCompositionPlan } from "./peer-contract.ts";
import {
  buildChildSync,
  buildRegistration,
  type ConfiguredModel,
  registerReplayedChild,
  type ReplayedRun,
  sameModel,
  scriptOnlyNamespaces,
  snapshotReplayedRun,
} from "./host-sync.ts";
import {
  agentSettings,
  isLatest,
  LAST_MESSAGE_PAGE_LIMIT,
  MAX_WORKING_ON_LENGTH,
  modelRef,
  normalizeLine,
  parseModelReference,
  requireRun,
  THINKING_LEVELS,
  utf8,
  type Documents,
  type Group,
  type Member,
  type Placement,
  type Run,
  type Settings,
} from "./state.ts";
import { background, freezePredecessorUsage, startRun, type Tasks } from "./tasks.ts";
import type {
  Agent,
  AgentChange,
  AgentDocState,
  ChildModelSync,
  ChildRegistration,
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
  prompt: "Continue: prompt to steer a live child or resume a settled one.",
  cwd: "Resume directory.",
  resumeModel: "Exact provider/model ID, optionally followed by :thinking.",
  editing: "False restores editing tools; true restricts them, not shell writes.",
  thinking: "Omit to keep effort on the same model or use the target model's default on a switch.",
  readOnly: "Disable editing tools; notes list/read/search only. Shell can still write.",
  endOffset: "Inspect up to this exclusive UTF-8 byte offset.",
  length:
    "List/unhandled rows (default 50, max 200) or inspect UTF-8 bytes (default 32768; replies capped at 50 KiB).",
} as const;
function buildToolSchemas({ arr, bool, int, obj, oneOf, opt, str, union }: SchemaPrimitives) {
  const text = (description: string) => str({ minLength: 1, description });
  const id = (description: string) => int({ minimum: 1, description });
  const stringId = (description: string) => str({ pattern: "^[1-9][0-9]*$", description });
  const model = opt(str({ pattern: "^[^/]+/.+$", description: help.resumeModel }));
  const thinking = opt(oneOf(THINKING_LEVELS, { description: help.thinking }));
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
    id: opt(stringId("Run ID as a string, instead of runId.")),
    ids: opt(arr(stringId("Handled only: run IDs as strings, instead of id or runId."))),
    prompt: opt(text(help.prompt)),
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
    to: opt(
      union([
        id("Local numeric conversation ID."),
        text("Peer name or external name@device or ID@device."),
        arr(text("External send or last: peer name or qualified target.")),
      ]),
    ),
    message: opt(
      str({
        description:
          "Message text for send; claim ownership note when workingOn is omitted (e.g. repo, PR or branch; empty clears).",
      }),
    ),
    workingOn: opt(
      str({
        description: `Short ownership note for claim (e.g. repo, PR or branch; ≤${MAX_WORKING_ON_LENGTH} UTF-16 code units; empty clears).`,
      }),
    ),
    offset: opt(int({ minimum: 0, description: "last: UTF-16 code unit offset (default 0)." })),
    limit: opt(
      int({
        minimum: 1,
        maximum: LAST_MESSAGE_PAGE_LIMIT,
        description: `last: UTF-16 page size (default ${LAST_MESSAGE_PAGE_LIMIT}, max ${LAST_MESSAGE_PAGE_LIMIT}).`,
      }),
    ),
    external: opt(bool({ description: "Use the host's external transport for this action." })),
    scope: opt(oneOf(["project", "all"], { description: "External list or status scope." })),
    children: opt(bool({ description: "Include children in an external list." })),
    device: opt(text("External device alias or all for list; omit children with device.")),
    firstMatch: opt(
      bool({
        description: 'With external list and device:"all", stop once a device has matching peers.',
      }),
    ),
    firstReply: opt(
      bool({
        description:
          "With external last and a target array, return on the first page with reply text and mark unfinished reads as skipped. Omit or set false to read every target.",
      }),
    ),
    exact: opt(
      bool({ description: "External send or last: require the canonical session ID when true." }),
    ),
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
  equal: SchemaPrimitives["equal"];
  docs: Documents;
  tasks: Tasks;
  plan: SubagentsCompositionPlan;
  options: SubagentsDurableOptions;
};
export type ClosedSignal = {
  readonly closed: {
    readonly reason: string;
    readonly runId: number;
    readonly conversationId: number;
    readonly reporterId: number;
  };
};
export type SyncedResult = {
  readonly synced: {
    readonly result: ToolExecutionResult;
    readonly sync: ChildModelSync;
  };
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
    "forked",
    "readOnly",
    "total",
    "count",
    "skipped",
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
    ...(Array.isArray(args.to) ? { count: new Set(args.to).size } : {}),
    ...((args.action === "send" || args.action === "last") && target !== undefined
      ? { targetLabel: target }
      : {}),
  };
}
export function identity(run: Run): { conversation: string; label?: string } {
  return {
    conversation: String(run.conversationId),
    ...(run.label === undefined ? {} : { label: run.label }),
  };
}

export function inspectByteBudget(requested?: number): number {
  return Math.min(requested ?? 32_768, INSPECT_MAX_BYTES);
}

export function fitsInspectReply(result: ToolExecutionResult): boolean {
  return utf8.encode(result.output[0]?.text ?? "").length <= INSPECT_MAX_BYTES;
}

type Receipt = Group["receipts"][string];
type Operation = Control["action"] | Intercom["action"];
export function sent(
  group: Group,
  conversationId: number,
  status: string,
  runId?: number,
): { status: string; targetLabel?: string } {
  const child = group.children[conversationId];
  let targetLabel: string | undefined;
  if (child !== undefined) {
    targetLabel = group.runs[child.latestRunId]?.label;
  } else if (runId !== undefined) {
    targetLabel = group.runs[runId]?.label;
  } else {
    targetLabel = "main";
  }
  return { status, ...(targetLabel === undefined ? {} : { targetLabel }) };
}
function sendOperation(group: Group, { recipientName, ...receipt }: Receipt) {
  const runId = receipt["runId"] === undefined ? undefined : Number(receipt["runId"]);
  const status = String(receipt["status"]);
  if (status === "queued") {
    delete receipt["submissionId"];
  }
  const name =
    status === "pending" && runId !== undefined
      ? group.receipts[runId]?.["recipientName"]
      : recipientName;
  return reply(receipt, {
    action: "send",
    ...sent(group, Number(receipt["conversationId"]), status, runId),
    ...(name === undefined ? {} : { recipientName: name }),
  });
}
function operation(group: Group, action: Operation, value: Receipt) {
  if (action === "send") {
    return sendOperation(group, value);
  }
  if (action === "handled" && Array.isArray(value["ids"])) {
    return reply(value, { action, status: "handled", count: value["ids"].length });
  }
  if (action === "claim") {
    return reply(value, { action, status: value["workingOn"] === "" ? "cleared" : "updated" });
  }
  const run = requireRun(group, Number(value["runId"]));
  const status = value["status"] ?? run.status;
  return reply(value, {
    action,
    ...identity(run),
    status,
    ...(typeof value["model"] === "string" ? { model: value["model"] } : {}),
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
      const requested = args.placement.settings?.model;
      return remember(group, runId, args.action, {
        ...value,
        readOnly: args.readOnly ?? readOnly,
        ...(typeof requested === "object"
          ? { model: `${requested.provider}/${requested.modelId}` }
          : {}),
      });
    }
    return operation(group, args.action, value);
  }
  return reply(value, {
    action: "delegate",
    ...identity(run),
    forked: args.context === "fork" || args.forkEntryId !== undefined,
    readOnly,
    ...(args.model === undefined || run.model === undefined ? {} : { model: run.model }),
  });
}
export function replay(
  group: Group,
  taskId: number,
  args: Delegate | Control | Intercom,
): ToolExecutionResult | undefined {
  const run = group.runs[taskId];
  // An admitted wake still replays the original pending run creation.
  if (run !== undefined && "action" in args && args.action === "send") {
    return creation(group, run, args, true);
  }
  const receipt = group.receipts[taskId];
  if (receipt !== undefined && "action" in args) {
    return operation(group, args.action, { ...receipt });
  }
  // A run stores its creation receipt already. Return the original fields even
  // when a later reporter or continuation has changed its mutable state.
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
function configuredThinking(
  options: SubagentsDurableOptions,
  { provider, modelId }: NonNullable<Settings["model"]>,
) {
  return (
    options.hostAdapters?.()?.modelThinkingLevel?.(provider, modelId) ??
    options.modelThinkingLevel?.(provider, modelId)
  );
}
async function modelSettings(
  { model, readOnly, thinking }: Delegate | Control,
  { models }: ToolExecutionApi,
  options: SubagentsDurableOptions,
  context: DurableContext,
): Promise<Settings> {
  const settings = readOnly === undefined ? {} : { readOnly };
  if (model === undefined) {
    return { ...settings, ...(thinking === undefined ? {} : { thinking }) };
  }
  const requested = parseModelReference(model);
  const {
    model: ref,
    suffix,
    target,
  } = options.resolveModel === undefined
    ? modelRef(requested, models)
    : await options.resolveModel(requested, context, models);
  if (thinking !== undefined && suffix !== undefined && thinking !== suffix) {
    throw new Error("thinking conflicts with the model's thinking suffix.");
  }
  const selected = thinking ?? suffix;
  if (selected !== undefined) {
    return { ...settings, model: ref, thinking: selected };
  }
  const defaultThinking = target?.reasoning === false ? "off" : configuredThinking(options, ref);
  return {
    ...settings,
    model: ref,
    ...(defaultThinking === undefined ? {} : { defaultThinking }),
  };
}
export async function prepareRun(
  engine: Engine,
  args: Delegate | Control,
  api: ToolExecutionApi,
  context: DurableContext,
  group: Readonly<Group> | undefined,
  inheritedFrom: number | undefined,
): Promise<ToolExecutionResult | { settings: Settings; placement?: Placement }> {
  // A committed receipt outranks fresh provider or placement lookups on replay.
  const prior = group === undefined ? undefined : replay(group, api.taskId, args);
  if (prior !== undefined) {
    return prior;
  }
  if (args.cwd !== undefined && engine.plan.locationPolicy === "inherit-only") {
    throw new Error("This host inherits its location. Omit cwd.");
  }
  if (!("action" in args) && args.forkEntryId !== undefined && args.context === "fresh") {
    throw new Error("forkEntryId needs fork context");
  }
  const settings = await modelSettings(args, api, engine.options, context);
  await engine.options.prepareModels?.(
    args.model === undefined ? inheritedFrom : undefined,
    context,
    api.models,
  );
  const { hostLocation, moveLocation } = engine.options;
  const { cwd } = args;
  if (
    cwd === undefined ||
    engine.plan.locationPolicy !== "host-adapter" ||
    moveLocation !== undefined ||
    hostLocation === undefined
  ) {
    return { settings };
  }
  const target = await hostLocation.prepare(
    { parentConversationId: api.conversationId, cwd },
    context,
  );
  const fresh = !("action" in args);
  return { settings, placement: { target, fresh, ...(fresh ? {} : { settings }) } };
}
function configuredOutcome(
  childDoc: Pick<AgentDocState, "persistence" | "renewPersistentDeadline">,
  current: Pick<AgentDocState, "model" | "thinkingLevel">,
  agentDelta: AgentChange,
  change: AgentChange,
): ConfiguredModel {
  const switched = agentDelta.model !== undefined && !sameModel(agentDelta.model, current.model);
  const configuredTools = change.tools?.map((tool) => tool.name);
  return {
    model: change.model ?? current.model,
    thinking: change.thinkingLevel ?? current.thinkingLevel,
    ...(switched
      ? {}
      : {
          persistence: childDoc.persistence,
          renewPersistentDeadline: childDoc.renewPersistentDeadline,
        }),
    ...(configuredTools === undefined ? {} : { tools: configuredTools }),
    modelChanged: agentDelta.model !== undefined || agentDelta.thinkingLevel !== undefined,
    toolsChanged: change.tools !== undefined,
  };
}

export async function configure(
  engine: Engine,
  tx: Tx,
  conversationId: number,
  member: Member,
  settings: Settings,
  requestedCwd: string | undefined,
  parent?: Agent,
): Promise<ConfiguredModel> {
  const sourceDoc = {
    ...(await tx.doc(engine.p.AgentDoc, parent === undefined ? conversationId : member.parentId)),
  };
  const current =
    parent === undefined ? sourceDoc : { model: parent.model, thinkingLevel: parent.thinkingLevel };
  const agentDelta = agentSettings(member, settings, current, parent !== undefined);
  const change: AgentChange = {
    ...(parent === undefined
      ? {}
      : { extensions: parent.extensions, thinkingLevel: parent.thinkingLevel }),
    ...(parent?.model === undefined ? {} : { model: parent.model }),
    ...agentDelta,
  };
  if (engine.plan.locationPolicy === "agent-cwd") {
    const cwd = requestedCwd ?? parent?.cwd;
    if (cwd !== undefined) {
      change.cwd = cwd;
    }
  } else if (requestedCwd !== undefined) {
    if (engine.plan.locationPolicy !== "host-adapter") {
      throw new Error("This host inherits its location. Omit cwd.");
    }
    await engine.options.moveLocation?.(tx, conversationId, requestedCwd);
  }
  await engine.p.configure(tx, conversationId, change);
  return configuredOutcome(sourceDoc, current, agentDelta, change);
}
async function forkPoint(engine: Engine, tx: Tx, parentId: number, args: Delegate) {
  if (args.context !== "fork" && args.forkEntryId === undefined) {
    return;
  }
  if (args.forkEntryId !== undefined && args.context === "fresh") {
    throw new Error("forkEntryId needs fork context");
  }
  let maxEntryId = args.forkEntryId;
  if (maxEntryId === undefined) {
    const first = (await tx.doc(engine.p.LiveDoc, parentId)).run?.first;
    maxEntryId = first === undefined ? undefined : first - 1;
  }
  const query = { conversationId: parentId, ...(maxEntryId === undefined ? {} : { maxEntryId }) };
  const at = (await tx.scanEntries(query, 1)).items[0]?.id;
  if (at === undefined || (args.forkEntryId !== undefined && at !== args.forkEntryId)) {
    throw new Error("No visible fork entry. Use fresh context or a visible forkEntryId.");
  }
  return at;
}
export type Resume = Control & { settings: Settings };
export type RouteRequest = {
  readonly taskId: number;
  readonly at: number;
  readonly content: string;
  readonly origin: MessageOrigin;
  readonly args?: Resume;
  readonly fromChild?: boolean;
  readonly sibling?: true;
  readonly recipientName?: string | null;
};
export function changesSettings(args: Control | undefined): boolean {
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
export async function restart(
  engine: Engine,
  tx: Tx,
  group: Group,
  run: Run,
  { taskId, at, content: prompt, origin, args }: RouteRequest,
): Promise<ToolExecutionResult | SyncedResult> {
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
  const configured =
    args !== undefined && args.placement === undefined && changesSettings(args)
      ? await configure(engine, tx, conversationId, member, args.settings, args.cwd)
      : undefined;
  const sync = buildChildSync(conversationId, member, configured);
  const created = await startRun(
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
      origin,
      message: args === undefined,
      ...(args === undefined ? { sendTaskId: taskId } : {}),
      ...(args?.placement === undefined ? {} : { placement: args.placement }),
    },
    run,
  );
  if (sync !== undefined) {
    created.hostSync = sync;
  }
  const result = creation(group, created, args ?? { action: "send" });
  return sync === undefined ? result : { synced: { result, sync } };
}
const POSITIVE_RUN_ID = /^[1-9][0-9]*$/;

export function parseRunId(value: number | string, label: string): number {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 1) {
      throw new Error(`Invalid ${label}: expected a safe positive integer`);
    }
    return value;
  }
  if (!POSITIVE_RUN_ID.test(value)) {
    throw new Error(`Invalid ${label} "${value}": expected a positive integer string`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || String(parsed) !== value) {
    throw new Error(`Invalid ${label} "${value}": exceeds safe integer range`);
  }
  return parsed;
}

export function validateControlArgs(args: Control): void {
  if (args.ids !== undefined && args.action !== "handled") {
    throw new Error('ids is only supported with action: "handled"');
  }
  if (
    args.action !== "continue" &&
    (args.prompt !== undefined ||
      args.model !== undefined ||
      args.thinking !== undefined ||
      args.readOnly !== undefined ||
      args.cwd !== undefined)
  ) {
    throw new Error(
      'prompt, model, thinking, readOnly, and cwd are only supported with action: "continue"',
    );
  }
}

export function validatedClaim({
  workingOn,
  message,
}: Pick<Intercom, "workingOn" | "message">): string {
  const raw = workingOn ?? message;
  if (raw === undefined) {
    throw new Error(
      "Claim requires workingOn or message (pass an empty string to clear the current claim)",
    );
  }
  const normalized = normalizeLine(raw) ?? "";
  if (normalized.length > MAX_WORKING_ON_LENGTH) {
    throw new Error(
      `Shorten the claim to ${MAX_WORKING_ON_LENGTH} UTF-16 code units or fewer (got ${normalized.length}).`,
    );
  }
  return normalized;
}

function buildMember(
  engine: Engine,
  agent: Agent,
  args: Delegate,
  parentId: number,
  runId: number,
  childId: number,
  forkedAt: number | undefined,
): Member {
  const label = humanLabel(args.name, args.task);
  const base = baseline(agent, engine);
  const namespaces = scriptOnlyNamespaces(agent, base.tools, engine.plan.namespace?.name);
  return {
    parentId,
    latestRunId: runId,
    name: args.name ?? `agent-${childId}`,
    ...(label === undefined ? {} : { label }),
    readOnly: args.readOnly ?? false,
    ...base,
    ...(namespaces.length === 0 ? {} : { toolNamespaces: namespaces }),
    ...(forkedAt === undefined ? {} : { forkedAt }),
  };
}

export async function delegate(
  engine: Engine,
  args: Delegate,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<ToolExecutionResult> {
  const saved = await api.snapshot(engine.docs.group, api.conversationId, context);
  const prepared = await prepareRun(engine, args, api, context, saved, api.conversationId);
  if ("output" in prepared) {
    const existing = saved?.runs[api.taskId];
    if (existing !== undefined) {
      await registerReplayedChild(engine, existing, args, api, context);
    }
    return prepared;
  }
  const agent = await api.agent(context);
  const committed = await api.commit<{
    readonly result: ToolExecutionResult;
    readonly registered?: ChildRegistration | undefined;
    readonly replayedRun?: ReplayedRun | undefined;
  }>(async (tx) => {
    const group = await mainGroup(tx, engine.docs, api.conversationId);
    const prior = replay(group, api.taskId, args);
    if (prior !== undefined) {
      return { result: prior, replayedRun: snapshotReplayedRun(group.runs[api.taskId]) };
    }
    const at = await forkPoint(engine, tx, api.conversationId, args);
    const anchorId = await tx.createTask(engine.tasks.anchor, null, background(api.conversationId));
    const options = { ownership: { kind: "task", taskId: anchorId } } as const;
    const child =
      at === undefined
        ? await tx.createConversation(options)
        : await tx.forkConversation(api.conversationId, at, options);
    const member = buildMember(engine, agent, args, api.conversationId, api.taskId, child.id, at);
    const configured = await configure(
      engine,
      tx,
      child.id,
      member,
      prepared.settings,
      args.cwd,
      agent,
    );
    const doc = await tx.doc(engine.docs.member, child.id);
    doc.child = member;
    const result = creation(
      group,
      await startRun(engine.p, engine.tasks.reporter, tx, group, member, {
        conversationId: child.id,
        anchorId,
        startedAt: api.now(),
        prompt: args.task,
        message: false,
        context: at === undefined ? "fresh" : "fork",
        inheritedCwd: api.env?.cwd ?? agent.cwd,
        ...(prepared.placement === undefined ? {} : { placement: prepared.placement }),
      }),
      args,
    );
    return {
      result,
      registered: buildRegistration(
        api.taskId,
        child.id,
        member,
        configured,
        at,
        prepared.placement?.target,
      ),
    };
  }, context);
  if (committed.registered !== undefined) {
    await engine.options.registerChild?.(committed.registered, context);
  } else if (committed.replayedRun !== undefined) {
    await registerReplayedChild(engine, committed.replayedRun, args, api, context);
  }
  return committed.result;
}
