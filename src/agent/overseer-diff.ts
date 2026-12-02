import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { missing } from "./storage.ts";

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

function git(cwd: string, args: readonly string[], env?: NodeJS.ProcessEnv): string | undefined {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      maxBuffer: 67108864,
      ...(env === undefined ? {} : { env }),
    });
  } catch {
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
function writeWorkingTree(topLevel: string, excluded: readonly string[]): string | undefined {
  const index = trimmed(
    git(topLevel, ["rev-parse", "--path-format=absolute", "--git-path", "index"]),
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
    return git(topLevel, ["add", "-A", "--", ...pathspec], env) === undefined
      ? undefined
      : trimmed(git(topLevel, ["write-tree"], env));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function comparisonBase(cwd: string, branch: string, head: string): TreeSnapshot["base"] {
  const ref = trimmed(git(cwd, ["config", "--get", `branch.${branch}.gh-merge-base`]));
  if (ref === undefined) {
    return undefined;
  }
  const commit = trimmed(git(cwd, ["merge-base", "--", ref, head]));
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

function workingTree(
  top: string,
  excluded: readonly string[],
  status: string | undefined,
): string | undefined {
  if (status === undefined) {
    return undefined;
  }
  if (status === "") {
    const clean = trimmed(git(top, ["rev-parse", "--verify", "HEAD^{tree}"]));
    if (clean !== undefined) {
      return clean;
    }
  }
  return writeWorkingTree(top, excluded);
}

export function captureSnapshot(cwd: string, excludePaths: readonly string[]): TreeSnapshot {
  const topLevel = trimmed(git(cwd, ["rev-parse", "--show-toplevel"]));
  const gitDir = trimmed(git(cwd, ["rev-parse", "--absolute-git-dir"]));
  if (topLevel === undefined || gitDir === undefined) {
    return NON_GIT;
  }
  const branch = trimmed(git(topLevel, ["symbolic-ref", "--quiet", "HEAD"]))?.replace(
    /^refs\/heads\//u,
    "",
  );
  const head = trimmed(git(topLevel, ["rev-parse", "--verify", "HEAD"]));
  const base =
    branch !== undefined && head !== undefined ? comparisonBase(topLevel, branch, head) : undefined;
  const status = git(topLevel, [
    "--no-optional-locks",
    "status",
    "--porcelain=v2",
    "-z",
    "--no-renames",
    "--untracked-files=all",
  ]);
  const intermediate = intermediateOperation(gitDir, head, status);
  const tree =
    intermediate === undefined
      ? workingTree(topLevel, excludedPrefixes(topLevel, excludePaths), status)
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

export function rewrittenHead(cwd: string, previous: TreeSnapshot, next: TreeSnapshot): boolean {
  return (
    previous.head !== undefined &&
    next.head !== undefined &&
    previous.head !== next.head &&
    git(cwd, ["merge-base", "--is-ancestor", previous.head, next.head]) === undefined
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

function runTreeDiff(input: {
  readonly cwd: string;
  readonly top: string;
  readonly fromTree: string;
  readonly toTree: string;
  readonly excerptLimit: number;
}): TreeDelta {
  const { cwd, top, fromTree, toTree, excerptLimit } = input;
  const names = git(top, ["diff", "--name-only", "-z", fromTree, toTree]);
  const diff = git(top, ["diff", "--no-color", fromTree, toTree]);
  const stat = git(top, ["diff", "--numstat", fromTree, toTree]);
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

export function diffSnapshots(
  cwd: string,
  from: TreeSnapshot,
  to: TreeSnapshot,
  excerptLimit: number,
): TreeDelta {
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
  });
}
