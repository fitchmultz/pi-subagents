import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { killIfPresent } from "./cleanup.ts";

// macOS ships /bin/ps; resolving "ps" through PATH can spawn once per missing entry.
const psCommand = process.platform === "darwin" ? "/bin/ps" : "ps";
function psEnv(): NodeJS.ProcessEnv {
  return { ...process.env, LC_ALL: "C" };
}

interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

function readProcessState(pid: number): string | undefined {
  const result = spawnSync(psCommand, ["-p", String(pid), "-o", "state="], {
    encoding: "utf8",
    env: psEnv(),
  });
  assert.equal(result.error, undefined);
  assert.equal(result.signal, null, result.stderr);
  if (result.status !== 0) {
    assert.equal(result.stderr.trim(), "", result.stderr);
    return undefined;
  }
  const state = result.stdout.trim();
  return state === "" ? undefined : state;
}

function readProcesses(): ProcessRow[] {
  const result = spawnSync(psCommand, ["-ww", "-e", "-o", "pid=,ppid=,args="], {
    encoding: "utf8",
    env: psEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr);
  const rows: ProcessRow[] = [];
  let current: { pid: number; ppid: number; lines: string[] } | undefined;
  const pushCurrent = (): void => {
    if (current !== undefined) {
      rows.push({ pid: current.pid, ppid: current.ppid, args: current.lines.join("\n") });
    }
  };
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(\d+)(?:\s(.*))?$/.exec(line);
    if (match !== null) {
      pushCurrent();
      current = { pid: Number(match[1]), ppid: Number(match[2]), lines: [match[3] ?? ""] };
    } else if (current !== undefined) {
      current.lines.push(line);
    }
  }
  pushCurrent();
  return rows;
}

async function waitForProcessState(
  pid: number,
  ready: (state: string | undefined) => boolean,
  reason: string,
): Promise<void> {
  const deadline = Date.now() + 5000;
  let state = readProcessState(pid);
  while (!ready(state)) {
    assert.ok(Date.now() < deadline, reason);
    await delay(10);
    state = readProcessState(pid);
  }
}

/**
 * SIGKILL a native actor while preserving a shell process group it owns. Fitch Pi's
 * DetachedChildWatchdog kills owned groups when its actor dies; stop the actor first so it
 * cannot respawn the watchdog, kill that direct child, then kill the actor. Official Pi
 * spawns no watchdog child, so this stops and kills the actor exactly as before.
 */
export async function killActorLeavingNativeShell(actorPid: number): Promise<void> {
  if (process.platform === "win32") {
    killIfPresent(actorPid, "SIGKILL");
    return;
  }
  killIfPresent(actorPid, "SIGSTOP");
  await waitForProcessState(
    actorPid,
    (state) => state === undefined || state.startsWith("T") || state.startsWith("Z"),
    `actor ${actorPid} stops before its watchdog can respawn`,
  );
  const watchdogs = readProcesses()
    .filter(({ ppid, args }) => ppid === actorPid && args.includes("pi-watchdog"))
    .map(({ pid }) => pid);
  for (const watchdogPid of watchdogs) {
    killIfPresent(watchdogPid, "SIGKILL");
  }
  for (const watchdogPid of watchdogs) {
    // A stopped actor cannot reap a killed child; a zombie has closed its descriptors and
    // cannot run the stdin-EOF trap that kills the surviving shell groups when the actor dies.
    await waitForProcessState(
      watchdogPid,
      (state) => state === undefined || state.startsWith("Z"),
      `actor ${actorPid} watchdog ${watchdogPid} exits before actor SIGKILL`,
    );
  }
  killIfPresent(actorPid, "SIGKILL");
}
