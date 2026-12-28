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
    "hookTask",
  ];
  return (
    methods.every((key) => typeof Reflect.get(value, key) === "function") &&
    [
      "LiveDoc",
      "InboxDoc",
      "AssistantEntry",
      "ToolResultEntry",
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
    review: _review,
    reviewAfterTools: _after,
    toolErrorStreak,
    mainOnlyTools: _main,
    moveLocation,
    hostLocation,
    hostAdapters: _adapters,
    externalTransport,
    inputDraft,
    host = "durable",
    ...peer
  } = options;
  if (
    toolErrorStreak !== undefined &&
    toolErrorStreak !== false &&
    (!Number.isInteger(toolErrorStreak) || toolErrorStreak < 1)
  ) {
    throw new TypeError("toolErrorStreak must be a positive integer or false");
  }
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
  const definitions = tasks(
    p,
    docs,
    schema,
    plan.toolNames.agentRuns,
    inputDraft,
    hostLocation,
    () => options.hostAdapters?.()?.review ?? options.review,
  );
  return p.defineExtension({
    name: NAME,
    ...(plan.namespace === undefined ? {} : { namespace: plan.namespace }),
    tools: registrations({ p, docs, tasks: definitions, plan, options }, schema),
    tasks: [definitions.anchor, definitions.reporter, definitions.checkpoint],
    ...hooks(p, docs, definitions, plan, options),
  });
}
