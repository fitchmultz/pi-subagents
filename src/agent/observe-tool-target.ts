import { basename } from "node:path";
import { sanitizeTerminalInline } from "../shared/intercom-text.ts";
import { JOURNAL_CONTENT_PREVIEW_UNITS } from "../shared/journal-projections.ts";
import { isRecord } from "../shared/unknown.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";

const pathFields = ["path", "filePath", "file_path"];
const targetFields = [
  ...pathFields,
  "command",
  "code",
  "query",
  "pattern",
  "url",
  "description",
  "action",
  "name",
  "id",
  "to",
  "cwd",
];
export type ToolTarget =
  | { readonly kind: "text"; readonly text: string }
  | {
      readonly kind: "path";
      readonly text: string;
      readonly leaf: string | undefined;
      readonly range: string;
    };

export function toolTargetFieldLimit(key: string | number | undefined): number {
  if (
    typeof key === "string" &&
    (key === "offset" || key === "limit" || targetFields.includes(key))
  ) {
    // Detect overflow without mistaking a clipped number for a complete one.
    // Two units of lookahead cover a surrogate pair at the boundary.
    return JOURNAL_CONTENT_PREVIEW_UNITS + 2;
  }
  return 0;
}

function lineNumber(value: unknown): number | undefined {
  const number =
    typeof value === "string" &&
    value.length <= JOURNAL_CONTENT_PREVIEW_UNITS &&
    value.trim() !== ""
      ? Number(value)
      : value;
  return typeof number === "number" && Number.isFinite(number) ? number : undefined;
}

// Match Pi's read label without loading its SDK from the journal metadata path.
function readRange(offset: unknown, limit: unknown): string {
  const from = offset ?? undefined;
  const lines = limit ?? undefined;
  if (from === undefined && lines === undefined) {
    return "";
  }
  const start = lineNumber(from ?? 1);
  if (start === undefined) {
    return "";
  }
  if (lines === undefined) {
    return `:${start}`;
  }
  const count = lineNumber(lines);
  if (count === undefined) {
    return "";
  }
  const end = start + count - 1;
  return end === 0 ? `:${start}` : `:${start}-${end}`;
}

export function toolTarget(args: unknown, name?: string): ToolTarget | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  for (const field of targetFields) {
    const value = args[field];
    if (typeof value !== "string") {
      continue;
    }
    const { text } = sliceUtf16Page(value, 0, JOURNAL_CONTENT_PREVIEW_UNITS);
    const cleaned = sanitizeTerminalInline(text);
    if (cleaned === undefined) {
      continue;
    }
    const complete = text.length === value.length;
    const preview = complete ? cleaned : `${cleaned}…`;
    if (pathFields.includes(field)) {
      return {
        kind: "path",
        text: preview,
        leaf: complete ? basename(cleaned) : undefined,
        range: name === "read" ? readRange(args["offset"], args["limit"]) : "",
      };
    }
    return { kind: "text", text: preview };
  }
  return undefined;
}
