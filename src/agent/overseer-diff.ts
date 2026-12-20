import { execFile, spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { isRecord } from "../shared/unknown.ts";
import { trySignalChildTree } from "../shared/post-exit-stdio-guard.ts";
import {
  checkedCommitBatch,
  trackedAdvances,
  unchangedHistory,
  type ReadGit,
} from "./overseer-commits.ts";
import { patchMetadata } from "./overseer-evidence.ts";
import { missing } from "./storage.ts";

const execFileAsync = promisify(execFile);
const GIT_OUTPUT_LIMIT = 64 * 1024 * 1024;
const OUTPUT_LIMIT = Symbol("Git output limit exceeded");

const TREE_DIFF = [
  "-c",
  "core.quotePath=false",
  "diff",
  "--no-ext-diff",
  "--no-color",
  "--src-prefix=a/",
  "--dst-prefix=b/",
];

const diffContext = (lineCount: number): string => (lineCount <= 500 ? "-U8" : "-U3");

export const treeDiffCommand = (from: string, to: string, lineCount: number): string =>
  `git ${TREE_DIFF.join(" ")} ${diffContext(lineCount)} ${from} ${to}`;

export interface TreeSnapshot {
  readonly isGit: boolean;
  readonly topLevel: string | undefined;
  readonly gitDir?: string;
  readonly commonGitDir?: string | undefined;
  readonly capturedAt?: number;
  readonly retired?: true;
  readonly branch?: string | undefined;
  readonly head?: string | undefined;
  readonly clean?: boolean;
  readonly base?: { readonly ref: string; readonly commit: string } | undefined;
  readonly intermediate?: string | undefined;
  readonly intermediateKey?: string | undefined;
  readonly tree: string | undefined;
  readonly unreadable: boolean;
}

export type TreeDelta = {
  readonly files: readonly string[];
  readonly diff: string;
  readonly materialize?: () => Promise<TreeDelta>;
  readonly stat: string;
  readonly diffCommand: string | undefined;
  readonly lineCount: number;
} & (
  | { readonly unreadable: false; readonly truncated?: never }
  | { readonly unreadable: true; readonly truncated?: true }
);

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
  ...EMPTY_DELTA,
  files: [UNREADABLE_DIFF_MARKER],
  unreadable: true,
};

function writeGitInput(stdin: Writable | null, input: string | undefined, stop: () => void): void {
  if (input !== undefined && stdin !== null) {
    stdin.on("error", stop);
    stdin.end(input);
  }
}

async function runGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  {
    env,
    trace,
    input,
  }: {
    env?: NodeJS.ProcessEnv | undefined;
    trace?: Buffer[] | undefined;
    input?: string;
  } = {},
): Promise<string | typeof OUTPUT_LIMIT | undefined> {
  signal.throwIfAborted();
  const windows = process.platform === "win32";
  const child = spawn("git", args, {
    cwd,
    env,
    detached: !windows,
    stdio: [input === undefined ? "ignore" : "pipe", "pipe", "ignore", trace ? "pipe" : "ignore"],
  });
  const closed = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", resolve);
  });
  const chunks: Buffer[] = [];
  let bytes = 0;
  const output = { capped: false };
  let termination: Promise<void> | undefined;
  const terminate = async (): Promise<void> => {
    const { pid } = child;
    if (windows && pid !== undefined && child.exitCode === null) {
      try {
        await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
          windowsHide: true,
        });
        return;
      } catch {
        // Fall back to the Git process if taskkill reports the tree is already gone.
      }
    }
    trySignalChildTree(child, "SIGKILL");
  };
  const stop = (): void => {
    termination ??= terminate();
    child.stdout?.destroy();
  };
  const abort = addAbortListener(signal, stop);
  writeGitInput(child.stdin, input, stop);
  if (trace) {
    child.stdio[3]?.on("data", (chunk: Buffer) => trace.push(chunk));
  }
  child.stdout?.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > GIT_OUTPUT_LIMIT) {
      output.capped = true;
      chunks.length = 0;
      stop();
    } else {
      chunks.push(chunk);
    }
  });
  try {
    const code = await closed;
    await termination;
    signal.throwIfAborted();
    if (output.capped) {
      return OUTPUT_LIMIT;
    }
    return code === 0 ? Buffer.concat(chunks, bytes).toString() : undefined;
  } catch {
    signal.throwIfAborted();
    return undefined;
  } finally {
    abort[Symbol.dispose]();
  }
}

async function git(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal,
  env?: NodeJS.ProcessEnv,
): Promise<string | undefined> {
  const result = await runGit(cwd, args, signal, { env });
  return typeof result === "string" ? result : undefined;
}

function trimmed(value: string | undefined): string | undefined {
  const s = value?.trim();
  return s !== undefined && s.length > 0 ? s : undefined;
}

export function safeRealpath(target: string): string {
  // A removed worktree can still have a symlinked parent. Resolve the surviving prefix.
  let ancestor = target;
  for (;;) {
    try {
      const real = fs.realpathSync.native(ancestor);
      return ancestor === target ? real : path.join(real, path.relative(ancestor, target));
    } catch {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) {
        return path.resolve(target);
      }
      ancestor = parent;
    }
  }
}

function toPosix(value: string): string {
  return value.split(path.sep).join("/");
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
  index: string,
  excluded: readonly string[],
  signal: AbortSignal,
): Promise<string | undefined> {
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
    const pathspec = [
      ".",
      ...excluded.map((prefix) => `:(exclude,top,literal)${prefix}`),
      ":(exclude,glob)**/.pi-apply-edits-*.tmp",
      ":(exclude,glob)**/.pi-apply-edits-*.tmpdir",
      ":(exclude,glob)**/.pi-apply-edits-*.tmpdir/**",
    ];
    return (await git(topLevel, ["add", "-A", "--", ...pathspec], signal, env)) === undefined
      ? undefined
      : trimmed(await git(topLevel, ["write-tree"], signal, env));
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

async function comparisonBase(
  cwd: string,
  branch: string | undefined,
  head: string | undefined,
  signal: AbortSignal,
): Promise<TreeSnapshot["base"]> {
  if (branch === undefined || head === undefined) {
    return;
  }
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
  for (const marker of ["MERGE_HEAD", "CHERRY_PICK_HEAD"]) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      const operation = marker === "MERGE_HEAD" ? "merge" : "cherry-pick";
      return {
        label: `${operation} in progress`,
        key: `${operation}:${head ?? ""}:${readGitFile(gitDir, marker)}`,
      };
    }
  }
  const conflicts = (status ?? "").split("\0").filter((record) => record.startsWith("u "));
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
  index: string,
  {
    head,
    status,
    excluded,
  }: { head: string | undefined; status: string | undefined; excluded: readonly string[] },
  signal: AbortSignal,
): Promise<string | undefined> {
  if (status === undefined) {
    return undefined;
  }
  if (status === "" && head !== undefined) {
    const clean = trimmed(await git(top, ["rev-parse", "--verify", `${head}^{tree}`], signal));
    if (clean !== undefined) {
      return clean;
    }
  }
  return writeWorkingTree(top, index, excluded, signal);
}

async function gitPaths(cwd: string, signal: AbortSignal) {
  const command = ["rev-parse", "--path-format=absolute"];
  const queries = [
    ["--show-toplevel"],
    ["--absolute-git-dir"],
    ["--git-common-dir"],
    ["--git-path", "index"],
  ];
  const paths = await git(cwd, [...command, ...queries.flat()], signal);
  if (paths === undefined) {
    return;
  }
  const lines = paths.slice(0, -1).split("\n");
  // rev-parse does not support NUL separators. Disambiguate embedded newlines.
  const [topLevel, gitDir, commonGitDir, index] =
    lines.length === queries.length
      ? lines
      : await Promise.all(
          queries.map(async (args) => trimmed(await git(cwd, [...command, ...args], signal))),
        );
  if (
    topLevel === undefined ||
    gitDir === undefined ||
    commonGitDir === undefined ||
    index === undefined
  ) {
    return;
  }
  return {
    topLevel,
    gitDir: safeRealpath(gitDir),
    commonGitDir: safeRealpath(commonGitDir),
    index,
  };
}

async function statusDetails(cwd: string, signal: AbortSignal, trace?: Buffer[]) {
  const output = await runGit(
    cwd,
    [
      ...(trace ? ["-c", "status.aheadBehind=false"] : []),
      "--no-optional-locks",
      "status",
      "--porcelain=v2",
      "--branch",
      "--no-ahead-behind",
      "-z",
      "--no-renames",
      "--untracked-files=all",
    ],
    signal,
    {
      trace,
      env: trace
        ? {
            ...process.env,
            GIT_TRACE2_EVENT: "3",
            GIT_TRACE2_EVENT_NESTING: "0",
            GIT_TRACE2_CONFIG_PARAMS: "status.aheadbehind,branch.*.gh-merge-base",
          }
        : undefined,
    },
  );
  return parseStatus(typeof output === "string" ? output : undefined);
}

function parseStatus(raw: string | undefined) {
  // Porcelain v2 reports the branch and exact commit against which it checked the index.
  const oid = raw?.match(/(?:^|\0)# branch\.oid ([^\0]+)\0/u)?.[1];
  const name = raw?.match(/(?:^|\0)# branch\.head ([^\0]+)\0/u)?.[1];
  return {
    head: oid === "(initial)" ? undefined : oid,
    branch: name === "(detached)" ? undefined : name,
    status: raw?.replace(/^(?:# [^\0]*\0)+/u, ""),
  };
}

// Git's Trace2 def_repo and def_param events let status prove which checkout and
// branch configuration it used, including conditional includes. Missing events
// fall back to full discovery. Never reuse a moving comparison ref.
function unchangedCheckout(trace: Buffer[], snapshot: TreeSnapshot): boolean {
  const events = [];
  try {
    for (const line of Buffer.concat(trace).toString().split("\n")) {
      if (!line.includes('"def_repo"') && !line.includes('"def_param"')) {
        continue;
      }
      const event: unknown = JSON.parse(line);
      if (isRecord(event)) {
        events.push(event);
      }
    }
  } catch {
    return false;
  }
  const repositories = events.filter((event) => event.event === "def_repo");
  return (
    repositories.length === 1 &&
    repositories[0]?.worktree === snapshot.topLevel &&
    events.some((event) => event.param === "status.aheadbehind" && event.scope === "command") &&
    !events.some((event) => event.param === `branch.${snapshot.branch ?? ""}.gh-merge-base`)
  );
}

function currentGitDir(top: string): string {
  const dotGit = path.join(top, ".git");
  const pointer =
    fs.statSync(dotGit, { throwIfNoEntry: false })?.isFile() === true
      ? readGitFile(top, ".git").match(/^gitdir: (.+)$/u)?.[1]
      : undefined;
  return safeRealpath(pointer === undefined ? dotGit : path.resolve(top, pointer));
}

export function historyReader(common: string, signal: AbortSignal): ReadGit {
  return (args: string[]) =>
    git(common, [`--git-dir=${common}`, "--no-replace-objects", ...args], signal);
}

// An amend shares the original parents. Local refs cannot establish that a
// fresh sibling is a published squash of the exact tree we're reviewing.
async function possibleAmend(
  common: string,
  [timestamp, oid, tree]: readonly string[],
  { capturedAt, original }: { capturedAt: number; original: readonly string[] },
  signal: AbortSignal,
): Promise<boolean> {
  if (oid === undefined || timestamp === undefined) {
    return true;
  }
  const file = path.join(common, "objects", oid.slice(0, 2), oid.slice(2));
  const written = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  if ((written ?? (Number(timestamp) + 1) * 1000) < capturedAt) {
    return false;
  }
  if (tree !== original[2]) {
    return true;
  }
  const query = [
    "for-each-ref",
    `--contains=${oid}`,
    "--count=1",
    "--format=%(refname)",
    "refs/remotes",
  ];
  const ref = await git(common, [`--git-dir=${common}`, ...query], signal);
  return trimmed(ref) === undefined;
}

async function unchangedBatch(
  common: string,
  commits: readonly string[],
  { capturedAt, advances }: { capturedAt: number; advances: ReadonlySet<string> },
  signal: AbortSignal,
): Promise<boolean> {
  const list = ["rev-list", "--no-walk", "--no-commit-header", "--format=%ct %H %T %P", "--stdin"];
  const args = [`--git-dir=${common}`, "--no-replace-objects", ...list];
  const history = await runGit(common, args, signal, { input: `${commits.join("\n")}\n` });
  if (typeof history !== "string") {
    return false;
  }
  const batch = checkedCommitBatch(advances, commits, history);
  if (batch === undefined) {
    return false;
  }
  for (const row of batch.siblings) {
    if (await possibleAmend(common, row, { capturedAt, original: batch.original }, signal)) {
      return false;
    }
  }
  return true;
}

type CleanSnapshot = TreeSnapshot & {
  topLevel: string;
  gitDir: string;
  tree: string;
  head: string;
};

export function cleanSnapshot(snapshot: TreeSnapshot): snapshot is CleanSnapshot {
  return (
    snapshot.isGit &&
    snapshot.clean === true &&
    !snapshot.unreadable &&
    snapshot.topLevel !== undefined &&
    snapshot.gitDir !== undefined &&
    snapshot.tree !== undefined &&
    snapshot.head !== undefined
  );
}

async function unchangedRefs(
  common: string,
  branch: string | undefined,
  head: string,
  signal: AbortSignal,
): Promise<boolean> {
  if (branch === undefined) {
    return true;
  }
  const local = `refs/heads/${branch}`;
  const remote = `refs/remotes/origin/${branch}`;
  const refs = await git(
    common,
    [`--git-dir=${common}`, "for-each-ref", "--format=%(refname) %(objectname)", local, remote],
    signal,
  );
  if (refs === undefined) {
    return false;
  }
  return refs.split("\n").every((row) => {
    const [ref, oid] = row.split(" ");
    return (ref !== local && ref !== remote) || oid === head;
  });
}

function removedWorktree(snapshot: CleanSnapshot, common: string): boolean {
  return (
    common !== snapshot.gitDir &&
    !fs.existsSync(snapshot.topLevel) &&
    !fs.existsSync(snapshot.gitDir) &&
    fs.existsSync(common)
  );
}

/** A removed checkout has no HEAD or index. Only its last clean, captured tree is
 * reviewable, and only after Git has removed the linked worktree's admin entry. */
async function retiredGitDir(
  snapshot: TreeSnapshot,
  signal: AbortSignal,
): Promise<string | undefined> {
  const common = snapshot.commonGitDir;
  if (!cleanSnapshot(snapshot) || common === undefined || !removedWorktree(snapshot, common)) {
    return undefined;
  }
  const [object, refsMatch] = await Promise.all([
    git(common, [`--git-dir=${common}`, "cat-file", "-e", `${snapshot.tree}^{tree}`], signal),
    unchangedRefs(common, snapshot.branch, snapshot.head, signal),
  ]);
  if (object === undefined || !refsMatch) {
    return undefined;
  }
  if (snapshot.retired === true) {
    return common;
  }
  const advances = await trackedAdvances(historyReader(common, signal), snapshot.head);
  const unchanged = await unchangedHistory(common, snapshot.head, signal, (commits) =>
    unchangedBatch(common, commits, { capturedAt: snapshot.capturedAt ?? 0, advances }, signal),
  );
  return unchanged ? common : undefined;
}

/** Settlement hooks can write without a tool call. A clean HEAD is cheap to verify;
 * a dirty status alone can never prove that file contents are unchanged. */
export async function stillClean(snapshot: TreeSnapshot, signal: AbortSignal): Promise<boolean> {
  if (!cleanSnapshot(snapshot)) {
    return false;
  }
  const { topLevel, gitDir } = snapshot;
  if (!fs.existsSync(topLevel)) {
    return (await retiredGitDir(snapshot, signal)) !== undefined;
  }
  const { status, head, branch } = await statusDetails(topLevel, signal);
  return (
    status === "" &&
    head === snapshot.head &&
    branch === snapshot.branch &&
    intermediateOperation(gitDir, head, status) === undefined
  );
}

function reusable(snapshot?: TreeSnapshot): snapshot is CleanSnapshot {
  return (
    snapshot !== undefined &&
    cleanSnapshot(snapshot) &&
    snapshot.retired !== true &&
    snapshot.base === undefined &&
    ["GIT_DIR", "GIT_WORK_TREE", "GIT_TRACE2_EVENT", "GIT_TRACE2_CONFIG_PARAMS"].every(
      (key) => process.env[key] === undefined,
    )
  );
}

function verified(
  snapshot: TreeSnapshot & { topLevel: string; gitDir: string },
  details: ReturnType<typeof parseStatus>,
  trace: Buffer[],
): boolean {
  const { status, head, branch } = details;
  return (
    status === "" &&
    head === snapshot.head &&
    branch === snapshot.branch &&
    unchangedCheckout(trace, snapshot) &&
    currentGitDir(snapshot.topLevel) === snapshot.gitDir &&
    intermediateOperation(snapshot.gitDir, head, status) === undefined
  );
}

async function discover(cwd: string, signal: AbortSignal, previous?: TreeSnapshot) {
  if (previous !== undefined && !fs.existsSync(cwd)) {
    signal.throwIfAborted();
    const snapshot: TreeSnapshot =
      (await retiredGitDir(previous, signal)) === undefined
        ? NON_GIT
        : { ...previous, retired: true };
    return { snapshot };
  }
  if (reusable(previous)) {
    const trace: Buffer[] = [];
    const details = await statusDetails(cwd, signal, trace);
    if (verified(previous, details, trace)) {
      return { snapshot: previous };
    }
    return { paths: await gitPaths(cwd, signal), details };
  }
  const [paths, details] = await Promise.all([gitPaths(cwd, signal), statusDetails(cwd, signal)]);
  return { paths, details };
}

export async function captureSnapshot(
  cwd: string,
  excludePaths: readonly string[],
  signal: AbortSignal,
  previous?: TreeSnapshot,
): Promise<TreeSnapshot> {
  const capturedAt = Date.now();
  const discovery = await discover(cwd, signal, previous);
  if (discovery.snapshot) {
    return discovery.snapshot;
  }
  if (discovery.paths === undefined) {
    return NON_GIT;
  }
  const { topLevel, gitDir, commonGitDir, index } = discovery.paths;
  const { head, branch, status } = discovery.details;
  const intermediate = intermediateOperation(gitDir, head, status);
  const [base, tree] = await Promise.all([
    comparisonBase(topLevel, branch, head, signal),
    intermediate === undefined
      ? workingTree(
          topLevel,
          index,
          { head, status, excluded: excludedPrefixes(topLevel, excludePaths) },
          signal,
        )
      : undefined,
  ]);
  return {
    isGit: true,
    clean: status === "" && head !== undefined,
    topLevel,
    gitDir,
    commonGitDir,
    ...(commonGitDir === gitDir ? {} : { capturedAt }),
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

interface DiffOptions {
  readonly excerptLimit: number;
  readonly deferPatch?: boolean;
  readonly signal: AbortSignal;
  readonly paths?: readonly string[];
}

async function diffLocation(top: string, snapshot: TreeSnapshot, signal: AbortSignal) {
  if (fs.existsSync(top)) {
    return { directory: top, command: TREE_DIFF };
  }
  const common = await retiredGitDir(snapshot, signal);
  return common === undefined
    ? undefined
    : { directory: common, command: [`--git-dir=${common}`, ...TREE_DIFF] };
}

async function runTreeDiff(
  input: DiffOptions & {
    readonly cwd: string;
    readonly top: string;
    readonly directory: string;
    readonly command: readonly string[];
    readonly fromTree: string;
    readonly toTree: string;
  },
): Promise<TreeDelta> {
  const { cwd, top, directory, command, fromTree, toTree, excerptLimit, signal, paths } = input;
  const comparison = [fromTree, toTree, "--"];
  if (paths !== undefined) {
    if (paths.length === 0) {
      return EMPTY_DELTA;
    }
    comparison.push(...paths.map((file) => `:(literal)${file}`));
  }
  const list = git(directory, [...command, "--name-only", "-z", ...comparison], signal);
  if (excerptLimit === 0) {
    const names = await list;
    return names === undefined
      ? UNREADABLE_DELTA
      : { ...EMPTY_DELTA, files: repoRelativeFiles(cwd, top, names) };
  }
  const [names, stat] = await Promise.all([
    list,
    git(directory, [...command, "--numstat", ...comparison], signal),
  ]);
  if (names === undefined || stat === undefined) {
    return UNREADABLE_DELTA;
  }
  const { lineCount, exclusions, summary } = patchMetadata(stat, names);
  const metadata = { files: repoRelativeFiles(cwd, top, names), stat: stat.trimEnd(), lineCount };
  const diffCommand = treeDiffCommand(fromTree, toTree, lineCount);
  const materialize = async (): Promise<TreeDelta> => {
    const args = [...command, diffContext(lineCount), ...comparison, ...exclusions];
    const value = await runGit(directory, args, signal);
    if (value === undefined) {
      return UNREADABLE_DELTA;
    }
    if (value === OUTPUT_LIMIT) {
      return {
        ...metadata,
        diffCommand,
        diff: "(git patch truncated: exceeds the 64 MiB output limit)",
        unreadable: true,
        truncated: true,
      };
    }
    const diff = summary + value;
    return {
      ...metadata,
      diffCommand: diff.length > excerptLimit ? diffCommand : undefined,
      diff,
      unreadable: false,
    };
  };
  return input.deferPatch === true ? { ...EMPTY_DELTA, ...metadata, materialize } : materialize();
}

export async function diffSnapshots(
  cwd: string,
  from: TreeSnapshot,
  to: TreeSnapshot,
  options: DiffOptions,
): Promise<TreeDelta> {
  options.signal.throwIfAborted();
  if (!from.isGit && !to.isGit) {
    return EMPTY_DELTA;
  }
  if (isUnreadableDelta(from, to)) {
    return UNREADABLE_DELTA;
  }
  const fromTree = from.tree ?? "";
  const toTree = to.tree ?? "";
  const top = to.topLevel ?? from.topLevel ?? cwd;
  const location = await diffLocation(top, to, options.signal);
  if (location === undefined) {
    return UNREADABLE_DELTA;
  }
  if (fromTree === toTree) {
    return EMPTY_DELTA;
  }
  return runTreeDiff({
    cwd,
    top,
    ...location,
    fromTree,
    toTree,
    ...options,
  });
}
