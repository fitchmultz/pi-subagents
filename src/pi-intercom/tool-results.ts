import type { SendResult } from "./types.ts";
import { SendError } from "./broker/client-send.ts";
import { errorMessage } from "./validation.ts";

export type SendProgress =
  | { readonly kind: SendError["outcome"]["kind"] }
  | { readonly kind: "acknowledged"; readonly result: SendResult };
type SendErrorFacts =
  | { readonly deliveryUnknown: true; readonly messageId?: string }
  | {
      readonly deliveryUnknown: false;
      readonly messageId?: string;
      readonly accepted: false;
      readonly delivered: false;
    }
  | ({
      readonly deliveryUnknown: false;
      readonly messageId: string;
      readonly queued: boolean;
    } & Pick<SendResult, "accepted" | "delivered">);

export function sendErrorFacts(error: unknown, progress: SendProgress): SendErrorFacts {
  if (progress.kind === "acknowledged") {
    const { id, accepted, delivered, queued } = progress.result;
    return { deliveryUnknown: false, messageId: id, accepted, delivered, queued: queued === true };
  }
  const kind = error instanceof SendError ? error.outcome.kind : progress.kind;
  const identity = error instanceof SendError ? { messageId: error.outcome.messageId } : {};
  return kind === "not-sent"
    ? { ...identity, deliveryUnknown: false, accepted: false, delivered: false }
    : { ...identity, deliveryUnknown: true };
}
export type SendFailureCategory =
  | "unknown"
  | "accepted"
  | "validation"
  | "access"
  | "transport"
  | "version"
  | "target";

function sendCause(error: unknown): unknown {
  return error instanceof SendError ? error.cause : error;
}

const REMOTE_VERSION_ERROR = /update pi-subagents there|Unsupported command "(?:batch|last)"/iu;

export function sendFailureCategory(error: unknown, progress: SendProgress): SendFailureCategory {
  const facts = sendErrorFacts(error, progress);
  if (facts.deliveryUnknown) {
    return "unknown";
  }
  if (facts.accepted) {
    return "accepted";
  }
  const cause = sendCause(error);
  if (cause instanceof RecoveryError) {
    return "target";
  }
  const message = errorMessage(cause);
  if (/Only a main session reaches other devices|No devices are configured/u.test(message)) {
    return "access";
  }
  if (
    /message too large|plain text|nonempty|attachments|Invalid message format|file, snippet or context/iu.test(
      message,
    )
  ) {
    return "validation";
  }
  if (
    REMOTE_VERSION_ERROR.test(message) ||
    /Upgrade the .*Intercom broker|Exact-ID format rejected|does not support guarded delivery/iu.test(
      message,
    )
  ) {
    return "version";
  }
  if (
    /connected session not found|Session not found|Guarded target not found|Multiple sessions named|matches multiple sessions|is too short|no longer connected|original peer/iu.test(
      message,
    )
  ) {
    return "target";
  }
  return "transport";
}

export function sendRecoveryGuidance(category: SendFailureCategory, error: unknown): string {
  const message = errorMessage(sendCause(error));
  switch (category) {
    case "unknown":
      return "Delivery unknown. Check the recipient before retrying; the original message may still arrive.";
    case "accepted":
      return "The original message was accepted. Check the recipient before sending it again.";
    case "validation":
      return "Correct the message content or size, then send again.";
    case "access":
      if (/Ask your main/u.test(message)) {
        return "Ask your main to send to the other device.";
      }
      if (/"(?:device|otherDevices)"/u.test(message)) {
        return "Update the Intercom device configuration and retry.";
      }
      return "Configure the device alias and other devices, then retry.";
    case "version":
      return REMOTE_VERSION_ERROR.test(message)
        ? "Update pi-subagents on that device before retrying."
        : "Upgrade the local Intercom broker before retrying.";
    case "transport":
      if (message.startsWith("Local hook queue is full.")) {
        return "Process the pending hook messages before retrying.";
      }
      if (message === "Recipient hook queue is full.") {
        return "Retry after the recipient handles its pending messages.";
      }
      return "Check the connection or device availability, then retry.";
    case "target":
      return "Retry with an exact active recipient target.";
  }
}

type RecoveryCode = "ambiguous_target";
export interface RecoveryAction {
  readonly action: "list" | "send" | "status";
  readonly guidance?: string;
}
export function failureDetails(
  reasonCode: string,
  nextActions: readonly RecoveryAction[],
  details: Readonly<Record<string, unknown>> = {},
): Readonly<Record<string, unknown>> {
  return { ...details, reasonCode, nextActions };
}
export class RecoveryError extends Error {
  readonly code: RecoveryCode;
  constructor(code: RecoveryCode, message: string) {
    super(message);
    this.code = code;
  }
}
/** The recovery code of a failure, also when a transport error wraps it. */
export function recoveryCode(error: unknown, fallback: string): string {
  const cause = error instanceof SendError ? error.cause : error;
  return cause instanceof RecoveryError ? cause.code : fallback;
}
