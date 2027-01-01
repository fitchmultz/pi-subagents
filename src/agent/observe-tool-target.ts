import { sanitizeTerminalInline } from "../shared/intercom-text.ts";
import { isRecord } from "../shared/unknown.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";

const targetFields = [
  "path",
  "filePath",
  "file_path",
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
const targetLimit = 256;
const lineNumberLimit = 32;

export function toolTargetFieldLimit(key: string | number | undefined): number {
  if (key === "offset" || key === "limit") {
    return lineNumberLimit;
  }
  return typeof key === "string" && targetFields.includes(key) ? targetLimit : 0;
}

function lineNumber(value: unknown): number | undefined {
  const number =
    typeof value === "string" && value.length < lineNumberLimit && value.trim() !== ""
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

export function toolTarget(args: unknown, name?: string): string | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  for (const field of targetFields) {
    const value = args[field];
    if (typeof value === "string") {
      const cleaned = sanitizeTerminalInline(sliceUtf16Page(value, 0, targetLimit).text);
      if (cleaned !== undefined) {
        if (
          name === "read" &&
          (field === "path" || field === "filePath" || field === "file_path")
        ) {
          const range = readRange(args["offset"], args["limit"]);
          return sliceUtf16Page(cleaned, 0, targetLimit - range.length).text + range;
        }
        return cleaned;
      }
    }
  }
  return undefined;
}
