import { REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import type { Attachment, Message, SessionInfo } from "./types.ts";
import { isRecord, MAX_TURN_ERROR_LENGTH } from "./validation.ts";

export function formatAttachments(attachments: readonly Attachment[]): string {
  return attachments
    .map((att) =>
      att.language !== undefined && att.language !== ""
        ? `\n\n---\n📎 ${att.name}\n~~~${att.language}\n${att.content}\n~~~`
        : `\n\n---\n📎 ${att.name}\n${att.content}`,
    )
    .join("");
}

export function formatForwardedNoticeHeader(
  from: SessionInfo,
  message: Message,
): string | undefined {
  if (
    from.model !== REMOTE_CLI_MODEL ||
    from.nativeSender === true ||
    message.expectsReply === true
  ) {
    return;
  }
  const sender = from.name ?? from.id.slice(0, 8);
  const route =
    message.returnAddress === undefined
      ? "no Intercom reply address"
      : `Reply via intercom send to \`${message.returnAddress}\``;
  return `**📨 Forwarded by ${sender}** · ${route}`;
}

export function inboundIdFromCustomMessage(message: unknown): string | undefined {
  if (
    !isRecord(message) ||
    (message.customType !== "intercom_message" && message.customType !== "subagent-human-message")
  ) {
    return;
  }
  if (!isRecord(message.details) || !isRecord(message.details.message)) {
    return;
  }
  return typeof message.details.message.id === "string" ? message.details.message.id : undefined;
}
export function getAssistantErrorMessage(message: unknown): string | null {
  if (!isRecord(message) || message.role !== "assistant" || message.stopReason !== "error") {
    return null;
  }
  const error = typeof message.errorMessage === "string" ? message.errorMessage.trim() : "";
  return error === "" ? "assistant turn failed" : error;
}
export function getSanitizedAssistantError(message: unknown): string | undefined {
  const error = getAssistantErrorMessage(message);
  return error === null
    ? undefined
    : (previewText(error, MAX_TURN_ERROR_LENGTH) ?? "assistant turn failed");
}
export function normalizeLine(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return;
  }
  const normalized = value.replace(/[\u0000-\u001f\u007f-\u009f\s]+/g, " ").trim();
  return normalized === "" ? undefined : normalized;
}
export function previewText(value: unknown, maxLength = 72): string | undefined {
  const normalized = normalizeLine(value);
  if (normalized === undefined) {
    return;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const head = normalized.slice(0, maxLength - 1);
  return `${head.isWellFormed() ? head : head.slice(0, -1)}…`;
}
export function pendingAskPreview(message: Message): string {
  return previewText(message.content.text, 180) ?? message.content.text;
}
