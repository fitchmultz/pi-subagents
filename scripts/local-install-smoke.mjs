#!/usr/bin/env node
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { hostCli } from "./compat-host.mjs";
import { installProcessCancellation, runDetached } from "./process-cancellation.mjs";
import { isolatedSmokeEnv } from "./smoke-env.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    `Usage: node scripts/local-install-smoke.mjs\n\nInstalls this repository into an isolated temporary Pi home, then verifies pi list\ncan resolve the single package. User-level Pi settings are not modified.\n\nExit codes:\n  0  local path install/list smoke passed\n  1  pi install or pi list failed, or the installed package was not listed`,
  );
  process.exit(0);
}

async function runPi(
  /** @type {string[]} */ args,
  /** @type {NodeJS.ProcessEnv} */ env,
  /** @type {AbortSignal} */ signal,
) {
  const result = await runDetached(process.execPath, [hostCli, ...args], {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    signal,
    timeout: 120_000,
  });
  return {
    ok: result.status === 0,
    output: `${result.stdout}${result.stderr}`,
    status: result.status ?? result.signal,
  };
}

function requireSuccess(
  /** @type {string} */ label,
  /** @type {{ ok: boolean, output: string, status: number | string | null }} */ result,
) {
  if (result.ok) {
    return;
  }
  throw new Error(`${label} failed with ${result.status ?? "spawn error"}:\n${result.output}`);
}

const repoRoot = resolve(process.cwd());
const home = mkdtempSync(join(tmpdir(), "pi-subagents-install-smoke-"));
const cancellation = installProcessCancellation();

try {
  const env = isolatedSmokeEnv({
    home,
    agentDir: join(home, ".pi", "agent"),
    runtimeDir: join(home, "ic"),
    path: process.env["PATH"] ?? "",
  });
  requireSuccess(
    "pi install pi-subagents",
    await runPi(["install", repoRoot, "--approve"], env, cancellation.signal),
  );

  const list = await runPi(["list", "--approve"], env, cancellation.signal);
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
  try {
    rmSync(home, { recursive: true, force: true });
  } finally {
    cancellation.finish();
  }
}
