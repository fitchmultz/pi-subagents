import type { Attachment, Message, SessionInfo } from "./types.ts";

export interface InboundMessageEntry {
  readonly from: SessionInfo;
  readonly message: Message;
}
export interface PendingInboundMessage extends InboundMessageEntry {
  readonly stage: "queued" | "native";
  readonly receivedAt: number;
}
export type InboundCheckpoint =
  | { readonly entry: PendingInboundMessage }
  | {
      readonly messageId: string;
      readonly stage: PendingInboundMessage["stage"] | "discarded";
      readonly queueOwned?: boolean;
    };
export type InboundDelivery = "trigger" | "deferred-trigger" | "steer";
export type IntercomSessionScope = "project" | "all";
export interface ToolResultLike {
  readonly content: readonly { readonly type: "text"; readonly text: string }[];
  readonly isError?: boolean;
  readonly details?: Readonly<Record<string, unknown>>;
}
export interface IntercomToolParams {
  readonly action: "list" | "send" | "status" | "last" | "claim";
  readonly scope?: IntercomSessionScope;
  readonly children?: boolean;
  readonly device?: string;
  readonly firstMatch?: boolean;
  readonly firstReply?: boolean;
  readonly to?: string | readonly string[];
  /** Last reads and MCP replies can target only the supplied peer IDs. */
  readonly exact?: true;
  readonly message?: string;
  readonly attachments?: readonly Attachment[];
  readonly entryId?: string;
  readonly offset?: number;
  readonly limit?: number;
}
export const INBOUND_CHECKPOINT_TYPE = "intercom_delivery";
