import { execFile } from "node:child_process";
import { once } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import { missing } from "./storage.ts";

const execFileAsync = promisify(execFile);

export interface TreeSnapshot {
  readonly isGit: boolean;
  readonly topLevel: string | undefined;
  readonly gitDir?: string;
  readonly branch?: string | undefined;
  readonly head?: string | undefined;
  readonly base?: { readonly ref: string; readonly commit: string } | undefined;
  readonly intermediate?: string | undefined;
  readonly intermediateKey?: string | undefined;
  readonly tree: string | undefined;
  readonly unreadable: boolean;
}

export interface TreeDelta {
  readonly files: readonly string[];
  readonly diff: string;
  readonly stat: string;
  readonly diffCommand: string | undefined;
  readonly lineCount: number;
  readonly unreadable: boolean;
}

const NON_GIT: TreeSnapshot = {
  isGit: false,
  topLevel: undefined,
  tree: undefined,
  unreadable: false,
};

export const UNREADABLE_DIFF_MARKER = "(git-diff-unavailable)";

const EMPTY_DELTA: TreeDelta = {
  files: [],
  diff: "",
  stat: "",
  diffCommand: undefined,
  lineCount: 0,
  unreadable: false,
};

const UNREADABLE_DELTA: TreeDelta = {
  files: [UNREADABLE_DIFF_MARKER],
  diff: "",
  stat: "",
  diffCommand: undefined,
  lineCount: 0,
  unreadable: true,
};

async function git(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  signal.throwIfAborted();
  const command = execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 67108864,
    timeout: 30_000,
    killSignal: "SIGKILL",
    signal,
    env,
  });
  try {
    const { stdout } = await command;
    signal.throwIfAborted();
    return stdout;
  } catch {
    const { child } = command;
    // Abort rejects execFile before Git exits. Reap it before removing its temporary index.
    if (
      signal.aborted &&
      child.pid !== undefined &&
      child.exitCode === null &&
      child.signalCode === null
    ) {
      await once(child, "exit");
    }
    signal.throwIfAborted();
    return undefined;
  }
}

function trimmed(value: string | undefined): string | undefined {
  const s = value?.trim();
  return s !== undefined && s.length > 0 ? s : undefined;
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
}

function toPosix(value: string): string {
  return value.replaceAll("\\", "/");
}

function excludedPrefixes(topLevel: string, excludePaths: readonly string[]): string[] {
  const root = safeRealpath(topLevel);
  const prefixes: string[] = [];
  for (const target of excludePaths) {
    const rel = path.relative(root, safeRealpath(target));
    if (rel === "" || rel.startsWith("..") || path.isAbsolute(rel)) {
      continue;
    }
    prefixes.push(toPosix(rel));
  }
  return prefixes;
}

/**
 * Writes the working tree as a git tree object via a temporary index copy so the real index
 * and working tree stay untouched.
 */
async function writeWorkingTree(
  topLevel: string,
  excluded: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
  const index = trimmed(
    await git(topLevel, ["rev-parse", "--path-format=absolute", "--git-path", "index"], signal),
  );
  if (index === undefined) {
    return undefined;
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-overseer-"));
  try {
    const env = { ...process.env, GIT_INDEX_FILE: path.join(tempDir, "index") };
    try {
      const written = Math.floor(fs.statSync(index).mtimeMs / 1000);
      fs.copyFileSync(index, env.GIT_INDEX_FILE);
      fs.utimesSync(env.GIT_INDEX_FILE, written, written);
    } catch (error) {
      if (!missing(error)) {
        throw error;
      }
    }
    const pathspec = [".", ...excluded.map((prefix) => `:(exclude,top,literal)${prefix}`)];
    return (await git(topLevel, ["add", "-A", "--", ...pathspec], signal, env)) === undefined
      ? undefined
      : trimmed(await git(topLevel, ["write-tree"], signal, env));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function comparisonBase(
  cwd: string,
  branch: string,
  head: string,
  signal: AbortSignal,
): Promise<TreeSnapshot["base"]> {
  const ref = trimmed(
    await git(cwd, ["config", "--get", `branch.${branch}.gh-merge-base`], signal),
  );
  if (ref === undefined) {
    return undefined;
  }
  const commit = trimmed(await git(cwd, ["merge-base", "--", ref, head], signal));
  return commit === undefined ? undefined : { ref, commit };
}

function readGitFile(gitDir: string, relative: string): string {
  try {
    return fs.readFileSync(path.join(gitDir, relative), "utf8").trim();
  } catch {
    return "";
  }
}

function intermediateOperation(
  gitDir: string,
  head: string | undefined,
  status: string | undefined,
): { readonly label: string; readonly key: string } | undefined {
  if (
    ["rebase-merge", "rebase-apply", "REBASE_HEAD"].some((p) => fs.existsSync(path.join(gitDir, p)))
  ) {
    const parts = [
      "rebase",
      head ?? "",
      readGitFile(gitDir, "REBASE_HEAD"),
      readGitFile(gitDir, "rebase-merge/orig-head"),
      readGitFile(gitDir, "rebase-merge/onto"),
      readGitFile(gitDir, "rebase-apply/orig-head"),
      readGitFile(gitDir, "rebase-apply/next"),
    ];
    return { label: "rebase in progress", key: parts.join(":") };
  }
  if (fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
    return {
      label: "merge in progress",
      key: `merge:${head ?? ""}:${readGitFile(gitDir, "MERGE_HEAD")}`,
    };
  }
  const conflicts = status?.split("\0").filter((record) => record.startsWith("u ")) ?? [];
  if (conflicts.length > 0) {
    return {
      label: "unresolved index conflicts",
      key: `conflicts:${head ?? ""}:${conflicts.join("\0")}`,
    };
  }
  return undefined;
}

async function workingTree(
  top: string,
  excluded: readonly string[],
  status: string | undefined,
  signal: AbortSignal,
): Promise<string | undefined> {
  if (status === undefined) {
    return undefined;
  }
  if (status === "") {
    const clean = trimmed(await git(top, ["rev-parse", "--verify", "HEAD^{tree}"], signal));
    if (clean !== undefined) {
      return clean;
    }
  }
  return writeWorkingTree(top, excluded, signal);
}

export async function captureSnapshot(
  cwd: string,
  excludePaths: readonly string[],
  signal: AbortSignal,
): Promise<TreeSnapshot> {
  const topLevel = trimmed(await git(cwd, ["rev-parse", "--show-toplevel"], signal));
  const gitDir = trimmed(await git(cwd, ["rev-parse", "--absolute-git-dir"], signal));
  if (topLevel === undefined || gitDir === undefined) {
    return NON_GIT;
  }
  const branch = trimmed(await git(topLevel, ["symbolic-ref", "--quiet", "HEAD"], signal))?.replace(
    /^refs\/heads\//u,
    "",
  );
  const head = trimmed(await git(topLevel, ["rev-parse", "--verify", "HEAD"], signal));
  const base =
    branch !== undefined && head !== undefined
      ? await comparisonBase(topLevel, branch, head, signal)
      : undefined;
  const status = await git(
    topLevel,
    [
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ],
    signal,
  );
  const intermediate = intermediateOperation(gitDir, head, status);
  const tree =
    intermediate === undefined
      ? await workingTree(topLevel, excludedPrefixes(topLevel, excludePaths), status, signal)
      : undefined;
  return {
    isGit: true,
    topLevel,
    gitDir,
    branch,
    head,
    base,
    intermediate: intermediate?.label,
    intermediateKey: intermediate?.key,
    tree,
    unreadable: tree === undefined,
  };
}

function repoRelativeFiles(cwd: string, topLevel: string, rawNames: string): string[] {
  const base = safeRealpath(cwd);
  const top = safeRealpath(topLevel);
  return rawNames
    .split("\0")
    .filter(Boolean)
    .map((repoRel) => toPosix(path.relative(base, path.join(top, repoRel))))
    .toSorted();
}

export async function rewrittenHead(
  cwd: string,
  previous: TreeSnapshot,
  next: TreeSnapshot,
  signal: AbortSignal,
): Promise<boolean> {
  return (
    previous.head !== undefined &&
    next.head !== undefined &&
    previous.head !== next.head &&
    (await git(cwd, ["merge-base", "--is-ancestor", previous.head, next.head], signal)) ===
      undefined
  );
}

function countDiffLines(diff: string): number {
  if (diff === "") {
    return 0;
  }
  let count = 0;
  for (const line of diff.split("\n")) {
    if (
      (line.startsWith("+") && !line.startsWith("+++ ")) ||
      (line.startsWith("-") && !line.startsWith("--- "))
    ) {
      count += 1;
    }
  }
  return count;
}

function isUnreadableDelta(from: TreeSnapshot, to: TreeSnapshot): boolean {
  return (
    !from.isGit ||
    !to.isGit ||
    from.gitDir !== to.gitDir ||
    from.unreadable ||
    to.unreadable ||
    from.tree === undefined ||
    to.tree === undefined
  );
}

async function runTreeDiff(input: {
  readonly cwd: string;
  readonly top: string;
  readonly fromTree: string;
  readonly toTree: string;
  readonly excerptLimit: number;
  readonly signal: AbortSignal;
}): Promise<TreeDelta> {
  const { cwd, top, fromTree, toTree, excerptLimit, signal } = input;
  const names = await git(top, ["diff", "--name-only", "-z", fromTree, toTree], signal);
  const diff = await git(top, ["diff", "--no-color", fromTree, toTree], signal);
  const stat = await git(top, ["diff", "--numstat", fromTree, toTree], signal);
  if (names === undefined || diff === undefined || stat === undefined) {
    return UNREADABLE_DELTA;
  }
  return {
    files: repoRelativeFiles(cwd, top, names),
    diff,
    stat: stat.trimEnd(),
    diffCommand: diff.length > excerptLimit ? `git diff ${fromTree} ${toTree}` : undefined,
    lineCount: countDiffLines(diff),
    unreadable: false,
  };
}

export async function diffSnapshots(
  cwd: string,
  from: TreeSnapshot,
  to: TreeSnapshot,
  { excerptLimit, signal }: { readonly excerptLimit: number; readonly signal: AbortSignal },
): Promise<TreeDelta> {
  signal.throwIfAborted();
  if (!from.isGit && !to.isGit) {
    return EMPTY_DELTA;
  }
  if (isUnreadableDelta(from, to)) {
    return UNREADABLE_DELTA;
  }
  const fromTree = from.tree ?? "";
  const toTree = to.tree ?? "";
  if (fromTree === toTree) {
    return EMPTY_DELTA;
  }
  return runTreeDiff({
    cwd,
    top: to.topLevel ?? from.topLevel ?? cwd,
    fromTree,
    toTree,
    excerptLimit,
    signal,
  });
}
