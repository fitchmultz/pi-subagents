import {
  SUBAGENTS_PEER_PROTOCOL,
  createSubagentsDurableExtension,
  loadSubagentsDurableExtension,
  negotiateSubagentsComposition,
  validateSubagentsPeerCapabilities,
  type AgentDocState,
  type ChildModelSync,
  type ChildRegistration,
  type DurableContext,
  type DurableExtension,
  type DurableModule,
  type ExternalTransport,
  type HostLocationAdapter,
  type InputNotice,
  type Json,
  type ModelReference,
  type ReasoningPersistence,
  type ResolvedModel,
  type RunLineage,
  type SubagentsCompositionPlan,
  type SubagentsDurableOptions,
  type SubagentsHostAdapters,
  type SubagentsPeerCapabilities,
  type SubagentsToolNames,
  type ThinkingLevel,
  type ToolNamespace,
} from "@fitchmultz/pi-subagents/durable";

type BrandedExtension = DurableExtension & { readonly __brand: "consumer-host" };
type BrandedHost = Omit<DurableModule, "defineExtension"> & {
  defineExtension: (extension: DurableExtension) => BrandedExtension;
};
type BrandedTaskId = number & { readonly __brand: "consumer-task" };
type BrandedContext = DurableContext & { readonly __brand: "consumer-context" };
type BrandedHarness = {
  abortTask: (id: BrandedTaskId, context: BrandedContext) => Promise<"marked" | "terminal">;
  waitForTask: (id: BrandedTaskId, context: BrandedContext) => Promise<{ id: BrandedTaskId }>;
};

export async function consumeDurableContract(
  host: BrandedHost,
  context: DurableContext,
  rawCapabilities: unknown,
  harness: BrandedHarness,
): Promise<{
  readonly extension: BrandedExtension;
  readonly standalone: DurableExtension;
  readonly defaultStandalone: DurableExtension;
  readonly context: DurableContext;
  readonly plan: SubagentsCompositionPlan;
  readonly toolNames: SubagentsToolNames;
  readonly lineage: RunLineage;
  readonly docState: AgentDocState;
}> {
  const protocol: "fitchmultz.subagents/v1" = SUBAGENTS_PEER_PROTOCOL;
  const validated: SubagentsPeerCapabilities = validateSubagentsPeerCapabilities(rawCapabilities);
  const namespace: ToolNamespace = {
    name: "consumer_subagents",
    description: "Consumer subagents namespace",
    instructions: "Use delegated runs carefully.",
  };
  const capabilities: SubagentsPeerCapabilities = {
    protocol,
    host: "durable",
    namespace,
    direct: true,
    mainToolScope: "main",
    locationPolicy: "host-adapter",
    externalTransport: true,
    toolHostOnly: false,
    toolNames: {
      delegate: "delegate",
      agentRuns: "agent_runs",
      intercom: "intercom",
    },
  };
  const plan: SubagentsCompositionPlan = negotiateSubagentsComposition(capabilities);
  const validatedPlan: SubagentsCompositionPlan = negotiateSubagentsComposition(validated);
  const toolNames: SubagentsToolNames = validatedPlan.toolNames;

  const model: ModelReference = { provider: "anthropic", modelId: "claude-sonnet" };
  const thinking: ThinkingLevel = "high";
  const persistence: ReasoningPersistence = "persistent";
  const resolved: ResolvedModel = {
    model,
    suffix: thinking,
    target: { reasoning: true },
  };
  const externalTransport: ExternalTransport = {
    send: async (_input, _ctx) => ({ ok: true }) satisfies Json,
  };
  const firstReplyTransport: ExternalTransport = {
    send: async (_input, _ctx) => ({ ok: true }) satisfies Json,
    lastBatchFirstReply: true,
    lastBatch: async (input, _ctx) => ({
      results: input.to.map((to) =>
        input.firstReply === true
          ? { to, ok: false, skipped: true, error: "Skipped after first reply." }
          : { to, ok: true, text: "ready" },
      ),
    }),
  };
  const hostLocation: HostLocationAdapter = {
    prepare: async (_input, _ctx) => ({ cwd: "/tmp/worktree" }) satisfies Json,
    apply: async (_input, _ctx) => undefined,
  };
  const adapters: SubagentsHostAdapters = {
    externalTransport: firstReplyTransport,
    modelThinkingLevel: (_provider, _modelId) => thinking,
  };
  const options: SubagentsDurableOptions = {
    host: "durable",
    harness: () => harness,
    namespace,
    direct: true,
    mainToolScope: "main",
    locationPolicy: "host-adapter",
    externalTransport,
    hostLocation,
    mainOnlyTools: ["delegate"],
    inputDraft: (notice: InputNotice) => ({ content: notice.text }),
    registerChild: async (_child: ChildRegistration, _ctx: DurableContext) => undefined,
    syncChildModel: async (_change: ChildModelSync, _ctx: DurableContext) => undefined,
    resolveModel: async () => resolved,
    prepareModels: async () => undefined,
    hostAdapters: () => adapters,
    modelThinkingLevel: (_provider, _modelId) => thinking,
  };

  const extension: BrandedExtension = createSubagentsDurableExtension(host, options);
  const standalone: DurableExtension = await loadSubagentsDurableExtension({
    host: "durable",
    harness: () => harness,
    direct: true,
  });
  const defaultStandalone: DurableExtension = await loadSubagentsDurableExtension();

  const lineage: RunLineage = {
    model: `${model.provider}/${model.modelId}`,
    cwd: "/tmp/worktree",
    changedFiles: ["src/index.ts"],
  };
  const docState: AgentDocState = {
    model,
    thinkingLevel: thinking,
    persistence,
    renewPersistentDeadline: true,
    cwd: "/tmp/worktree",
    tools: { add: ["read"], remove: ["bash"] },
  };

  return {
    extension,
    standalone,
    defaultStandalone,
    context,
    plan,
    toolNames,
    lineage,
    docState,
  };
}

export async function verifyNegativeDurableContracts(host: BrandedHost): Promise<void> {
  // @ts-expect-error Standalone loadSubagentsDurableExtension rejects roam host option.
  await loadSubagentsDurableExtension({ host: "roam" });
  // @ts-expect-error exactOptionalPropertyTypes rejects explicit undefined for host option.
  await loadSubagentsDurableExtension({ host: undefined });
  // @ts-expect-error SubagentsPeerCapabilities requires the exact SUBAGENTS_PEER_PROTOCOL literal.
  negotiateSubagentsComposition({ protocol: "invalid/v0", host: "durable" });
  // @ts-expect-error exactOptionalPropertyTypes rejects explicit undefined for SubagentsDurableOptions.host.
  const invalidOptions: SubagentsDurableOptions = { host: undefined };
  createSubagentsDurableExtension(host, invalidOptions);
}
