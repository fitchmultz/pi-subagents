import type { SendResult } from "./types.ts";
import type { ToolResultLike } from "./runtime-types.ts";
import type { RemoteDevices } from "./devices.ts";
import { errorMessage } from "./validation.ts";
import {
  failureDetails,
  recoveryCode,
  sendErrorFacts,
  sendFailureCategory,
  sendRecoveryGuidance,
  type SendFailureCategory,
  type RecoveryAction,
  type SendProgress,
} from "./tool-results.ts";
import { toolError, toolText } from "./tool-arguments.ts";

export function outboundError(
  message: string,
  reasonCode: string,
  actions: readonly RecoveryAction[],
  details: Readonly<Record<string, unknown>>,
): ToolResultLike {
  const hint = actions
    .map(({ action, guidance }) => guidance ?? `Run \`intercom\` with \`action: "${action}"\`.`)
    .join(" ");
  return toolError(`${message}\n${hint}`, failureDetails(reasonCode, actions, details));
}

function recoveryActions(
  category: SendFailureCategory,
  guidance: string,
): readonly RecoveryAction[] {
  return category === "unknown" || category === "accepted" || category === "target"
    ? [{ action: "list" }, { action: "send", guidance }]
    : [{ action: "send", guidance }];
}

/** What `send` answers, for a local target and for one on another device. */
export function sendFailure(error: unknown, progress: SendProgress): ToolResultLike {
  const facts = sendErrorFacts(error, progress);
  const category = sendFailureCategory(error, progress);
  const guidance = sendRecoveryGuidance(category, error);
  return outboundError(
    `Failed to send: ${errorMessage(error)}`,
    recoveryCode(error, "send_failed"),
    recoveryActions(category, guidance),
    { error: true, ...facts },
  );
}
function deliveryCategory(reason: string | undefined): SendFailureCategory {
  return sendFailureCategory(new Error(reason ?? "Session not found"), { kind: "not-sent" });
}
export function deliveryFailure(to: string, result: SendResult): ToolResultLike {
  const category = deliveryCategory(result.reason);
  return outboundError(
    `Message to "${to}" was not delivered: ${result.reason ?? "Session may not exist or has disconnected."}`,
    "delivery_failed",
    recoveryActions(category, sendRecoveryGuidance(category, new Error(result.reason ?? ""))),
    {
      messageId: result.id,
      deliveryUnknown: false,
      accepted: result.accepted,
      delivered: false,
      reason: result.reason,
    },
  );
}
export function sendCancelled(): ToolResultLike {
  return toolError(
    "Send cancelled. Message not sent.",
    failureDetails("not_sent", [], {
      deliveryUnknown: false,
      accepted: false,
      delivered: false,
    }),
  );
}
export function missingLocalTarget(to: string): ToolResultLike {
  return outboundError(
    `Message to "${to}" was not sent: connected session not found.`,
    "delivery_failed",
    recoveryActions("target", sendRecoveryGuidance("target", new Error(""))),
    { accepted: false, delivered: false, deliveryUnknown: false },
  );
}

export function formatSendReceipt(to: string, result: SendResult, recipient?: string): string {
  const resolved = recipient === undefined ? "" : `\nRecipient: ${recipient}`;
  if (result.queued === true) {
    return `Message queued for ${to} (${result.reason ?? "queued"})${resolved}`;
  }
  const id = result.id.length > 8 ? result.id.slice(0, 8) : result.id;
  return `Message sent to ${to} (${id})${resolved}`;
}

export function acceptedSendReceipt(
  to: string,
  result: SendResult,
  recipient: string | undefined,
  devices: Pick<RemoteDevices, "destination">,
): ToolResultLike {
  const address = devices.destination(to);
  const requested =
    address?.kind === "remote" ? `${address.name}@${address.device}` : (address?.name ?? to.trim());
  return toolText(formatSendReceipt(to, result, recipient === requested ? undefined : recipient), {
    messageId: result.id,
    accepted: result.accepted,
    delivered: result.delivered,
    queued: result.queued === true,
    reasonCode: result.queued === true ? "message_queued" : "message_accepted",
    ...(recipient === undefined ? {} : { recipient }),
  });
}
