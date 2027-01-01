import {
  hasVisibleText,
  LAST_MESSAGE_PAGE_LIMIT,
  MAX_WORKING_ON_LENGTH,
  safeLabel,
  sendContentProblem,
} from "../shared/intercom-text.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";
import type { MessageOrigin } from "../shared/message-origin.ts";
import type { SavedChildModelSync } from "./host-sync.ts";
import type {
  AgentChange,
  AgentDocState,
  AgentToolFilter,
  Doc,
  ConversationHandle,
  Assistant,
  Cursor,
  DurableContext,
  Entry,
  Invocation,
  Json,
  LiveRun,
  ModelReference,
  ResolvedModel,
  RunLineage,
  SubagentsDurablePrimitives,
  ThinkingLevel,
  ToolExecutionApi,
  Tx,
} from "./types.ts";

export const NAME = "fitchmultz.subagents";
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const utf8: InstanceType<typeof TextEncoder> = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { ignoreBOM: true });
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
export function mutatingName(name: string): boolean {
  return edits.has(baseName(name));
}

export function isJsonRecord(value: Json | undefined): value is { [key: string]: Json } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type Settings = {
  readonly readOnly?: boolean;
  readonly model?: NonNullable<AgentChange["model"]>;
  readonly defaultThinking?: ThinkingLevel;
  readonly thinking?: ThinkingLevel;
};
export type Placement = {
  readonly target: Json;
  readonly fresh: boolean;
  readonly settings?: Omit<Settings, "model"> & { model?: Settings["model"] | string };
};

export function parseModelReference(model: string): ModelReference {
  const split = model.indexOf("/");
  if (split <= 0 || split === model.length - 1) {
    throw new Error("Expected model provider/modelId");
  }
  return { provider: model.slice(0, split), modelId: model.slice(split + 1) };
}

export function modelRef(
  { provider, modelId }: ModelReference,
  catalog: ToolExecutionApi["models"],
): ResolvedModel {
  const exact = catalog?.getModel(provider, modelId);
  const colon = modelId.lastIndexOf(":");
  const suffix =
    exact === undefined && colon > 0
      ? THINKING_LEVELS.find((level) => level === modelId.slice(colon + 1))
      : undefined;
  const id = suffix === undefined ? modelId : modelId.slice(0, colon);
  return {
    model: { provider, modelId: id },
    suffix,
    target: suffix === undefined ? exact : catalog?.getModel(provider, id),
  };
}

export function isToolList(filter: AgentToolFilter | undefined): filter is readonly string[] {
  return Array.isArray(filter);
}
export function currentTools(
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
function modelChange(
  settings: NonNullable<Placement["settings"]>,
  currentModel: AgentDocState["model"],
): AgentChange {
  // A reporter parked by an earlier version can still hold a string model override.
  const { model, suffix } =
    typeof settings.model === "string"
      ? modelRef(parseModelReference(settings.model), undefined)
      : { model: settings.model, suffix: undefined };
  const modelChanged =
    model !== undefined &&
    (model.provider !== currentModel?.provider || model.modelId !== currentModel.modelId);
  const thinking =
    settings.thinking ??
    suffix ??
    (modelChanged ? (settings.defaultThinking ?? "medium") : undefined);
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinkingLevel: thinking }),
  };
}

export function agentSettings(
  member: Member,
  settings: NonNullable<Placement["settings"]>,
  current?: AgentDocState,
  fresh = false,
): AgentChange {
  const wasReadOnly = member.readOnly;
  const readOnly = settings.readOnly ?? wasReadOnly;
  member.readOnly = readOnly;
  const change = modelChange(settings, current?.model);
  if (!fresh && readOnly === wasReadOnly) {
    return change;
  }
  const baseTools = fresh ? member.tools : currentTools(member, current, "tools");
  const baseModelTools = fresh ? member.modelTools : currentTools(member, current, "modelTools");
  let tools: string[];
  let modelTools: string[];
  if (readOnly) {
    // Persist empty exclusions too: older read-only children recorded neither list.
    member.readOnlyExcluded = baseTools.filter(mutatingName);
    member.readOnlyExcludedModelTools = baseModelTools.filter(mutatingName);
    tools = baseTools.filter((name) => !mutatingName(name));
    modelTools = baseModelTools.filter((name) => !mutatingName(name));
  } else if (!fresh) {
    const legacyExclusions =
      member.readOnlyExcluded === undefined && member.readOnlyExcludedModelTools === undefined;
    const restore = (base: string[], currentList: string[], excluded?: string[]) =>
      orderedRestore(
        base,
        currentList,
        legacyExclusions ? base.filter(mutatingName) : (excluded ?? []),
      );
    tools = restore(member.tools, baseTools, member.readOnlyExcluded);
    modelTools = restore(member.modelTools, baseModelTools, member.readOnlyExcludedModelTools);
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
export type UsageTotals = { readonly costUsd: number; readonly totalTokens: number };
export type BeforeSubmission = { submissionId: number; key: string; keep?: boolean };
export type Run = RunLineage & {
  runId: number;
  conversationId: number;
  name: string;
  label?: string;
  anchorId: number;
  reporterId: number;
  status: "pending" | "running" | "stopping" | "answered" | "unanswered" | "aborted" | "failed";
  readOnly: boolean;
  handled: boolean;
  rootId?: number;
  context?: "fresh" | "fork";
  thinking?: ThinkingLevel;
  startedAt?: number;
  endedAt?: number;
  turns?: number;
  compactions?: number;
  submissionId?: number;
  answerEntryId?: number;
  reason?: string;
  predecessor?: number;
  successor?: number;
  drainingBefore?: true;
  pendingPlacement?: "fresh" | "move" | "attempted";
  hostSync?: SavedChildModelSync;
  // Null means a predecessor run has no current before-primary receipt; absence can be legacy.
  beforeSubmission?: BeforeSubmission | null;
  secondary?: Secondary[];
  yieldAborted?: true;
  usageEnd?: UsageTotals;
  usageOverlapped?: true;
};
export function runLineage({ model, cwd, changedFiles }: RunLineage): RunLineage {
  return {
    ...(model === undefined ? {} : { model }),
    ...(cwd === undefined ? {} : { cwd }),
    ...(changedFiles === undefined ? {} : { changedFiles: [...changedFiles] }),
  };
}

export function agentLineage({
  model,
  thinkingLevel,
  cwd,
}: AgentDocState): Pick<Run, "model" | "thinking" | "cwd"> {
  return {
    ...(model === undefined ? {} : { model: `${model.provider}/${model.modelId}` }),
    ...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }),
    ...(cwd === undefined ? {} : { cwd }),
  };
}

function successfulTurn(entry: Entry): boolean {
  return (
    entry.model?.some(
      (item) =>
        item.role === "assistant" &&
        item.isError !== true &&
        item.stopReason !== "error" &&
        item.stopReason !== "aborted",
    ) === true
  );
}

export async function runActivity(
  p: Pick<SubagentsDurablePrimitives, "AssistantEntry" | "CompactionEntry">,
  tx: Tx,
  run: Run,
  answerEntryId = run.answerEntryId,
): Promise<Pick<Run, "turns" | "compactions">> {
  const first = run.submissionId === undefined ? undefined : await tx.submission(run.submissionId);
  if (first?.entry === undefined || (answerEntryId === undefined && run.successor !== undefined)) {
    return {};
  }
  const query = {
    conversationId: run.conversationId,
    minEntryId: first.entry,
    ...(answerEntryId === undefined ? {} : { maxEntryId: answerEntryId }),
  };
  let turns = 0;
  let compactions = 0;
  let cursor: Cursor | undefined;
  do {
    const page = await tx.scanEntries(query, 64, cursor);
    for (const entry of page.items) {
      if (entry.kind === p.AssistantEntry.kind && successfulTurn(entry)) {
        turns++;
      } else if (entry.kind === p.CompactionEntry?.kind) {
        compactions++;
      }
    }
    cursor = page.next;
  } while (cursor !== undefined);
  return { turns, ...(p.CompactionEntry === undefined ? {} : { compactions }) };
}
export type Secondary = {
  submissionId: number;
  key: string;
  keep: boolean;
  sibling?: true;
  inherited?: true;
};
export function toolAllowlist(tools: readonly string[], namespaces?: readonly string[]): string[] {
  const allowed = new Set<string>();
  for (const name of [...tools, ...(namespaces ?? [])]) {
    if (name.length > 0 && name.length <= 200) {
      allowed.add(name);
    }
  }
  return [...allowed];
}

export function trackSecondary(run: Run, secondary: Secondary): void {
  run.secondary ??= [];
  run.secondary.push(secondary);
}
export type Member = {
  parentId: number;
  latestRunId: number;
  reviewGuidance?: { runId: number; taskId: number };
  name: string;
  label?: string;
  readOnly: boolean;
  tools: string[];
  modelTools: string[];
  toolNamespaces?: string[];
  forkedAt?: number;
  readOnlyExcluded?: string[];
  readOnlyExcludedModelTools?: string[];
};
export type PendingMessage = {
  operationId: number;
  content: string;
  origin?: MessageOrigin | undefined;
  keep: boolean;
  sibling?: true;
  beforePrimary?: true;
};
export type Group = {
  runs: Record<string, Run>;
  children: Record<string, { name: string; latestRunId: number; placementIncomplete?: true }>;
  claims: Record<string, string>;
  pendingMessages: Record<string, PendingMessage[]>;
  receipts: Record<string, Record<string, string | number | boolean | string[] | null>>;
};
const conversationDoc = {
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  checkpointWhen: (_value: object, _ops: readonly unknown[], info: { deltasSinceBase: number }) =>
    info.deltasSinceBase >= 32,
} as const;
export const groupDefinition = {
  ...conversationDoc,
  kind: `${NAME}.group`,
  initial: (): Group => ({ runs: {}, children: {}, claims: {}, pendingMessages: {}, receipts: {} }),
};
export function documents(p: SubagentsDurablePrimitives): Documents {
  return {
    group: p.defineDoc(groupDefinition),
    member: p.defineDoc<{ child?: Member }>({
      ...conversationDoc,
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
export function isRunActive(live: LiveRun | undefined, run: Run): boolean {
  if (live === undefined) {
    return false;
  }
  if (run.submissionId !== undefined && live.inputs.includes(run.submissionId)) {
    return true;
  }
  return (run.secondary ?? []).some((entry) => live.inputs.includes(entry.submissionId));
}
export async function handle(
  api: Pick<Invocation, "conversation">,
  id: number,
  context: DurableContext,
): Promise<ConversationHandle> {
  const result = await api.conversation(id, context);
  if (result === undefined) {
    throw new Error(`Missing conversation ${id}`);
  }
  return result;
}
export function assistantText({ content }: { content: string | Assistant["content"] }): string {
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text ?? ""] : [])).join("\n");
}
export function entryText(entry: Entry | undefined, conversationId: number): string {
  if (entry?.conversationId !== conversationId) {
    throw new Error("Missing assistant entry in this conversation");
  }
  const message = entry.model?.find((item) => item.role === "assistant");
  if (message === undefined) {
    throw new Error("Entry has no assistant message");
  }
  return assistantText(message);
}

function isCompletedStopReason(stopReason: string | undefined): boolean {
  return stopReason === undefined || stopReason === "stop" || stopReason === "length";
}

export function completedAssistantText(
  entry: Entry | undefined,
  conversationId: number,
): string | undefined {
  if (entry?.conversationId !== conversationId) {
    return undefined;
  }
  const message = entry.model?.find(
    (item) =>
      item.role === "assistant" && item.isError !== true && isCompletedStopReason(item.stopReason),
  );
  if (message === undefined) {
    return undefined;
  }
  return assistantText(message);
}

export {
  hasVisibleText,
  LAST_MESSAGE_PAGE_LIMIT,
  MAX_WORKING_ON_LENGTH,
  safeLabel,
  sendContentProblem,
};

export function pageBytes(
  bytes: Uint8Array,
  args: { offset?: number; endOffset?: number; length?: number },
): { offset: number; endOffset: number; length: number; text: string } {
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
    text: utf8Decoder.decode(bytes.subarray(start, end)),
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
  const requested = args.offset ?? 0;
  if (!Number.isSafeInteger(requested) || requested < 0) {
    throw new Error(`Invalid offset ${requested}: offset must be a non-negative integer`);
  }
  const limit = args.limit ?? LAST_MESSAGE_PAGE_LIMIT;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > LAST_MESSAGE_PAGE_LIMIT) {
    throw new Error(
      `Invalid limit ${limit}: limit must be an integer between 1 and ${LAST_MESSAGE_PAGE_LIMIT}`,
    );
  }
  const offset = Math.min(requested, length);
  const page = sliceUtf16Page(value, offset, limit);
  const truncated = page.endOffset < length;
  return {
    ...page,
    length,
    truncated,
    ...(truncated ? { nextOffset: page.endOffset } : {}),
  };
}
