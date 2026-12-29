import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { historyReader, type TreeSnapshot } from "./overseer-diff.ts";

export interface Output {
  readonly file: string;
  readonly kind: "write" | "append" | "patch" | "create" | "delete" | "move";
  readonly text: string | undefined;
  readonly source?: string | undefined;
}

type EditorFile = {
  kind: Output["kind"];
  path: unknown;
  text?: unknown;
  moveTo?: unknown;
};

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
    .map((file) => {
      if (file.operation === "delete") {
        return { path: file.path, kind: "delete", text: file.diff };
      }
      if (file.operation === "move") {
        return { path: file.path, kind: "move", text: file.diff, moveTo: file.moveTo };
      }
      return {
        path: file.path,
        kind: file.operation === "create" && file.bytesBefore === 0 ? "create" : "patch",
        text: file.diff,
      };
    });
}

export function editorOutputs(
  event: ToolResultEvent,
  relative: (file: string) => string | undefined,
): ReadonlyMap<string, Output> {
  const outputs = new Map<string, Output>();
  for (const { path, kind, text, moveTo } of editorFiles(event)) {
    if (kind === "delete") {
      if (typeof path !== "string") {
        continue;
      }
      const file = relative(path);
      if (file !== undefined) {
        outputs.set(file, { file, kind, text: undefined });
      }
      continue;
    }
    if (kind === "move") {
      if (typeof path !== "string" || typeof moveTo !== "string" || typeof text !== "string") {
        continue;
      }
      const source = relative(path);
      const file = relative(moveTo);
      if (source !== undefined && file !== undefined) {
        const output: Output = { file, kind: "move", text, source };
        outputs.set(source, output);
        outputs.set(file, output);
      }
      continue;
    }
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

async function moveExpectedContent(
  source: string | undefined,
  text: string,
  before: TreeSnapshot,
  blob: (tree: string, file: string) => Promise<string | undefined>,
) {
  if (before.tree === undefined || source === undefined) {
    return;
  }
  const prior = await blob(before.tree, source);
  if (prior === undefined || prior.includes("\uFFFD")) {
    return;
  }
  return patchedContent(prior, text);
}

async function expectedContent(
  { file, kind, text, source }: Output,
  before: TreeSnapshot,
  blob: (tree: string, file: string) => Promise<string | undefined>,
) {
  if (kind === "write" || kind === "delete" || text === undefined) {
    return text;
  }
  if (kind === "move") {
    return moveExpectedContent(source, text, before, blob);
  }
  if (text === "" || before.tree === undefined) {
    return;
  }
  const prior = kind === "create" ? "" : await blob(before.tree, file);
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
  const blob = (id: string, file: string) => read(["cat-file", "blob", `${id}:${file}`]);
  if (output.kind === "delete") {
    return (await blob(tree, output.file)) === undefined;
  }
  if (output.kind === "move") {
    if (output.source === undefined || (await blob(tree, output.source)) !== undefined) {
      return false;
    }
    if (output.text === "") {
      if (before.tree === undefined) {
        return false;
      }
      const [sourceBlob, destinationBlob] = await Promise.all([
        read(["rev-parse", `${before.tree}:${output.source}`]),
        read(["rev-parse", `${tree}:${output.file}`]),
      ]);
      return sourceBlob !== undefined && sourceBlob === destinationBlob;
    }
  }
  const expected = await expectedContent(output, before, blob);
  // The text reader substitutes U+FFFD for undecodable bytes.
  return (
    expected !== undefined &&
    !expected.includes("\uFFFD") &&
    (await blob(tree, output.file)) === expected
  );
}
