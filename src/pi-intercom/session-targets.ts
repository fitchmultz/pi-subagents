import { execFile, type ExecFileException } from "node:child_process";
import { hash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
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

const gitCheckout = Symbol("gitCheckout");
export const incompleteGitLookup = Symbol("incompleteGitLookup");

export interface SessionGitContext {
  readonly cwd: string;
  readonly projectId: string;
  readonly repoKey?: string | undefined;
  readonly gitRepo?: string | undefined;
  readonly gitBranch?: string | undefined;
  readonly gitPending?: true;
  readonly [gitCheckout]?: string;
  readonly [incompleteGitLookup]?: true;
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
  maxBuffer?: number,
): Promise<{ error: ExecFileException | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        cwd: path.dirname(process.execPath),
        encoding: "utf8",
        env: sanitizedGitEnv(),
        ...(maxBuffer === undefined ? {} : { maxBuffer }),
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
  maxBuffer = GIT_OUTPUT_BYTES,
): Promise<GitOutput> {
  const { error, stdout, stderr } = await execGit(cwd, args, signal, maxBuffer);
  return gitOutput(args[0], error, stdout, stderr);
}

const INCLUDE_KEY = "include(\\.path|if\\..*\\.path)";

type GitConfigRecord = Readonly<{ file: string | undefined; key: string; value: string }>;

function gitConfigRecords(stdout: string): GitConfigRecord[] | undefined {
  const fields = stdout.split("\0");
  if (fields.pop() !== "" || fields.length % 2 !== 0) {
    return;
  }
  const records: GitConfigRecord[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const origin = fields[i] ?? "";
    const record = fields[i + 1] ?? "";
    const separator = record.indexOf("\n");
    records.push({
      file: origin.startsWith("file:") ? origin.slice(5) : undefined,
      key: separator < 0 ? record : record.slice(0, separator),
      value: separator < 0 ? "" : record.slice(separator + 1),
    });
  }
  return records;
}

async function originConfig(cwd: string, signal?: AbortSignal) {
  const pattern = `^(remote\\.origin\\.url|${INCLUDE_KEY})$`;
  const { error, stdout, stderr } = await execGit(
    cwd,
    ["config", "--null", "--show-origin", "--get-regexp", pattern],
    signal,
  );
  if (error !== null) {
    return gitNoResult("config", error.code, stderr) ? [] : undefined;
  }
  return gitConfigRecords(stdout);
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
  const records = await originConfig(cwd, signal);
  const raw = records?.find(({ key }) => key === "remote.origin.url")?.value;
  if (raw === undefined) {
    return { key: undefined, settled: records !== undefined, records };
  }
  const key = originKey(raw);
  if (key !== undefined) {
    return { key, settled: true, records };
  }
  const result = await runGitLines(cwd, ["remote", "get-url", "origin"], signal);
  const origin = gitValue(result);
  return {
    key: origin === undefined ? undefined : originKey(origin),
    settled: result.kind === "ok" || result.kind === "none",
    records,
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
  return { gitDir, gitDirIdentity: gitDirectoryStamp(metadata) };
}

function gitDirectoryStamp({ dev, ino, birthtimeMs }: Stats): string {
  return `${dev}:${ino}:${birthtimeMs}`;
}

async function resolveNativeGitCommonDir(
  gitDir: string,
  gitDirIdentity: string,
): Promise<{ readonly gitCommonDir: string; readonly commonIdentity: string }> {
  const raw = await gitFile(path.join(gitDir, "commondir"));
  if (raw === undefined) {
    return { gitCommonDir: gitDir, commonIdentity: gitDirIdentity };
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
  return { gitCommonDir: commonDir, commonIdentity: gitDirectoryStamp(metadata) };
}

async function findNativeGitDirectory(cwd: string): Promise<
  | {
      readonly resolvedCwd: string;
      readonly root: string;
      readonly gitDir: string;
      readonly gitDirIdentity: string;
      readonly bareCandidate?: true;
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
      return { resolvedCwd, root: dir, ...(await resolveDotGit(dir, dotGit, entry)) };
    }
    // Git still verifies bare candidates; HEAD alone cannot prove repository discovery.
    if ((await gitEntry(path.join(dir, "HEAD"))) !== undefined) {
      const metadata = dir === resolvedCwd ? start : await stat(dir);
      return {
        resolvedCwd,
        root: dir,
        gitDir: dir,
        gitDirIdentity: gitDirectoryStamp(metadata),
        bareCandidate: true,
      };
    }
    const parent = path.dirname(dir);
    if (dir === parent || (await stat(parent)).dev !== start.dev) {
      return undefined;
    }
    dir = parent;
  }
}

interface GitCheckoutHead {
  readonly headPath: string;
  readonly headContent: string | undefined;
  readonly checkout: string;
  readonly gitCommonDir: string;
  readonly root: string;
  readonly config: string | undefined;
  readonly worktreeConfig: string | undefined;
  readonly originFiles: readonly GitConfigStamp[];
}

type GitConfigStamp = Readonly<{ file: string; stamp: string | undefined }>;

export type NativeGitHeadSnapshot =
  | GitCheckoutHead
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

async function gitConfigStamp(file: string): Promise<string | undefined> {
  try {
    const { dev, ino, mtimeNs, ctimeNs, size } = await stat(file, { bigint: true });
    return `${dev}:${ino}:${mtimeNs}:${ctimeNs}:${size}`;
  } catch (error) {
    const missing = hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR");
    return missing ? "missing" : undefined;
  }
}

/**
 * Inspect checkout identity and cache inputs without spawning Git. Bare and reftable
 * repositories carry checkout identity but always let Git resolve the branch.
 */
export async function readNativeGitHeadSnapshot(
  cwd: string,
  cached?: NativeGitHeadSnapshot | null,
): Promise<NativeGitHeadSnapshot | null> {
  if (hasGitEnvOverride()) {
    return null;
  }
  try {
    const found = await findNativeGitDirectory(cwd);
    if (found === undefined) {
      return { headPath: null, headContent: null };
    }
    const { resolvedCwd, root, gitDir, gitDirIdentity, bareCandidate } = found;
    const headPath = path.join(gitDir, "HEAD");
    const [rawHead, { gitCommonDir, commonIdentity }] = await Promise.all([
      bareCandidate === true ? undefined : gitFile(headPath).catch(() => undefined),
      resolveNativeGitCommonDir(gitDir, gitDirIdentity),
    ]);
    const headContent = rawHead?.trim() === REFTABLE_HEAD_STUB ? undefined : rawHead;
    const checkout = JSON.stringify([
      resolvedCwd,
      gitDir,
      gitDirIdentity,
      gitCommonDir,
      commonIdentity,
    ]);
    const dependencies =
      cached && cached.headPath !== null && cached.checkout === checkout ? cached.originFiles : [];
    const [config, worktreeConfig, origins] =
      headContent === undefined
        ? []
        : await Promise.all([
            gitConfigStamp(path.join(gitCommonDir, "config")),
            gitConfigStamp(path.join(gitDir, "config.worktree")),
            dependencies.length === 0 ? [] : stampConfigFiles(dependencies.map(({ file }) => file)),
          ]);
    return {
      headPath,
      headContent,
      checkout,
      gitCommonDir,
      root,
      config,
      worktreeConfig,
      originFiles: origins ?? [],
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

function withCheckout(
  context: SessionGitContext,
  checkout: string | undefined,
  retry: boolean,
): SessionGitContext {
  // Carry evidence on the context across registrations, but never copy it into presence.
  return Object.defineProperties(context, {
    [gitCheckout]: { value: checkout },
    [incompleteGitLookup]: { value: retry ? true : undefined },
  });
}

function previousAtCheckout(
  cwd: string,
  head: GitCheckoutHead | null,
  previous: SessionGitContext | undefined,
) {
  return previous?.cwd === cwd && head !== null && previous[gitCheckout] === head.checkout
    ? previous
    : undefined;
}

async function stampConfigFiles(
  files: Iterable<string>,
  prior?: ReadonlyMap<string, GitConfigStamp>,
): Promise<GitConfigStamp[]> {
  return await Promise.all(
    Array.from(
      files,
      async (file) => prior?.get(file) ?? { file, stamp: await gitConfigStamp(file) },
    ),
  );
}

function configFilePath(base: string, file: string): string {
  // Preserve `..` until the filesystem resolves any symlink in the path.
  return path.isAbsolute(file) ? file : `${base}${path.sep}${file}`;
}

async function withOriginFiles(
  cwd: string,
  head: GitCheckoutHead,
  records: readonly GitConfigRecord[],
  signal?: AbortSignal,
): Promise<GitCheckoutHead | null | typeof incompleteGitLookup> {
  const files = new Set(
    records.flatMap(({ file }) => (file === undefined ? [] : [configFilePath(head.root, file)])),
  );
  if (records.some(({ key }) => key !== "remote.origin.url")) {
    // Ask Git to expand the paths (including ~ and %(prefix)), without interpreting includeIf.
    const included = await execGit(
      cwd,
      ["config", "--null", "--show-origin", "--type=path", "--get-regexp", `^${INCLUDE_KEY}$`],
      signal,
    );
    if (included.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      return incompleteGitLookup;
    }
    const includes = included.error === null ? gitConfigRecords(included.stdout) : undefined;
    if (!includes) {
      return null;
    }
    for (const { file, value } of includes) {
      if (path.isAbsolute(value)) {
        files.add(value);
      } else if (file !== undefined && value !== "") {
        files.add(configFilePath(path.dirname(configFilePath(head.root, file)), value));
      }
    }
  }
  const localDirs = { config: head.gitCommonDir, "config.worktree": path.dirname(head.headPath) };
  for (const [name, dir] of Object.entries(localDirs)) {
    files.delete(path.join(dir, name));
    // Git can report a checkout's .git alias instead of the directory already sampled.
    const alias = configFilePath(head.root, `.git/${name}`);
    if (files.has(alias) && (await canonicalPath(path.dirname(alias))) === dir) {
      files.delete(alias);
    }
  }
  const prior = new Map(head.originFiles.map((stamp) => [stamp.file, stamp]));
  const originFiles = await stampConfigFiles(files, prior);
  return originFiles.some(({ stamp }) => stamp === undefined) ? null : { ...head, originFiles };
}

async function repositorySnapshot(
  cwd: string,
  head: GitCheckoutHead | null,
  branch: string | undefined,
  signal?: AbortSignal,
) {
  const repo = await repositoryIdentity(cwd, signal);
  signal?.throwIfAborted();
  if (
    !repo.settled ||
    branch === undefined ||
    !head ||
    !repo.records ||
    [head.headContent, head.config, head.worktreeConfig].includes(undefined)
  ) {
    return { ...repo, snapshot: null };
  }
  const snapshot = await withOriginFiles(cwd, head, repo.records, signal);
  if (snapshot === incompleteGitLookup) {
    return { ...repo, key: undefined, settled: false, snapshot: null };
  }
  const sampled = new Set(head.originFiles.map(({ file }) => file));
  if (snapshot === null || !snapshot.originFiles.some(({ file }) => !sampled.has(file))) {
    return { ...repo, snapshot };
  }
  // Known files were sampled before Git. Re-read the identity when new paths
  // were only sampled afterwards, and cache only if Git still sees the same inputs.
  const confirmed = await repositoryIdentity(cwd, signal);
  if (confirmed.settled && isDeepStrictEqual(repo.records, confirmed.records)) {
    return { ...confirmed, snapshot };
  }
  return { ...(confirmed.settled ? confirmed : repo), settled: confirmed.settled, snapshot: null };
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
): Promise<{
  readonly context: SessionGitContext;
  readonly headSnapshot: NativeGitHeadSnapshot | null;
}> {
  signal?.throwIfAborted();
  if (head?.headPath === null) {
    return { context: buildGitContext(cwd, undefined, undefined), headSnapshot: head };
  }
  const { gitDirectory, gitBranch, failed } = await resolveGitRepoAndBranch(cwd, signal);
  signal?.throwIfAborted();
  if (failed === true) {
    const context =
      previousAtCheckout(cwd, head, previous) ?? buildGitContext(cwd, undefined, undefined);
    return {
      context: withCheckout({ ...context, gitPending: true }, context[gitCheckout], true),
      headSnapshot: null,
    };
  }
  if (gitDirectory === undefined) {
    return { context: buildGitContext(cwd, undefined, undefined), headSnapshot: null };
  }
  const verified = head?.gitCommonDir === gitDirectory ? head : null;
  const repo = await repositorySnapshot(cwd, verified, gitBranch, signal);
  signal?.throwIfAborted();
  const key =
    repo.key ?? (repo.settled ? undefined : previousAtCheckout(cwd, verified, previous)?.repoKey);
  const context = buildGitContext(cwd, gitDirectory, gitBranch, key);
  return {
    context: withCheckout(context, verified?.checkout, !repo.settled),
    // Checkout evidence survives a partial failure, but only settled probes can skip Git.
    headSnapshot: repo.snapshot,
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
