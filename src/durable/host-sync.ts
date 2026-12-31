import {
  currentTools,
  isLatest,
  isToolList,
  type Member,
  mutatingName,
  type Run,
  toolAllowlist,
} from "./state.ts";
import type { Control, Delegate, Engine } from "./tool-core.ts";
import type {
  Agent,
  AgentDocState,
  ChildRegistration,
  DurableContext,
  Json,
  ModelReference,
  ReasoningPersistence,
  ThinkingLevel,
  ToolExecutionApi,
} from "./types.ts";

export type ConfiguredModel = {
  readonly model?: ModelReference | undefined;
  readonly thinking?: ThinkingLevel | undefined;
  readonly persistence?: ReasoningPersistence | undefined;
  readonly renewPersistentDeadline?: boolean | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly modelChanged: boolean;
  readonly toolsChanged: boolean;
};

export type ReplayedRun = Pick<Run, "runId" | "conversationId" | "name"> &
  Partial<Pick<Run, "label" | "thinking">>;

export function sameModel(
  left: ModelReference | undefined,
  right: ModelReference | undefined,
): boolean {
  return left?.provider === right?.provider && left?.modelId === right?.modelId;
}

function extensionNamespaces(agent: Agent): Map<string, string> {
  const map = new Map<string, string>();
  for (const ext of agent.extensions) {
    for (const tool of ext.tools ?? []) {
      if (map.has(tool.name)) {
        continue;
      }
      const ns = tool.namespace?.name ?? ext.namespace?.name;
      if (ns !== undefined) {
        map.set(tool.name, ns);
      }
    }
  }
  return map;
}

function isIncludedNamespace(name: string | undefined, ownNamespace?: string): name is string {
  return (
    name !== undefined &&
    name !== ownNamespace &&
    name !== "pi__subagents__tools" &&
    name.length > 0 &&
    name.length <= 200
  );
}

export function scriptOnlyNamespaces(
  agent: Agent,
  allowedTools: readonly string[],
  ownNamespace?: string,
): string[] {
  const allowed = new Set(allowedTools);
  const modelCallable = new Set([...agent.tools, ...agent.deferred].map((tool) => tool.name));
  const namespaceByTool = extensionNamespaces(agent);
  const namespaces = new Set<string>();
  for (const tool of agent.callable) {
    if (!allowed.has(tool.name) || modelCallable.has(tool.name)) {
      continue;
    }
    const ns = namespaceByTool.get(tool.name);
    if (isIncludedNamespace(ns, ownNamespace)) {
      namespaces.add(ns);
    }
  }
  return [...namespaces];
}

function modelSyncFields(
  model: ModelReference,
  thinking: ThinkingLevel | undefined,
  persistence: ReasoningPersistence | undefined,
  renewPersistentDeadline: boolean | undefined,
) {
  return {
    model,
    ...(thinking === undefined ? {} : { thinking }),
    ...(persistence === undefined ? {} : { persistence }),
    ...(renewPersistentDeadline === undefined ? {} : { renewPersistentDeadline }),
  };
}

// The queued sync lives in a JSON document. Omit absent fields and store a concrete tool list.
export type SavedChildModelSync = Partial<ReturnType<typeof modelSyncFields>> & {
  conversationId: number;
  tools?: string[];
};

export function buildChildSync(
  conversationId: number,
  member: { readonly toolNamespaces?: readonly string[] | undefined } | undefined,
  configured: ConfiguredModel | undefined,
): SavedChildModelSync | undefined {
  if (configured === undefined) {
    return;
  }
  const syncModel = configured.modelChanged && configured.model !== undefined;
  const syncTools = configured.toolsChanged && configured.tools !== undefined;
  if (!syncModel && !syncTools) {
    return;
  }
  return {
    conversationId,
    ...(syncModel
      ? modelSyncFields(
          configured.model,
          configured.thinking,
          configured.persistence,
          configured.renewPersistentDeadline,
        )
      : {}),
    ...(syncTools ? { tools: toolAllowlist(configured.tools, member?.toolNamespaces) } : {}),
  };
}

export function buildRegistration(
  runId: number,
  conversationId: number,
  member: {
    readonly name: string;
    readonly label?: string | undefined;
    readonly toolNamespaces?: readonly string[] | undefined;
  },
  configured: Pick<
    ConfiguredModel,
    "model" | "thinking" | "persistence" | "renewPersistentDeadline" | "tools"
  >,
  forkedAt: number | undefined,
  location: Json | undefined,
): ChildRegistration {
  const tools =
    configured.tools === undefined
      ? undefined
      : toolAllowlist(configured.tools, member.toolNamespaces);
  return {
    runId,
    conversationId,
    name: member.name,
    ...(member.label === undefined ? {} : { label: member.label }),
    ...(configured.model === undefined ? {} : { model: configured.model }),
    ...(configured.thinking === undefined ? {} : { thinking: configured.thinking }),
    ...(configured.persistence === undefined ? {} : { persistence: configured.persistence }),
    ...(configured.renewPersistentDeadline === undefined
      ? {}
      : { renewPersistentDeadline: configured.renewPersistentDeadline }),
    ...(tools === undefined ? {} : { tools }),
    ...(forkedAt === undefined ? {} : { forkedAt }),
    ...(location === undefined ? {} : { location }),
  };
}

export function snapshotReplayedRun(run: Run | undefined): ReplayedRun | undefined {
  if (run === undefined) {
    return;
  }
  return {
    runId: run.runId,
    conversationId: run.conversationId,
    name: run.name,
    ...(run.label === undefined ? {} : { label: run.label }),
    ...(run.thinking === undefined ? {} : { thinking: run.thinking }),
  };
}

async function replayLocation(
  engine: Engine,
  args: Delegate,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<Json | undefined> {
  if (args.cwd === undefined || engine.options.hostLocation === undefined) {
    return;
  }
  try {
    return await engine.options.hostLocation.prepare(
      { parentConversationId: api.conversationId, cwd: args.cwd },
      context,
    );
  } catch {
    return;
  }
}

function applyReadOnly(tools: readonly string[], readOnly: boolean): string[] {
  return readOnly ? tools.filter((name) => !mutatingName(name)) : [...tools];
}

function effectiveReplayTools(
  childDoc: AgentDocState | undefined,
  member: Member | undefined,
  readOnlyHint: boolean | undefined,
): string[] | undefined {
  const filter = childDoc?.tools;
  const readOnly = member?.readOnly === true || readOnlyHint === true;
  if (isToolList(filter)) {
    const names = filter.filter((name): name is string => typeof name === "string");
    return applyReadOnly(names, readOnly);
  }
  if (member === undefined) {
    return;
  }
  return applyReadOnly(currentTools(member, childDoc, "tools"), readOnly);
}

function replayedDelegateConfig(
  run: ReplayedRun,
  childDoc: AgentDocState | undefined,
  parentDoc: AgentDocState | undefined,
  parentModel: ModelReference | undefined,
  tools: readonly string[],
): Pick<
  ConfiguredModel,
  "model" | "thinking" | "persistence" | "renewPersistentDeadline" | "tools"
> {
  const inherited = sameModel(childDoc?.model, parentModel);
  return {
    model: childDoc?.model,
    thinking: childDoc?.thinkingLevel ?? run.thinking,
    persistence: childDoc?.persistence ?? (inherited ? parentDoc?.persistence : undefined),
    renewPersistentDeadline:
      childDoc?.renewPersistentDeadline ??
      (inherited ? parentDoc?.renewPersistentDeadline : undefined),
    tools,
  };
}

export async function registerReplayedChild(
  engine: Engine,
  run: ReplayedRun,
  args: Delegate,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<void> {
  const registerChild = engine.options.registerChild;
  if (registerChild === undefined) {
    return;
  }
  const group = await api.snapshot(engine.docs.group, api.conversationId, context);
  const current = group?.runs[run.runId];
  if (group === undefined || current === undefined || !isLatest(group, current)) {
    return;
  }
  const childDoc = await api.snapshot(engine.p.AgentDoc, run.conversationId, context);
  const member = (await api.snapshot(engine.docs.member, run.conversationId, context))?.child;
  const tools = effectiveReplayTools(childDoc, member, args.readOnly);
  if (tools === undefined) {
    return;
  }
  const parentDoc = await api.snapshot(engine.p.AgentDoc, api.conversationId, context);
  const parentModel = parentDoc?.model ?? (await api.agent(context)).model;
  const location = await replayLocation(engine, args, api, context);
  const registration = buildRegistration(
    run.runId,
    run.conversationId,
    { name: run.name, label: run.label, toolNamespaces: member?.toolNamespaces },
    replayedDelegateConfig(run, childDoc, parentDoc, parentModel, tools),
    member?.forkedAt ?? args.forkEntryId,
    location,
  );
  await registerChild(registration, context);
}

function wantsContinueSync(args: Control): boolean {
  return (
    args.cwd === undefined &&
    (args.model !== undefined || args.thinking !== undefined || args.readOnly !== undefined)
  );
}

function replayedContinueConfig(
  childDoc: AgentDocState | undefined,
  member: Member | undefined,
  args: Control,
): ConfiguredModel {
  const preservePersistence = args.model === undefined;
  const tools =
    args.readOnly === undefined ? undefined : effectiveReplayTools(childDoc, member, args.readOnly);
  return {
    model: childDoc?.model,
    thinking: childDoc?.thinkingLevel,
    persistence: preservePersistence ? childDoc?.persistence : undefined,
    renewPersistentDeadline: preservePersistence ? childDoc?.renewPersistentDeadline : undefined,
    tools,
    modelChanged: args.model !== undefined || args.thinking !== undefined,
    toolsChanged: tools !== undefined,
  };
}

export async function syncReplayedContinue(
  engine: Engine,
  args: Control,
  api: ToolExecutionApi,
  context: DurableContext,
): Promise<void> {
  const syncChildModel = engine.options.syncChildModel;
  if (syncChildModel === undefined || !wantsContinueSync(args)) {
    return;
  }
  const group = await api.snapshot(engine.docs.group, api.conversationId, context);
  const run = group?.runs[api.taskId];
  if (group === undefined || run === undefined || !isLatest(group, run)) {
    return;
  }
  if (run.hostSync !== undefined) {
    await syncChildModel(run.hostSync, context);
    return;
  }
  const childDoc = await api.snapshot(engine.p.AgentDoc, run.conversationId, context);
  const member = (await api.snapshot(engine.docs.member, run.conversationId, context))?.child;
  const sync = buildChildSync(
    run.conversationId,
    member,
    replayedContinueConfig(childDoc, member, args),
  );
  if (sync !== undefined) {
    await syncChildModel(sync, context);
  }
}
