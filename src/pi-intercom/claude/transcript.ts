import { scanLinesFromTail } from "../harness/delivery.ts";
import { normalizeLine } from "../message-format.ts";
import { isRecord } from "../validation.ts";

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Extracts the latest `custom-title` (preferred) or `ai-title` from a Claude Code session
 * transcript so `/rename` titles propagate without polling statusline hooks.
 */
export function readClaudeTranscriptTitle(transcriptPath: string | undefined): string | undefined {
  if (transcriptPath === undefined || transcriptPath === "") {
    return undefined;
  }
  let fallback: string | undefined;
  let custom: string | undefined;
  scanLinesFromTail(transcriptPath, (line) => {
    if (line.trim() === "") {
      return false;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isRecord(parsed)) {
      return false;
    }
    if (parsed.type === "custom-title") {
      custom = normalizeLine(nonEmptyString(parsed.customTitle));
      return custom !== undefined;
    }
    if (parsed.type === "ai-title" && fallback === undefined) {
      fallback = normalizeLine(nonEmptyString(parsed.aiTitle));
    }
    return false;
  });
  return custom ?? fallback;
}
