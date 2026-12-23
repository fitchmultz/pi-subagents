import { readMessageText } from "../shared/message-text.ts";
import { REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import { isMessage, isSessionRegistration, type Message, type SessionInfo } from "./types.ts";
import type {
  InboundCheckpoint,
  InboundMessageEntry,
  PendingInboundMessage,
} from "./runtime-types.ts";
import { finiteNumber, isRecord, nonNegativeInteger } from "./validation.ts";

export function publicationMetadata(message: Message): Pick<Message, "guard" | "replyHint"> {
  return {
    guard: message.guard && {
      rootSessionId: message.guard.rootSessionId,
      peerId: message.guard.peerId,
      incarnation: message.guard.incarnation,
      applicationGuard: message.guard.applicationGuard,
    },
    replyHint: message.replyHint && {
      tool: message.replyHint.tool,
      commandId: message.replyHint.commandId,
      commandFingerprint: message.replyHint.commandFingerprint,
    },
  };
}
function isLocalJournalMessage(value: unknown): value is Message {
  if (!isRecord(value) || !isRecord(value.content)) {
    return false;
  }
  // Local result/control messages keep arbitrary output text, unlike broker trust-boundary input.
  // localEntry writes only these required fields; reject malformed optional protocol metadata.
  return (
    typeof value.id === "string" &&
    finiteNumber(value.timestamp) &&
    typeof value.content.text === "string" &&
    value.content.attachments === undefined &&
    ["returnAddress", "human", "guard", "replyHint"].every((key) => value[key] === undefined)
  );
}
function isLocalJournalSender(sender: string): boolean {
  return sender === "subagent-result" || sender === "subagent-control";
}
function isJournalMessage(value: unknown, sender: string): value is Message {
  return isLocalJournalSender(sender) ? isLocalJournalMessage(value) : isMessage(value);
}

/** Forwards can name a mailbox, but neither their relay nor a local journal entry is a peer. */
export function replyAddress(from: SessionInfo): string | undefined {
  if (from.model === REMOTE_CLI_MODEL) {
    return from.originPeer;
  }
  return isLocalJournalSender(from.id) ? undefined : from.id;
}

function isInboundEntry(value: unknown): value is InboundMessageEntry {
  if (!isRecord(value) || !isRecord(value.from) || typeof value.from.id !== "string") {
    return false;
  }
  const sender = value.from.id;
  return (
    isSessionRegistration(value.from) &&
    isJournalMessage(value.message, sender) &&
    (value.bodyText === undefined || typeof value.bodyText === "string")
  );
}

/** Visible messages keep the transport metadata, but only the checkpoint needs attachments. */
export function readInboundEntry({
  content,
  details,
}: {
  content: unknown;
  details?: unknown;
}): InboundMessageEntry | undefined {
  if (!isRecord(details) || !isRecord(details.message)) {
    return;
  }
  const text = readMessageText(content, details);
  const entry =
    text === undefined
      ? details
      : { from: details.from, message: { ...details.message, content: { text } } };
  return isInboundEntry(entry) ? entry : undefined;
}

export function inboundBodyText(content: unknown, details: unknown): string | undefined {
  if (!isRecord(details)) {
    return;
  }
  if (
    typeof content === "string" &&
    nonNegativeInteger(details.textStart) &&
    details.textStart <= content.length
  ) {
    return content.slice(details.textStart);
  }
  return typeof details.bodyText === "string" ? details.bodyText : undefined;
}

function isPendingInbound(value: unknown): value is PendingInboundMessage {
  if (!isRecord(value)) {
    return false;
  }
  return (
    (value.stage === "queued" || value.stage === "native") &&
    typeof value.receivedAt === "number" &&
    isInboundEntry(value)
  );
}
export function isInboundCheckpoint(
  value: unknown,
): value is InboundCheckpoint & { readonly sessionId: string } {
  if (!isRecord(value) || typeof value.sessionId !== "string") {
    return false;
  }
  if ("entry" in value) {
    return isPendingInbound(value.entry);
  }
  return (
    typeof value.messageId === "string" &&
    (value.stage === "queued" || value.stage === "native" || value.stage === "discarded")
  );
}
/** Unvalidated: lets a receipt skip checkpoints for other messages before full validation. */
export function checkpointMessageId(value: unknown): unknown {
  if (!isRecord(value)) {
    return;
  }
  if ("entry" in value) {
    return isRecord(value.entry) && isRecord(value.entry.message)
      ? value.entry.message.id
      : undefined;
  }
  return value.messageId;
}
