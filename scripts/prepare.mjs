#!/usr/bin/env node
/**
 * Purpose: Build generated dist output for GitHub/source installs even when Pi invokes npm install --omit=dev.
 * Responsibilities: Build with native Android tsgo or the local compiler; otherwise install only the pinned
 * `typescript` into a throwaway prefix, build with it, and delete the prefix. Strictly scoped to
 * no-dev install lifecycles, this invokes scripts/build.mjs with `--no-check` because
 * `npm install --omit=dev` omits host peer devDependencies and `@types/node`; `npm run build` and
 * CI type-check fully via tsconfig.build.json and tsconfig.client.json.
 * Scope: Package install lifecycle only; runtime behavior remains owned by scripts/build.mjs.
 * Usage: package.json prepare script.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { execFileUntilClose, installProcessCancellation } from "./typescript.mjs";

const cwd = process.cwd();
const buildScript = join(cwd, "scripts", "build.mjs");
const tscBin = (/** @type {string} */ root) =>
  join(root, "node_modules", "typescript", "bin", "tsc");

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/prepare.mjs\n\nBuild source installs using the local compiler or a temporary pinned TypeScript install.\nOnly installs without dev dependencies use scripts/build.mjs --no-check;\nnpm run build and CI type-check fully. Temporary compilers are removed on success or failure.\nExample: npm run prepare\nExit codes: 0 build passed; 1 compiler setup or build failed.",
  );
  process.exit(0);
}

// No shell: process.execPath runs scripts and npm's cli.js directly, which is safe for
// paths containing spaces on every platform (shell:true concatenates args unescaped).
async function runNode(/** @type {string[]} */ args, /** @type {AbortSignal} */ signal) {
  signal.throwIfAborted();
  const { stderr, stdout } = await execFileUntilClose(process.execPath, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 20 * 1024 * 1024,
    signal,
  });
  // Forward output on success too: install-time diagnostics such as the
  // concurrent-swap race-loss warning are otherwise swallowed.
  if (stdout !== "") {
    process.stdout.write(stdout);
  }
  if (stderr !== "") {
    process.stderr.write(stderr);
  }
}

async function cleanupPrefix(/** @type {string} */ prefix, /** @type {boolean} */ failed) {
  try {
    await rm(prefix, { force: true, recursive: true, maxRetries: 5, retryDelay: 100 });
  } catch (error) {
    if (!failed) {
      throw error;
    }
    console.warn(
      `Could not remove ${prefix}: ${error instanceof Error ? error.message : JSON.stringify(error)}`,
    );
  }
}

const localCompiler = existsSync(tscBin(cwd));
const omitDev =
  process.env["npm_config_omit"]?.split(/\s+/u).includes("dev") === true ||
  (process.env["NODE_ENV"] === "production" && !localCompiler);

async function main(/** @type {AbortSignal} */ signal) {
  if (process.platform === "android" || localCompiler) {
    await runNode(omitDev ? [buildScript, "--no-check"] : [buildScript], signal);
    return;
  }
  if (!omitDev) {
    throw new Error("Missing TypeScript development dependency. Run npm ci.");
  }
  const npmExecPath = process.env["npm_execpath"];
  if (npmExecPath === undefined || npmExecPath === "") {
    throw new Error(`npm_execpath is not set; run "npm install" manually in ${cwd} and retry.`);
  }
  /** @type {unknown} */
  const pkg = JSON.parse(await readFile(join(cwd, "package.json"), "utf8"));
  assert.ok(typeof pkg === "object" && pkg !== null && "devDependencies" in pkg);
  const { devDependencies } = pkg;
  assert.ok(
    typeof devDependencies === "object" &&
      devDependencies !== null &&
      "typescript" in devDependencies &&
      typeof devDependencies.typescript === "string",
  );
  const prefix = await mkdtemp(join(tmpdir(), "pi-subagents-tsc-"));
  let failed = false;
  try {
    await runNode(
      [
        npmExecPath,
        "install",
        `typescript@${devDependencies.typescript}`,
        "--prefix",
        prefix,
        "--no-save",
        "--no-package-lock",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
      ],
      signal,
    );
    await runNode([buildScript, "--no-check", tscBin(prefix)], signal);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    await cleanupPrefix(prefix, failed);
  }
}

const cancellation = installProcessCancellation();
try {
  await main(cancellation.signal);
} catch (error) {
  if (typeof error === "object" && error !== null) {
    if ("stdout" in error && typeof error.stdout === "string") {
      process.stdout.write(error.stdout);
    }
    if ("stderr" in error && typeof error.stderr === "string") {
      process.stderr.write(error.stderr);
    }
  }
  console.error(error instanceof Error ? error.message : JSON.stringify(error));
  process.exitCode = 1;
} finally {
  cancellation.finish();
}
