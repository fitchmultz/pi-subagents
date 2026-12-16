import { isRecord } from "./unknown.ts";

/** Index the original text in a formatted message without parsing user-controlled delimiters. */
export function textSpan(header: string, text: string): { textStart: number; textEnd: number } {
  return { textStart: header.length, textEnd: header.length + text.length };
}

export function readMessageText(content: unknown, metadata: unknown): string | undefined {
  if (typeof content !== "string" || !isRecord(metadata)) {
    return;
  }
  const { textStart, textEnd } = metadata;
  if (
    typeof textStart === "number" &&
    Number.isInteger(textStart) &&
    textStart >= 0 &&
    typeof textEnd === "number" &&
    Number.isInteger(textEnd) &&
    textEnd >= textStart &&
    textEnd <= content.length
  ) {
    return content.slice(textStart, textEnd);
  }
  return;
}
