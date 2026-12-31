import { hooks } from "./hooks.ts";
import { negotiateSubagentsComposition, SUBAGENTS_PEER_PROTOCOL } from "./peer-contract.ts";
import { documents, NAME } from "./state.ts";
import { tasks } from "./tasks.ts";
import { registrations } from "./tools.ts";
import type {
  DurableExtension,
  SchemaPrimitives,
  SubagentsDurableOptions,
  SubagentsDurablePrimitives,
} from "./types.ts";

// A native namespace has private ID brands and generic factories. Keep those
// brands in the caller's return type, and bind the common ABI only at this edge.
export type DurableModule = {
  [K in keyof SubagentsDurablePrimitives]: SubagentsDurablePrimitives[K] extends (
    ...args: never[]
  ) => unknown
    ? (...args: never[]) => unknown
    : SubagentsDurablePrimitives[K];
};
export function isHost(value: unknown): value is SubagentsDurablePrimitives {
  if (typeof value !== "object" || value === null) {
    return false;
  }
  const methods = [
    "defineDoc",
    "defineExtension",
    "defineSignal",
    "defineTask",
    "defineTool",
    "configure",
    "section",
    "hook",
  ];
  return (
    methods.every((key) => typeof Reflect.get(value, key) === "function") &&
    [
      "AgentDoc",
      "LiveDoc",
      "InboxDoc",
      "AssistantEntry",
      "ToolTask",
      "GenerationTask",
      "SubmissionSettled",
    ].every((key) => key in value)
  );
}

export function createSubagentsDurableExtensionWithPrimitives<H extends DurableModule>(
  p: H,
  schema: SchemaPrimitives,
  options?: SubagentsDurableOptions,
): ReturnType<H["defineExtension"]>;
export function createSubagentsDurableExtensionWithPrimitives(
  p: DurableModule,
  schema: SchemaPrimitives,
  options: SubagentsDurableOptions = {},
): DurableExtension {
  if (!isHost(p)) {
    throw new TypeError("Expected a Pi Durable host");
  }
  const {
    mainOnlyTools: _main,
    modelThinkingLevel: _thinking,
    moveLocation,
    hostLocation,
    registerChild: _registerChild,
    syncChildModel: _syncChildModel,
    resolveModel: _resolveModel,
    prepareModels: _prepareModels,
    hostAdapters: _adapters,
    externalTransport,
    harness: _harness,
    inputDraft: _inputDraft,
    host = "durable",
    ...peer
  } = options;
  const plan = negotiateSubagentsComposition(
    {
      ...peer,
      protocol: SUBAGENTS_PEER_PROTOCOL,
      host,
      externalTransport: externalTransport !== undefined,
    },
    schema,
  );
  if (
    plan.locationPolicy === "host-adapter" &&
    moveLocation === undefined &&
    hostLocation === undefined
  ) {
    throw new TypeError("host-adapter requires moveLocation or hostLocation");
  }
  const docs = documents(p);
  const definitions = tasks(p, docs, schema, plan.toolNames.agentRuns, options);
  const engine = { p, equal: schema.equal, docs, tasks: definitions, plan, options };
  const policies = hooks(p, docs, plan, options);
  return p.defineExtension({
    name: NAME,
    ...(plan.namespace === undefined ? {} : { namespace: plan.namespace }),
    tools: registrations(engine, schema),
    tasks: [definitions.anchor, definitions.reporter, ...definitions.reviewGuidance.tasks],
    sections: policies.sections,
    hooks: [...policies.hooks, ...definitions.reviewGuidance.hooks],
  });
}
