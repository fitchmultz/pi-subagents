import { Type, type Static } from "typebox";
import { StringEnum } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ToolDefinition } from "@earendil-works/pi-coding-agent";
import { THINKING_LEVELS } from "./contracts.ts";
import { isRecord } from "../shared/unknown.ts";

// Main-session tool parameters only; the detached runner must not load pi-ai values.
export const delegateSchema = Type.Object(
  {
    prompt: Type.String({
      minLength: 1,
      description:
        "Required complete assignment for the child: what to accomplish, settled product decisions, non-goals, and stop boundary so the child does not invent design choices or extra scope. For recon-then-implement lanes, start readOnly: true with lower thinking and later promote the same warm child via agent_runs continue.",
    }),
    name: Type.Optional(Type.String({ minLength: 1 })),
    cwd: Type.Optional(Type.String({ minLength: 1 })),
    model: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          "Exact provider/model ID (:thinking and any case need host support); no fuzzy match or fallback. Omit to inherit the parent model for parallel lane reuse and fork cache preservation.",
      }),
    ),
    thinking: Type.Optional(
      StringEnum(THINKING_LEVELS, {
        description:
          'Effort level override (for example "low" for initial recon before promoting the same warm child via agent_runs continue). Omit to inherit parent effort.',
      }),
    ),
    context: Type.Optional(
      StringEnum(["fresh", "fork"] as const, {
        description:
          '"fresh" (default) for independent parallel lanes or fresh cross-family review; "fork" copies the parent transcript for a short same-model follow-up that needs it (and can reuse a warm prompt cache; never fork across models).',
      }),
    ),
    readOnly: Type.Optional(
      Type.Boolean({
        description:
          "When true, disable file-editing tools and limit notes to list, read, and search (use for research, audits, review, or the recon phase of a lane before promoting the same child with readOnly: false on continue; shell commands are not OS-sandboxed).",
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
        description:
          "Complete prompt for continue. Omit when approving a paused overseer checkpoint without extra steering; include to steer a live/paused child, resume a settled conversation, or promote a settled readOnly recon child into implementation.",
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        minLength: 1,
        description:
          'Optional working directory override for action: "continue" when resuming a settled run (for example moving a warm recon child into a new worktree or after its original worktree was deleted).',
      }),
    ),
    readOnly: Type.Optional(
      Type.Boolean({
        description:
          'Optional read-only override for action: "continue" on a settled run (pass readOnly: false to promote a readOnly: true recon child into implementation, or readOnly: true to lock down editing).',
      }),
    ),
    thinking: Type.Optional(
      StringEnum(THINKING_LEVELS, {
        description:
          'Optional thinking effort override for action: "continue" on a settled run (for example promoting a "low" recon child to "high" for implementation).',
      }),
    ),
    offset: Type.Optional(Type.Integer({ minimum: 0 })),
    length: Type.Optional(Type.Integer({ minimum: 4, maximum: 262144 })),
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
    description:
      "Run a child on exactly this prompt; main sessions only. Prefer N parallel lane children (omit model to inherit parent): if a lane needs recon first, launch readOnly: true with lower thinking and promote that same warm child via agent_runs continue (readOnly: false, higher thinking, optional cwd) instead of spawning a second cold agent. Default context is fresh; use fork for a short same-model follow-up that needs the parent transcript (can reuse a warm prompt cache; never fork across models). Returns a receipt; completion is notified later: do other work or end the turn, don't poll.",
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
    description:
      "Manage your child runs without waiting; completions and overseer checkpoints are notified. Inspect pages by byte offset, never interrupting. Continue steers a live/paused child, approves a paused overseer checkpoint when prompt is omitted, or resumes a settled conversation—optionally promoting readOnly, thinking, and cwd to reuse a warm recon child for implementation.",
    parameters: runsSchema,
    prepareArguments: prepareRunsArguments,
    outputSchema: runsOutputSchema,
    exposure: child ? "hidden" : "direct",
    ...renderer,
    execute: executeRuns,
  };
  pi.registerTool(runsTool);
}
