import { errorMessage } from "../../shared/unknown.ts";
import { safeLabel } from "../validation.ts";
import { contentProblem, isMessage, type Message, type SendOptions } from "../types.ts";
import { validateIntercomMessageSize } from "./framing.ts";
import type { BrokerTarget } from "./targets.ts";

export class SendError extends Error {
  readonly outcome: {
    readonly kind: "not-sent" | "unconfirmed";
    readonly messageId: string;
  };
  constructor(outcome: SendError["outcome"], cause: Readonly<Error>) {
    super(cause.message, { cause });
    this.outcome = outcome;
  }
}

type SendPacket = {
  readonly type: "send";
  readonly message: Message;
} & (
  | { readonly to: string; readonly toId?: never }
  | { readonly toId: string; readonly to?: never }
);

export function sendPacket(
  input: BrokerTarget & {
    readonly messageId: string;
    readonly options: SendOptions;
  },
): SendPacket {
  const { to, messageId, options } = input;
  try {
    const content = { text: options.text, attachments: options.attachments };
    const message: Message = {
      id: messageId,
      timestamp: Date.now(),
      returnAddress: options.returnAddress,
      guard: options.guard,
      replyHint: options.replyHint,
      human: options.human,
      content,
    };
    if (!safeLabel(to)) {
      throw new Error("to must be a nonempty session name or ID without control characters");
    }
    if (!isMessage(message)) {
      throw new Error(contentProblem(content) ?? "Invalid message format");
    }
    const packet: SendPacket = {
      type: "send",
      // Older brokers reject a missing `to` instead of treating a departed ID as a name.
      ...(input.exact ? { toId: to } : { to }),
      message,
    };
    const invalid = validateIntercomMessageSize(packet);
    if (invalid !== null) {
      throw invalid;
    }
    return packet;
  } catch (error) {
    throw new SendError(
      { kind: "not-sent", messageId },
      error instanceof Error ? error : new Error(errorMessage(error)),
    );
  }
}
