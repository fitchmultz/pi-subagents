import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./contracts.ts";
import { childToolHelp, INSPECT_MAX_BYTES, nativeRunsToolHelp } from "./tool-help.ts";
import { isRecord } from "../shared/unknown.ts";

// Main-session tool parameters only; the detached runner must not load pi-ai values.
export const delegateSchema = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description: childToolHelp.assignment,
    }),
    name: Type.Optional(Type.String({ minLength: 1, description: childToolHelp.name })),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description: "Exact provider/model (default: Overseer model or parent).",
      }),
    ),
    thinking: Type.Optional(
      StringEnum(THINKING_LEVELS, {
        description:
          "Without suffix or Overseer default: parent effort; different models use modelThinkingLevels first.",
      }),
    ),
    persistent: Type.Optional(Type.Boolean({ description: childToolHelp.persistent })),
    context: Type.Optional(
      StringEnum(["fresh", "fork"] as const, {
        description: "Default fresh. Fork only for same-model work needing parent history.",
      }),
    ),
    forkEntryId: Type.Optional(
      Type.String({ minLength: 1, description: childToolHelp.forkEntryId }),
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
    action: StringEnum(["list", "inspect", "continue", "stop", "unhandled", "handled"] as const),
    id: Type.Optional(Type.String({ description: childToolHelp.runId })),
    ids: Type.Optional(
      Type.Array(Type.String({ minLength: 1 }), {
        minItems: 1,
        description: "Handled: run IDs instead of id.",
      }),
    ),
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
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description: childToolHelp.resumeModel,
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
        description: "List/unhandled rows or inspect bytes (default 0).",
      }),
    ),
    endOffset: Type.Optional(Type.Integer({ minimum: 1, description: childToolHelp.endOffset })),
    length: Type.Optional(
      Type.Integer({
        minimum: 4,
        maximum: INSPECT_MAX_BYTES,
        description: childToolHelp.length,
      }),
    ),
  },
  { additionalProperties: false },
);
export type RunsInput = Static<typeof runsSchema>;

/**
 * A codemode script receives `structuredContent` from a tool that declares an output schema.
 * `list` and `unhandled` return JSON inventories; the other actions resolve to their model text.
 */
export const runsOutputSchema = Type.String();

function stripNullModelFields(args: unknown): unknown {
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
    prepareArguments: stripNullModelFields,
    constrainedSampling: { type: "json_schema", strict: "prefer" },
    exposure: child ? "hidden" : "direct",
    ...renderer,
    execute: executeDelegate,
  };
  pi.registerTool(delegateTool);
  const runsTool: ToolDefinition = {
    name: "agent_runs",
    label: "Agent runs",
    description: nativeRunsToolHelp,
    parameters: runsSchema,
    prepareArguments: stripNullModelFields,
    outputSchema: runsOutputSchema,
    exposure: child ? "hidden" : "direct",
    ...renderer,
    execute: executeRuns,
  };
  pi.registerTool(runsTool);
}
