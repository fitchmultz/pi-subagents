import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { historyReader, type TreeSnapshot } from "./overseer-diff.ts";

export interface Output {
  readonly file: string;
  readonly kind: "write" | "append" | "patch" | "create";
  readonly text: string | undefined;
}

type EditorFile = { kind: Output["kind"]; path: unknown; text: unknown };

function editorFiles({ toolName, input, details }: ToolResultEvent): EditorFile[] {
  if (toolName === "write") {
    return [{ path: input.path, kind: "write", text: input.content }];
  }
  if (toolName === "write_files") {
    const files = isUnknownArray(input.files) ? input.files : [];
    return files
      .filter(isRecord)
      .map((file) => ({ path: file.path, kind: "write", text: file.content }));
  }
  if (!isRecord(details)) {
    return [];
  }
  if (toolName === "edit") {
    return [{ path: input.path, kind: "patch", text: details.patch }];
  }
  const files = isUnknownArray(details.files) ? details.files : [];
  return files
    .filter(isRecord)
    .filter((file) => file.status === "applied" && file.diffTruncated === false)
    .map((file) => ({
      path: file.path,
      kind: file.operation === "create" && file.bytesBefore === 0 ? "create" : "patch",
      text: file.diff,
    }));
}

export function editorOutputs(
  event: ToolResultEvent,
  relative: (file: string) => string | undefined,
): ReadonlyMap<string, Output> {
  const outputs = new Map<string, Output>();
  for (const { path, kind, text } of editorFiles(event)) {
    if (typeof path === "string" && typeof text === "string") {
      const file = relative(path);
      if (file !== undefined) {
        outputs.set(file, { file, kind, text });
      }
    }
  }
  return outputs;
}

async function patchedContent(before: string, patch: string) {
  const { applyPatch } = await import("diff");
  try {
    const result = applyPatch(before, patch);
    return result === false || result === before ? undefined : result;
  } catch {
    // A malformed or multi-file patch can't prove this file's contents.
    return;
  }
}

async function expectedContent(
  { kind, text }: Output,
  before: TreeSnapshot,
  blob: (tree: string) => Promise<string | undefined>,
) {
  if (kind === "write" || text === undefined) {
    return text;
  }
  if (text === "" || before.tree === undefined) {
    return;
  }
  const prior = kind === "create" ? "" : await blob(before.tree);
  if (prior === undefined || prior.includes("\uFFFD")) {
    return;
  }
  return kind === "append" ? prior + text : patchedContent(prior, text);
}

// A tool's snapshot might already contain another writer's overwrite. Use the
// receipt's path for both immutable blobs, never a path supplied by patch text.
export async function matchesOutput(
  output: Output | undefined,
  before: TreeSnapshot,
  { commonGitDir, tree }: TreeSnapshot,
  signal: AbortSignal,
): Promise<boolean> {
  if (output === undefined || commonGitDir === undefined || tree === undefined) {
    return false;
  }
  const read = historyReader(commonGitDir, signal);
  const blob = (id: string) => read(["cat-file", "blob", `${id}:${output.file}`]);
  const expected = await expectedContent(output, before, blob);
  // The text reader substitutes U+FFFD for undecodable bytes.
  return expected !== undefined && !expected.includes("\uFFFD") && (await blob(tree)) === expected;
}
