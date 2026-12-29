// Roam supplies these modules to Chord. Only the repository's checks use this
// slice of the peer API; the published facets resolve the host's declarations.
declare module "@earendil-works/pi-roam/v1" {
  import type { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
  import type { DurableExtension } from "@fitchmultz/pi-subagents/durable";
  import type { Schema, Static } from "@earendil-works/pi-schema";
  export { arr, bool, lit, obj, opt, union, type Static } from "@earendil-works/pi-schema";
  export type SessionId = string & { readonly session: unique symbol };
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
    watch: (context: Context) => Promise<{ readonly value: T }>;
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
  export function int(bounds?: { min?: number }): Schema<number>;
  export function str<T extends string = string>(options?: {
    min?: number;
    pattern?: string;
  }): Schema<T>;
  export function nul(): Schema<null>;
  export function oneOf<const V extends string[]>(...values: V): Schema<V[number]>;
  export function checkValue(shape: Schema, value: unknown): string | undefined;
  export function described<S>(schema: S, text: string): S;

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
  export type ThingKind<
    I = unknown,
    S extends StateFields = StateFields,
    M extends Methods = Methods,
  > = {
    readonly kind: "thing";
    readonly name: string;
    readonly "~input"?: I;
    readonly contract: { readonly state: S; readonly methods: M };
  };
  export type IdOf<K extends ThingKind> = string & { readonly thing: K["name"] };
  export type StateValues<S extends StateFields> = { [K in keyof S]: Static<S[K]> };
  export type Reference<S extends StateFields> = {
    readonly state: NativeWatchable<{ readonly kind: string }>;
  } & { readonly [K in keyof S]: NativeWatchable<Static<S[K]>> };
  export function withTicks<S extends StateFields>(
    reference: Reference<S>,
    ...ticks: string[]
  ): Reference<S> | undefined;

  export function plugin<const P extends string>(
    name: P,
  ): {
    readonly name: PluginName;
    registry: <I, O>(short: string, options: { version: number }) => Registry<I, O>;
    messages: <M extends Catalog>(catalogs: { en: M; de?: NoInfer<M> }) => Messages<M>;
    entry: <D>(short: string) => Entry<D>;
    id: <const S extends string>(short: S) => `${P}.${S}`;
    thing: <I extends Schema, S extends StateFields, M extends Methods>(
      short: string,
      options: {
        readonly input: I;
        readonly state: S;
        readonly methods: M;
      },
    ) => ThingKind<Static<I>, S, M>;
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
      (registry: typeof HarnessPlugins, value: readonly DurableExtension[]): void;
      (registry: typeof Translations, value: readonly Translation[]): void;
    };
  }
  export interface StoreSelf extends FacetSelf {
    registry: <C, V>(registry: Registry<C, V>) => NativeWatchable<V>;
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
  import type { Json, SubmissionDraft } from "@fitchmultz/pi-subagents/durable";
  export type ConversationKey = string & { readonly conversation: unique symbol };
  export const ConversationKey: Schema<ConversationKey>;
  export function conversationKey(id: ConversationId): ConversationKey;
  export type LocationInput = { machine: string; folder: string };
  export const LocationInput: Schema<LocationInput>;
  export type Location = LocationInput;
  export function switchOf(tool: string): string;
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
  };
  export function inputDraft(
    author:
      | { kind: "plugin"; plugin: PluginName; name: string }
      | {
          kind: "subagent";
          conversation: ConversationKey;
          name: string;
          outcome: "answered" | "failed" | "stopped";
        },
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
    Methods,
    NativeWatchable,
    PiRoamPrincipal,
    Self,
    StateFields,
    StateValues,
    ThingKind,
  } from "@earendil-works/pi-roam/v1";
  import type { Json } from "@fitchmultz/pi-subagents/durable";

  export function policySnapshot(self: Self): Pick<NativeWatchable<object | undefined>, "value">;
  export function checkLocks(
    policy: Pick<NativeWatchable<object | undefined>, "value">,
    kind: string,
    thing: string,
    changes: readonly { field: string; from: Json; to: Json }[],
    context: Context,
  ): void;
  export function thingServer<I, S extends StateFields, M extends Methods, F extends StateFields>(
    host: FacetHost,
    kind: ThingKind<I, S, M>,
    implementation: {
      readonly implement: (args: {
        thing: IdOf<ThingKind<I, S, M>>;
        self: Self;
      }) => Calls<M> & { [K in keyof S]: () => NativeWatchable<StateValues<S>[K]> };
      readonly making: (
        args: { thing: IdOf<ThingKind<I, S, M>>; input: I },
        ctx: Ctx<PiRoamPrincipal>,
      ) => Promise<void>;
      readonly deleted: (
        thing: IdOf<ThingKind<I, S, M>>,
        ctx: Ctx<PiRoamPrincipal>,
      ) => Promise<void>;
      readonly policy: {
        readonly value: {
          readonly fields: F;
          readonly read: (
            thing: IdOf<ThingKind<I, S, M>>,
            ctx: Ctx<PiRoamPrincipal>,
          ) => Promise<Partial<NoInfer<StateValues<F>>>>;
          readonly apply: (
            thing: IdOf<ThingKind<I, S, M>>,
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
  import type { Registry, NativeWatchable } from "@earendil-works/pi-roam/v1";
  export type ConversationId = number & { readonly conversation: unique symbol };
  export const WorkerRuntime: Registry<
    never,
    {
      readonly host: {
        usableRegistry: <C, V>(registry: Registry<C, V>) => NativeWatchable<V> | undefined;
      };
    }
  >;
  import type { SubagentsDurablePrimitives as Worker } from "@fitchmultz/pi-subagents/durable";
  export const defineDoc: Worker["defineDoc"];
  export const defineExtension: Worker["defineExtension"];
  export const defineSignal: Worker["defineSignal"];
  export const defineTask: Worker["defineTask"];
  export const defineTool: Worker["defineTool"];
  export const configure: Worker["configure"];
  export const section: Worker["section"];
  export const hook: Worker["hook"];
  export const hookTask: Worker["hookTask"];
  export const LiveDoc: Worker["LiveDoc"];
  export const InboxDoc: Worker["InboxDoc"];
  export const AgentDoc: Worker["AgentDoc"];
  export const UsageDoc: Worker["UsageDoc"];
  export const AssistantEntry: Worker["AssistantEntry"];
  export const ToolResultEntry: Worker["ToolResultEntry"];
  export const ToolTask: Worker["ToolTask"];
  export const GenerationTask: Worker["GenerationTask"];
  export const SubmissionSettled: Worker["SubmissionSettled"];
}

declare module "@earendil-works/pi-roam/v1/worker/harness" {
  import type {
    Context,
    FacetSelf,
    IdOf,
    NativeWatchable,
    Reference,
    Registry,
    ThingKind,
  } from "@earendil-works/pi-roam/v1";
  import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
  import type { DurableExtension } from "@fitchmultz/pi-subagents/durable";
  export type OpenHarness = {
    readonly closing: boolean;
    readonly locations: NativeWatchable<Readonly<Record<ConversationKey, Location>>>;
    location: (key: ConversationKey, context: Context) => Promise<Location | undefined>;
    ready: (context: Context) => Promise<void>;
  };
  export const SessionHarness: Registry<OpenHarness, OpenHarness | undefined>;
  export const HarnessPlugins: { readonly name: "pi.harness.plugins" };
  export type HeldThing<K extends ThingKind> = {
    readonly thing: IdOf<K>;
    readonly ref: Reference<K["contract"]["state"]>;
  };
  type HarnessPart = {
    readonly tools?: DurableExtension["tools"];
    readonly kindTools?: "withheld";
    readonly again?: (refresh: () => void) => () => void;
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
  export function switchesTools(
    self: FacetSelf,
    kind: ThingKind,
    options: {
      readonly description: string;
      readonly names: readonly string[];
      readonly seed: string;
    },
  ): void;
}
