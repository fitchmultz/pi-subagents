import type { Projection } from "./json-projection.ts";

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
  "usage",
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
  if (path.length <= 3) {
    return 2048;
  }
  if (path[3] === "arguments") {
    return true;
  }
  return contentFields.has(String(path[3])) ? 2048 : false;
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
  return path[1] === "usage" ? true : 4096;
}
export const nativeProjection: Projection = (path) => {
  if (path.length === 0) {
    return true;
  }
  if (path[0] === "message") {
    return messageProjection(path);
  }
  if (path[0] === "summary" || path[0] === "content") {
    return 2048;
  }
  if (path[0] === "details") {
    return path.length === 1 || detailFields.has(String(path[1])) ? 2048 : false;
  }
  return entryFields.has(String(path[0])) ? 4096 : false;
};
