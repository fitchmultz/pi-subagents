import type { Projection } from "./json-projection.ts";

export const JOURNAL_CONTENT_PREVIEW_UNITS = 2048;

const entryFields = new Set([
  "type",
  "id",
  "parentId",
  "timestamp",
  "version",
  "cwd",
  "parentSession",
  "checkpoint",
  "provider",
  "model",
  "modelId",
  "thinkingLevel",
  "customType",
  "firstKeptEntryId",
  "fromId",
]);
const messageFields = new Set([
  "role",
  "provider",
  "model",
  "responseModel",
  "thinkingLevel",
  "usage",
  "stopReason",
  "errorMessage",
  "timestamp",
  "toolCallId",
  "toolName",
  "isError",
  "content",
  "command",
  "output",
  "exitCode",
  "cancelled",
]);
const contentFields = new Set(["type", "id", "name", "text", "thinking", "mimeType"]);
const detailFields = new Set(["bodyText", "message", "from"]);

function contentProjection(path: readonly (string | number)[]): boolean | number {
  if (path.length === 2) {
    return JOURNAL_CONTENT_PREVIEW_UNITS;
  }
  if (typeof path[2] !== "number") {
    return false;
  }
  if (path.length === 3) {
    return JOURNAL_CONTENT_PREVIEW_UNITS;
  }
  if (path[3] === "arguments") {
    return true;
  }
  return path.length === 4 && contentFields.has(String(path[3])) && JOURNAL_CONTENT_PREVIEW_UNITS;
}
/** Metadata/previews, never unrelated custom data, image bytes or raw tool details. */
function messageProjection(path: readonly (string | number)[]): boolean | number {
  if (path.length === 1) {
    return true;
  }
  if (!messageFields.has(String(path[1]))) {
    return false;
  }
  if (path[1] === "content") {
    return contentProjection(path);
  }
  return path[1] === "usage" ? true : path.length === 2 && 4096;
}
export const nativeProjection: Projection = (path) => {
  if (path.length === 0) {
    return true;
  }
  if (path[0] === "message") {
    return messageProjection(path);
  }
  if (path[0] === "summary") {
    return path.length === 1 && 2048;
  }
  if (path[0] === "content") {
    return (path.length === 1 || typeof path[1] === "number") && 2048;
  }
  if (path[0] === "details") {
    return (path.length === 1 || (path.length === 2 && detailFields.has(String(path[1])))) && 2048;
  }
  if (path[0] === "usage") {
    return true;
  }
  return path.length === 1 && entryFields.has(String(path[0])) && 4096;
};
