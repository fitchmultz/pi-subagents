#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import process from "node:process";
import { hostCli } from "./compat-host.mjs";
import { isolatedSmokeEnv } from "./smoke-env.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    `Usage: node scripts/local-install-smoke.mjs\n\nInstalls this repository into an isolated temporary Pi home, then verifies pi list\ncan resolve the single package. User-level Pi settings are not modified.\n\nExit codes:\n  0  local path install/list smoke passed\n  1  pi install or pi list failed, or the installed package was not listed`,
  );
  process.exit(0);
}

function runPi(/** @type {string[]} */ args, /** @type {NodeJS.ProcessEnv} */ env) {
  const result = spawnSync(process.execPath, [hostCli, ...args], {
    cwd: process.cwd(),
    env,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return {
    ok: !result.error && result.status === 0,
    output: result.error ? result.error.message : `${result.stdout}${result.stderr}`,
    status: result.status,
  };
}

function requireSuccess(
  /** @type {string} */ label,
  /** @type {{ ok: boolean, output: string, status: number | null }} */ result,
) {
  if (result.ok) {
    return;
  }
  throw new Error(`${label} failed with ${result.status ?? "spawn error"}:\n${result.output}`);
}

const repoRoot = resolve(process.cwd());
const home = mkdtempSync(join(tmpdir(), "pi-subagents-install-smoke-"));

try {
  const env = isolatedSmokeEnv({
    home,
    agentDir: join(home, ".pi", "agent"),
    runtimeDir: join(home, "ic"),
    path: process.env.PATH ?? "",
  });
  requireSuccess("pi install pi-subagents", runPi(["install", repoRoot, "--approve"], env));

  const list = runPi(["list", "--approve"], env);
  requireSuccess("pi list", list);
  if (!list.output.includes(repoRoot)) {
    throw new Error(`pi list did not include installed local path ${repoRoot}:\n${list.output}`);
  }

  console.log(
    "[local-install-smoke] installed and listed the single pi-subagents package with bundled intercom",
  );
} catch (error) {
  console.error(
    `[local-install-smoke] ${error instanceof Error ? error.message : JSON.stringify(error)}`,
  );
  process.exitCode = 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
