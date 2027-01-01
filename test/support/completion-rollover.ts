import { fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, SessionCompactEvent } from "@earendil-works/pi-coding-agent";
import { record } from "./assertions.ts";
import {
  branchCompletionEntries,
  KiB,
  type AttachedDeliverySession,
} from "./completion-delivery.ts";

export const rolloverSettings = {
  compaction: { enabled: true, reserveTokens: 114_000, keepRecentTokens: 1 },
};

export const oldPrompt = "Prior context. ".padEnd(60 * KiB, "x");

export function hasBeforeRequest(event: SessionCompactEvent): boolean {
  return "beforeRequest" in event && typeof event.beforeRequest === "function";
}

export function listRuns(): AssistantMessage {
  return fauxAssistantMessage(fauxToolCall("agent_runs", { action: "list" }), {
    stopReason: "toolUse",
  });
}

export function completionReceiptIds(
  sessionManager: AttachedDeliverySession["sessionManager"],
): unknown[] {
  return branchCompletionEntries(sessionManager).map((entry) => record(entry.details)["id"]);
}

export async function seedOldContext({
  session,
  faux,
}: Pick<AttachedDeliverySession, "session" | "faux">): Promise<void> {
  session.setAutoCompactionEnabled(false);
  faux.setResponses([fauxAssistantMessage("Seeded.")]);
  await session.prompt(oldPrompt);
  session.setAutoCompactionEnabled(true);
}

export function keepCheckpointTail(pi: ExtensionAPI): void {
  pi.on("session_before_compact", ({ preparation }) => ({
    compaction: {
      summary: "Checkpoint.",
      firstKeptEntryId: preparation.firstKeptEntryId,
      tokensBefore: preparation.tokensBefore,
    },
  }));
}
