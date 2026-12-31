import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { TestContext } from "node:test";
import type { Launch, Result } from "../../src/agent/contracts.ts";
import { write } from "../../src/agent/storage.ts";
import { deferCleanup, killIfPresent } from "./cleanup.ts";

export function buildTestLaunch(options: {
  readonly id: string;
  readonly owner: string;
  readonly cwd: string;
  readonly agentDir: string;
  readonly createdAt: number;
}): Launch {
  const sessionFile = path.join(options.cwd, `${options.id}.jsonl`);
  writeFileSync(sessionFile, "");
  return {
    version: 1,
    id: options.id,
    rootId: options.id,
    owner: options.owner,
    cwd: options.cwd,
    agentDir: options.agentDir,
    sdk: options.cwd,
    entry: path.join(options.cwd, "entry.js"),
    sessionFile,
    sessionId: `sess-${options.id}`,
    prompt: `Task ${options.id}`,
    context: "fresh",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    thinking: "low",
    trusted: true,
    createdAt: options.createdAt,
  };
}

export function seedStoredRun(
  base: string,
  launch: Launch,
  endedAt?: number,
): { readonly runDir: string; readonly resultFile: string } {
  const runDir = path.join(base, launch.id);
  mkdirSync(runDir, { recursive: true });
  write(path.join(runDir, "launch.json"), launch);
  const resultFile = path.join(runDir, "result.json");
  if (endedAt !== undefined) {
    const result: Result = {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt,
    };
    write(resultFile, result);
  }
  return { runDir, resultFile };
}

export async function spawnDetachedSleeper(
  t: TestContext,
  command: readonly [string, ...string[]] = [
    process.execPath,
    "-e",
    "setInterval(() => {}, 60_000)",
  ],
): Promise<{ readonly child: ChildProcess; readonly pid: number }> {
  const [exe, ...args] = command;
  const child = spawn(exe, args, { detached: true, stdio: "ignore" });
  deferCleanup(t, () => {
    if (child.pid !== undefined && child.pid > 0) {
      killIfPresent(-child.pid, "SIGKILL");
    }
  });
  await once(child, "spawn");
  assert.ok(child.pid !== undefined && child.pid > 0);
  return { child, pid: child.pid };
}
