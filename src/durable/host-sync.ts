import { type Member, type Run, toolAllowlist } from "./state.ts";
import type { Control, Delegate, Engine } from "./tool-core.ts";
import type {
  Agent,
  AgentToolFilter,
  ChildModelSync,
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
): Omit<ChildModelSync, "conversationId" | "tools"> {
  return {
    model,
    ...(thinking === undefined ? {} : { thinking }),
    ...(persistence === undefined ? {} : { persistence }),
    ...(renewPersistentDeadline === undefined ? {} : { renewPersistentDeadline }),
  };
}

export function buildChildSync(
  conversationId: number,
  member: { readonly toolNamespaces?: readonly string[] | undefined } | undefined,
  configured: ConfiguredModel | undefined,
): ChildModelSync | undefined {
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

function isToolList(tools: AgentToolFilter | undefined): tools is readonly string[] {
  return Array.isArray(tools);
}

function replayTools(
  docTools: AgentToolFilter | undefined,
  member: Member | undefined,
): readonly string[] | undefined {
  return isToolList(docTools) ? docTools : member?.tools;
}

function replayedDelegateConfig(
  run: ReplayedRun,
  childDoc:
    | {
        readonly model?: ModelReference | undefined;
        readonly thinkingLevel?: ThinkingLevel | undefined;
        readonly persistence?: ReasoningPersistence | undefined;
        readonly renewPersistentDeadline?: boolean | undefined;
        readonly tools?: AgentToolFilter | undefined;
      }
    | undefined,
  parentDoc:
    | {
        readonly persistence?: ReasoningPersistence | undefined;
        readonly renewPersistentDeadline?: boolean | undefined;
      }
    | undefined,
  member: Member | undefined,
): Pick<
  ConfiguredModel,
  "model" | "thinking" | "persistence" | "renewPersistentDeadline" | "tools"
> {
  return {
    model: childDoc?.model,
    thinking: childDoc?.thinkingLevel ?? run.thinking,
    persistence: childDoc?.persistence ?? parentDoc?.persistence,
    renewPersistentDeadline:
      childDoc?.renewPersistentDeadline ?? parentDoc?.renewPersistentDeadline,
    tools: replayTools(childDoc?.tools, member),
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
  const childDoc = await api.snapshot(engine.p.AgentDoc, run.conversationId, context);
  const parentDoc =
    args.model === undefined
      ? await api.snapshot(engine.p.AgentDoc, api.conversationId, context)
      : undefined;
  const member = (await api.snapshot(engine.docs.member, run.conversationId, context))?.child;
  const location = await replayLocation(engine, args, api, context);
  const registration = buildRegistration(
    run.runId,
    run.conversationId,
    { name: run.name, label: run.label, toolNamespaces: member?.toolNamespaces },
    replayedDelegateConfig(run, childDoc, parentDoc, member),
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
  childDoc:
    | {
        readonly model?: ModelReference | undefined;
        readonly thinkingLevel?: ThinkingLevel | undefined;
        readonly persistence?: ReasoningPersistence | undefined;
        readonly renewPersistentDeadline?: boolean | undefined;
        readonly tools?: AgentToolFilter | undefined;
      }
    | undefined,
  args: Control,
): ConfiguredModel {
  const preservePersistence = args.model === undefined;
  return {
    model: childDoc?.model,
    thinking: childDoc?.thinkingLevel,
    persistence: preservePersistence ? childDoc?.persistence : undefined,
    renewPersistentDeadline: preservePersistence ? childDoc?.renewPersistentDeadline : undefined,
    tools: isToolList(childDoc?.tools) ? childDoc.tools : undefined,
    modelChanged: args.model !== undefined || args.thinking !== undefined,
    toolsChanged: args.readOnly !== undefined,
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
  if (run === undefined) {
    return;
  }
  const childDoc = await api.snapshot(engine.p.AgentDoc, run.conversationId, context);
  const member = (await api.snapshot(engine.docs.member, run.conversationId, context))?.child;
  const sync = buildChildSync(run.conversationId, member, replayedContinueConfig(childDoc, args));
  if (sync !== undefined) {
    await syncChildModel(sync, context);
  }
}
