import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";
import { safeLabel } from "./validation.ts";
import { originKey } from "./lead-signals.ts";

export interface TargetIdentity {
  readonly id: string;
  readonly name?: string | undefined;
}

export interface ProjectSessionIdentity extends TargetIdentity {
  readonly cwd: string;
  readonly projectId?: string | undefined;
}

export interface SessionGitContext {
  readonly cwd: string;
  readonly projectId: string;
  readonly gitRepo?: string | undefined;
  readonly gitBranch?: string | undefined;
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

function sanitizedGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.GIT_DIR;
  delete env.GIT_COMMON_DIR;
  delete env.GIT_WORK_TREE;
  // `git remote get-url` ignores GIT_CONFIG while `git config` reads only that file.
  delete env.GIT_CONFIG;
  return env;
}

interface GitOutput {
  readonly ok: boolean;
  readonly lines: readonly string[];
}

const GIT_OUTPUT_BYTES = 4096;
export const GIT_QUERY_TIMEOUT_MS = 500;

async function gitStamp(file: string): Promise<string> {
  try {
    const entry = await stat(file, { bigint: true });
    return `${entry.dev}:${entry.ino}:${entry.size}:${entry.mtimeNs}:${entry.ctimeNs}`;
  } catch (error) {
    if (hasErrorCode(error, "ENOENT")) {
      return "";
    }
    throw error;
  }
}

const GIT_CONFIG_LIST_BYTES = 256 * 1024;
const FALSY_GIT_CONFIG_FILES = new Set(["", "/dev/null"]);

function resolvedConfigOverride(cwd: string, value: string | undefined): string[] {
  return value === undefined || FALSY_GIT_CONFIG_FILES.has(value) ? [] : [path.resolve(cwd, value)];
}

/** `git var GIT_CONFIG_GLOBAL` emits both active global config files (XDG and ~/.gitconfig). */
async function gitConfigGlobalFiles(cwd: string): Promise<string[] | undefined> {
  // Git treats an empty override as no global config, while `git var` rejects it.
  if (process.env.GIT_CONFIG_GLOBAL === "") {
    return [];
  }
  const global = await runGitLines(cwd, ["var", "GIT_CONFIG_GLOBAL"]);
  if (!global.ok) {
    return undefined;
  }
  return global.lines.flatMap((line) => resolvedConfigOverride(cwd, line));
}

async function gitSystemConfigFiles(cwd: string): Promise<string[] | undefined> {
  const noSystem = process.env.GIT_CONFIG_NOSYSTEM?.toLowerCase() ?? "";
  if (["1", "true", "yes", "on"].includes(noSystem)) {
    return [];
  }
  if (process.env.GIT_CONFIG_SYSTEM !== undefined) {
    return resolvedConfigOverride(cwd, process.env.GIT_CONFIG_SYSTEM);
  }
  const system = await runGitLines(cwd, ["var", "GIT_CONFIG_SYSTEM"]);
  if (!system.ok) {
    // Do not guess platform-specific system paths; unavailable discovery keeps the lookup uncached.
    return undefined;
  }
  return system.lines.flatMap((line) => resolvedConfigOverride(cwd, line));
}

const GIT_CONFIG_ENV_KEYS = new Set([
  "HOME",
  "XDG_CONFIG_HOME",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
]);
const GLOBAL_CONFIG_ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL"] as const;
const SYSTEM_CONFIG_ENV_KEYS = ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM"] as const;

function configVarFingerprint(keys: readonly string[]): string {
  return JSON.stringify(keys.map((key) => [key, process.env[key]]));
}

function gitConfigEnvFingerprint(): string {
  const keys = Object.keys(process.env)
    .filter(
      (key) =>
        GIT_CONFIG_ENV_KEYS.has(key) ||
        key.startsWith("GIT_CONFIG_KEY_") ||
        key.startsWith("GIT_CONFIG_VALUE_"),
    )
    .sort();
  return JSON.stringify(keys.map((key) => [key, process.env[key]]));
}

/** Each linked checkout has its own HEAD, but shares origin, global, system, and included configs. */
async function repositoryStamp(
  headPath: string,
  includedFiles: readonly string[] = [],
): Promise<string | undefined> {
  try {
    const dir = path.dirname(headPath);
    const common = (await gitFile(path.join(dir, "commondir")))?.trim() ?? ".";
    const files = new Set([
      headPath,
      path.resolve(dir, common, "config"),
      path.join(dir, "config.worktree"),
      ...includedFiles,
    ]);
    const ordered = [...files].sort();
    const stamps = await Promise.all(ordered.map((file) => gitStamp(file)));
    return JSON.stringify([headPath, common, gitConfigEnvFingerprint(), ordered, stamps]);
  } catch {
    return undefined;
  }
}

function resolveIncludedConfigPath(
  cwd: string,
  originFile: string | undefined,
  rawPath: string,
): string | undefined {
  if (rawPath === "~") {
    return path.resolve(cwd, os.homedir());
  }
  if (rawPath.startsWith("~/")) {
    return path.resolve(cwd, os.homedir(), rawPath.slice(2));
  }
  if (path.isAbsolute(rawPath)) {
    return path.resolve(cwd, rawPath);
  }
  if (originFile === undefined || rawPath.startsWith("~") || rawPath.startsWith("%(prefix)/")) {
    // Command-line includes have no base file; do not guess relative, ~username/ or %(prefix)/ expansion.
    return undefined;
  }
  return path.resolve(path.dirname(originFile), rawPath);
}

function configOriginFile(cwd: string, origin: string): string | undefined {
  return origin.startsWith("file:") ? path.resolve(cwd, origin.slice("file:".length)) : undefined;
}

function configEntryKeyValue(entry: string): { readonly key: string; readonly value: string } {
  const newline = entry.indexOf("\n");
  return newline < 0
    ? { key: entry, value: "" }
    : { key: entry.slice(0, newline), value: entry.slice(newline + 1) };
}

function parseConfigOriginFiles(cwd: string, stdout: string): string[] | undefined {
  const files = new Set<string>();
  const fields = stdout.split("\0");
  for (let index = 0; index + 1 < fields.length; index += 2) {
    const originFile = configOriginFile(cwd, fields[index] ?? "");
    if (originFile !== undefined) {
      files.add(originFile);
    }
    const { key, value } = configEntryKeyValue(fields[index + 1] ?? "");
    if (value === "" || !/^include(?:if\..+)?\.path$/iu.test(key)) {
      continue;
    }
    const included = resolveIncludedConfigPath(cwd, originFile, value);
    if (included === undefined) {
      return undefined;
    }
    files.add(included);
  }
  return [...files];
}

function gitConfigFiles(cwd: string): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, "config", "--list", "--show-origin", "--includes", "-z"],
      {
        cwd: path.dirname(process.execPath),
        encoding: "utf8",
        env: sanitizedGitEnv(),
        maxBuffer: GIT_CONFIG_LIST_BYTES,
        timeout: GIT_QUERY_TIMEOUT_MS,
      },
      (error, stdout) => {
        resolve(error === null ? parseConfigOriginFiles(cwd, stdout) : undefined);
      },
    );
  });
}

async function readOriginKey(cwd: string): Promise<string | undefined> {
  const origin = await runGit(cwd, ["remote", "get-url", "origin"]);
  return origin === undefined ? undefined : originKey(origin);
}

/** Keep one checkout per session. Git still resolves includes, URL rewrites and unusual layouts. */
export class RepositoryIdentity {
  private cached:
    | {
        stamp: string;
        configFiles: readonly string[];
        key: Promise<string | undefined>;
      }
    | undefined;
  private readonly configVarCache = new Map<
    "global" | "system",
    {
      readonly fingerprint: string;
      readonly cwd: string;
      readonly files: Promise<string[] | undefined>;
    }
  >();

  private clearIfCurrent(key: Promise<string | undefined>): void {
    if (this.cached?.key === key) {
      this.cached = undefined;
    }
  }

  private configVarPaths(kind: "global" | "system", cwd: string): Promise<string[] | undefined> {
    const fingerprint = configVarFingerprint(
      kind === "global" ? GLOBAL_CONFIG_ENV_KEYS : SYSTEM_CONFIG_ENV_KEYS,
    );
    const cached = this.configVarCache.get(kind);
    if (cached?.fingerprint === fingerprint && cached.cwd === cwd) {
      return cached.files;
    }
    const files = kind === "global" ? gitConfigGlobalFiles(cwd) : gitSystemConfigFiles(cwd);
    const entry = { fingerprint, cwd, files };
    this.configVarCache.set(kind, entry);
    const clearFailure = () => {
      if (this.configVarCache.get(kind) === entry) {
        this.configVarCache.delete(kind);
      }
    };
    void files.then((resolved) => {
      if (resolved === undefined) {
        clearFailure();
      }
    }, clearFailure);
    return files;
  }

  private async discoverConfigFiles(cwd: string): Promise<string[] | undefined> {
    const [configFiles, systemConfig, globalConfig] = await Promise.all([
      gitConfigFiles(cwd),
      this.configVarPaths("system", cwd),
      this.configVarPaths("global", cwd),
    ]);
    if (configFiles === undefined || systemConfig === undefined || globalConfig === undefined) {
      return undefined;
    }
    return [...new Set([...configFiles, ...systemConfig, ...globalConfig])];
  }

  private async resolveAndCache(
    cwd: string,
    target: {
      readonly headPath: string;
      readonly preStamp: string;
      readonly previousFiles: readonly string[];
    },
  ): Promise<{
    readonly key: string | undefined;
    readonly stamp?: string;
    readonly configFiles?: readonly string[];
  }> {
    const configFiles = await this.discoverConfigFiles(cwd);
    if (configFiles === undefined) {
      return { key: await readOriginKey(cwd) };
    }
    const postPrevStamp = await repositoryStamp(target.headPath, target.previousFiles);
    if (postPrevStamp !== target.preStamp) {
      return { key: await readOriginKey(cwd) };
    }
    const preStamp = await repositoryStamp(target.headPath, configFiles);
    if (preStamp === undefined) {
      return { key: await readOriginKey(cwd) };
    }
    const key = await readOriginKey(cwd);
    if (key === undefined) {
      return { key };
    }
    const postStamp = await repositoryStamp(target.headPath, configFiles);
    if (postStamp !== preStamp) {
      return { key };
    }
    return { key, stamp: postStamp, configFiles };
  }

  private hit(stamp: string | undefined): Promise<string | undefined> | undefined {
    return this.cached !== undefined && this.cached.stamp === stamp ? this.cached.key : undefined;
  }

  private commitResolution(
    key: Promise<string | undefined>,
    settled: {
      readonly key: string | undefined;
      readonly stamp?: string;
      readonly configFiles?: readonly string[];
    },
  ): string | undefined {
    if (this.cached?.key === key) {
      this.cached =
        settled.stamp !== undefined && settled.configFiles !== undefined
          ? { stamp: settled.stamp, configFiles: settled.configFiles, key }
          : undefined;
    }
    return settled.key;
  }

  async lookup(cwd: string): Promise<string | undefined> {
    const head = await readNativeGitHeadSnapshot(cwd);
    if (head?.headPath === null) {
      return undefined;
    }
    const previousFiles = this.cached?.configFiles ?? [];
    const stamp = head === null ? undefined : await repositoryStamp(head.headPath, previousFiles);
    const cached = this.hit(stamp);
    if (cached !== undefined) {
      return cached;
    }
    if (head === null || stamp === undefined) {
      return await readOriginKey(cwd);
    }
    // Share only the verified resolution promise so concurrent callers never receive a raw stale origin.
    const resolution = this.resolveAndCache(cwd, {
      headPath: head.headPath,
      preStamp: stamp,
      previousFiles,
    });
    const key = resolution.then((entry) => entry.key);
    void key.catch(() => undefined);
    this.cached = { stamp, configFiles: previousFiles, key };
    try {
      return this.commitResolution(key, await resolution);
    } catch (error) {
      this.clearIfCurrent(key);
      throw error;
    }
  }
}

/** Exact index matches only. A directory mention must never publish its contents. */
export async function trackedRequestPaths(
  cwd: string,
  candidates: readonly string[],
): Promise<string[]> {
  const [root, current] = await Promise.all([
    runGit(cwd, ["rev-parse", "--show-toplevel"]),
    canonicalPath(cwd),
  ]);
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
  if (files.size === 0) {
    return [];
  }
  const result = await runGitLines(root, [
    "-c",
    "core.quotePath=false",
    "--literal-pathspecs",
    "ls-files",
    "--",
    ...files,
  ]);
  if (!result.ok) {
    return [];
  }
  return result.lines.filter((file) => files.has(file));
}

function runGitLines(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<GitOutput> {
  return new Promise((resolve) => {
    execFile(
      "git",
      ["-C", cwd, ...args],
      {
        cwd: path.dirname(process.execPath),
        encoding: "utf8",
        env: sanitizedGitEnv(),
        maxBuffer: GIT_OUTPUT_BYTES,
        timeout: GIT_QUERY_TIMEOUT_MS,
        ...(signal ? { signal } : {}),
      },
      (error, stdout) => {
        if (stdout.includes("\0")) {
          resolve({ ok: false, lines: [] });
          return;
        }
        const stripped = stdout.replace(/\r?\n$/, "");
        const lines = stripped === "" ? [] : stripped.split(/\r?\n/);
        resolve({ ok: error === null, lines });
      },
    );
  });
}

async function runGit(
  cwd: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<string | undefined> {
  const result = await runGitLines(cwd, args, signal);
  if (!result.ok || result.lines.length !== 1) {
    return undefined;
  }
  const value = result.lines[0]?.trim();
  return value !== undefined && value !== "" ? value : undefined;
}

async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return normalizedPath(target);
  }
}

async function resolveGitCommonDirectory(
  cwd: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const gitDirectory = await runGit(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    signal,
  );
  return gitDirectory === undefined
    ? undefined
    : await canonicalPath(path.resolve(cwd, gitDirectory));
}

function repoNameFromGitCommonDirectory(gitDirectory: string): string | undefined {
  const base = path.basename(gitDirectory);
  const raw = base === ".git" ? path.basename(path.dirname(gitDirectory)) : base;
  const name = raw.endsWith(".git") && raw.length > 4 ? raw.slice(0, -4) : raw;
  return safeLabel(name) ? name : undefined;
}

async function resolveGitBranch(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
  const branch =
    (await runGit(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal)) ??
    (await runGit(cwd, ["rev-parse", "--short", "HEAD"], signal));
  return branch !== undefined && safeLabel(branch) ? branch : undefined;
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

async function resolveDotGit(dir: string, dotGit: string, entry: Stats): Promise<string> {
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
  return gitDir;
}

async function findNativeGitDirectory(cwd: string): Promise<string | undefined> {
  let dir = await realpath(cwd);
  const start = await stat(dir);
  if (!start.isDirectory()) {
    return undefined;
  }
  for (;;) {
    const dotGit = path.join(dir, ".git");
    const entry = await gitEntry(dotGit);
    if (entry !== undefined) {
      return await resolveDotGit(dir, dotGit, entry);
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

async function resolveGitRepoAndBranch(
  cwd: string,
  signal?: AbortSignal,
): Promise<{
  readonly gitDirectory?: string | undefined;
  readonly gitBranch?: string | undefined;
}> {
  const combined = await runGitLines(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--abbrev-ref", "HEAD"],
    signal,
  );
  const parsed = combined.ok ? parseCombinedGitLines(combined.lines) : undefined;
  if (parsed !== undefined) {
    const gitDirectory = await canonicalPath(path.resolve(cwd, parsed.rawDir));
    const gitBranch =
      parsed.rawBranch === "HEAD"
        ? safeBranch(await runGit(cwd, ["rev-parse", "--short", "HEAD"], signal))
        : safeBranch(parsed.rawBranch);
    return { gitDirectory, gitBranch };
  }
  if (combined.lines.length === 0) {
    return {};
  }
  // Unborn HEAD (fresh git init before first commit) exits non-zero on `--abbrev-ref HEAD`.
  const gitDirectory = await resolveGitCommonDirectory(cwd, signal);
  if (gitDirectory === undefined) {
    return {};
  }
  return { gitDirectory, gitBranch: await resolveGitBranch(cwd, signal) };
}

export async function resolveSessionProjectId(cwd: string): Promise<string> {
  return projectIdFromGitCommonDirectory(cwd, await resolveGitCommonDirectory(cwd));
}

export type NativeGitHeadSnapshot =
  | { readonly headPath: string; readonly headContent: string }
  | { readonly headPath: null; readonly headContent: null };

/**
 * Inspect `.git/HEAD` natively in Node without spawning `git`.
 * Returns `null` when the directory needs a full `git` probe (bare repo, unreadable, etc.).
 */
export async function readNativeGitHeadSnapshot(
  cwd: string,
): Promise<NativeGitHeadSnapshot | null> {
  if (
    process.env.GIT_DIR !== undefined ||
    process.env.GIT_WORK_TREE !== undefined ||
    process.env.GIT_COMMON_DIR !== undefined ||
    process.env.GIT_CEILING_DIRECTORIES !== undefined ||
    process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM !== undefined
  ) {
    return null;
  }
  try {
    const gitDir = await findNativeGitDirectory(cwd);
    if (gitDir === undefined) {
      return { headPath: null, headContent: null };
    }
    const headPath = path.join(gitDir, "HEAD");
    const headContent = await gitFile(headPath);
    if (headContent === undefined || headContent.trim() === REFTABLE_HEAD_STUB) {
      return null;
    }
    return { headPath, headContent };
  } catch {
    return null;
  }
}

function buildGitContext(
  cwd: string,
  gitDirectory: string | undefined,
  gitBranch: string | undefined,
): SessionGitContext {
  const projectId = projectIdFromGitCommonDirectory(cwd, gitDirectory);
  if (gitDirectory === undefined) {
    return { cwd, projectId };
  }
  const gitRepo = repoNameFromGitCommonDirectory(gitDirectory);
  return {
    cwd,
    projectId,
    ...(gitRepo !== undefined ? { gitRepo } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
  };
}

export async function resolveSessionGitContext(
  cwd: string,
  signal?: AbortSignal,
): Promise<SessionGitContext> {
  const { context } = await resolveGitHeadContext(
    cwd,
    await readNativeGitHeadSnapshot(cwd),
    signal,
  );
  return context;
}

export async function resolveGitHeadContext(
  cwd: string,
  head: NativeGitHeadSnapshot | null,
  signal?: AbortSignal,
): Promise<{
  readonly context: SessionGitContext;
  readonly headSnapshot: NativeGitHeadSnapshot | null;
}> {
  if (head?.headPath === null) {
    return { context: buildGitContext(cwd, undefined, undefined), headSnapshot: head };
  }
  signal?.throwIfAborted();
  const { gitDirectory, gitBranch } = await resolveGitRepoAndBranch(cwd, signal);
  return {
    context: buildGitContext(cwd, gitDirectory, gitBranch),
    // A failed probe must be retried even if HEAD hasn't changed.
    headSnapshot: gitDirectory !== undefined && gitBranch !== undefined ? head : null,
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

export function targetDisplayName(
  session: TargetIdentity,
  allSessions: readonly TargetIdentity[] = [session],
): string {
  if (session.name === undefined || session.name.trim() === "") {
    return session.id;
  }

  const lowerName = session.name.trim().toLowerCase();
  const duplicateName = allSessions.some(
    (candidate) =>
      candidate.id !== session.id && candidate.name?.trim().toLowerCase() === lowerName,
  );
  const nameConflictsWithOtherIdPrefix = allSessions.some(
    (candidate) => candidate.id !== session.id && candidate.id.toLowerCase().startsWith(lowerName),
  );

  return duplicateName || nameConflictsWithOtherIdPrefix
    ? `${session.name} (${formatSessionTarget(session, allSessions)})`
    : session.name;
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
      (current.projectId !== undefined &&
        current.projectId !== "" &&
        session.projectId !== undefined &&
        session.projectId !== "" &&
        session.projectId === current.projectId),
  );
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
  if (
    target.length > 0 &&
    target.length < MIN_SESSION_TARGET_PREFIX_LENGTH &&
    allPrefixMatches.length > 0
  ) {
    return shortTargetResolution(nameMatches, allPrefixMatches);
  }

  const matchesById = new Map<string, T>();
  for (const session of [...nameMatches, ...prefixMatches]) {
    matchesById.set(session.id, session);
  }
  return matchedTargets(Array.from(matchesById.values()));
}
