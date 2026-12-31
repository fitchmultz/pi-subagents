// Roam supplies these modules to Chord. Only the repository's checks use this
// slice of the peer API; the published facets resolve the host's declarations.
declare module "@earendil-works/pi-roam/v1" {
  import type { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
  import type { Extension as DurableExtension } from "@earendil-works/pi-roam/v1/worker";
  import type { Schema, Static } from "@earendil-works/pi-schema";
  export { arr, bool, equal, lit, obj, opt, union, type Static } from "@earendil-works/pi-schema";
  export type SessionId = string & { readonly session: unique symbol };
  export type WorkspaceId = string & { readonly workspace: unique symbol };
  export type PluginName = string & { readonly plugin: unique symbol };
  export type Context = {
    readonly abortSignal?: AbortSignal | undefined;
    readonly telemetry: object;
    readonly value: unknown;
  };
  export type PiRoamPrincipal = { readonly kind: string };
  export type Ctx<P> = Context & {
    readonly principal: P;
    get: <M extends LocalMembers>(
      local: Local<M>,
      params: object,
    ) => Promise<LocalImplementation<M>>;
  };
  export type Registry<C, V> = {
    readonly kind: "registry";
    readonly name: string;
    readonly version: number;
    readonly "~types"?: (contribution: C) => V;
  };
  export type NativeWatchable<T> = {
    readonly value: T;
    watch: (context: Context) => Promise<{ readonly value: T; stop: () => Promise<void> }>;
  };
  export const TypedPath: Schema<string>;
  export function resolvedPath(folder: string, relative: string): string | undefined;
  export function until<T>(
    source: NativeWatchable<T>,
    done: (value: T) => boolean,
    context: Context,
  ): Promise<T>;
  export function untilAborted(context: Context): Promise<void>;
  export type Entry<D> = { readonly kind: string; readonly "~data"?: D };
  export type MessageData = {
    readonly namespace: string;
    readonly key: string;
    readonly params: (string | boolean | number | null)[];
  };
  type Args<V> = V extends (...args: infer A) => string ? A : [];
  export type Translator<M> = {
    <K extends keyof M & string>(key: K, ...args: Args<M[K]>): string;
    render: (message: MessageData) => string;
  };
  type Catalog = Record<string, string | ((...args: never[]) => string)>;
  export type Translation = {
    readonly namespace: string;
    readonly locale: string;
    readonly messages: Catalog;
  };
  export type Messages<M> = Translator<M> & {
    message: <K extends keyof M & string>(key: K, ...args: Args<M[K]>) => MessageData;
    readonly translations: readonly Translation[];
  };
  export const Translations: { readonly name: "chord.translations" };
  export function formatNumber(value: number): string;
  export function forbidden(message: string): Error;
  export function reportError(message: string, error: unknown, context?: Context): void;
  export function isChordError(error: unknown, code?: "released"): error is Error;
  export function int(bounds?: { min?: number; max?: number }): Schema<number>;
  export function str<T extends string = string>(options?: {
    min?: number;
    pattern?: string;
  }): Schema<T>;
  export function nul(): Schema<null>;
  export function oneOf<const V extends string[]>(...values: V): Schema<V[number]>;
  export function checkValue(shape: Schema, value: unknown): string | undefined;
  export function described<S extends Schema>(schema: S, text: string): S;

  export type Method<I extends Schema, O extends Schema> = {
    readonly kind: "method";
    readonly input: I;
    readonly output: O;
  };
  export function method<I extends Schema, O extends Schema>(input: I, output: O): Method<I, O>;
  type Keyed<S extends Schema> = { readonly kind: "keyed"; readonly schema: S };
  export function keyed<S extends Schema>(schema: S): Keyed<S>;
  export type StateFields = Readonly<Record<string, Schema>>;
  export type Methods = Readonly<Record<string, Method<Schema, Schema>>>;
  type LocalMembers = Readonly<Record<string, Method<Schema, Schema> | Keyed<Schema>>>;
  type Local<M extends LocalMembers> = { readonly members: M };
  type Document<S extends Schema> = { readonly schema: S };
  type KeyedHandle<T> = {
    at: (key: string) => NativeWatchable<T>;
    get: (key: string, context: Context) => Promise<T | undefined>;
    retire: (key: string, context: Context) => Promise<void>;
  };
  export type Calls<M> = {
    [K in keyof M]: M[K] extends Method<infer I, infer O>
      ? (input: Static<I>, context: Ctx<PiRoamPrincipal>) => Promise<Static<O>>
      : never;
  };
  type LocalImplementation<M extends LocalMembers> = {
    [K in keyof M]: M[K] extends Keyed<infer S> ? KeyedHandle<Static<S>> : Calls<M>[K];
  };
  export type Self = {
    document: <S extends Schema>(declaration: Document<S>) => KeyedHandle<Static<S>>;
    get: <M extends LocalMembers>(local: Local<M>, params: object) => LocalImplementation<M>;
    derive: <T, U>(
      sources: readonly [NativeWatchable<T>],
      derive: (values: readonly [T]) => U,
    ) => NativeWatchable<U>;
    tx: <T>(
      change: (tx: {
        draft: <D>(document: KeyedHandle<D>, key: string) => Promise<D>;
        check: (check: () => void) => void;
      }) => Promise<T>,
      context: Context,
    ) => Promise<T>;
  };
  export type FacetHost = {
    serve: <M extends LocalMembers>(
      local: Local<M>,
      setup: (params: object, self: Self) => LocalImplementation<M>,
    ) => void;
  };
  type TickFields = Readonly<Record<string, { readonly gives: readonly string[] }>>;
  export type ThingContract = {
    readonly state: StateFields;
    readonly methods: Methods;
    readonly ticks: TickFields;
  };
  export type ThingKind<
    I = unknown,
    C extends ThingContract = ThingContract,
    N extends string = string,
  > = {
    readonly kind: "thing";
    readonly name: N;
    readonly "~input"?: I;
    readonly contract: C;
  };
  export type ThingInterface<C extends ThingContract = ThingContract, N extends string = string> = {
    readonly kind: "interface";
    readonly name: N;
    readonly contract: C;
  };
  export type IdOf<K extends ThingKind | ThingInterface> = string & { readonly thing: K["name"] };
  export type RemoteContract<F extends StateFields, C extends ThingContract> = {
    readonly params: F;
    readonly contract: C;
  };
  export type StateValues<S extends StateFields> = { [K in keyof S]: Static<S[K]> };
  type ReferenceState =
    | { readonly kind: "loading" }
    | { readonly kind: "live" }
    | { readonly kind: "failed"; readonly cause: unknown; readonly retryAt: number | undefined }
    | { readonly kind: "ended"; readonly error: Error };
  type Members<C extends ThingContract> = {
    readonly [K in keyof C["state"]]: NativeWatchable<Static<C["state"][K]>>;
  } & Calls<C["methods"]>;
  type Tick<C extends ThingContract> = keyof C["ticks"] & string;
  export type Reference<C extends ThingContract> = {
    readonly state: NativeWatchable<ReferenceState>;
    readonly granted: ReadonlySet<Tick<C> | (keyof Members<C> & string)>;
    readonly "~contract"?: C;
    readonly retry: () => void;
    readonly release: () => void;
  } & Partial<Members<C>>;
  export type PlainReference<C extends ThingContract> = Reference<C> &
    Required<Pick<Members<C>, keyof C["state"] & keyof Members<C>>>;
  type Given<C extends ThingContract, N extends string, Seen extends string = never> =
    N extends Tick<C>
      ? N extends Seen
        ? never
        : Given<C, C["ticks"][N]["gives"][number], Seen | N>
      : N;
  type Common<C extends ThingContract, N extends string, All = Given<C, N>> = Exclude<
    All,
    N extends string ? Exclude<All, Given<C, N>> : never
  >;
  type Granted<C extends ThingContract, T extends readonly string[]> = T extends readonly [
    infer N extends string,
    ...infer Rest extends readonly string[],
  ]
    ? Common<C, N> | Granted<C, Rest>
    : never;
  type Guaranteed<
    C extends ThingContract,
    T extends readonly string[],
    All = Granted<C, T>,
  > = Exclude<All, T extends readonly string[] ? Exclude<All, Granted<C, T>> : never>;
  export function withTicks<
    C extends ThingContract,
    const T extends readonly [Tick<NoInfer<C>>, ...Tick<NoInfer<C>>[]],
  >(
    reference: Reference<C> | undefined,
    ...ticks: T
  ): (Reference<C> & Required<Pick<Members<C>, Guaranteed<C, T> & keyof Members<C>>>) | undefined;

  export function plugin<const P extends string>(
    name: P,
  ): {
    readonly name: PluginName;
    registry: <I, O>(short: string, options: { version: number }) => Registry<I, O>;
    messages: <M extends Catalog>(catalogs: { en: M; de?: NoInfer<M> }) => Messages<M>;
    entry: <D>(short: string) => Entry<D>;
    id: <const S extends string>(short: S) => `${P}.${S}`;
    thing: <const N extends string, I extends Schema, C extends ThingContract>(
      short: N,
      options: C & { readonly input: I },
    ) => ThingKind<Static<I>, C, `${P}.${N}`>;
    document: <S extends Schema>(
      short: string,
      options: {
        readonly schema: S;
        readonly version: number;
        readonly keyed: true;
        readonly persist: true;
        readonly initial: () => NoInfer<Static<S>>;
        readonly checkpointWhen: () => boolean;
      },
    ) => Document<S>;
    local: <M extends LocalMembers>(
      short: string,
      options: { readonly version: number; readonly params: object; readonly members: M },
    ) => Local<M>;
  };
  export interface FacetSelf {
    contribute: {
      (
        registry: typeof HarnessPlugins,
        value: readonly DurableExtension[] | NativeWatchable<readonly DurableExtension[]>,
      ): void;
      (registry: typeof Translations, value: readonly Translation[]): void;
    };
  }
  export interface StoreSelf extends FacetSelf {
    registry: <C, V>(registry: Registry<C, V>) => NativeWatchable<V>;
    writable: <T>(initial: T) => NativeWatchable<T> & { readonly set: (value: T) => void };
  }
  export function contribute(host: object, name: string, register: (part: StoreSelf) => void): void;
  export function defineFacet(setup: (host: FacetHost, self: FacetSelf) => void): {
    readonly setup: typeof setup;
  };
}

declare module "@earendil-works/pi-roam/v1/harness" {
  import type { Method, PluginName } from "@earendil-works/pi-roam/v1";
  import type { ConversationId } from "@earendil-works/pi-roam/v1/worker";
  import type { Schema } from "@earendil-works/pi-schema";
  import type {
    Json,
    SubmissionDraft,
    ReasoningPersistence,
    ThinkingLevel,
  } from "@fitchmultz/pi-subagents/durable";
  import type { ProviderId, ModelId } from "@earendil-works/pi-roam/v1/providers";
  export type ModelChoice = {
    readonly provider: ProviderId;
    readonly model: ModelId;
    readonly thinking: ThinkingLevel;
    readonly persistence?: ReasoningPersistence;
    readonly renewPersistentDeadline?: boolean;
  };
  export const ModelChoice: Schema<ModelChoice>;
  export type ConversationKey = string & { readonly conversation: unique symbol };
  export const ConversationKey: Schema<ConversationKey>;
  export function conversationKey(id: ConversationId): ConversationKey;
  export function conversationId(key: ConversationKey): ConversationId;
  export type LocationInput = { machine: string; folder: string };
  export const LocationInput: Schema<LocationInput>;
  export type Location = LocationInput;
  export function switchOf(tool: string): string;
  export const MANAGE: "manage";
  export function switchSchemas<const N extends string>(
    tools: readonly [N, ...N[]],
  ): { readonly Tool: Schema<N | "manage">; readonly Disabled: Schema<(N | "manage")[]> };
  export function toolSwitches<const N extends string>(
    tools: readonly [N, ...N[]],
    seed: string,
  ): {
    readonly input: Schema<{ disabled: (N | "manage")[] }>;
    readonly state: { readonly disabled: Schema<(N | "manage")[]> };
    readonly methods: {
      readonly switchTool: Method<
        Schema<{ tool: N | "manage"; on: boolean }>,
        Schema<(N | "manage")[]>
      >;
    };
    readonly ticks: {
      readonly read: { readonly gives: readonly ["disabled"] };
      readonly use: { readonly gives: readonly ["read"] };
      readonly edit: { readonly gives: readonly ["read", "switchTool"] };
    };
  };
  type InputAuthor =
    | { kind: "plugin"; plugin: PluginName; name: string }
    | {
        kind: "subagent";
        conversation: ConversationKey;
        name: string;
        outcome: "answered" | "failed" | "stopped";
      };
  export function inputAuthor(
    entry: { readonly kind: string; readonly data?: unknown } | undefined,
  ): InputAuthor | undefined;
  export function inputDraft(
    author: InputAuthor,
    text: string,
    expansions: readonly [],
    drawn: { kind: string; data: Json },
  ): {
    readonly type: "input";
    readonly content: Exclude<Extract<SubmissionDraft, { type: "input" }>["content"], string>;
    readonly entry: { readonly kind: string; readonly data?: Json };
    readonly onAbort?: "keep";
  };
}

declare module "@earendil-works/pi-roam/v1/server" {
  import type {
    Calls,
    Context,
    Ctx,
    FacetHost,
    IdOf,
    MessageData,
    NativeWatchable,
    PiRoamPrincipal,
    Self,
    StateFields,
    StateValues,
    ThingKind,
  } from "@earendil-works/pi-roam/v1";
  import type { Json } from "@fitchmultz/pi-subagents/durable";

  type FieldInput =
    | { readonly kind: "given"; readonly value: Json; readonly recorded: boolean }
    | { readonly kind: "invalid"; readonly why: MessageData };
  type Converted<V> =
    | { readonly kind: "converted"; readonly value: V }
    | { readonly kind: "leftOut"; readonly why: MessageData }
    | { readonly kind: "waiting"; readonly on: string };
  export function policySnapshot(self: Self): Pick<NativeWatchable<object | undefined>, "value">;
  export function checkLocks(
    policy: Pick<NativeWatchable<object | undefined>, "value">,
    kind: string,
    thing: string,
    changes: readonly { field: string; from: Json; to: Json }[],
    context: Context,
  ): void;
  export function thingServer<K extends ThingKind, F extends StateFields>(
    host: FacetHost,
    kind: K,
    implementation: {
      readonly implement: (args: { thing: IdOf<K>; self: Self }) => Calls<
        K["contract"]["methods"]
      > & {
        [N in keyof K["contract"]["state"]]: () => NativeWatchable<
          StateValues<K["contract"]["state"]>[N]
        >;
      };
      readonly making: (
        args: { thing: IdOf<K>; input: NonNullable<K["~input"]> },
        ctx: Ctx<PiRoamPrincipal>,
      ) => Promise<void>;
      readonly deleted: (thing: IdOf<K>, ctx: Ctx<PiRoamPrincipal>) => Promise<void>;
      readonly policy: {
        readonly value: {
          readonly fields: F;
          readonly convert?: (
            thing: IdOf<K>,
            fields: Partial<Record<keyof F, FieldInput>>,
            ctx: Ctx<PiRoamPrincipal>,
          ) => Promise<{ [N in keyof F]?: Converted<StateValues<F>[N]> }>;
          readonly read: (
            thing: IdOf<K>,
            ctx: Ctx<PiRoamPrincipal>,
          ) => Promise<Partial<NoInfer<StateValues<F>>>>;
          readonly apply: (
            thing: IdOf<K>,
            value: Partial<NoInfer<StateValues<F>>>,
            ctx: Ctx<PiRoamPrincipal>,
          ) => Promise<Partial<Record<keyof F, { kind: "written" }>>>;
        };
        readonly lock: { readonly withholds: readonly string[] };
      };
    },
  ): void;
}

declare module "@earendil-works/pi-roam/v1/worker" {
  import type {
    Context,
    Ctx,
    NativeWatchable,
    PiRoamPrincipal,
    PlainReference,
    Registry,
    RemoteContract,
    StateFields,
    StateValues,
    ThingContract,
  } from "@earendil-works/pi-roam/v1";
  import type {
    Cursor,
    Doc,
    SubagentsDurablePrimitives as Worker,
    DurableExtension,
  } from "@fitchmultz/pi-subagents/durable";
  export type { Cursor };
  export type ConversationId = number & { readonly conversation: unique symbol };
  export type EntryId = number & { readonly entry: unique symbol };
  export type ConversationDocToken<T> = Doc<T>;
  export type WorkerRuntime = {
    readonly host: {
      usableRegistry: <C, V>(registry: Registry<C, V>) => NativeWatchable<V> | undefined;
    };
  };
  export const WorkerRuntime: Registry<never, WorkerRuntime>;
  export function chord<T>(
    fn: (ctx: Ctx<PiRoamPrincipal>) => Promise<T>,
    context: Context,
  ): Promise<T>;
  export function hold<F extends StateFields, C extends ThingContract>(
    remote: RemoteContract<F, C>,
    params: StateValues<F>,
    context: Context,
  ): PlainReference<C>;
  export const defineDoc: Worker["defineDoc"];
  export type Extension = Omit<DurableExtension, "tools" | "sections"> &
    Partial<Pick<DurableExtension, "tools" | "sections">>;
  export function defineExtension(extension: Extension): Extension;
  export const defineSignal: Worker["defineSignal"];
  export const defineTask: Worker["defineTask"];
  export const defineTool: Worker["defineTool"];
  export const configure: Worker["configure"];
  export const section: Worker["section"];
  export const hook: Worker["hook"];
  export const LiveDoc: Worker["LiveDoc"];
  export const InboxDoc: Worker["InboxDoc"];
  export const AgentDoc: Worker["AgentDoc"];
  export const UsageDoc: Worker["UsageDoc"];
  export const AssistantEntry: Worker["AssistantEntry"];
  export const ToolTask: Worker["ToolTask"];
  export const GenerationTask: Worker["GenerationTask"];
  export const SubmissionSettled: Worker["SubmissionSettled"];
}

declare module "@earendil-works/pi-roam/v1/providers" {
  import type {
    IdOf,
    RemoteContract,
    ThingInterface,
    WorkspaceId,
  } from "@earendil-works/pi-roam/v1";
  import type { Schema } from "@earendil-works/pi-schema";
  export type ModelId = string & { readonly model: unique symbol };
  export type ProviderId = IdOf<typeof ModelProvider>;
  export type ModelInfo = { readonly model: ModelId; readonly reasoning: boolean };
  export type ListedProvider = {
    readonly provider: ProviderId;
    readonly name: string;
    readonly fileKey?: string;
  };
  export const ModelProvider: ThingInterface<
    {
      readonly state: {
        readonly info: Schema<{
          readonly providerName: string;
          readonly providerType: string;
          readonly status: "signedIn" | "signInAgain";
        }>;
        readonly models: Schema<{ readonly rows: readonly ModelInfo[] }>;
      };
      readonly methods: Readonly<Record<string, never>>;
      readonly ticks: { readonly use: { readonly gives: readonly [] } };
    },
    "pi.providers.model-provider"
  >;
  export const SessionModels: RemoteContract<
    {
      readonly workspace: Schema<WorkspaceId>;
      readonly agents: Schema<"own" | "new">;
    },
    {
      readonly state: {
        readonly complete: Schema<boolean>;
        readonly listed: Schema<{ readonly rows: readonly ListedProvider[] }>;
      };
      readonly methods: Readonly<Record<string, never>>;
      readonly ticks: Readonly<Record<string, never>>;
    }
  >;
}

declare module "@earendil-works/pi-roam/v1/worker/providers" {}

declare module "@earendil-works/pi-roam/v1/worker/harness" {
  import type {
    Context,
    FacetSelf,
    IdOf,
    Method,
    NativeWatchable,
    PlainReference,
    Reference,
    Registry,
    ThingKind,
    ThingInterface,
    WorkspaceId,
  } from "@earendil-works/pi-roam/v1";
  import type {
    ConversationKey,
    Location,
    LocationInput,
    ModelChoice,
  } from "@earendil-works/pi-roam/v1/harness";
  import type { ConversationId } from "@earendil-works/pi-roam/v1/worker";
  import type { Schema } from "@earendil-works/pi-schema";
  import type {
    Cursor,
    GenerationHarness,
    Reader,
    ThinkingLevel,
    Tx,
  } from "@fitchmultz/pi-subagents/durable";
  type AddAgentInput = {
    readonly conversation: ConversationKey;
    readonly name: string;
    readonly forkedAt?: number;
    readonly model?: ModelChoice | null;
    readonly location?: LocationInput | null;
    readonly tools?: readonly string[] | null;
  };
  type AgentContract = {
    readonly state: Readonly<Record<string, never>>;
    readonly methods: {
      readonly addAgent: Method<Schema<AddAgentInput>, Schema<null>>;
      readonly setTools: Method<
        Schema<{
          readonly conversation: ConversationKey;
          readonly tools: readonly string[] | null;
        }>,
        Schema<null>
      >;
      readonly setModel: Method<
        Schema<{ readonly conversation?: ConversationKey; readonly model: ModelChoice | null }>,
        Schema
      >;
    };
    readonly ticks: {
      readonly read: { readonly gives: readonly [] };
      readonly spawn: { readonly gives: readonly ["read", "addAgent", "setTools"] };
      readonly configure: { readonly gives: readonly ["read", "setModel"] };
    };
  };
  type OpenTx = Tx & {
    scanConversations: (
      query: object,
      limit: number,
      cursor?: Cursor,
    ) => Promise<{ items: readonly { id: ConversationId; owner?: unknown }[]; next?: Cursor }>;
  };
  export type OpenHarness = {
    readonly closing: boolean;
    readonly objects:
      | {
          readonly here: { readonly info: NativeWatchable<{ readonly workspace: WorkspaceId }> };
          readonly agent?: Reference<AgentContract> | undefined;
        }
      | undefined;
    readonly durable: GenerationHarness & {
      commit: <T>(change: (tx: OpenTx) => Promise<T>, context: Context) => Promise<T>;
      snapshot: Reader["snapshot"];
      root: (context: Context) => Promise<{
        agent: (context: Context) => Promise<{
          readonly extensions: readonly {
            readonly name: string;
            readonly tools?: readonly { readonly name: string }[];
            readonly sections?: readonly unknown[];
          }[];
        }>;
      }>;
    };
    readonly locations: NativeWatchable<Readonly<Record<ConversationKey, Location>>>;
    location: (key: ConversationKey, context: Context) => Promise<Location | undefined>;
    env: (
      location: Location,
      context: Context,
    ) => Promise<
      | {
          absolutePath: (
            path: string,
            context: Context,
          ) => Promise<{ ok: true; value: string } | { ok: false; error: unknown }>;
        }
      | undefined
    >;
    ready: (context: Context) => Promise<void>;
  };
  export const SessionHarness: Registry<OpenHarness, OpenHarness | undefined>;
  type Settings =
    | { readonly known: false }
    | {
        readonly known: true;
        readonly model: {
          readonly provider: string;
          readonly model: string;
          readonly thinking: ThinkingLevel;
        } | null;
      };
  export const SessionSettings: Registry<Settings, Settings | undefined | null>;
  export const HarnessPlugins: { readonly name: "pi.harness.plugins" };
  export type HeldThing<K extends ThingKind> = {
    readonly thing: IdOf<K>;
    readonly workspace: WorkspaceId;
    readonly depth: number;
    readonly kind: string;
    readonly implements: string;
    readonly ref: Reference<K["contract"]>;
    readonly granted: ReadonlySet<string>;
  };
  export type InterfaceHeld<I extends ThingInterface> = {
    readonly thing: IdOf<I>;
    readonly kind: string;
    readonly ref: PlainReference<I["contract"]>;
    readonly granted: ReadonlySet<string>;
  };
  type HarnessPart = {
    readonly kindTools?: "withheld";
    readonly again?: (refresh: () => void) => () => void;
    readonly ready?: (context: Context) => Promise<void>;
  };
  export function againWhen<T>(
    watchables: readonly NativeWatchable<T>[],
    decides: (value: T) => unknown,
  ): NonNullable<HarnessPart["again"]>;
  export function managedPart(disabled: readonly string[]): Pick<HarnessPart, "kindTools">;
  export function thingHarness<K extends ThingKind>(
    self: FacetSelf,
    kind: K,
    part: (things: readonly HeldThing<K>[]) => HarnessPart,
  ): void;
  export function thingHarness<I extends ThingInterface>(
    self: FacetSelf,
    kind: I,
    part: (things: readonly InterfaceHeld<I>[]) => HarnessPart,
  ): void;
  export function switchesTools(
    self: FacetSelf,
    kind: ThingKind,
    options: {
      readonly description: string;
      readonly names: readonly string[];
      readonly seed: string;
      readonly scope?: "main";
    },
  ): void;
}
