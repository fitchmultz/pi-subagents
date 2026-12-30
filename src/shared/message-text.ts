import { isRecord } from "./unknown.ts";
import { isSurrogatePairAt } from "./utf16-page.ts";

/** Index the original text in a formatted message without parsing user-controlled delimiters. */
export function textSpan(header: string, text: string): { textStart: number; textEnd: number } {
  return { textStart: header.length, textEnd: header.length + text.length };
}

export function messageTextSpan(
  content: string,
  metadata: unknown,
): { readonly start: number; readonly end: number } | undefined {
  if (
    !isRecord(metadata) ||
    !Object.hasOwn(metadata, "textStart") ||
    !Object.hasOwn(metadata, "textEnd")
  ) {
    return undefined;
  }
  const { textStart, textEnd } = metadata;
  if (
    typeof textStart === "number" &&
    Number.isInteger(textStart) &&
    textStart >= 0 &&
    typeof textEnd === "number" &&
    Number.isInteger(textEnd) &&
    textEnd >= textStart &&
    textEnd <= content.length &&
    !isSurrogatePairAt(content, textStart - 1) &&
    !isSurrogatePairAt(content, textEnd - 1)
  ) {
    return { start: textStart + 0, end: textEnd + 0 };
  }
  return undefined;
}

export function readMessageText(content: unknown, metadata: unknown): string | undefined {
  if (typeof content !== "string") {
    return;
  }
  const span = messageTextSpan(content, metadata);
  return span === undefined ? undefined : content.slice(span.start, span.end);
}
