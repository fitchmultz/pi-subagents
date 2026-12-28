import type {
  AgentChange,
  AgentDocState,
  AgentToolFilter,
  Doc,
  ConversationHandle,
  Assistant,
  DurableContext,
  Entry,
  Invocation,
  Json,
  LiveRun,
  SubagentsDurablePrimitives,
  ThinkingLevel,
  Tx,
} from "./types.ts";

export const NAME = "fitchmultz.subagents";
const edits = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);
function baseName(name: string): string {
  const split = name.lastIndexOf("__");
  return split === -1 ? name : name.slice(split + 2);
}
/** Whether a tool name (bare or `namespace__` prefixed) mutates files or notes. */
export function mutatingTool(name: string, op?: unknown): boolean {
  const base = baseName(name);
  const readsNotes = op === "list" || op === "read" || op === "search";
  return edits.has(base) || (base === "notes" && !readsNotes);
}
function mutatingName(name: string): boolean {
  return edits.has(baseName(name));
}
type Settings = {
  readonly readOnly?: boolean;
  readonly model?: string;
  readonly thinking?: ThinkingLevel;
};
export type Placement = {
  readonly target: Json;
  readonly fresh: boolean;
  readonly settings?: Settings;
};

export function modelRef(model: string): NonNullable<AgentChange["model"]> {
  const split = model.indexOf("/");
  if (split <= 0 || split === model.length - 1) {
    throw new Error("Expected model provider/modelId");
  }
  return { provider: model.slice(0, split), modelId: model.slice(split + 1) };
}

function isToolList(filter: AgentToolFilter | undefined): filter is readonly string[] {
  return Array.isArray(filter);
}
function currentTools(
  member: Member,
  current: AgentDocState | undefined,
  field: "tools" | "modelTools",
): string[] {
  const filter = current?.[field];
  const base = field === "tools" ? member.tools : member.modelTools;
  if (isToolList(filter)) {
    return filter.filter((name): name is string => typeof name === "string");
  }
  if (filter !== undefined) {
    const removed = new Set(filter.remove ?? []);
    const names = base.filter((name) => !removed.has(name));
    for (const name of filter.add ?? []) {
      if (!names.includes(name)) {
        names.push(name);
      }
    }
    return names;
  }
  return [...base];
}
function orderedRestore(
  base: readonly string[],
  current: readonly string[],
  restore: readonly string[],
): string[] {
  const currentSet = new Set(current);
  const restoreSet = new Set(restore);
  const result = base.filter((name) => currentSet.has(name) || restoreSet.has(name));
  const seen = new Set(result);
  for (const name of [...restore, ...current]) {
    if (!seen.has(name)) {
      result.push(name);
      seen.add(name);
    }
  }
  return result;
}
export function agentSettings(
  member: Member,
  settings: Settings,
  current?: AgentDocState,
  fresh = false,
): AgentChange {
  const wasReadOnly = member.readOnly;
  const readOnly = settings.readOnly ?? wasReadOnly;
  member.readOnly = readOnly;
  const change: AgentChange = {
    ...(settings.model === undefined ? {} : { model: modelRef(settings.model) }),
    ...(settings.thinking === undefined ? {} : { thinkingLevel: settings.thinking }),
  };
  if (!fresh && readOnly === wasReadOnly) {
    return change;
  }
  const baseTools = fresh ? member.tools : currentTools(member, current, "tools");
  const baseModelTools = fresh ? member.modelTools : currentTools(member, current, "modelTools");
  let tools: string[];
  let modelTools: string[];
  if (readOnly) {
    const excludedTools = baseTools.filter(mutatingName);
    const excludedModelTools = baseModelTools.filter(mutatingName);
    tools = baseTools.filter((name) => !mutatingName(name));
    modelTools = baseModelTools.filter((name) => !mutatingName(name));
    if (excludedTools.length > 0) {
      member.readOnlyExcluded = excludedTools;
    } else {
      delete member.readOnlyExcluded;
    }
    if (excludedModelTools.length > 0) {
      member.readOnlyExcludedModelTools = excludedModelTools;
    } else {
      delete member.readOnlyExcludedModelTools;
    }
  } else if (!fresh) {
    const restoreTools = member.readOnlyExcluded ?? [];
    const restoreModelTools = member.readOnlyExcludedModelTools ?? [];
    tools = orderedRestore(member.tools, baseTools, restoreTools);
    modelTools = orderedRestore(member.modelTools, baseModelTools, restoreModelTools);
    delete member.readOnlyExcluded;
    delete member.readOnlyExcludedModelTools;
  } else {
    tools = baseTools;
    modelTools = baseModelTools;
  }
  return {
    ...change,
    tools: tools.map((name) => ({ name })),
    modelTools: modelTools.map((name) => ({ name })),
  };
}
export type Fence = { checkpointId: number; runId: number; key: string };
export type Run = {
  runId: number;
  conversationId: number;
  name: string;
  label?: string;
  anchorId: number;
  reporterId: number;
  status: "pending" | "running" | "stopping" | "answered" | "unanswered" | "aborted" | "failed";
  readOnly: boolean;
  handled: boolean;
  submissionId?: number;
  answerEntryId?: number;
  reason?: string;
  predecessor?: number;
  successor?: number;
  drainingBefore?: true;
  reviewing?: true;
  checkpoint?: Fence;
  lastErrorCheckpointEntryId?: number;
  secondary?: Secondary[];
};
export type Secondary = {
  submissionId: number;
  key: string;
  keep: boolean;
};
export type Member = {
  parentId: number;
  latestRunId: number;
  name: string;
  label?: string;
  readOnly: boolean;
  tools: string[];
  modelTools: string[];
  readOnlyExcluded?: string[];
  readOnlyExcludedModelTools?: string[];
};
export type PendingMessage = {
  operationId: number;
  content: string;
  keep: boolean;
  beforePrimary?: true;
};
export type Group = {
  runs: Record<string, Run>;
  children: Record<string, { name: string; latestRunId: number; placementIncomplete?: true }>;
  claims: Record<string, string>;
  pendingMessages: Record<string, PendingMessage[]>;
  receipts: Record<string, Record<string, string | number | boolean>>;
};
export function documents(p: SubagentsDurablePrimitives): Documents {
  const common = {
    version: 1,
    scope: "conversation",
    history: "latest",
    fork: "initial",
    checkpointWhen: (_value: object, _ops: readonly unknown[], info: { deltasSinceBase: number }) =>
      info.deltasSinceBase >= 32,
  } as const;
  return {
    group: p.defineDoc<Group>({
      ...common,
      kind: `${NAME}.group`,
      initial: () => ({ runs: {}, children: {}, claims: {}, pendingMessages: {}, receipts: {} }),
    }),
    member: p.defineDoc<{ child?: Member }>({
      ...common,
      kind: `${NAME}.member`,
      initial: () => ({}),
    }),
  };
}
export type Documents = { group: Doc<Group>; member: Doc<{ child?: Member }> };
export function requireRun(group: Group, id: number | undefined): Run {
  if (id === undefined) {
    throw new Error("runId is required for this action");
  }
  const run = group.runs[id];
  if (run === undefined) {
    throw new Error(`Unknown runId ${id} in this group`);
  }
  return run;
}
export function active(run: Run): boolean {
  return run.status === "pending" || run.status === "running" || run.status === "stopping";
}
export function isLatest(group: Readonly<Group>, run: Run): boolean {
  return (
    run.successor === undefined && group.children[run.conversationId]?.latestRunId === run.runId
  );
}
// Durable lists placed submissions here, never inputs still waiting in the inbox.
export function isPrimaryActive(
  live: LiveRun | undefined,
  submissionId: number | undefined,
): boolean {
  return submissionId !== undefined && live?.inputs.includes(submissionId) === true;
}
export async function handle(
  api: Invocation,
  id: number,
  context: DurableContext,
): Promise<ConversationHandle> {
  const result = await api.conversation(id, context);
  if (result === undefined) {
    throw new Error(`Missing conversation ${id}`);
  }
  return result;
}
export function assistantText(answer: Assistant): string {
  return answer.content
    .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
    .join("\n");
}
export function entryText(entry: Entry | undefined, conversationId: number): string {
  if (entry?.conversationId !== conversationId) {
    throw new Error("Missing assistant entry in this conversation");
  }
  const message = entry.model?.find((item) => item.role === "assistant");
  if (message === undefined) {
    throw new Error("Entry has no assistant message");
  }
  return typeof message.content === "string"
    ? message.content
    : assistantText({ content: message.content });
}
export function pageBytes(
  value: string,
  args: { offset?: number; endOffset?: number; length?: number },
): { offset: number; endOffset: number; length: number; text: string } {
  const bytes = new TextEncoder().encode(value);
  const start = args.offset ?? 0;
  if (start > bytes.length || (args.endOffset !== undefined && args.endOffset <= start)) {
    throw new Error("Invalid byte range");
  }
  const continuation = (index: number) => ((bytes[index] ?? 0) & 192) === 128;
  if (continuation(start)) {
    throw new Error("Use a UTF-8 character boundary for offset");
  }
  let end = Math.min(bytes.length, args.endOffset ?? bytes.length, start + (args.length ?? 32_768));
  while (end > start && continuation(end)) {
    end--;
  }
  if (end === start && start !== bytes.length) {
    // A length budget can be smaller than a single code point. Always advance
    // one complete character, without crossing an explicit exclusive end.
    do {
      end++;
    } while (continuation(end));
    if (args.endOffset !== undefined && end > args.endOffset) {
      throw new Error("endOffset must include at least one complete UTF-8 character");
    }
  }
  return {
    offset: start,
    endOffset: end,
    length: bytes.length,
    text: new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start, end)),
  };
}
export async function answerText(
  p: SubagentsDurablePrimitives,
  tx: Tx,
  conversationId: number,
  entryId: number,
): Promise<string> {
  return entryText(await tx.entry(p.AssistantEntry, entryId), conversationId);
}

/** A single normalized line from untrusted message text. */
export function normalizeLine(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return;
  }
  const normalized = value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  return normalized === "" ? undefined : normalized;
}

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}
function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}
function splitsPair(value: string, index: number): boolean {
  return (
    index > 0 &&
    index < value.length &&
    isHighSurrogate(value.charCodeAt(index - 1)) &&
    isLowSurrogate(value.charCodeAt(index))
  );
}
export function pageText(
  value: string,
  args: { offset?: number | undefined; limit?: number | undefined },
): {
  offset: number;
  endOffset: number;
  length: number;
  text: string;
  truncated: boolean;
  nextOffset?: number;
} {
  const length = value.length;
  let start = args.offset ?? 0;
  if (start > length) {
    throw new Error(`Offset ${start} exceeds reply length ${length} (valid offsets 0-${length})`);
  }
  if (splitsPair(value, start)) {
    start -= 1;
  }
  const limit = args.limit ?? 16_384;
  let end = Math.min(length, start + limit);
  if (splitsPair(value, end)) {
    if (end - start <= 1) {
      end += 1;
    } else {
      end -= 1;
    }
  }
  const truncated = end < length;
  return {
    offset: start,
    endOffset: end,
    length,
    text: value.slice(start, end),
    truncated,
    ...(truncated ? { nextOffset: end } : {}),
  };
}
