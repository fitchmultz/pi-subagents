#!/usr/bin/env node
import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export function installProcessCancellation() {
  const controller = new AbortController();
  const signals = /** @type {const} */ (["SIGINT", "SIGTERM", "SIGHUP"]);
  /** @type {NodeJS.Signals | undefined} */
  let received;
  const cancel = (/** @type {NodeJS.Signals} */ signal) => {
    received ??= signal;
    controller.abort(new Error(`Cancelled by ${signal}`));
  };
  for (const signal of signals) {
    process.on(signal, cancel);
  }
  return {
    signal: controller.signal,
    finish() {
      for (const signal of signals) {
        process.off(signal, cancel);
      }
      if (received !== undefined) {
        process.kill(process.pid, received);
      }
    },
  };
}

/**
 * execFile rejects on abort before the process closes. Wait for close before deleting its files.
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").ExecFileOptionsWithStringEncoding} options
 */
export async function execFileUntilClose(command, args, options) {
  const execution = execFileAsync(command, args, options);
  const closed = new Promise((resolve) => {
    execution.child.once("close", resolve);
  });
  try {
    return await execution;
  } finally {
    await closed;
  }
}

/**
 * Prefer the pinned npm compiler, including Android ARM64. Source installs
 * without development dependencies on Termux can use their native tsgo.
 * @param {string} [script]
 * @returns {{ command: string, args: string[] }}
 */
export function compilerInvocation(script) {
  const compiler = script ?? join(process.cwd(), "node_modules", "typescript", "bin", "tsc");
  if (
    script === undefined &&
    process.platform === "android" &&
    (process.arch !== "arm64" || !existsSync(compiler))
  ) {
    return { command: "tsgo", args: [] };
  }
  if (!existsSync(compiler)) {
    throw new Error(`typescript is not installed at ${compiler}; run npm install first.`);
  }
  return { command: process.execPath, args: [compiler] };
}

if (import.meta.main) {
  const compiler = compilerInvocation();
  const result = spawnSync(compiler.command, [...compiler.args, ...process.argv.slice(2)], {
    stdio: "inherit",
  });
  if (result.error) {
    console.error(
      compiler.command === "tsgo"
        ? `Cannot run native TypeScript: install an Android build of tsgo on PATH. ${result.error.message}`
        : result.error.message,
    );
  }
  process.exitCode = result.status ?? 1;
}
