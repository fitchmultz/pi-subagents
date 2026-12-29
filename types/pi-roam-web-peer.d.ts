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
  export function useId(): string;
  export function useRef<T>(initial: T): { current: T };
  export function useState<T>(initial: T): [T, (value: T) => void];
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
      button: TextProps & { type: "button"; onClick: () => void };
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
  export const Message: { Text: Part<{ showLessLabel: string; showMoreLabel: string }> };
  export const Heading: Part<{ level?: number; size?: number; dir?: string }>;
  export const Button: Part<{
    readonly type: "button" | "submit";
    readonly hierarchy: "primary" | "secondary" | "tertiary";
    readonly semantic?: "positive" | "negative";
    readonly density: "compact";
    readonly pending?: boolean;
    readonly disabled?: boolean;
    readonly onClick?: () => void;
    readonly "aria-expanded"?: boolean;
    readonly "aria-controls"?: string | undefined;
    readonly ref?: (element: { focus: () => void } | null) => void;
  }>;
  export const TextArea: Part<{
    readonly "aria-label": string;
    readonly placeholder: string;
    readonly value: string;
    readonly onValueChange: (value: string) => void;
    readonly rows: number;
    readonly autoFocus?: boolean;
  }>;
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
  import type {
    Context,
    Messages,
    Method,
    RemoteContract,
    StateFields,
    StateValues,
    ThingContract,
    Translator,
  } from "@earendil-works/pi-roam/v1";
  import type { SessionParts } from "@earendil-works/pi-roam/v1/web/transcript";
  import type { Static } from "@earendil-works/pi-schema";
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
  export const ErrorLine: ComponentType<{ readonly text: string }>;
  export function useMessages<M>(messages: Messages<M>): { t: Translator<M> };
  export function useLinkHref(): (path: string) => string;
  export function useRegistry(
    registry: typeof SessionParts,
  ): readonly { slot: "side" | "header"; part: string }[] | undefined;
  type RemoteCalls<C extends ThingContract> = {
    readonly [K in keyof C["methods"]]: C["methods"][K] extends Method<infer I, infer O>
      ? (input: Static<I>, context: Context) => Promise<Static<O>>
      : never;
  };
  export function useHeld<F extends StateFields, C extends ThingContract>(
    remote: RemoteContract<F, C>,
    params: StateValues<F>,
    read: readonly (keyof C["state"])[],
  ):
    | { readonly kind: "loading" | "unavailable" | "failed" }
    | {
        readonly kind: "ready";
        readonly held: {
          readonly data: StateValues<C["state"]>;
          readonly can: {
            readonly [K in keyof C["ticks"]]?: Pick<
              RemoteCalls<C>,
              C["ticks"][K]["gives"][number] & keyof C["methods"]
            >;
          };
        };
      };
  export function useAction(held?: object): {
    readonly pending: boolean;
    readonly error: string | undefined;
    readonly run: <T>(
      call: (context: Context) => Promise<T>,
    ) => Promise<
      | { readonly kind: "done"; readonly value: T }
      | { readonly kind: "failed"; readonly error: string }
      | { readonly kind: "busy" }
    >;
  };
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
  import type { ConversationKey } from "@earendil-works/pi-roam/v1/harness";
  export type RunFailed = { readonly reason: string; readonly detail?: string | undefined };
  export function useFailureWords(failure: RunFailed | undefined): string | undefined;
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
