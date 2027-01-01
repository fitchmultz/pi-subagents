// Shared, dependency-free Intercom visibility and protocol text rules.
// Used by both Node Intercom and host-injected Durable/Roam runtimes.

// Standalone harnesses and Durable run without pi-tui. Match its CSI, OSC, APC
// and DCS sequences, including cursor markers that stripVTControlCharacters leaves behind.
const terminalSequences =
  /\x1b(?:\[[0-?]*[ -/]*[@-~]|[\]_][^\x07\x1b]*(?:\x07|\x1b\\)|P[^\x1b]*\x1b\\)/gu;
// A cluster occupies cells if it has a printing base or only terminal spacing marks.
const printingBase =
  /[^\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]/v;
const spacingMarks =
  /^(?:[\p{Spacing_Mark}--[\u1734\u302e\u302f]]|[\u065f\u0f7f\u102b\u102c\u1031\u1033-\u1035\u1038\u103a-\u103e])+$/v;
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function hasVisibleText(text: string): boolean {
  for (const { segment } of graphemes.segment(text.replaceAll(terminalSequences, ""))) {
    const trimmed = segment.trim();
    if (printingBase.test(trimmed) || spacingMarks.test(trimmed)) {
      return true;
    }
  }
  return false;
}

// Protocol text permits line feeds, carriage returns, and tabs, but rejects other C0/C1 controls.
const UNSAFE_TEXT_CONTROLS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
const UNSAFE_TEXT_CONTROLS_GLOBAL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;
// Protocol labels are single-line fields and reject every C0/C1 control.
const UNSAFE_LABEL_CONTROLS = /[\u0000-\u001f\u007f-\u009f]/;
const UNSAFE_INLINE_SPACE = /[\u0000-\u001f\u007f-\u009f\s]+/gu;

export function sanitizeTerminalText(value: string): string {
  return value
    .replaceAll(terminalSequences, "")
    .replaceAll("\r\n", "\n")
    .replaceAll("\r", "\n")
    .replaceAll("\t", "   ")
    .replace(UNSAFE_TEXT_CONTROLS_GLOBAL, " ")
    .toWellFormed();
}

export function sanitizeTerminalInline(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = value
    .replaceAll(terminalSequences, "")
    .replace(UNSAFE_INLINE_SPACE, " ")
    .trim()
    .toWellFormed();
  return cleaned === "" ? undefined : cleaned;
}

export const MAX_WORKING_ON_LENGTH = 256;
export const LAST_MESSAGE_PAGE_LIMIT = 16_384;

export function safeText(value: unknown): value is string {
  return typeof value === "string" && !UNSAFE_TEXT_CONTROLS.test(value);
}

// A rejected label can still be a string. Narrow only to validated protocol labels.
declare const label: unique symbol;
export type SafeLabel = string & { readonly [label]: true };

export function safeLabel(value: unknown): value is SafeLabel {
  return typeof value === "string" && value.length > 0 && !UNSAFE_LABEL_CONTROLS.test(value);
}

export function optionalLabel(value: unknown): boolean {
  return value === undefined || safeLabel(value);
}

export function attachmentProblem(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return "type must be file, snippet or context";
  }
  const type: unknown = Reflect.get(value, "type");
  if (type !== "file" && type !== "snippet" && type !== "context") {
    return "type must be file, snippet or context";
  }
  if (!safeLabel(Reflect.get(value, "name"))) {
    return "name must be nonempty single-line text without control characters";
  }
  if (!safeText(Reflect.get(value, "content"))) {
    return "content must be plain text; remove ANSI escapes and control characters";
  }
  if (!optionalLabel(Reflect.get(value, "language"))) {
    return "language must be nonempty single-line text without controls, or omit it";
  }
  return undefined;
}

export function sendContentProblem(message: unknown, attachments?: unknown): string | undefined {
  if (!safeText(message)) {
    return "message must be plain text; remove ANSI escapes and control characters";
  }
  if (attachments === undefined) {
    return undefined;
  }
  if (!Array.isArray(attachments)) {
    return "attachments must be an array";
  }
  for (const [index, item] of attachments.entries()) {
    const problem = attachmentProblem(item);
    if (problem !== undefined) {
      return `attachments[${index}].${problem}`;
    }
  }
  return undefined;
}
