import { replyAddress } from "./inbound-record.ts";
import { REMOTE_BRIDGE_MODEL, REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import type { Attachment, Message, SessionInfo } from "./types.ts";
import { isRecord, MAX_TURN_ERROR_LENGTH } from "./validation.ts";

export function formatAttachments(attachments: readonly Attachment[]): string {
  return attachments
    .map((att) => {
      const header = `\n\n---\n📎 ${att.name}\n`;
      if (att.language === undefined || att.language === "") {
        return header + att.content;
      }
      let length = 3;
      for (const [run] of att.content.matchAll(/~+/gu)) {
        length = Math.max(length, run.length + 1);
      }
      const fence = "~".repeat(length);
      return `${header}${fence}${att.language}\n${att.content}\n${fence}`;
    })
    .join("");
}

export function formatMessageBody({ content }: Message): string {
  return content.text + formatAttachments(content.attachments ?? []);
}

function replyRoute(target: string | undefined): string {
  return target === undefined
    ? "no Intercom reply address"
    : `Reply via intercom send to \`${target}\` (if needed; no acknowledgements)`;
}

function senderLabel(from: SessionInfo, target: string | undefined): string {
  return from.name !== undefined && from.name !== "" && from.name !== target ? from.name : "a peer";
}

export function formatInboundHeader(
  from: SessionInfo,
  message: Message,
  recipient: "pi" | "mcp",
): string {
  if (from.model === REMOTE_CLI_MODEL && from.nativeSender !== true) {
    const sender = from.name ?? from.id.slice(0, 8);
    return `**📨 Forwarded by ${sender}** · ${replyRoute(message.returnAddress)}`;
  }
  const target = replyAddress(from);
  const sender = senderLabel(from, target);
  const location =
    from.model === REMOTE_BRIDGE_MODEL
      ? "Intercom bridge mailbox"
      : `Native session cwd: ${from.cwd}`;
  if (recipient === "mcp" && target !== undefined) {
    const command = `intercom(${JSON.stringify({ action: "send", to: target, exact: true, message: "..." })})`;
    return `**Intercom message from ${sender}** (cwd: ${from.cwd})\n\nTo respond (if needed), call the intercom MCP tool: ${command} (do not send acknowledgements: a send wakes an idle peer).`;
  }
  return `**📨 From ${sender}** (${location}) · ${replyRoute(target)}`;
}

export function inboundIdFromCustomMessage(message: unknown): string | undefined {
  if (
    !isRecord(message) ||
    (message["customType"] !== "intercom_message" &&
      message["customType"] !== "subagent-human-message")
  ) {
    return;
  }
  if (!isRecord(message["details"]) || !isRecord(message["details"]["message"])) {
    return;
  }
  return typeof message["details"]["message"]["id"] === "string"
    ? message["details"]["message"]["id"]
    : undefined;
}
export function getAssistantErrorMessage(message: unknown): string | null {
  if (!isRecord(message) || message["role"] !== "assistant" || message["stopReason"] !== "error") {
    return null;
  }
  const error = typeof message["errorMessage"] === "string" ? message["errorMessage"].trim() : "";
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
  const normalized = normalizeLine(value)?.toWellFormed();
  if (normalized === undefined) {
    return;
  }
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const head = normalized.slice(0, maxLength - 1);
  return `${head.isWellFormed() ? head : head.slice(0, -1)}…`;
}
