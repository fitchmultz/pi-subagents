import type { UserMessage } from "@earendil-works/pi-ai";
import type { CustomMessageEntry, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readInboundEntry } from "../pi-intercom/inbound-record.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord } from "../shared/unknown.ts";
import type { Launch } from "./contracts.ts";
import { formatCheckpointCorrection, OVERSEER_CORRECTION } from "./overseer-pause.ts";

export interface CheckpointCorrection {
  readonly prompt: string;
  readonly checkpoint: number;
}

function userText({ content }: UserMessage): string {
  return typeof content === "string"
    ? content
    : content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n");
}

function parentCustomText(
  entry: CustomMessageEntry,
  owner: string,
  corrections: Map<string, CheckpointCorrection>,
): string | undefined {
  if (entry.customType === OVERSEER_CORRECTION) {
    return takeCorrection(entry, corrections);
  }
  const peer = entry.customType === "intercom_message" ? readInboundEntry(entry) : undefined;
  return peer?.from.rootSessionId === owner && peer.from.parentSessionId === undefined
    ? peer.message.content.text
    : undefined;
}

function takeCorrection(
  entry: CustomMessageEntry,
  remaining: Map<string, CheckpointCorrection>,
): string | undefined {
  const details: unknown = entry.details;
  if (!isRecord(details) || typeof details.commandId !== "string") {
    return undefined;
  }
  const correction = remaining.get(details.commandId);
  // Older journals stored the raw prompt. Match either complete representation, never a prefix.
  if (
    correction === undefined ||
    (entry.content !== correction.prompt &&
      entry.content !== formatCheckpointCorrection(correction.prompt))
  ) {
    return undefined;
  }
  remaining.delete(details.commandId);
  return `Checkpoint #${correction.checkpoint} correction: ${correction.prompt}`;
}

/** Only parent guidance on the native branch, never queued commands or reviewer notes. */
export function checkpointGuidance(
  journal: Pick<ExtensionContext["sessionManager"], "getBranch">,
  launch: Launch,
  source: {
    readonly baseline: ReadonlySet<string> | undefined;
    readonly admittedCorrections: ReadonlyMap<string, CheckpointCorrection>;
  },
): string[] {
  const { baseline, admittedCorrections } = source;
  if (baseline === undefined) {
    return [];
  }
  const guidance: string[] = [];
  const corrections = new Map(admittedCorrections);
  let sawPrompt = false;
  for (const entry of getDeferredBranch(journal)) {
    if (baseline.has(entry.id)) {
      continue;
    }
    if (entry.type === "message" && entry.message.role === "user") {
      const text = userText(entry.message);
      // The actor's initial native user message is already supplied as taskPrompt.
      if (sawPrompt || text !== launch.prompt) {
        guidance.push(text);
      }
      sawPrompt = true;
    } else if (entry.type === "custom_message") {
      const text = parentCustomText(entry, launch.owner, corrections);
      if (text !== undefined) {
        guidance.push(text);
      }
    }
  }
  return guidance;
}
