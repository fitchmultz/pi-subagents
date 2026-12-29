import { sliceUtf16Page } from "../shared/utf16-page.ts";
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
  EntryQuery,
  HookApi,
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
export const YIELD_REVIEW_MEMO = `${NAME}.yieldReview`;
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export const utf8 = new TextEncoder();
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
    target: exact ?? catalog?.getModel(provider, id),
  };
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
export type Fence = { checkpointId: number; runId: number; key: string };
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
  judgeCheckpoints?: { checkpointId: number; stage: "yield" | "afterTools"; model?: string }[];
  judgeUnavailable?: string;
  overseerNotes?: string[];
  submissionId?: number;
  answerEntryId?: number;
  reason?: string;
  predecessor?: number;
  successor?: number;
  drainingBefore?: true;
  checkpoint?: Fence;
  lastErrorCheckpointEntryId?: number;
  secondary?: Secondary[];
  yieldAborted?: true;
  corrections?: number[];
  pendingCorrection?: PendingCorrection;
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
export type PendingCorrection = {
  prompt: string;
  checkpointId: number;
  submissionId: number;
  answer?: number;
};
export type Secondary = {
  submissionId: number;
  key: string;
  keep: boolean;
  inherited?: true;
};
export function trackSecondary(run: Run, secondary: Secondary): void {
  run.secondary ??= [];
  run.secondary.push(secondary);
}
export function trackCorrection(run: Run, submissionId: number): void {
  run.corrections ??= [];
  if (!run.corrections.includes(submissionId)) {
    run.corrections.push(submissionId);
  }
}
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
  receipts: Record<string, Record<string, string | number | boolean | string[]>>;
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
export function activeCheckpoint(group: Readonly<Group>, run: Run): Fence | undefined {
  const fence = run.checkpoint;
  return run.status === "running" && fence?.runId === run.runId && isLatest(group, run)
    ? fence
    : undefined;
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
export async function yieldReviewing(tx: Tx, live: LiveRun | undefined): Promise<boolean> {
  const taskId = live?.taskId;
  if (taskId === undefined) {
    return false;
  }
  return (await tx.task(taskId))?.memos?.[YIELD_REVIEW_MEMO] === true;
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
export function assistantText(answer: Assistant): string {
  return answer.content
    .flatMap((block) => (block.type === "text" ? [block.text ?? ""] : []))
    .join("\n");
}
export function failed(entry: Entry): boolean {
  return (
    entry.model?.some((message) => message.role === "toolResult" && message.isError === true) ===
    true
  );
}
export async function* newestFirst(
  api: Pick<HookApi, "entries">,
  context: DurableContext,
  query: Omit<EntryQuery, "conversationId">,
): AsyncGenerator<Entry, void, void> {
  let cursor: Cursor | undefined;
  do {
    const page = await api.entries(query, 64, cursor, context);
    yield* page.items;
    cursor = page.next;
  } while (cursor !== undefined);
}
export async function toolErrorEvidence(
  p: Pick<SubagentsDurablePrimitives, "ToolResultEntry">,
  api: Pick<HookApi, "entries">,
  context: DurableContext,
  first: number | undefined,
): Promise<number[]> {
  const errors: number[] = [];
  if (first === undefined) {
    return errors;
  }
  for await (const entry of newestFirst(api, context, { minEntryId: first })) {
    if (entry.kind === p.ToolResultEntry.kind && failed(entry)) {
      errors.push(entry.id);
    }
  }
  return errors.reverse();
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
  const offset = args.offset ?? 0;
  if (offset > length) {
    throw new Error(`Offset ${offset} exceeds reply length ${length} (valid offsets 0-${length})`);
  }
  const page = sliceUtf16Page(value, offset, args.limit ?? 16_384);
  const truncated = page.endOffset < length;
  return {
    ...page,
    length,
    truncated,
    ...(truncated ? { nextOffset: page.endOffset } : {}),
  };
}
