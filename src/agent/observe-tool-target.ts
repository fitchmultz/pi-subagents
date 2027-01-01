import { sanitizeTerminalInline } from "../shared/intercom-text.ts";
import { isRecord } from "../shared/unknown.ts";
import { sliceUtf16Page } from "../shared/utf16-page.ts";

const targetFields = [
  "path",
  "filePath",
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

export function toolTargetFieldLimit(key: string | number | undefined): number {
  return typeof key === "string" && targetFields.includes(key) ? targetLimit : 0;
}

export function toolTarget(args: unknown): string | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  for (const field of targetFields) {
    const value = args[field];
    if (typeof value === "string") {
      const cleaned = sanitizeTerminalInline(sliceUtf16Page(value, 0, targetLimit).text);
      if (cleaned !== undefined) {
        return cleaned;
      }
    }
  }
  return undefined;
}
