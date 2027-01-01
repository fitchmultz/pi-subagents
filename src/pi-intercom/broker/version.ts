import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import semverCompare from "semver/functions/compare.js";
import semverValid from "semver/functions/valid.js";
import { isRecord } from "../../shared/unknown.ts";
import { isBrokerArtifact } from "./artifact.ts";

export function isBrokerVersion(value: unknown): value is string {
  return typeof value === "string" && semverValid(value) === value;
}

export function compareVersions(left: string, right: string): number {
  return semverCompare(left, right);
}

export interface BrokerBuild {
  readonly version: string;
  readonly commit?: string | undefined;
  readonly root?: string | undefined;
}

export interface BrokerStatus extends BrokerBuild {
  readonly pid: number;
  readonly agentDir?: string | undefined;
  readonly artifact?: string | undefined;
}

export function shouldUpgrade(
  live: BrokerBuild,
  candidate: BrokerBuild,
  explicit: boolean,
): boolean {
  const order = compareVersions(candidate.version, live.version);
  return (
    order > 0 ||
    (explicit && order === 0 && candidate.commit !== undefined && candidate.commit !== live.commit)
  );
}

const gitCommit = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

export function isBrokerCommit(value: unknown): value is string {
  return typeof value === "string" && gitCommit.test(value);
}

export function parseBrokerBuild(metadata: unknown): BrokerBuild | undefined {
  if (!isRecord(metadata)) {
    return undefined;
  }
  const { version, commit, root } = metadata;
  if (
    !isBrokerVersion(version) ||
    (commit !== undefined && !isBrokerCommit(commit)) ||
    (root !== undefined && typeof root !== "string")
  ) {
    return undefined;
  }
  return { version, commit, root };
}

export function parseBrokerStatus(metadata: unknown): BrokerStatus | undefined {
  const build = parseBrokerBuild(metadata);
  const pid = isRecord(metadata) ? metadata["pid"] : undefined;
  const agentDir = isRecord(metadata) ? metadata["agentDir"] : undefined;
  const artifact = isRecord(metadata) ? metadata["artifact"] : undefined;
  if (
    !build ||
    typeof pid !== "number" ||
    !Number.isSafeInteger(pid) ||
    pid <= 0 ||
    (agentDir !== undefined && (typeof agentDir !== "string" || agentDir.trim() === ""))
  ) {
    return undefined;
  }
  return {
    ...build,
    pid,
    ...(agentDir === undefined ? {} : { agentDir }),
    ...(isBrokerArtifact(artifact) ? { artifact } : {}),
  };
}

export function readCommitMarker(root: string): string | undefined {
  const path = join(root, ".git-commit");
  if (!existsSync(path)) {
    return undefined;
  }
  const commit = readFileSync(path, "utf8").trim().toLowerCase();
  return gitCommit.test(commit) ? commit : undefined;
}

// Staged bridges put the pin beside node_modules (formerly beside package/).
// Don't attribute an npm consumer's own .git-commit to a dependency.
function bridgeCommit(root: string): string | undefined {
  const release = basename(root) === "package" ? dirname(root) : resolve(root, "../../..");
  if (
    !basename(release).startsWith(`git-${brokerPackageVersion()}-`) ||
    (basename(root) !== "package" &&
      root !== join(release, "node_modules", "@fitchmultz", "pi-subagents"))
  ) {
    return undefined;
  }
  return readCommitMarker(release);
}

function packageCommit(root: string): string | undefined {
  const gitDir = join(root, ".git");
  try {
    const marker = readCommitMarker(root) ?? bridgeCommit(root);
    if (marker !== undefined) {
      return marker;
    }
    // Let Git handle linked worktrees and packed refs, never a containing project.
    if (existsSync(gitDir)) {
      const commit = execFileSync("git", [`--git-dir=${gitDir}`, "rev-parse", "--verify", "HEAD"], {
        cwd: root,
        encoding: "utf8",
        stdio: "pipe",
        timeout: 5_000,
      }).trim();
      return gitCommit.test(commit) ? commit : undefined;
    }
  } catch {
    // A source archive or installation without Git still has a package version.
  }
  return undefined;
}

let cachedBuild: BrokerBuild | undefined;

/** Only the daemon and explicit upgrade launcher need Git, never warm client registration. */
export function brokerPackageBuild(): BrokerBuild {
  if (cachedBuild === undefined) {
    const root = resolve(import.meta.dirname, "../../..");
    cachedBuild = { version: brokerPackageVersion(), commit: packageCommit(root), root };
  }
  return cachedBuild;
}

let cachedVersion: string | undefined;

function loadPackageVersion(): string {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(new URL("../../../package.json", import.meta.url), "utf8"));
  } catch {
    return "0.0.0";
  }
  if (!isRecord(manifest) || manifest["version"] === undefined) {
    return "0.0.0";
  }
  if (!isBrokerVersion(manifest["version"])) {
    throw new Error("Invalid package version");
  }
  return manifest["version"];
}

export function brokerPackageVersion(): string {
  cachedVersion ??= loadPackageVersion();
  return cachedVersion;
}
