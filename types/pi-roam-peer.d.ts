// Roam supplies these modules to Chord. Only the repository's checks use this
// slice of the peer API; the published facets resolve the host's declarations.
declare module "@earendil-works/pi-roam/v1" {
  import type { HarnessPlugins } from "@earendil-works/pi-roam/v1/worker/harness";
  import type { DurableExtension } from "@fitchmultz/pi-subagents/durable";
  import type { Schema } from "@earendil-works/pi-schema";
  export { arr, bool, lit, obj, opt, union, type Static } from "@earendil-works/pi-schema";
  export type SessionId = string & { readonly session: unique symbol };
  export type PluginName = string & { readonly plugin: unique symbol };
  export type Context = {
    readonly abortSignal?: AbortSignal | undefined;
    readonly telemetry: object;
    readonly value: unknown;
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
  export function int(bounds?: { min?: number }): Schema<number>;
  export function str(options?: { min?: number; pattern?: string }): Schema<string>;
  export function oneOf<const V extends string[]>(...values: V): Schema<V[number]>;
  export function checkValue(shape: Schema, value: unknown): string | undefined;
  export function described<S>(schema: S, text: string): S;
  export function plugin<const P extends string>(
    name: P,
  ): {
    readonly name: PluginName;
    registry: <I, O>(short: string, options: { version: number }) => Registry<I, O>;
    messages: <M extends Catalog>(catalogs: { en: M }) => Messages<M>;
    entry: <D>(short: string) => Entry<D>;
    id: <const S extends string>(short: S) => `${P}.${S}`;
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
  export function defineFacet(setup: (host: object, self: FacetSelf) => void): {
    readonly setup: typeof setup;
  };
}

declare module "@earendil-works/pi-roam/v1/harness" {
  import type { PluginName } from "@earendil-works/pi-roam/v1";
  import type { ConversationId } from "@earendil-works/pi-roam/v1/worker";
  import type { Schema } from "@earendil-works/pi-schema";
  import type { Json, SubmissionDraft } from "@fitchmultz/pi-subagents/durable";
  export type ConversationKey = string & { readonly conversation: unique symbol };
  export const ConversationKey: Schema<ConversationKey>;
  export function conversationKey(id: ConversationId): ConversationKey;
  export type LocationInput = { machine: string; folder: string };
  export const LocationInput: Schema<LocationInput>;
  export type Location = LocationInput;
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
  import type { Context, Registry, NativeWatchable } from "@earendil-works/pi-roam/v1";
  import type { ConversationKey, Location } from "@earendil-works/pi-roam/v1/harness";
  export type OpenHarness = {
    readonly closing: boolean;
    readonly locations: NativeWatchable<Readonly<Record<ConversationKey, Location>>>;
    location: (key: ConversationKey, context: Context) => Promise<Location | undefined>;
    ready: (context: Context) => Promise<void>;
  };
  export const SessionHarness: Registry<OpenHarness, OpenHarness | undefined>;
  export const HarnessPlugins: { readonly name: "pi.harness.plugins" };
}
