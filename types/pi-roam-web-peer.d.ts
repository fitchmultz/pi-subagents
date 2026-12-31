// Repository-only slices of Roam's browser host. Chord supplies the implementations.
declare module "react" {
  export type ReactElement = {
    readonly type: unknown;
    readonly props: unknown;
    readonly key: string | null;
  };
  export type ReactNode = ReactElement | string | number | null | undefined | readonly ReactNode[];
  export type ComponentType<P> = (props: P) => ReactElement | null;
  export function useCallback<T extends (...args: never[]) => unknown>(
    callback: T,
    dependencies: readonly unknown[],
  ): T;
  export function useState<S>(
    initialState: S | (() => S),
  ): readonly [S, (next: S | ((previous: S) => S)) => void];
}

declare module "react/jsx-runtime" {
  import type { ReactElement, ReactNode } from "react";
  export namespace JSX {
    type Element = ReactElement;
    type ElementChildrenAttribute = { children: ReactNode };
    type IntrinsicAttributes = { key?: string | number };
    type TextProps = {
      className?: string | undefined;
      title?: string | undefined;
      key?: string | number;
      children?: ReactNode;
    };
    type IntrinsicElements = {
      div: TextProps;
      header: TextProps;
      strong: TextProps;
      form: TextProps & { id?: string; onSubmit: (event: { preventDefault: () => void }) => void };
      span: TextProps;
      details: TextProps;
      summary: TextProps;
      dl: TextProps;
      dt: TextProps;
      dd: TextProps;
      ul: TextProps;
      li: TextProps;
      code: TextProps;
      pre: TextProps;
      button: TextProps & {
        type: "button";
        onClick: () => void;
        "aria-expanded"?: boolean | undefined;
        readonly "aria-label"?: string;
      };
    };
  }
}

declare module "*.module.css" {
  const classes: Readonly<Record<string, string>>;
  export default classes;
}

declare module "@earendil-works/elanor-react" {
  import type { ComponentType, ReactElement, ReactNode } from "react";
  type Part<P = object> = ComponentType<
    P & { className?: string | undefined; children?: ReactNode }
  >;
  export const FileCard: {
    Root: Part;
    Icon: Part;
    Title: Part<{ render?: ReactElement | undefined }>;
    Description: Part;
    Actions: Part;
  };
  export const IconButton: Part<{
    "aria-label": string;
    hierarchy: "tertiary";
    onClick: () => void;
  }>;
  export const Tooltip: {
    Root: Part;
    Trigger: Part<{ render: ReactElement }>;
    Portal: Part;
    Positioner: Part;
    Popup: Part;
  };
  export const Heading: Part<{ level?: number; size?: number; dir?: string }>;
}

declare module "@earendil-works/elanor-markdown/core" {
  export const githubTags: unknown;
}

declare module "@earendil-works/elanor-markdown/react" {
  import type { ComponentType } from "react";
  export const imageLinks: { readonly image: unknown; readonly images: unknown };
  export const Markdown: ComponentType<{
    text: string;
    breaks?: boolean;
    components?: Readonly<Record<string, unknown>>;
    allowedTags?: unknown;
    urlTransform?: (url: string, kind: "link" | "image", address: string | null) => string | null;
  }>;
}

declare module "@earendil-works/pi-roam/v1/web" {
  import type { Messages, Translator } from "@earendil-works/pi-roam/v1";
  import type { SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
  import type { ComponentType, ReactElement, ReactNode } from "react";
  export const CheckRow: ComponentType<{
    readonly label: ReactNode;
    readonly description?: ReactNode;
    readonly checked: boolean;
    readonly onChange?: (checked: boolean) => void;
    readonly disabled?: boolean;
    readonly data?: Readonly<Record<`data-${string}`, string | undefined>>;
  }>;
  export function SmartToyIcon(): ReactElement;
  export function OpenInFullIcon(): ReactElement;
  export const ChevronRightIcon: ComponentType<{ readonly "aria-hidden"?: boolean }>;
  export function useMessages<M>(messages: Messages<M>): { t: Translator<M> };
  export function useLinkHref(): (path: string) => string;
  export function useRegistry(
    registry: typeof SessionParts,
  ): readonly { slot: "side" | "header"; part: string }[] | undefined;
}

declare module "@earendil-works/pi-roam/v1/web/harness" {
  import type { FacetSelf, MessageData, ThingKind } from "@earendil-works/pi-roam/v1";
  import type { CheckRow } from "@earendil-works/pi-roam/v1/web";
  import type { ComponentType } from "react";

  export function switchesPage<N extends string>(
    self: FacetSelf,
    kind: ThingKind,
    page: {
      readonly title: MessageData;
      readonly icon: ComponentType<object>;
      readonly note: MessageData;
      readonly hiddenLine: MessageData;
      readonly switches: readonly N[];
      readonly labels: Readonly<
        Record<N, { readonly label: MessageData; readonly line?: MessageData }>
      >;
      readonly makeRow?: typeof CheckRow;
    },
  ): void;
}

declare module "@earendil-works/pi-roam/v1/web/providers" {
  import type { SessionId } from "@earendil-works/pi-roam/v1";
  export function useSessionModels(
    session: SessionId,
    agents: "own",
  ):
    | { kind: "loading" | "unavailable" | "failed" }
    | {
        kind: "ready";
        rows: readonly { provider: string; models: readonly { model: string; name: string }[] }[];
      };
}

declare module "@earendil-works/pi-roam/v1/web/sessions" {
  import type { SessionId } from "@earendil-works/pi-roam/v1";
  import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
  export type RunFailed = { readonly reason: string; readonly detail?: string | undefined };
  export function useFailureWords(failure: RunFailed | undefined): string | undefined;
  export type SubagentRunState =
    | { readonly kind: "busy" }
    | { readonly kind: "failed"; readonly reason: string; readonly detail?: string | undefined }
    | { readonly kind: "stopped"; readonly reason?: string | undefined }
    | { readonly kind: "idle" };
  type SubagentRow = {
    readonly conversation: ConversationKey;
    readonly name: string;
    readonly run: SubagentRunState;
    readonly lastActivityAt: number;
    readonly forked: boolean;
  };
  export type SessionAgent<R extends readonly ["subagents"]> = {
    readonly data: { readonly [K in R[number]]: { readonly rows: readonly SubagentRow[] } };
  };
  export function useSessionAgent(
    session: SessionId,
    read: readonly ["subagents"],
  ):
    | { readonly kind: "loading" | "unavailable" | "failed" }
    | {
        readonly kind: "ready";
        readonly held: SessionAgent<readonly ["subagents"]>;
      };
  export type PaneConversation =
    | { readonly kind: "main"; readonly conversation: ConversationKey }
    | { readonly kind: "subagent"; readonly conversation: ConversationKey; readonly name: string };
}

declare module "@earendil-works/pi-roam/v1/web/subagents" {
  export const SubagentPane: { readonly part: string };
}

declare module "@earendil-works/pi-roam/v1/web/transcript" {
  import type { Entry, FacetSelf, MessageData, SessionId } from "@earendil-works/pi-roam/v1";
  import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
  import type { Json } from "@fitchmultz/pi-subagents/durable";
  import type { ComponentType } from "react";
  export const SessionParts: { readonly name: "pi.transcript.session-parts" };
  export function useOpenConversation(): ((conversation: ConversationKey) => void) | undefined;
  export type CardArgs =
    | { readonly kind: "object"; readonly value: Record<string, Json> }
    | { readonly kind: "cut"; readonly text: string };
  export type CardCall = {
    readonly name: string;
    readonly args: CardArgs;
    readonly status:
      | "pending"
      | "running"
      | "parked"
      | "done"
      | "error"
      | "interrupted"
      | "cancelled";
    readonly session: SessionId;
    readonly subject?: Record<string, Json> | null;
  };
  export type ItemCall = CardCall & {
    readonly details?: Json;
    readonly output?: string;
    readonly error?: string;
  };
  export type ToolCall = CardCall & {
    readonly details?: Json;
    readonly diagnostics: readonly {
      readonly severity: "info" | "warn" | "error";
      readonly message: string;
    }[];
    readonly output: string;
    readonly toolCall: string;
  };
  export type NestedCall = ItemCall & { readonly toolCall: string; readonly depth: number };
  export type Label = {
    readonly kind: "agent";
    readonly verb: MessageData;
    readonly object?: string;
  };
  export type ToolCard = {
    describe?: (call: CardCall) => Label;
    running?: (call: CardCall) => Label;
    description?: (call: ToolCall) => MessageData | string | undefined;
    failure?: (call: ToolCall) => MessageData | undefined;
    summary?: (count: number, place: "first" | "later") => { message: MessageData; count: number };
    input?: (call: ToolCall) => { code: string } | null;
    detail?: ComponentType<{ call: ToolCall }>;
    callDetail?: ComponentType<{ call: NestedCall }>;
    standalone?: true;
    item?: ComponentType<{ call: ItemCall }>;
  };
  type EntryRecord = {
    readonly id: number;
    readonly conversationId: number;
    readonly kind: string;
    readonly data?: Json;
  };
  export type EntryRendererProps<D> = {
    readonly entry: { readonly kind: string; readonly data: D };
    readonly committed: EntryRecord | undefined;
    readonly session: SessionId;
    readonly conversation: ConversationKey;
  };
  export function entryRenderer<D>(
    self: FacetSelf,
    entry: Entry<D>,
    render: ComponentType<EntryRendererProps<D>>,
  ): void;
  export function toolCard(self: FacetSelf, tool: string, card: ToolCard): void;
}
