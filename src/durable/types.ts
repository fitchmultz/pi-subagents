import type * as schema from "@earendil-works/pi-schema";
import type { Attachment } from "../pi-intercom/types.ts";
import type { MessageOrigin } from "../shared/message-origin.ts";
import type { SubagentsPeerCapabilities } from "./peer-contract.ts";

type Described = { readonly description?: string };
export type SchemaPrimitives = Pick<typeof schema, "equal" | "obj" | "opt" | "union"> & {
  arr: <T>(item: schema.Schema<T>) => schema.Schema<T[]>;
  bool: (options?: Described) => schema.Schema<boolean>;
  int: (bounds?: { minimum?: number; maximum?: number } & Described) => schema.Schema<number>;
  str: (options?: { minLength?: number; pattern?: string } & Described) => schema.Schema<string>;
  lit: <const V extends string>(value: V, options?: Described) => schema.Schema<V>;
  oneOf: <const V extends readonly string[]>(
    values: V,
    options?: Described,
  ) => schema.Schema<V[number]>;
  checkValue: (shape: schema.Schema, value: unknown) => string | undefined;
};
export type AgentToolFilter =
  | readonly string[]
  | { readonly remove?: readonly string[]; readonly add?: readonly string[] };
export type ReasoningPersistence = "standard" | "persistent";
export type AgentDocState = {
  model?: AgentChange["model"];
  thinkingLevel?: ThinkingLevel;
  persistence?: ReasoningPersistence;
  renewPersistentDeadline?: boolean;
  cwd?: string;
  tools?: AgentToolFilter;
  modelTools?: AgentToolFilter;
};

// Only the common 1.12 surface used by the engine. The host owns the opaque context,
// branded numeric IDs, task definitions, and (importantly) the signal token registry.
export type DurableContext = { readonly abortSignal?: AbortSignal | undefined };
// Preserve method bivariance for native task ID and context brands, then expose
// the methods as a structural type with no class instance at the binding edge.
declare abstract class GenerationTaskMethods {
  abstract abortTask(id: number, context: DurableContext): Promise<"marked" | "terminal">;
  abstract waitForTask(id: number, context: DurableContext): Promise<unknown>;
}
export type GenerationHarness = Pick<GenerationTaskMethods, keyof GenerationTaskMethods>;
export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ToolNamespace = { name: string; description: string; instructions?: string };
export type AgentTool = {
  readonly name: string;
  readonly scope?: "main";
  readonly namespace?: { readonly name: string } | undefined;
};
export type AgentExtension = {
  readonly name: string;
  readonly namespace?: { readonly name: string } | undefined;
  readonly tools?: readonly AgentTool[] | undefined;
};
export type ModelReference = { readonly provider: string; readonly modelId: string };
export type AgentChange = {
  model?: ModelReference;
  thinkingLevel?: ThinkingLevel;
  cwd?: string;
  extensions?: readonly AgentExtension[];
  tools?: readonly AgentTool[];
  modelTools?: readonly AgentTool[];
};
export type Agent = Required<Pick<AgentChange, "extensions" | "tools" | "thinkingLevel">> &
  Pick<AgentChange, "cwd" | "model"> & {
    callable: readonly AgentTool[];
    deferred: readonly AgentTool[];
  };
export type RunLineage = {
  model?: string;
  cwd?: string;
  changedFiles?: string[];
};
export type Doc<T> = { readonly definition: { readonly kind: string; initial: () => T } };
export type SignalKey<T> = { readonly signal: string; readonly key: string; readonly "~value"?: T };
export type SignalToken<T> = {
  readonly name: string;
  readonly version: number;
  key: (key: string) => SignalKey<T>;
};
export type SignalResult = "delivered" | "duplicate" | "closed" | "invalid" | "not_found";
export type Submission = {
  id: number;
  conversationId: number;
  readonly requestId?: string;
  readonly notify?: { readonly taskId: number; readonly key: string };
  type: "input" | "write" | "continue";
  entry?: number;
} & (
  | { status: "queued" | "placed" }
  | { status: "done"; answer?: number }
  | { status: "unanswered"; reason: string; detail?: Json }
);
export type SubmissionSettlement =
  | { readonly status: "done"; readonly answer: number }
  | { readonly status: "unanswered"; readonly reason: string; readonly detail?: Json };
type InputFields = {
  content:
    | string
    | readonly (
        | { type: "text"; text: string }
        | {
            type: "audio" | "image" | "video" | "document";
            mimeType: string;
            blobRef: `sha256-${string}`;
            sha256: string;
            size: number;
            data?: never;
            source?: never;
          }
        | { type: "image" | "audio"; data: string; mimeType: string }
        | ({ type: "video" | "document"; mimeType: string } & (
            | { data: string }
            | { source: object }
          ))
      )[];
  entry?: { kind: string; data?: Json; origin?: MessageOrigin };
};
export type InputNotice = {
  kind: "report";
  label: string;
  text: string;
  conversation: string;
  outcome: "answered" | "failed" | "stopped";
  body: string;
  usage?: string;
  failure?: { readonly reason: string; readonly detail?: string };
} & RunLineage;
export type SubmissionDraft =
  | (InputFields & {
      type: "input";
      requestId: string;
      whenBusy: "steer";
      whenIdle?: "reject";
      onAbort?: "keep" | "withdraw";
      notify?: { taskId: number; key: string };
    })
  | {
      type: "continue";
      requestId?: string;
      notify?: { taskId: number; key: string };
    };
export interface ConversationHandle {
  readonly id: number;
  admit: (tx: Tx, input: SubmissionDraft) => Promise<number>;
}
export type Conversation = { id: number; owner?: { conversationId: number; taskId: number } };
export type Entry = {
  id: number;
  conversationId: number;
  kind: string;
  byTaskId?: number;
  data?: Json;
  model?: readonly {
    role: string;
    content: string | readonly { type: string; text?: string }[];
    isError?: boolean;
    stopReason?: string;
  }[];
};
export type EntryToken = { readonly kind: string };
export type EntryQuery = {
  conversationId: number;
  maxEntryId?: number;
  minEntryId?: number;
  order?: "ascending" | "descending";
};
export type Cursor = Readonly<Record<string, Json>>;
export type Page = { items: readonly Entry[]; next?: Cursor };
export type TaskOptions = {
  ownership: { kind: "conversation" };
  conversationId: number;
  background: true;
};
export type ConversationOptions = { ownership: { kind: "task"; taskId: number } };
export type DocumentWatch<T> = {
  readonly value: Readonly<T>;
  start: (
    listener: (
      call:
        | { readonly kind: "value"; readonly value: Readonly<T> }
        | { readonly kind: "failed"; readonly error: unknown },
    ) => Promise<void>,
  ) => void;
  stop: () => Promise<unknown>;
  readonly closed: Promise<unknown>;
};
export interface Tx {
  doc: <T extends object>(token: Doc<T>, id: number) => Promise<T>;
  conversation: (id: number) => Promise<Conversation | undefined>;
  createConversation: (options: ConversationOptions) => Promise<Conversation>;
  forkConversation: (
    parent: number,
    at: number,
    options: ConversationOptions,
  ) => Promise<Conversation>;
  createTask: <I, S extends Phase>(
    task: Task<I, S>,
    input: NoInfer<I>,
    options: TaskOptions,
  ) => Promise<number>;
  submission: (id: number) => Promise<Submission | undefined>;
  settleSubmission: (id: number, settlement: SubmissionSettlement) => void;
  signal: <T>(
    taskId: number,
    token: SignalToken<T>,
    key: string,
    value: NoInfer<T>,
  ) => Promise<SignalResult>;
  entry: (token: EntryToken, id: number) => Promise<Entry | undefined>;
  scanEntries: (query: EntryQuery, limit: number, cursor?: Cursor) => Promise<Page>;
  appendEntry?: (conversationId: number, entry: { kind: string; data: Json }) => Promise<Entry>;
}
export interface Reader {
  snapshot: <T extends object>(
    token: Doc<T>,
    id: number,
    context: DurableContext,
  ) => Promise<Readonly<T> | undefined>;
}
export interface HookApi extends Reader {
  readonly conversationId: number;
}
export interface Invocation extends Reader {
  readonly conversationId: number;
  readonly taskId: number;
  now: () => number;
  conversation: (id: number, context: DurableContext) => Promise<ConversationHandle | undefined>;
  watchDoc: <T extends object>(
    token: Doc<T>,
    conversationId: number,
    context: DurableContext,
  ) => Promise<DocumentWatch<T> | undefined>;
}
export interface ModelCatalog {
  getModel: (provider: string, id: string) => { readonly reasoning: boolean } | undefined;
}

export interface ToolExecutionApi extends Invocation {
  readonly callId: string;
  readonly caller?: "model" | "tools";
  readonly models?: ModelCatalog;
  readonly env?: { readonly cwd: string } | undefined;
  agent: (context: DurableContext) => Promise<Agent>;
  details?: (value: Json, context: DurableContext) => Promise<void>;
  commit: <T>(change: (tx: Tx) => Promise<T>, context: DurableContext) => Promise<T>;
  memo: {
    <T extends Json>(key: string, context: DurableContext): Promise<T | undefined>;
    <T extends Json>(key: string, value: T, context: DurableContext): Promise<T>;
  };
}
export type ToolExecutionResult = {
  output: { type: "text"; text: string }[];
  details: Json;
  isError?: boolean;
};
export type Tool<T = unknown, Api = ToolExecutionApi> = AgentTool & {
  description: string;
  replay: "safe";
  parameters: schema.Schema;
  direct?: true;
  subject?: (
    args: T,
    outcome?: { readonly structuredOutput?: unknown; readonly details?: unknown },
  ) => Record<string, unknown>;
  execute: (args: T, api: Api, context: DurableContext) => Promise<ToolExecutionResult>;
};
export type Phase = { phase: string };
export type Next<S> =
  | { status: "running"; checkpoint: S }
  | { status: "terminal"; outcome: { status: "completed"; result: Json } | { status: "aborted" } }
  | { status: "waiting"; checkpoint: S; on: number[]; policy: "allSettled" }
  | { status: "sleeping"; checkpoint: S; signals: SignalKey<unknown>[] };
export interface TaskRuntime<S> extends Invocation {
  readonly signal?: AbortSignal;
  commit: (
    change: (tx: Tx) => Next<S> | undefined | Promise<Next<S> | undefined>,
    context: DurableContext,
  ) => Promise<void>;
  readSignal: <T>(
    token: SignalToken<T>,
    key: string,
    context: DurableContext,
  ) => Promise<{ kind: "value"; value: T } | { kind: "expired" } | undefined>;
}
export type PhaseHandler<I, S, P = S> = (
  task: { input: I; state: { checkpoint: P } },
  runtime: TaskRuntime<S>,
  context: DurableContext,
) => Promise<void>;
export type TaskDefinition<I, S extends Phase> = {
  name: string;
  version: number;
  initial: (input: I) => S;
  phases: { [K in S["phase"]]: PhaseHandler<I, S, Extract<S, { phase: K }>> };
  abort: PhaseHandler<I, S>;
};
export type Task<I, S extends Phase> = { definition: TaskDefinition<I, S> };
export type TaskToken = { readonly definition: { readonly name: string } };
export type Assistant = { content: readonly { type: string; text?: string }[] };
export type ToolCall = {
  name: string;
  arguments: Record<string, unknown>;
  parent?: { taskId: number; callId: string };
};
export type HookHandlers = {
  beforeTool?: (
    call: ToolCall,
    api: HookApi,
    context: DurableContext,
  ) => Promise<{ block: string } | undefined>;
  afterResponse?: (
    message: { readonly stopReason: string },
    api: HookApi & { readonly taskId: number } & Partial<Pick<GenerationHarness, "waitForTask">>,
    context: DurableContext,
  ) => Promise<void>;
  onRetryExhausted?: (
    failure: { readonly attempt: number; readonly reason: "model_error" | "interrupted" },
    api: HookApi & { readonly taskId: number },
    context: DurableContext,
  ) => Promise<{ readonly retry: true } | undefined>;
};
export type HookRegistration = { task: string; handlers: HookHandlers };
export type PromptSection<
  Input = {
    conversationId: number;
    read: Reader;
    agent?: { readonly tools: readonly { readonly name: string }[] };
  },
> = {
  key: string;
  tag?: boolean;
  render: (input: Input, context: DurableContext) => Promise<string | undefined>;
};
// The registry retains the task definition, but only its host can invoke
// callbacks with the branded API and prompt input that it created.
type RegisteredTask = {
  readonly definition: {
    readonly name: string;
    readonly version: number;
    readonly initial: unknown;
    readonly phases: Readonly<Record<string, unknown>>;
    readonly abort: unknown;
  };
};
export type DurableExtension = {
  readonly name: string;
  readonly namespace?: ToolNamespace;
  readonly tools: readonly Tool<never, never>[];
  readonly tasks: readonly RegisteredTask[];
  readonly hooks: readonly HookRegistration[];
  readonly sections: readonly PromptSection<never>[];
};
export type DocDefinition<T> = {
  kind: string;
  version: number;
  scope: "conversation";
  history: "latest";
  fork: "initial";
  initial: () => T;
  checkpointWhen: (
    value: Readonly<T>,
    ops: readonly unknown[],
    info: { deltasSinceBase: number },
  ) => boolean;
};
export type LiveRun = {
  first?: number;
  inputs: number[];
  taskId?: number;
  yield?: { readonly answer: number; readonly tasks: readonly number[] };
};
export type InboxItem = {
  readonly id: number;
  readonly mode: string;
  readonly reserved?: unknown;
};
export type DurableUsageBucket = {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly totalTokens: number;
  readonly cost: { readonly total: number };
};
export type DurableUsageState = {
  readonly models: Readonly<Record<string, DurableUsageBucket>>;
  readonly tools: Readonly<Record<string, DurableUsageBucket>>;
};
export interface SubagentsDurablePrimitives {
  defineExtension: (extension: DurableExtension) => DurableExtension;
  defineTool: <T>(tool: Tool<T> & { parameters: schema.Schema<T> }) => Tool<T>;
  defineDoc: <T extends object>(definition: DocDefinition<T>) => Doc<T>;
  defineSignal: <T>(definition: {
    name: string;
    version: number;
    schema: schema.Schema<T>;
  }) => SignalToken<T>;
  defineTask: <I, S extends Phase>(definition: TaskDefinition<I, S>) => Task<I, S>;
  hook: (task: TaskToken, handlers: HookHandlers) => HookRegistration;
  section: (key: string, render: PromptSection["render"], options: { tag: true }) => PromptSection;
  configure: (tx: Tx, id: number, change: AgentChange) => Promise<void>;
  readonly LiveDoc: Doc<{ run?: LiveRun }>;
  readonly UsageDoc?: Doc<DurableUsageState> | undefined;
  readonly InboxDoc: Doc<{ items: InboxItem[] }>;
  readonly AgentDoc: Doc<AgentDocState>;
  readonly AssistantEntry: EntryToken;
  readonly SystemEntry?: EntryToken;
  readonly CompactionEntry?: EntryToken;
  readonly ToolTask: TaskToken;
  readonly GenerationTask: TaskToken;
  readonly SubmissionSettled: SignalToken<Submission>;
}
type ExternalDeviceInput = { device?: string; conversationId?: number };
type ExternalLastInput = ExternalDeviceInput & { exact?: boolean; offset?: number; limit?: number };
type ExternalSendInput = ExternalDeviceInput & {
  message: string;
  exact?: boolean;
  attachments?: readonly Attachment[];
};
type ExternalBatchInput = { operationId: number; conversationId: number; to: string[] };
// Echo each requested target in order, even if multiple aliases resolve to the same peer.
type ExternalBatchRow = { to: string; recipient?: string } & Record<string, Json>;
export type ExternalLastBatchRow = ExternalBatchRow & { ok: boolean; skipped?: boolean };
export type ExternalTransport = {
  list?: (
    input: {
      device?: string;
      group?: string;
      resolveTarget?: string;
      scope?: "project" | "all";
      children?: boolean;
      firstMatch?: boolean;
      conversationId?: number;
    },
    context: DurableContext,
  ) => Promise<Json>;
  last?: (
    input: ExternalLastInput & { to: string; entryId?: string },
    context: DurableContext,
  ) => Promise<Json>;
  lastBatchFirstReply?: true;
  lastBatch?: (
    input: ExternalLastInput & ExternalBatchInput & { firstReply?: boolean },
    context: DurableContext,
    /** Exhaustive reads may report each settled row once. The final results remain authoritative. */
    onProgress?: (row: ExternalLastBatchRow) => void,
  ) => Promise<{ results: ExternalLastBatchRow[] }>;
  claim?: (
    input: { workingOn: string; conversationId?: number },
    context: DurableContext,
  ) => Promise<Json>;
  status?: (
    context: DurableContext,
    input?: { scope?: "project" | "all"; device?: string; conversationId?: number },
  ) => Promise<Json>;
  sendMessage?: (
    input: ExternalSendInput & { to: string; operationId?: number; messageId?: string },
    context: DurableContext,
  ) => Promise<Json>;
  sendBatch?: (
    input: ExternalSendInput & ExternalBatchInput,
    context: DurableContext,
  ) => Promise<{
    results: (ExternalBatchRow & {
      accepted: boolean;
      delivered?: boolean;
      queued?: boolean;
      deliveryUnknown?: true;
    })[];
  }>;
  send: (
    input: { operationId: number; conversationId: number; to: string; message: string },
    context: DurableContext,
  ) => Promise<Json>;
};
export type HostLocationAdapter = {
  readonly prepare: (
    input: { readonly parentConversationId: number; readonly cwd: string },
    context: DurableContext,
  ) => Promise<Json>;
  readonly apply: (
    input: { readonly conversationId: number; readonly target: Json },
    context: DurableContext,
  ) => Promise<void> | Promise<string | undefined>;
};
export type ResolvedModel = {
  readonly model: ModelReference;
  readonly suffix?: ThinkingLevel | undefined;
  readonly target?: { readonly reasoning: boolean } | undefined;
};
export type SubagentsHostAdapters = {
  externalTransport?: ExternalTransport;
  /** The configured effort to use when switching to this model without a suffix or override. */
  modelThinkingLevel?: (provider: string, modelId: string) => ThinkingLevel | undefined;
};
export type ChildRegistration = {
  readonly runId: number;
  readonly conversationId: number;
  readonly name: string;
  readonly label?: string | undefined;
  readonly model?: ModelReference | undefined;
  readonly thinking?: ThinkingLevel | undefined;
  readonly persistence?: ReasoningPersistence | undefined;
  readonly renewPersistentDeadline?: boolean | undefined;
  readonly tools?: readonly string[] | undefined;
  readonly forkedAt?: number | undefined;
  readonly location?: Json | undefined;
};
export type ChildModelSync = {
  readonly conversationId: number;
  readonly model?: ModelReference | undefined;
  readonly thinking?: ThinkingLevel | undefined;
  readonly persistence?: ReasoningPersistence | undefined;
  readonly renewPersistentDeadline?: boolean | undefined;
  readonly tools?: readonly string[] | undefined;
};
export type SubagentsDurableOptions = Partial<
  Pick<
    SubagentsPeerCapabilities,
    "toolNames" | "namespace" | "direct" | "mainToolScope" | "locationPolicy"
  >
> &
  SubagentsHostAdapters & {
    host?: "durable" | "roam";
    /** Return the current Harness for the session running this extension, for run-specific Stop. */
    harness?: () => GenerationHarness | undefined;
    inputDraft?: (notice: InputNotice) => InputFields;
    mainOnlyTools?: readonly string[];
    moveLocation?: (tx: Tx, conversationId: number, cwd: string) => void | Promise<void>;
    hostLocation?: HostLocationAdapter;
    /** Register a newly created child conversation with the host (best-effort after creation). */
    registerChild?: (child: ChildRegistration, context: DurableContext) => Promise<void>;
    /** Synchronize a child conversation's model/thinking with the host after continuation changes. */
    syncChildModel?: (change: ChildModelSync, context: DurableContext) => Promise<void>;
    /** Resolve an explicit tool choice and make it available to Durable before configuring the child. */
    resolveModel?: (
      requested: ModelReference,
      context: DurableContext,
      models: ModelCatalog | undefined,
    ) => Promise<ResolvedModel>;
    /** Retry host model recovery before submission, checking the inherited model when there is no override. */
    prepareModels?: (
      inheritedFrom: number | undefined,
      context: DurableContext,
      models: ModelCatalog | undefined,
    ) => Promise<void>;
    hostAdapters?: () => SubagentsHostAdapters | undefined;
  };
