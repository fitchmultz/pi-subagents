#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/check-compat.mjs [--phase base|integration [--shard i/N]]\n\nRun selected-host full CI and native package checks with actual editor receipts.\nAn owned temporary editor checkout is removed after checks; supplied sources stay read-only.\nEnvironment: PI_EDITOR_RECEIPT_TEST_ROOT optionally supplies a clean frozen Git checkout.\nExamples:\n  npm run check:compat\n  PI_EDITOR_RECEIPT_TEST_ROOT=/path/to/pi-apply-edits npm run check:compat\nExit codes: 0 passed; 1 invalid input, unavailable source or failed checks.",
  );
  process.exit(0);
}
const phaseArgs = process.argv.slice(2);
if (phaseArgs.length > 0) {
  assert.equal(phaseArgs[0], "--phase", "Expected --phase base|integration; use --help");
  const phase = phaseArgs[1];
  assert.ok(
    phase === "base" || phase === "integration",
    `Invalid --phase "${phase ?? ""}"; expected base or integration`,
  );
  if (phaseArgs.length > 2) {
    assert.equal(
      phaseArgs[2],
      "--shard",
      "Expected --phase base|integration [--shard i/N]; use --help",
    );
    assert.equal(phaseArgs.length, 4, "Unexpected arguments; use --help");
    assert.equal(phase, "integration", "--shard requires --phase integration");
    const shard = phaseArgs[3] ?? "";
    assert.match(shard, /^[1-9]\d*\/[1-9]\d*$/, "Expected --shard i/N with positive integers");
    const [index, total] = shard.split("/").map(Number);
    assert.ok(
      index !== undefined && total !== undefined && index <= total,
      "Expected --shard i/N with 1 <= i <= N",
    );
    const count = readdirSync(new URL("../test/integration/", import.meta.url)).filter((name) =>
      name.endsWith(".test.ts"),
    ).length;
    assert.ok(total <= count, `Expected --shard i/n with n <= ${count} integration test files`);
  }
}
await import("./compat-host.mjs");
const run = (
  /** @type {string} */ command,
  /** @type {string[]} */ args,
  /** @type {import("node:child_process").SpawnSyncOptions} */ options = {},
) => {
  // Outlasts the 1_200_000 ms integration watchdog in scripts/run-tests.mjs.
  // Inherited stdio produces null at runtime despite SpawnSyncReturns<T>'s declaration.
  /** @type {import("node:child_process").SpawnSyncReturns<string | Buffer | null>} */
  const result = spawnSync(command, args, { stdio: "inherit", timeout: 1_500_000, ...options });
  if (result.error) {
    throw result.error;
  }
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status ?? result.signal ?? "unknown"})`,
  );
  return result.stdout === null ? undefined : result.stdout.toString().trim();
};
const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) =>
  run("git", args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
const root = mkdtempSync(join(tmpdir(), "ps-editor-"));
let editor = join(root, "source");
try {
  const supplied = process.env.PI_EDITOR_RECEIPT_TEST_ROOT;
  const prepared = supplied !== undefined && process.env.PI_EDITOR_RECEIPT_PREPARED === "1";
  let expectedRef;
  if (supplied !== undefined) {
    const source = resolve(supplied);
    expectedRef = git(source, ["rev-parse", "HEAD"]);
    assert.equal(
      git(source, ["status", "--porcelain", "--untracked-files=all"]),
      "",
      "Supplied editor source must be clean",
    );
    if (prepared) {
      assert.ok(existsSync(join(source, "node_modules")), "Prepared editor lacks dependencies");
      editor = source;
    } else {
      run("git", ["clone", "--no-hardlinks", "--quiet", source, editor]);
      git(editor, ["checkout", "--quiet", "--detach", expectedRef ?? ""]);
    }
  } else {
    run("git", [
      "clone",
      "--depth",
      "1",
      "--branch",
      "main",
      "--single-branch",
      "--quiet",
      "https://github.com/fitchmultz/pi-apply-edits.git",
      editor,
    ]);
  }
  const ref = git(editor, ["rev-parse", "HEAD"]);
  assert.match(ref ?? "", /^[a-f0-9]{40}$/);
  if (expectedRef !== undefined) {
    assert.equal(ref, expectedRef);
  }
  assert.ok(
    existsSync(join(editor, "extensions", "apply-edits.ts")),
    "Editor source lacks its native extension",
  );
  if (!prepared) {
    // Only the editor's real third-party runtime dependencies; Pi supplies its own peers through the loader.
    run(
      "npm",
      ["ci", "--omit=dev", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      { cwd: editor },
    );
  }
  git(editor, ["diff", "--exit-code"]);
  console.log(
    JSON.stringify({
      nativeEditor: {
        ref,
        source: editor,
        supplied: supplied !== undefined ? resolve(supplied) : null,
      },
    }),
  );
  const env = { ...process.env, PI_EDITOR_RECEIPT_TEST_ROOT: editor };
  run("npm", ["run", ...(phaseArgs.length > 0 ? ["ci:runtime", "--", ...phaseArgs] : ["ci"])], {
    env,
  });
} finally {
  rmSync(root, { recursive: true, force: true });
}
