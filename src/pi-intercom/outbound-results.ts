import type { SendResult } from "./types.ts";
import type { ToolResultLike } from "./runtime-types.ts";
import { errorMessage } from "./validation.ts";
import {
  failureDetails,
  recoveryCode,
  sendErrorFacts,
  sendRecoveryGuidance,
  type RecoveryAction,
  type SendProgress,
} from "./tool-results.ts";
import { toolError } from "./tool-arguments.ts";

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

/** What `send` answers, for a local target and for one on another device. */
export function sendFailure(error: unknown, progress: SendProgress): ToolResultLike {
  const facts = sendErrorFacts(error, progress);
  return outboundError(
    `Failed to send: ${errorMessage(error)}`,
    recoveryCode(error, "send_failed"),
    [{ action: "list" }, { action: "send", guidance: sendRecoveryGuidance(facts) }],
    { error: true, ...facts },
  );
}
export function deliveryFailure(to: string, result: SendResult): ToolResultLike {
  return outboundError(
    `Message to "${to}" was not delivered: ${result.reason ?? "Session may not exist or has disconnected."}`,
    "delivery_failed",
    [
      { action: "list" },
      { action: "send", guidance: "Retry with an exact active recipient target." },
    ],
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
    [
      { action: "list" },
      { action: "send", guidance: "Retry with an exact active recipient target." },
    ],
    { accepted: false, delivered: false, deliveryUnknown: false },
  );
}

export function formatSendReceipt(to: string, result: SendResult): string {
  if (result.queued === true) {
    return `Message queued for ${to} (${result.reason ?? "queued"})`;
  }
  const id = result.id.length > 8 ? result.id.slice(0, 8) : result.id;
  return `Message sent to ${to} (${id})`;
}
