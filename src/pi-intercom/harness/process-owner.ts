import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { basename } from "node:path";

const SHELL_NAMES = new Set(["sh", "bash", "zsh", "dash", "fish", "ksh", "ash", "env"]);
const CLAUDE_BINARIES = new Set(["claude", "claude.exe"]);
const CODEX_BINARIES = new Set(["codex", "codex.exe", "chatgpt", "electron"]);
const MAX_ANCESTOR_HOPS = 5;

interface ProcessParentInfo {
  readonly ppid: number;
  readonly comm: string;
}

function readLinuxProcessInfo(pid: number): ProcessParentInfo | undefined {
  try {
    const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const open = raw.indexOf("(");
    const close = raw.lastIndexOf(")");
    if (open < 0 || close <= open) {
      return undefined;
    }
    const comm = raw.slice(open + 1, close);
    const rest = raw.slice(close + 2).split(/\s+/);
    const ppid = Number(rest[1]);
    return Number.isSafeInteger(ppid) && ppid > 0 ? { ppid, comm } : undefined;
  } catch {
    return undefined;
  }
}

function readPosixProcessInfo(pid: number): ProcessParentInfo | undefined {
  if (process.platform === "linux") {
    return readLinuxProcessInfo(pid);
  }
  try {
    const out = execFileSync("ps", ["-o", "ppid=,comm=", "-p", String(pid)], {
      encoding: "utf8",
      timeout: 300,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const match = /^(\d+)\s+(.+)$/.exec(out);
    if (!match) {
      return undefined;
    }
    const ppid = Number(match[1]);
    const comm = match[2]?.trim() ?? "";
    return Number.isSafeInteger(ppid) && ppid > 0 && comm !== "" ? { ppid, comm } : undefined;
  } catch {
    return undefined;
  }
}

function normalizedBinaryName(comm: string): string {
  return basename(comm.replace(/^-+/, "")).toLowerCase();
}

function matchesHarnessBinary(harness: "claude" | "codex", name: string): boolean {
  const candidates = harness === "claude" ? CLAUDE_BINARIES : CODEX_BINARIES;
  return candidates.has(name);
}

/**
 * Walks up parent PIDs past transient shell wrappers to identify a verified long-lived
 * Claude Code or Codex host process. Returns undefined when uncertain so transient
 * test runners or subshells never trigger false peer retirement.
 */
export function resolveHarnessOwnerPid(
  harness: "claude" | "codex",
  startPid = process.ppid,
): number | undefined {
  let current = startPid;
  for (let hop = 0; hop < MAX_ANCESTOR_HOPS; hop += 1) {
    if (!Number.isSafeInteger(current) || current <= 1) {
      return undefined;
    }
    const info = readPosixProcessInfo(current);
    if (info === undefined) {
      return undefined;
    }
    const name = normalizedBinaryName(info.comm);
    if (matchesHarnessBinary(harness, name)) {
      return current;
    }
    if (!SHELL_NAMES.has(name)) {
      return undefined;
    }
    current = info.ppid;
  }
  return undefined;
}
