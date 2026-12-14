import { ExternalSubagentsStatusPublisher } from "../harness/subagents-status.ts";

export class AgySubagentsStatusPublisher extends ExternalSubagentsStatusPublisher {
  constructor(conversationId: string | undefined, owner: string, base: string) {
    super({ harness: "agy", sessionId: conversationId, owner, base });
  }
}
