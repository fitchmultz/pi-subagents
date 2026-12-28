import type {
  AgentChange,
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
export const edits = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);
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

export function agentSettings(member: Member, settings: Settings): AgentChange {
  member.readOnly = settings.readOnly ?? member.readOnly;
  const allowed = (name: string) => !member.readOnly || !edits.has(name);
  return {
    tools: member.tools.filter(allowed).map((name) => ({ name })),
    modelTools: member.modelTools.filter(allowed).map((name) => ({ name })),
    ...(settings.model === undefined ? {} : { model: modelRef(settings.model) }),
    ...(settings.thinking === undefined ? {} : { thinkingLevel: settings.thinking }),
  };
}
export type UsageTotals = { readonly costUsd: number; readonly totalTokens: number };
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
  checkpoint?: Fence;
  lastErrorCheckpointEntryId?: number;
  usageEnd?: UsageTotals;
  usageOverlapped?: true;
};
export type Member = {
  parentId: number;
  latestRunId: number;
  name: string;
  label?: string;
  readOnly: boolean;
  tools: string[];
  modelTools: string[];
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
  const run = id === undefined ? undefined : group.runs[id];
  if (run === undefined) {
    throw new Error("Unknown runId in this group");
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
  let end = Math.min(bytes.length, args.endOffset ?? bytes.length, start + (args.length ?? 16_384));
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
