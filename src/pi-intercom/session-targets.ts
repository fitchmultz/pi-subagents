import { execFile, type ExecFileException } from "node:child_process";
import { hash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";
import { originKey } from "./lead-signals.ts";
import { safeLabel } from "./validation.ts";

export const GIT_QUERY_TIMEOUT_MS = 2_000;

export interface TargetIdentity {
  readonly id: string;
  readonly name?: string | undefined;
}

export interface ProjectSessionIdentity extends TargetIdentity {
  readonly cwd: string;
  readonly projectId?: string | undefined;
  readonly repoKey?: string | undefined;
}

export interface SessionGitContext {
  readonly cwd: string;
  readonly projectId: string;
  readonly repoKey?: string | undefined;
  readonly gitRepo?: string | undefined;
  readonly gitBranch?: string | undefined;
  readonly gitPending?: true;
}

export const MIN_SESSION_TARGET_PREFIX_LENGTH = 8;

export function nativePeerId(sessionId: string): string {
  return `pi-${hash("sha256", sessionId, "hex").slice(0, 32)}`;
}

export interface TargetResolution<T extends TargetIdentity> {
  readonly status: "none" | "found" | "ambiguous" | "prefix_too_short";
  readonly target?: T;
  readonly matches: readonly T[];
}

export function shortSessionId(sessionId: string): string {
  return sessionId.slice(0, MIN_SESSION_TARGET_PREFIX_LENGTH);
}

function normalizedPath(value: string): string {
  return path.resolve(value);
}

async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return normalizedPath(target);
  }
}

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, LC_ALL: "C" };
  delete env["GIT_DIR"];
  delete env["GIT_COMMON_DIR"];
  delete env["GIT_WORK_TREE"];
  // Legacy GIT_CONFIG overrides only `git config`, not this checkout's actual config.
  delete env["GIT_CONFIG"];
  return env;
}

interface GitOutput {
  readonly kind: "ok" | "none" | "timeout" | "error";
  readonly lines: readonly string[];
}

const GIT_OUTPUT_BYTES = 4096;
const GIT_LS_FILES_BASE_BYTES = 4 * 1024 * 1024;

function lsFilesMaxBuffer(files: ReadonlySet<string>): number {
  let bytes = 0;
  for (const file of files) {
    bytes += Buffer.byteLength(file) + 1;
  }
  return Math.max(GIT_LS_FILES_BASE_BYTES, bytes * 4);
}

function gitNoResult(command: string | undefined, code: unknown, stderr: string): boolean {
  switch (command ?? "") {
    case "config":
      return code === 1 && stderr === "";
    case "symbolic-ref":
      return code === 1;
    case "remote":
      return code === 2 && stderr.startsWith("error: No such remote");
    case "rev-parse":
      return (
        code === 128 &&
        (stderr.startsWith("fatal: not a git repository") ||
          stderr.startsWith("fatal: gitfile does not point to a valid repository") ||
          (stderr.startsWith("fatal: cannot change to ") &&
            (stderr.includes(": No such file or directory") ||
              stderr.includes(": Not a directory"))))
      );
    default:
      return false;
  }
}

function gitOutput(
  command: string | undefined,
  error: ExecFileException | null,
  stdout: string,
  stderr: string,
): GitOutput {
  if (error?.killed === true || typeof error?.signal === "string") {
    return { kind: "timeout", lines: [] };
  }
  if (stdout.includes("\0")) {
    return { kind: "error", lines: [] };
  }
  const stripped = stdout.replace(/\r?\n$/, "");
  const lines = stripped === "" ? [] : stripped.split(/\r?\n/);
  if (error === null) {
    return { kind: lines.length === 0 ? "none" : "ok", lines };
  }
  return { kind: gitNoResult(command, error.code, stderr) ? "none" : "error", lines };
}

function execGit(
  cwd: string,
  args: readonly string[],
  signal: AbortSignal | undefined,
  maxBuffer = GIT_OUTPUT_BYTES,
): Promise<{ error: ExecFileException | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        cwd: path.dirname(process.execPath),
        encoding: "utf8",
        env: sanitizedGitEnv(),
        maxBuffer,
        timeout: GIT_QUERY_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => resolve({ error, stdout, stderr }),
    );
  });
}

async function runGitLines(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
  maxBuffer?: number,
): Promise<GitOutput> {
  const { error, stdout, stderr } = await execGit(cwd, args, signal, maxBuffer);
  return gitOutput(args[0], error, stdout, stderr);
}

async function rawOriginUrl(cwd: string, signal?: AbortSignal) {
  const { error, stdout, stderr } = await execGit(
    cwd,
    ["config", "--null", "--get-all", "remote.origin.url"],
    signal,
  );
  if (error?.killed === true || typeof error?.signal === "string") {
    return { kind: "timeout" } as const;
  }
  if (error !== null) {
    return { kind: gitNoResult("config", error.code, stderr) ? "none" : "error" } as const;
  }
  const origin = stdout.split("\0")[0]?.trim();
  return origin !== undefined && stdout.includes("\0")
    ? ({ kind: "ok", origin } as const)
    : ({ kind: "error" } as const);
}

function gitValue(result: GitOutput): string | undefined {
  if (result.kind !== "ok" || result.lines.length !== 1) {
    return undefined;
  }
  const value = result.lines[0]?.trim();
  return value !== undefined && value !== "" ? value : undefined;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  return gitValue(await runGitLines(cwd, args, signal));
}

/** Resolve the canonical origin, independent of local transport rewrites. */
export async function lookupRepositoryIdentity(cwd: string): Promise<string | undefined> {
  return (await repositoryIdentity(await canonicalPath(cwd))).key;
}

async function repositoryIdentity(cwd: string, signal?: AbortSignal) {
  const raw = await rawOriginUrl(cwd, signal);
  if (raw.kind !== "ok") {
    return { key: undefined, settled: raw.kind === "none" };
  }
  const key = originKey(raw.origin);
  if (key !== undefined) {
    return { key, settled: true };
  }
  const result = await runGitLines(cwd, ["remote", "get-url", "origin"], signal);
  const origin = gitValue(result);
  return {
    key: origin === undefined ? undefined : originKey(origin),
    settled: result.kind === "ok" || result.kind === "none",
  };
}

/** Exact index matches only. A directory mention must never publish its contents. */
export async function trackedRequestPaths(
  cwd: string,
  candidates: readonly string[],
): Promise<string[]> {
  const [topLevel, current] = await Promise.all([
    runGitLines(cwd, ["rev-parse", "--show-toplevel"]),
    canonicalPath(cwd),
  ]);
  if (topLevel.kind === "timeout" || topLevel.kind === "error") {
    throw new Error("Failed to locate the Git checkout for tracked request paths.");
  }
  const root = gitValue(topLevel);
  if (root === undefined) {
    return [];
  }
  const files = new Set<string>();
  for (const candidate of candidates) {
    const relative = path
      .relative(root, path.resolve(current, candidate))
      .split(path.sep)
      .join("/");
    if (
      safeLabel(relative) &&
      relative !== ".." &&
      !relative.startsWith("../") &&
      !path.isAbsolute(relative)
    ) {
      files.add(relative);
    }
  }
  await Promise.all(
    Array.from(files, async (file) => {
      if (!(await trackedPathCandidate(path.join(root, file)))) {
        files.delete(file);
      }
    }),
  );
  if (files.size === 0) {
    return [];
  }
  const result = await runGitLines(
    root,
    ["-c", "core.quotePath=false", "--literal-pathspecs", "ls-files", "--", ...files],
    undefined,
    lsFilesMaxBuffer(files),
  );
  if (result.kind === "timeout" || result.kind === "error") {
    throw new Error("Failed to verify tracked request paths with git ls-files.");
  }
  return result.lines.filter((file) => files.has(file));
}

async function trackedPathCandidate(file: string): Promise<boolean> {
  try {
    const entry = await gitEntry(file);
    if (entry?.isDirectory() !== true || (await gitEntry(path.join(file, ".git"))) !== undefined) {
      return true;
    }
  } catch (error) {
    if (hasErrorCode(error, "EACCES") || hasErrorCode(error, "EPERM")) {
      return false;
    }
    throw error;
  }
  // An empty directory may still be a deinitialized submodule's tracked gitlink.
  try {
    return (await readdir(file)).length === 0;
  } catch {
    return false;
  }
}

async function resolveGitCommonDirectory(
  cwd: string,
  signal?: AbortSignal,
): Promise<{ readonly gitDirectory?: string; readonly failed?: boolean }> {
  const result = await runGitLines(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    signal,
  );
  if (result.kind === "timeout" || result.kind === "error") {
    return { failed: true };
  }
  const gitDirectory = gitValue(result);
  if (gitDirectory === undefined) {
    return {};
  }
  return { gitDirectory: await canonicalPath(path.resolve(cwd, gitDirectory)) };
}

function repoNameFromGitCommonDirectory(gitDirectory: string): string | undefined {
  const base = path.basename(gitDirectory);
  const raw = base === ".git" ? path.basename(path.dirname(gitDirectory)) : base;
  const name = raw.endsWith(".git") && raw.length > 4 ? raw.slice(0, -4) : raw;
  return safeLabel(name) ? name : undefined;
}

async function resolveGitBranch(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const symbolic = await runGitLines(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal);
  return safeBranch(
    symbolic.kind === "none"
      ? await runGit(cwd, ["rev-parse", "--short", "HEAD"], signal)
      : gitValue(symbolic),
  );
}

function projectIdFromGitCommonDirectory(cwd: string, gitDirectory: string | undefined): string {
  const identity =
    gitDirectory !== undefined && gitDirectory !== ""
      ? `git:${gitDirectory}`
      : `cwd:${normalizedPath(cwd)}`;
  return hash("sha256", identity, "hex");
}

function safeBranch(branch: string | undefined): string | undefined {
  return branch !== undefined && safeLabel(branch) ? branch : undefined;
}

function parseCombinedGitLines(
  lines: readonly string[],
): { readonly rawDir: string; readonly rawBranch: string } | undefined {
  if (lines.length !== 2) {
    return undefined;
  }
  const rawDir = lines[0]?.trim() ?? "";
  const rawBranch = lines[1]?.trim() ?? "";
  return rawDir !== "" && rawBranch !== "" ? { rawDir, rawBranch } : undefined;
}

async function resolveGitRepoAndBranch(
  cwd: string,
  signal?: AbortSignal,
): Promise<{
  readonly gitDirectory?: string | undefined;
  readonly gitBranch?: string | undefined;
  readonly failed?: boolean;
}> {
  const combined = await runGitLines(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--abbrev-ref", "HEAD"],
    signal,
  );
  if (combined.kind === "timeout") {
    return { failed: true };
  }
  const parsed = combined.kind === "ok" ? parseCombinedGitLines(combined.lines) : undefined;
  if (parsed !== undefined) {
    const gitDirectory = await canonicalPath(path.resolve(cwd, parsed.rawDir));
    const gitBranch =
      parsed.rawBranch === "HEAD"
        ? safeBranch(await runGit(cwd, ["rev-parse", "--short", "HEAD"], signal))
        : safeBranch(parsed.rawBranch);
    return { gitDirectory, gitBranch };
  }
  if (combined.kind === "none") {
    return {};
  }
  if (combined.lines.length === 0) {
    return { failed: combined.kind === "error" };
  }
  // Unborn HEAD (fresh git init before first commit) exits non-zero on `--abbrev-ref HEAD`.
  const { gitDirectory, failed } = await resolveGitCommonDirectory(cwd, signal);
  if (gitDirectory === undefined) {
    return { failed: failed === true };
  }
  return { gitDirectory, gitBranch: await resolveGitBranch(cwd, signal) };
}

export async function resolveSessionProjectId(cwd: string): Promise<string> {
  const { gitDirectory } = await resolveGitCommonDirectory(cwd);
  return projectIdFromGitCommonDirectory(cwd, gitDirectory);
}

const REFTABLE_HEAD_STUB = "ref: refs/heads/.invalid";

async function gitEntry(file: string): Promise<Stats | undefined> {
  try {
    return await lstat(file);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      return undefined;
    }
    throw error;
  }
}

async function gitFile(file: string): Promise<string | undefined> {
  const entry = await gitEntry(file);
  if (entry === undefined) {
    return undefined;
  }
  if (!entry.isFile() || entry.size > GIT_OUTPUT_BYTES) {
    throw new Error("Unsupported Git metadata file");
  }
  return await readFile(file, "utf8");
}

async function resolveGitFilePointer(dir: string, target: string): Promise<string> {
  const pointer = await gitFile(target);
  const gitDir = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer ?? "")?.[1];
  if (gitDir === undefined) {
    throw new Error("Unsupported .git pointer");
  }
  return await realpath(path.resolve(dir, gitDir));
}

async function resolveDotGit(
  dir: string,
  dotGit: string,
  entry: Stats,
): Promise<{ readonly gitDir: string; readonly gitDirIdentity: string }> {
  const uid = process.getuid?.();
  if (uid !== undefined && (entry.uid !== uid || (await stat(dir)).uid !== uid)) {
    // Only Git can apply the user's safe.directory policy for another owner's checkout.
    throw new Error("Different checkout owner");
  }
  let gitDir = await realpath(dotGit);
  let metadata = entry.isSymbolicLink() ? await stat(gitDir) : entry;
  if (!metadata.isDirectory()) {
    gitDir = await resolveGitFilePointer(dir, gitDir);
    metadata = await stat(gitDir);
  }
  if (uid !== undefined && metadata.uid !== uid) {
    throw new Error("Different gitdir owner");
  }
  return { gitDir, gitDirIdentity: `${metadata.dev}:${metadata.ino}` };
}

async function resolveNativeGitCommonDir(gitDir: string): Promise<string> {
  const raw = await gitFile(path.join(gitDir, "commondir"));
  if (raw === undefined) {
    return gitDir;
  }
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.includes("\n") || trimmed.includes("\r")) {
    throw new Error("Unsupported commondir file");
  }
  const commonDir = await realpath(path.resolve(gitDir, trimmed));
  const metadata = await stat(commonDir);
  if (!metadata.isDirectory()) {
    throw new Error("Invalid commondir target");
  }
  const uid = process.getuid?.();
  if (uid !== undefined && metadata.uid !== uid) {
    throw new Error("Different commondir owner");
  }
  return commonDir;
}

async function findNativeGitDirectory(cwd: string): Promise<
  | {
      readonly resolvedCwd: string;
      readonly gitDir: string;
      readonly gitDirIdentity: string;
    }
  | undefined
> {
  const resolvedCwd = await realpath(cwd);
  let dir = resolvedCwd;
  const start = await stat(dir);
  if (!start.isDirectory()) {
    return undefined;
  }
  for (;;) {
    const dotGit = path.join(dir, ".git");
    const entry = await gitEntry(dotGit);
    if (entry !== undefined) {
      return { resolvedCwd, ...(await resolveDotGit(dir, dotGit, entry)) };
    }
    // A bare repository can itself be nested in a checkout.
    if ((await gitEntry(path.join(dir, "HEAD"))) !== undefined) {
      throw new Error("Possible bare repository");
    }
    const parent = path.dirname(dir);
    if (dir === parent || (await stat(parent)).dev !== start.dev) {
      return undefined;
    }
    dir = parent;
  }
}

export interface GitConfigSnapshot {
  readonly file: string;
  readonly stamp: string | undefined;
}

export type NativeGitHeadSnapshot =
  | {
      readonly headPath: string;
      readonly headContent: string;
      readonly resolvedCwd?: string;
      readonly gitDirIdentity?: string;
      readonly gitCommonDir?: string;
      readonly config?: GitConfigSnapshot;
      readonly worktreeConfig?: GitConfigSnapshot;
    }
  | { readonly headPath: null; readonly headContent: null };

function hasGitEnvOverride(): boolean {
  return (
    process.env["GIT_DIR"] !== undefined ||
    process.env["GIT_WORK_TREE"] !== undefined ||
    process.env["GIT_COMMON_DIR"] !== undefined ||
    process.env["GIT_CEILING_DIRECTORIES"] !== undefined ||
    process.env["GIT_DISCOVERY_ACROSS_FILESYSTEM"] !== undefined
  );
}

async function readGitConfigSnapshot(file: string): Promise<GitConfigSnapshot> {
  try {
    const { dev, ino, mtimeNs, size } = await stat(file, { bigint: true });
    return { file, stamp: `${dev}:${ino}:${mtimeNs}:${size}` };
  } catch (error) {
    const missing = hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
    return { file, stamp: missing ? "missing" : undefined };
  }
}

/**
 * Inspect `.git/HEAD` natively in Node without spawning `git`.
 * Returns `null` when the directory needs a full `git` probe (bare repo, unreadable, etc.).
 */
export async function readNativeGitHeadSnapshot(
  cwd: string,
): Promise<NativeGitHeadSnapshot | null> {
  if (hasGitEnvOverride()) {
    return null;
  }
  try {
    const found = await findNativeGitDirectory(cwd);
    if (found === undefined) {
      return { headPath: null, headContent: null };
    }
    const { resolvedCwd, gitDir, gitDirIdentity } = found;
    const headPath = path.join(gitDir, "HEAD");
    const [headContent, gitCommonDir] = await Promise.all([
      gitFile(headPath),
      resolveNativeGitCommonDir(gitDir),
    ]);
    if (headContent === undefined || headContent.trim() === REFTABLE_HEAD_STUB) {
      return null;
    }
    const [config, worktreeConfig] = await Promise.all([
      readGitConfigSnapshot(path.join(gitCommonDir, "config")),
      gitDir === gitCommonDir
        ? Promise.resolve(undefined)
        : readGitConfigSnapshot(path.join(gitDir, "config.worktree")),
    ]);
    return {
      headPath,
      headContent,
      resolvedCwd,
      gitDirIdentity,
      gitCommonDir,
      config,
      ...(worktreeConfig !== undefined ? { worktreeConfig } : {}),
    };
  } catch {
    return null;
  }
}

function buildGitContext(
  cwd: string,
  gitDirectory: string | undefined,
  gitBranch: string | undefined,
  repoKey?: string,
): SessionGitContext {
  const projectId = projectIdFromGitCommonDirectory(cwd, gitDirectory);
  if (gitDirectory === undefined) {
    return { cwd, projectId };
  }
  const gitRepo = repoNameFromGitCommonDirectory(gitDirectory);
  return {
    cwd,
    projectId,
    ...(repoKey === undefined ? {} : { repoKey }),
    ...(gitRepo !== undefined ? { gitRepo } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
  };
}

function sameCheckoutHead(
  head: Extract<NativeGitHeadSnapshot, { readonly headPath: string }>,
  previousHead: NativeGitHeadSnapshot | null | undefined,
): boolean {
  if (previousHead === undefined || previousHead === null || previousHead.headPath === null) {
    return true;
  }
  return (
    previousHead.headPath === head.headPath &&
    (previousHead.resolvedCwd === undefined ||
      head.resolvedCwd === undefined ||
      previousHead.resolvedCwd === head.resolvedCwd) &&
    (previousHead.gitDirIdentity === undefined ||
      head.gitDirIdentity === undefined ||
      previousHead.gitDirIdentity === head.gitDirIdentity)
  );
}

function sameCheckout(
  cwd: string,
  head: NativeGitHeadSnapshot | null,
  previous: SessionGitContext | undefined,
  previousHead: NativeGitHeadSnapshot | null | undefined,
): previous is SessionGitContext {
  if (previous === undefined || previous.cwd !== cwd) {
    return false;
  }
  if (head === null) {
    return (
      previousHead === undefined ||
      previousHead === null ||
      previousHead.headPath === null ||
      hasGitEnvOverride()
    );
  }
  if (head.headPath === null) {
    return false;
  }
  if (
    head.gitCommonDir !== undefined &&
    previous.projectId !== projectIdFromGitCommonDirectory(cwd, head.gitCommonDir)
  ) {
    return false;
  }
  return sameCheckoutHead(head, previousHead);
}

function settledHeadSnapshot(
  head: NativeGitHeadSnapshot | null,
  gitDirectory: string | undefined,
  gitBranch: string | undefined,
  repoSettled: boolean,
): NativeGitHeadSnapshot | null {
  if (head === null || head.headPath === null || !repoSettled || gitBranch === undefined) {
    return null;
  }
  if (head.gitCommonDir !== undefined && head.gitCommonDir !== gitDirectory) {
    return null;
  }
  if (head.config?.stamp === undefined) {
    return null;
  }
  if (head.worktreeConfig !== undefined && head.worktreeConfig.stamp === undefined) {
    return null;
  }
  return head;
}

async function gitContextIdentity(
  cwd: string,
  gitDirectory: string | undefined,
  previous: SessionGitContext | undefined,
  preservePrevious: boolean,
  signal?: AbortSignal,
) {
  if (gitDirectory === undefined) {
    return { key: undefined, settled: false };
  }
  const repo = await repositoryIdentity(cwd, signal);
  if (repo.settled) {
    return repo;
  }
  const previousKey =
    preservePrevious && previous?.projectId === projectIdFromGitCommonDirectory(cwd, gitDirectory)
      ? previous.repoKey
      : undefined;
  return { key: previousKey, settled: false };
}

export async function resolveSessionGitContext(
  cwd: string,
  signal?: AbortSignal,
  previous?: SessionGitContext,
): Promise<SessionGitContext> {
  const { context } = await resolveGitHeadContext(
    cwd,
    await readNativeGitHeadSnapshot(cwd),
    signal,
    previous,
  );
  return context;
}

export async function resolveGitHeadContext(
  cwd: string,
  head: NativeGitHeadSnapshot | null,
  signal?: AbortSignal,
  previous?: SessionGitContext,
  previousHead?: NativeGitHeadSnapshot | null,
): Promise<{
  readonly context: SessionGitContext;
  readonly headSnapshot: NativeGitHeadSnapshot | null;
}> {
  if (head?.headPath === null) {
    return { context: buildGitContext(cwd, undefined, undefined), headSnapshot: head };
  }
  signal?.throwIfAborted();
  const { gitDirectory, gitBranch, failed } = await resolveGitRepoAndBranch(cwd, signal);
  signal?.throwIfAborted();
  const preservePrevious = sameCheckout(cwd, head, previous, previousHead);
  if (failed === true) {
    const context = preservePrevious ? previous : buildGitContext(cwd, undefined, undefined);
    return { context: { ...context, gitPending: true }, headSnapshot: null };
  }
  const repo = await gitContextIdentity(cwd, gitDirectory, previous, preservePrevious, signal);
  signal?.throwIfAborted();
  return {
    context: buildGitContext(cwd, gitDirectory, gitBranch, repo.key),
    // A failed probe must be retried even if HEAD hasn't changed.
    headSnapshot: settledHeadSnapshot(head, gitDirectory, gitBranch, repo.settled),
  };
}

function normalizedNames(sessions: readonly TargetIdentity[]): Set<string> {
  return new Set(
    sessions
      .map((session) => session.name?.trim().toLowerCase())
      .filter((name): name is string => Boolean(name)),
  );
}

/** In lexical order, a shared ID prefix must also occur on an immediate neighbor. */
export function sessionTargetFormatter(allSessions: readonly TargetIdentity[]) {
  const ids = allSessions.map((candidate) => candidate.id.toLowerCase()).sort();
  const positions = new Map(ids.map((id, index) => [id, index]));
  const names = normalizedNames(allSessions);
  return (session: TargetIdentity): string => {
    const id = session.id.toLowerCase();
    const index = positions.get(id);
    if (index === undefined) {
      return session.id;
    }
    for (let length = MIN_SESSION_TARGET_PREFIX_LENGTH; length < session.id.length; length += 1) {
      const prefix = id.slice(0, length);
      if (
        ids[index - 1]?.startsWith(prefix) !== true &&
        ids[index + 1]?.startsWith(prefix) !== true &&
        !names.has(prefix)
      ) {
        return session.id.slice(0, length);
      }
    }
    return session.id;
  };
}

export function formatSessionTarget(
  session: TargetIdentity,
  allSessions: readonly TargetIdentity[] = [session],
): string {
  return sessionTargetFormatter(allSessions)(session);
}

/** `at` is the `@device` ending of each target when another device will print the options. */
export function formatTargetOptions(
  sessions: readonly TargetIdentity[],
  allSessions: readonly TargetIdentity[] = sessions,
  at = "",
): string {
  const target = sessionTargetFormatter(allSessions);
  return sessions
    .map(
      (session) =>
        `${session.name === undefined || session.name === "" ? shortSessionId(session.id) : session.name} → ${target(session)}${at}`,
    )
    .join(", ");
}

/** Record the sole owning ID, or null when multiple different IDs claim the same target. */
function addTargetOwner(owners: Map<string, string | null>, target: string, id: string): void {
  const previous = owners.get(target);
  if (previous !== id) {
    owners.set(target, previous === undefined ? id : null);
  }
}

export function sessionNameConflicts(sessions: readonly TargetIdentity[]) {
  const names = new Map<string, string | null>();
  const prefixes = new Map<string, string | null>();
  let maxNameLength = 0;
  for (const { id, name } of sessions) {
    const key = name?.trim().toLowerCase();
    if (key !== undefined && key !== "") {
      addTargetOwner(names, key, id);
      maxNameLength = Math.max(maxNameLength, key.length);
    }
  }
  for (const { id } of sessions) {
    const lowerId = id.toLowerCase();
    for (let length = 1; length <= Math.min(lowerId.length, maxNameLength); length += 1) {
      const prefix = lowerId.slice(0, length);
      if (names.has(prefix)) {
        addTargetOwner(prefixes, prefix, id);
      }
    }
  }

  return ({ id, name }: TargetIdentity): boolean => {
    const key = name?.trim().toLowerCase();
    if (key === undefined || key === "") {
      return false;
    }
    const owner = names.get(key);
    const prefixOwner = prefixes.get(key);
    return (
      (owner !== undefined && owner !== id) || (prefixOwner !== undefined && prefixOwner !== id)
    );
  };
}

export function filterProjectSessions<T extends ProjectSessionIdentity>(
  sessions: readonly T[],
  currentSessionId: string,
): T[] {
  const current = sessions.find((session) => session.id === currentSessionId);
  if (!current) {
    return [];
  }

  return sessions.filter(
    (session) =>
      session.id === currentSessionId ||
      session.cwd === current.cwd ||
      sameIdentity(session.projectId, current.projectId) ||
      sameIdentity(session.repoKey, current.repoKey),
  );
}

function sameIdentity(left: string | undefined, right: string | undefined): boolean {
  return left !== undefined && left !== "" && left === right;
}

function matchedTargets<T extends TargetIdentity>(matches: readonly T[]): TargetResolution<T> {
  const [target] = matches;
  if (matches.length === 1 && target !== undefined) {
    return { status: "found", target, matches };
  }
  return matches.length > 1 ? { status: "ambiguous", matches } : { status: "none", matches: [] };
}
function shortTargetResolution<T extends TargetIdentity>(
  names: readonly T[],
  prefixes: readonly T[],
): TargetResolution<T> {
  if (names.length === 0) {
    return {
      status: "prefix_too_short",
      matches: prefixes,
    };
  }
  const byId = new Map<string, T>();
  for (const session of [...names, ...prefixes]) {
    byId.set(session.id, session);
  }
  return matchedTargets([...byId.values()]);
}
export function resolveSessionTarget<T extends TargetIdentity>(
  sessions: readonly T[],
  rawTarget: string,
): TargetResolution<T> {
  const target = rawTarget.trim();
  if (target === "") {
    return { status: "none", matches: [] };
  }
  const lowerTarget = target.toLowerCase();

  const exactIdMatches = sessions.filter((session) => session.id.toLowerCase() === lowerTarget);
  if (exactIdMatches.length > 0) {
    return matchedTargets(exactIdMatches);
  }

  const nameMatches = sessions.filter(
    (session) => session.name?.trim().toLowerCase() === lowerTarget,
  );
  const allPrefixMatches = sessions.filter((session) =>
    session.id.toLowerCase().startsWith(lowerTarget),
  );
  const prefixMatches = target.length >= MIN_SESSION_TARGET_PREFIX_LENGTH ? allPrefixMatches : [];
  if (target.length < MIN_SESSION_TARGET_PREFIX_LENGTH && allPrefixMatches.length > 0) {
    return shortTargetResolution(nameMatches, allPrefixMatches);
  }

  const matchesById = new Map<string, T>();
  for (const session of [...nameMatches, ...prefixMatches]) {
    matchesById.set(session.id, session);
  }
  return matchedTargets(Array.from(matchesById.values()));
}
