import { hash } from "node:crypto";
import path from "node:path";
import { safeLabel } from "./validation.ts";
import {
  canonicalPath,
  GIT_QUERY_TIMEOUT_MS,
  RepositoryIdentity,
  readNativeGitHeadSnapshot,
  runGit,
  runGitLines,
  type NativeGitHeadSnapshot,
} from "./session-repository.ts";

export { GIT_QUERY_TIMEOUT_MS, RepositoryIdentity, readNativeGitHeadSnapshot };
export type { NativeGitHeadSnapshot };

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
