import { execFile } from "node:child_process";
import type { Stats } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";
import { originKey } from "./lead-signals.ts";

export const GIT_QUERY_TIMEOUT_MS = 500;

function normalizedPath(value: string): string {
  return path.resolve(value);
}

export async function canonicalPath(target: string): Promise<string> {
  try {
    return await realpath(target);
  } catch {
    return normalizedPath(target);
  }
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

export function runGitLines(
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

export async function runGit(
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
  "PATH",
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_SYSTEM",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_CONFIG_COUNT",
  "GIT_CONFIG_PARAMETERS",
]);
const GLOBAL_CONFIG_ENV_KEYS = ["HOME", "XDG_CONFIG_HOME", "GIT_CONFIG_GLOBAL", "PATH"] as const;
const SYSTEM_CONFIG_ENV_KEYS = ["GIT_CONFIG_SYSTEM", "GIT_CONFIG_NOSYSTEM", "PATH"] as const;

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

interface RepositoryStampParts {
  readonly headPath: string;
  readonly common: string;
  readonly envFingerprint: string;
  readonly files: readonly string[];
  readonly stamps: readonly string[];
}

function uniqueFiles(...lists: readonly (readonly string[])[]): string[] {
  return [...new Set(lists.flat())];
}

/** Each linked checkout has its own HEAD, but shares origin, global, system, and included configs. */
async function repositoryStampParts(
  headPath: string,
  includedFiles: readonly string[] = [],
): Promise<RepositoryStampParts | undefined> {
  try {
    const dir = path.dirname(headPath);
    const common = (await gitFile(path.join(dir, "commondir")))?.trim() ?? ".";
    const ordered = uniqueFiles(
      [headPath, path.resolve(dir, common, "config"), path.join(dir, "config.worktree")],
      includedFiles,
    ).sort();
    const stamps = await Promise.all(ordered.map((file) => gitStamp(file)));
    return {
      headPath,
      common,
      envFingerprint: gitConfigEnvFingerprint(),
      files: ordered,
      stamps,
    };
  } catch {
    return undefined;
  }
}

function serializeRepositoryStamp(parts: RepositoryStampParts): string {
  return JSON.stringify([
    parts.headPath,
    parts.common,
    parts.envFingerprint,
    parts.files,
    parts.stamps,
  ]);
}

function sameRepositoryStamp(left: RepositoryStampParts, right: RepositoryStampParts): boolean {
  return serializeRepositoryStamp(left) === serializeRepositoryStamp(right);
}

async function repositoryStamp(
  headPath: string,
  includedFiles: readonly string[] = [],
): Promise<string | undefined> {
  const parts = await repositoryStampParts(headPath, includedFiles);
  return parts === undefined ? undefined : serializeRepositoryStamp(parts);
}

async function repositoryBaseConfigFiles(headPath: string): Promise<string[] | undefined> {
  try {
    const dir = path.dirname(headPath);
    const common = (await gitFile(path.join(dir, "commondir")))?.trim() ?? ".";
    return [path.resolve(dir, common, "config"), path.join(dir, "config.worktree")];
  } catch {
    return undefined;
  }
}

function repositoryStampContains(base: RepositoryStampParts, full: RepositoryStampParts): boolean {
  if (
    base.headPath !== full.headPath ||
    base.common !== full.common ||
    base.envFingerprint !== full.envFingerprint
  ) {
    return false;
  }
  const fullStamps = new Map(full.files.map((file, index) => [file, full.stamps[index]]));
  return base.files.every((file, index) => fullStamps.get(file) === base.stamps[index]);
}

function repositoryStampSubset(
  parts: RepositoryStampParts,
  files: readonly string[],
): RepositoryStampParts {
  const wanted = new Set([...files, parts.headPath]);
  const selected = parts.files.flatMap((file, index) => {
    const stamp = parts.stamps[index];
    return wanted.has(file) && stamp !== undefined ? [{ path: file, stamp }] : [];
  });
  return {
    ...parts,
    files: selected.map((entry) => entry.path),
    stamps: selected.map((entry) => entry.stamp),
  };
}

function allFilesCovered(
  covered: readonly string[],
  discovered: readonly string[] | undefined,
): boolean {
  if (discovered === undefined) {
    return false;
  }
  const coveredSet = new Set(covered);
  return discovered.every((file) => coveredSet.has(file));
}

function verifiedStampsMatch(
  basePre: RepositoryStampParts,
  fullPre: RepositoryStampParts,
  fullPost: RepositoryStampParts,
): boolean {
  return (
    repositoryStampContains(basePre, fullPost) &&
    serializeRepositoryStamp(fullPre) === serializeRepositoryStamp(fullPost)
  );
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

interface ConfigResolution {
  readonly key: string | undefined;
  readonly stamp?: string;
  readonly configFiles?: readonly string[];
}

interface BaseConfigState {
  readonly files: readonly string[];
  readonly currentFiles: readonly string[];
  readonly preStamp: RepositoryStampParts;
}

interface CachedRepositoryIdentity {
  readonly stamp: string;
  readonly configFiles: readonly string[];
  readonly key: Promise<string | undefined>;
}

/** Keep one checkout per session. Git still resolves includes, URL rewrites and unusual layouts. */
export class RepositoryIdentity {
  private cached: CachedRepositoryIdentity | undefined;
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

  private clearEntry(entry: CachedRepositoryIdentity | undefined): void {
    if (entry !== undefined && this.cached === entry) {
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

  private async baseConfigState(
    cwd: string,
    target: { readonly headPath: string; readonly previousFiles: readonly string[] },
  ): Promise<BaseConfigState | undefined> {
    const [systemConfig, globalConfig, baseConfigFiles] = await Promise.all([
      this.configVarPaths("system", cwd),
      this.configVarPaths("global", cwd),
      repositoryBaseConfigFiles(target.headPath),
    ]);
    if (systemConfig === undefined || globalConfig === undefined || baseConfigFiles === undefined) {
      return undefined;
    }
    const currentFiles = uniqueFiles(baseConfigFiles, systemConfig, globalConfig);
    const files = uniqueFiles(currentFiles, target.previousFiles);
    const preStamp = await repositoryStampParts(target.headPath, files);
    return preStamp === undefined ? undefined : { files, currentFiles, preStamp };
  }

  private async verifyNestedConfig(
    cwd: string,
    headPath: string,
    base: BaseConfigState,
    discovered: { readonly files: readonly string[]; readonly key: string },
  ): Promise<ConfigResolution> {
    const fullFiles = uniqueFiles(base.files, discovered.files);
    const fullPreStamp = await repositoryStampParts(headPath, fullFiles);
    if (fullPreStamp === undefined) {
      return { key: discovered.key };
    }
    const [verifiedFiles, verifiedKey] = await Promise.all([
      gitConfigFiles(cwd),
      readOriginKey(cwd),
    ]);
    const fullPostStamp = await repositoryStampParts(headPath, fullFiles);
    if (
      verifiedKey === undefined ||
      verifiedFiles === undefined ||
      fullPostStamp === undefined ||
      !allFilesCovered(fullFiles, verifiedFiles) ||
      !verifiedStampsMatch(base.preStamp, fullPreStamp, fullPostStamp)
    ) {
      return { key: verifiedKey };
    }
    const currentFiles = uniqueFiles(base.currentFiles, verifiedFiles);
    const currentStamp = repositoryStampSubset(fullPostStamp, currentFiles);
    return {
      key: verifiedKey,
      stamp: serializeRepositoryStamp(currentStamp),
      configFiles: currentFiles,
    };
  }

  private async resolveAndCache(
    cwd: string,
    target: { readonly headPath: string; readonly previousFiles: readonly string[] },
  ): Promise<ConfigResolution> {
    const base = await this.baseConfigState(cwd, target);
    if (base === undefined) {
      return { key: await readOriginKey(cwd) };
    }
    const [discoveredFiles, key] = await Promise.all([gitConfigFiles(cwd), readOriginKey(cwd)]);
    if (discoveredFiles === undefined || key === undefined) {
      return { key };
    }
    const basePostStamp = await repositoryStampParts(target.headPath, base.files);
    if (basePostStamp === undefined || !sameRepositoryStamp(base.preStamp, basePostStamp)) {
      return { key: await readOriginKey(cwd) };
    }
    if (allFilesCovered(base.files, discoveredFiles)) {
      const currentFiles = uniqueFiles(base.currentFiles, discoveredFiles);
      const currentStamp = repositoryStampSubset(basePostStamp, currentFiles);
      return { key, stamp: serializeRepositoryStamp(currentStamp), configFiles: currentFiles };
    }
    return await this.verifyNestedConfig(cwd, target.headPath, base, {
      files: discoveredFiles,
      key,
    });
  }

  private hit(stamp: string | undefined): Promise<string | undefined> | undefined {
    return this.cached !== undefined && this.cached.stamp === stamp ? this.cached.key : undefined;
  }

  private commitResolution(
    key: Promise<string | undefined>,
    settled: ConfigResolution,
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
    const root = await canonicalPath(cwd);
    const head = await readNativeGitHeadSnapshot(root);
    if (head?.headPath === null) {
      return undefined;
    }
    const cachedEntry = this.cached;
    const previousFiles = cachedEntry?.configFiles ?? [];
    const stamp = head === null ? undefined : await repositoryStamp(head.headPath, previousFiles);
    const cached = this.hit(stamp);
    if (cached !== undefined) {
      return cached;
    }
    if (head === null) {
      return await readOriginKey(root);
    }
    if (stamp === undefined) {
      this.clearEntry(cachedEntry);
      return await readOriginKey(root);
    }
    // Share only the verified resolution promise so concurrent callers never receive a raw stale origin.
    const resolution = this.resolveAndCache(root, {
      headPath: head.headPath,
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

const REFTABLE_HEAD_STUB = "ref: refs/heads/.invalid";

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
