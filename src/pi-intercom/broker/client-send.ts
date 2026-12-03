import { errorMessage } from "../../shared/unknown.ts";
import { normalizeMessage, type Message, type SendOptions } from "../types.ts";
import { validateIntercomMessageSize } from "./framing.ts";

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

interface SendPacket {
  readonly type: "send";
  readonly to: string;
  readonly message: Message;
}

export function sendPacket(input: {
  readonly to: string;
  readonly messageId: string;
  readonly options: SendOptions;
}): SendPacket {
  const { to, messageId, options } = input;
  try {
    const message: Message = {
      id: messageId,
      timestamp: Date.now(),
      returnAddress: options.returnAddress,
      guard: options.guard,
      replyHint: options.replyHint,
      ...(options.human ? { human: options.human } : {}),
      content: { text: options.text, attachments: options.attachments },
    };
    if ((options.guard || options.replyHint) && normalizeMessage(message) === null) {
      throw new Error("Invalid message format");
    }
    const packet: SendPacket = {
      type: "send",
      to,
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
