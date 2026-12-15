import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./contracts.ts";
import { childToolHelp } from "./tool-help.ts";
import { isRecord } from "../shared/unknown.ts";

// Main-session tool parameters only; the detached runner must not load pi-ai values.
export const delegateSchema = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description: childToolHelp.assignment,
    }),
    name: Type.Optional(Type.String({ minLength: 1 })),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Exact provider/model. Omit to inherit the parent model unless Overseer sets a default.",
      }),
    ),
    thinking: Type.Optional(
      StringEnum(THINKING_LEVELS, {
        description:
          "Defaults to parent effort for the same model, or the target model's configured modelThinkingLevels default (falling back to parent effort) unless an effort suffix or Overseer default applies.",
      }),
    ),
    persistent: Type.Optional(Type.Boolean({ description: childToolHelp.persistent })),
    context: Type.Optional(
      StringEnum(["fresh", "fork"] as const, {
        description:
          '"fresh" (default) starts independently. Use "fork" only for a same-model child that needs the parent transcript.',
      }),
    ),
    readOnly: Type.Optional(
      Type.Boolean({
        description: childToolHelp.readOnly,
      }),
    ),
  },
  { additionalProperties: false },
);
export type DelegateInput = Static<typeof delegateSchema>;

export const runsSchema = Type.Object(
  {
    action: StringEnum(["list", "inspect", "continue", "stop"] as const),
    id: Type.Optional(Type.String()),
    prompt: Type.Optional(
      Type.String({
        minLength: 1,
        description: childToolHelp.prompt,
      }),
    ),
    checkpointId: Type.Optional(
      Type.String({
        minLength: 1,
        description: childToolHelp.checkpointId,
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description: childToolHelp.cwd,
      }),
    ),
    readOnly: Type.Optional(
      Type.Boolean({
        description: childToolHelp.editing,
      }),
    ),
    thinking: Type.Optional(
      StringEnum(THINKING_LEVELS, {
        description: childToolHelp.thinking,
      }),
    ),
    persistent: Type.Optional(Type.Boolean({ description: childToolHelp.resumePersistent })),
    offset: Type.Optional(
      Type.Integer({
        minimum: 0,
        description: "Rows for list, output bytes for inspect (default 0).",
      }),
    ),
    length: Type.Optional(
      Type.Integer({
        minimum: 4,
        maximum: 262144,
        description:
          "Requested output bytes (default 32768, max 262144). Replies fit 50 KiB and 2000 lines; follow the returned offset.",
      }),
    ),
  },
  { additionalProperties: false },
);
export type RunsInput = Static<typeof runsSchema>;

/**
 * A codemode script receives `structuredContent` from a tool that declares an output schema.
 * Only `list` sets it, to its JSON inventory; the other actions resolve to their model text.
 */
export const runsOutputSchema = Type.String();

function prepareDelegateArguments(args: unknown): unknown {
  if (!isRecord(args) || (args.model !== "null" && args.thinking !== "null")) {
    return args;
  }
  const prepared = { ...args };
  if (prepared.model === "null") {
    delete prepared.model;
  }
  if (prepared.thinking === "null") {
    delete prepared.thinking;
  }
  return prepared;
}

function prepareRunsArguments(args: unknown): unknown {
  if (!isRecord(args) || args.thinking !== "null") {
    return args;
  }
  const prepared = { ...args };
  delete prepared.thinking;
  return prepared;
}

export interface AgentToolRegistration {
  readonly child: boolean;
  readonly executeDelegate: ToolDefinition<typeof delegateSchema>["execute"];
  readonly executeRuns: ToolDefinition<typeof runsSchema>["execute"];
  readonly renderResult?: ToolDefinition["renderResult"];
}

export function registerAgentTools(pi: ExtensionAPI, options: AgentToolRegistration): void {
  const { child, executeDelegate, executeRuns, renderResult } = options;
  const renderer = renderResult !== undefined ? { renderResult } : {};
  // The hook returns raw input; Pi validates it with delegateSchema before calling executeDelegate.
  const delegateTool: ToolDefinition = {
    name: "delegate",
    label: "Delegate",
    description: childToolHelp.delegate,
    parameters: delegateSchema,
    prepareArguments: prepareDelegateArguments,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    exposure: child ? "hidden" : "direct",
    ...renderer,
    execute: executeDelegate,
  };
  pi.registerTool(delegateTool);
  const runsTool: ToolDefinition = {
    name: "agent_runs",
    label: "Agent runs",
    description: childToolHelp.runs,
    parameters: runsSchema,
    prepareArguments: prepareRunsArguments,
    outputSchema: runsOutputSchema,
    exposure: child ? "hidden" : "direct",
    ...renderer,
    execute: executeRuns,
  };
  pi.registerTool(runsTool);
}
