import {
  ExternalAgentOwner,
  type ExternalNoticeCallbacks,
  type ExternalNoticeDeliverer,
} from "../harness/agent-runs.ts";
import { conversationIdFromAgyPeerId } from "./paths.ts";

export type AgyNoticeCallbacks = ExternalNoticeCallbacks;
export type AgyNoticeDeliverer = ExternalNoticeDeliverer;

export class AgyAgentOwner extends ExternalAgentOwner {
  constructor(options: {
    readonly conversationId?: string | undefined;
    readonly owner: string;
    readonly cwd: () => string;
    readonly deliverNotice: AgyNoticeDeliverer;
  }) {
    super({
      harness: "agy",
      sessionId: options.conversationId ?? conversationIdFromAgyPeerId(options.owner),
      owner: options.owner,
      cwd: options.cwd,
      deliverNotice: options.deliverNotice,
    });
  }
}
