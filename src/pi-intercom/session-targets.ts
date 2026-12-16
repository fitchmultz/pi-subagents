import { execFile } from "node:child_process";
import { hash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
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
        maxBuffer: 4096,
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
  const line = raw.trim();
  if (line === REFTABLE_HEAD_STUB) {
    return { kind: "unknown" };
  }
  if (line.startsWith("ref: refs/heads/")) {
    const branch = safeBranch(line.slice("ref: refs/heads/".length).trim());
    return branch !== undefined ? { kind: "branch", branch } : { kind: "unknown" };
  }
  if (/^[0-9a-f]{40,64}$/i.test(line)) {
    return { kind: "detached", sha: line };
  }
  return { kind: "unknown" };
}

type NativeGitLocation =
  | { readonly kind: "found"; readonly headPath: string }
  | { readonly kind: "none" }
  | { readonly kind: "fallback" };

async function readGitFilePointer(
  dir: string,
  dotGit: string,
): Promise<{ readonly kind: "found"; readonly headPath: string } | { readonly kind: "fallback" }> {
  try {
    const content = await readFile(dotGit, "utf8");
    const rawTarget = /^gitdir:\s*(.+)$/m.exec(content)?.[1]?.trim();
    if (rawTarget === undefined || rawTarget === "") {
      return { kind: "fallback" };
    }
    const gitDir = await canonicalPath(path.resolve(dir, rawTarget));
    return { kind: "found", headPath: path.join(gitDir, "HEAD") };
  } catch {
    return { kind: "fallback" };
  }
}

async function inspectDotGit(
  dir: string,
): Promise<
  | { readonly kind: "found"; readonly headPath: string }
  | { readonly kind: "missing" }
  | { readonly kind: "fallback" }
> {
  const dotGit = path.join(dir, ".git");
  let stat;
  try {
    stat = await lstat(dotGit);
  } catch (error) {
    return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")
      ? { kind: "missing" }
      : { kind: "fallback" };
  }
  if (stat.isDirectory()) {
    return { kind: "found", headPath: path.join(dotGit, "HEAD") };
  }
  return stat.isFile() ? await readGitFilePointer(dir, dotGit) : { kind: "fallback" };
}

async function walkForGitDir(dir: string, startDir: string): Promise<NativeGitLocation> {
  const inspected = await inspectDotGit(dir);
  if (inspected.kind !== "missing") {
    return inspected;
  }
  const parent = path.dirname(dir);
  if (parent === dir) {
    try {
      const headStat = await lstat(path.join(startDir, "HEAD"));
      if (headStat.isFile()) {
        return { kind: "fallback" };
      }
    } catch {
      // Not a bare repository.
    }
    return { kind: "none" };
  }
  return await walkForGitDir(parent, startDir);
}

async function findNativeGitLocation(cwd: string): Promise<NativeGitLocation> {
  const lexicalDir = normalizedPath(cwd);
  let startDir: string;
  try {
    startDir = await realpath(lexicalDir);
  } catch (error) {
    if (hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR")) {
      return { kind: "none" };
    }
    startDir = lexicalDir;
    try {
      await lstat(startDir);
    } catch (lstatError) {
      if (hasErrorCode(lstatError, "ENOENT") || hasErrorCode(lstatError, "ENOTDIR")) {
        return { kind: "none" };
      }
      return { kind: "fallback" };
    }
  }
  return await walkForGitDir(startDir, startDir);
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

export interface NativeGitHeadSnapshot {
  readonly headPath: string | null;
  readonly headContent: string | null;
}

/**
 * Inspect `.git/HEAD` natively in Node without spawning `git`.
 * Returns `null` when the directory needs a full `git` probe (bare repo, unreadable, etc.).
 */
export async function readNativeGitHeadSnapshot(
  cwd: string,
): Promise<NativeGitHeadSnapshot | null> {
  const location = await findNativeGitLocation(cwd);
  if (location.kind === "none") {
    return { headPath: null, headContent: null };
  }
  if (location.kind === "fallback") {
    return null;
  }
  try {
    const headContent = await readFile(location.headPath, "utf8");
    if (headContent.trim() === REFTABLE_HEAD_STUB) {
      return null;
    }
    return { headPath: location.headPath, headContent };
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
