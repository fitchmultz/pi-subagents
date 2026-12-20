import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { createReadStream, type Stats } from "node:fs";
import { lstat, readFile, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { hasErrorCode } from "../shared/unknown.ts";
import { safeLabel } from "./validation.ts";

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
  return env;
}

interface GitOutput {
  readonly ok: boolean;
  readonly lines: readonly string[];
}

const GIT_OUTPUT_BYTES = 4096;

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
        timeout: 500,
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

export type NativeGitHead =
  | { readonly kind: "branch"; readonly branch: string }
  | { readonly kind: "detached"; readonly sha: string }
  | { readonly kind: "unknown" };

const REFTABLE_HEAD_STUB = "ref: refs/heads/.invalid";

export function parseNativeGitHead(raw: string): NativeGitHead {
  const line = raw.replace(/\r?\n$/, "");
  if (line === REFTABLE_HEAD_STUB) {
    return { kind: "unknown" };
  }
  if (line.startsWith("ref: refs/heads/")) {
    const branch = safeBranch(line.slice("ref: refs/heads/".length));
    return branch !== undefined ? { kind: "branch", branch } : { kind: "unknown" };
  }
  if (/^[0-9a-f]{40,64}$/i.test(line)) {
    return { kind: "detached", sha: line };
  }
  return { kind: "unknown" };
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

// On M5 Max the scan won at 2 MiB but lost at 3 MiB to Git's sorted-ref lookup.
const MAX_NATIVE_PACKED_REFS_BYTES = 2 * 1024 * 1024;

// Scan exact ref names without retaining the whole ref database in a long-lived session.
async function packedRefConflict(
  common: string,
  alternatives: readonly string[],
  signal?: AbortSignal,
): Promise<boolean> {
  const file = path.join(common, "packed-refs");
  const entry = await gitEntry(file);
  if (entry === undefined) {
    return false;
  }
  if (!entry.isFile() || entry.size > MAX_NATIVE_PACKED_REFS_BYTES) {
    return true;
  }
  const needles = alternatives.map((ref) => ` ${ref}\n`);
  const overlap = Math.max(...needles.map((needle) => needle.length)) - 1;
  let tail = "";
  for await (const chunk of createReadStream(file, { encoding: "utf8", signal })) {
    if (typeof chunk !== "string") {
      return true;
    }
    const text = tail + chunk;
    if (needles.some((needle) => text.includes(needle))) {
      return true;
    }
    tail = text.slice(-overlap);
  }
  return false;
}

// Git's ref_rev_parse_rules apply twice: resolving HEAD and shortening refs/heads/<branch>.
// Leave collisions (including packed ones) and symbolic branch chains to Git.
async function unambiguousBranch(
  gitDir: string,
  common: string,
  branch: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const alternatives = [
    "refs/HEAD",
    "refs/tags/HEAD",
    "refs/heads/HEAD",
    "refs/remotes/HEAD",
    "refs/remotes/HEAD/HEAD",
    `refs/${branch}`,
    `refs/tags/${branch}`,
    `refs/remotes/${branch}`,
    `refs/remotes/${branch}/HEAD`,
  ];
  if (branch.startsWith("refs/")) {
    alternatives.push(branch);
  }
  const [packedConflict, loose, ...conflicts] = await Promise.all([
    packedRefConflict(common, alternatives, signal),
    gitFile(path.join(common, "refs", "heads", branch)),
    gitEntry(path.join(gitDir, branch)),
    ...alternatives.map((ref) => gitEntry(path.join(common, ref))),
  ]);
  return (
    (loose === undefined || /^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/i.test(loose)) &&
    !conflicts.some((entry) => entry !== undefined && !entry.isDirectory()) &&
    !packedConflict
  );
}

function unsupportedBranch(branch: string): boolean {
  return (
    branch.includes("..") ||
    branch.includes("@{") ||
    branch.endsWith(".") ||
    /[ ~^:?*[\\]/.test(branch) ||
    branch.split("/").some((part) => part === "" || part.startsWith(".") || part.endsWith(".lock"))
  );
}

async function nativeBranchDirectory(
  headPath: string,
  branch: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (unsupportedBranch(branch)) {
    return undefined;
  }
  try {
    const gitDir = path.dirname(headPath);
    const pointer = await gitFile(path.join(gitDir, "commondir"));
    const common =
      pointer === undefined
        ? gitDir
        : await realpath(path.resolve(gitDir, pointer.replace(/\r?\n$/, "")));
    if (!safeLabel(common) || common !== common.trim()) {
      return undefined;
    }
    const [objects, refs, unambiguous] = await Promise.all([
      stat(path.join(common, "objects")),
      stat(path.join(common, "refs")),
      unambiguousBranch(gitDir, common, branch, signal),
    ]);
    return objects.isDirectory() && refs.isDirectory() && unambiguous ? common : undefined;
  } catch {
    return undefined;
  }
}

export async function resolveSessionGitContext(
  cwd: string,
  signal?: AbortSignal,
): Promise<SessionGitContext> {
  return await resolveGitHeadContext(cwd, await readNativeGitHeadSnapshot(cwd), signal);
}

export async function resolveGitHeadContext(
  cwd: string,
  head: NativeGitHeadSnapshot | null,
  signal?: AbortSignal,
): Promise<SessionGitContext> {
  if (head !== null) {
    if (head.headPath === null) {
      return buildGitContext(cwd, undefined, undefined);
    }
    const parsed = parseNativeGitHead(head.headContent);
    if (parsed.kind === "branch") {
      const common = await nativeBranchDirectory(head.headPath, parsed.branch, signal);
      if (common !== undefined) {
        return buildGitContext(cwd, common, parsed.branch);
      }
    }
  }
  signal?.throwIfAborted();
  const { gitDirectory, gitBranch } = await resolveGitRepoAndBranch(cwd, signal);
  return buildGitContext(cwd, gitDirectory, gitBranch);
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
