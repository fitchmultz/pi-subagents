#!/usr/bin/env node
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { installProcessCancellation, runDetached } from "./process-cancellation.mjs";

if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(
    "Usage: node scripts/check-compat.mjs [--phase smoke|tests|base|integration [--shard i/N]]\n\nRun selected-host full CI and native package checks with actual editor receipts.\nShards are supported in the tests and integration phases.\nAn owned temporary editor checkout is removed after checks; supplied sources stay read-only.\nEnvironment: PI_EDITOR_RECEIPT_TEST_ROOT optionally supplies a clean frozen Git checkout.\nExamples:\n  npm run check:compat\n  PI_EDITOR_RECEIPT_TEST_ROOT=/path/to/pi-apply-edits npm run check:compat\nExit codes: 0 passed; 1 invalid input, unavailable source or failed checks.",
  );
  process.exit(0);
}
const phaseArgs = process.argv.slice(2);
const phase = phaseArgs[1];
if (phaseArgs.length > 0) {
  assert.equal(phaseArgs[0], "--phase", "Expected --phase; use --help");
  assert.ok(
    phase === "smoke" || phase === "tests" || phase === "base" || phase === "integration",
    `Invalid --phase "${phase ?? ""}"; expected smoke, tests, base or integration`,
  );
  if (phaseArgs.length > 2) {
    assert.equal(phaseArgs[2], "--shard", "Expected --shard i/N; use --help");
    assert.equal(phaseArgs.length, 4, "Unexpected arguments; use --help");
    assert.ok(
      phase === "tests" || phase === "integration",
      "--shard requires --phase tests or integration",
    );
    const shard = phaseArgs[3] ?? "";
    assert.match(shard, /^[1-9]\d*\/[1-9]\d*$/, "Expected --shard i/N with positive integers");
    const [index, total] = shard.split("/").map(Number);
    assert.ok(
      index !== undefined && total !== undefined && index <= total,
      "Expected --shard i/N with 1 <= i <= N",
    );
    for (const suite of phase === "tests" ? ["unit", "integration"] : ["integration"]) {
      const count = readdirSync(new URL(`../test/${suite}/`, import.meta.url)).filter((name) =>
        name.endsWith(".test.ts"),
      ).length;
      assert.ok(total <= count, `Expected --shard i/n with n <= ${count} ${suite} test files`);
    }
  }
}
await import("./compat-host.mjs");
const cancellation = installProcessCancellation();
const run = async (
  /** @type {string} */ command,
  /** @type {string[]} */ args,
  /** @type {import("node:child_process").SpawnOptions} */ options = {},
) => {
  const result = await runDetached(command, args, {
    stdio: "inherit",
    ...options,
    timeout: options.timeout ?? 1_500_000,
    signal: cancellation.signal,
  });
  assert.equal(
    result.status,
    0,
    `${command} ${args.join(" ")} failed (${result.status ?? result.signal ?? "unknown"})`,
  );
  return result.stdout.trim();
};
const git = (/** @type {string} */ cwd, /** @type {string[]} */ args) =>
  run("git", args, { cwd, stdio: ["ignore", "pipe", "inherit"] });
async function prepareEditor(/** @type {string} */ root) {
  let editor = join(root, "source");
  const supplied = process.env["PI_EDITOR_RECEIPT_TEST_ROOT"];
  const prepared = supplied !== undefined && process.env["PI_EDITOR_RECEIPT_PREPARED"] === "1";
  /** @type {string | undefined} */
  let expectedRef;
  if (supplied !== undefined) {
    const source = resolve(supplied);
    expectedRef = await git(source, ["rev-parse", "HEAD"]);
    assert.equal(
      await git(source, ["status", "--porcelain", "--untracked-files=all"]),
      "",
      "Supplied editor source must be clean",
    );
    if (prepared) {
      assert.ok(existsSync(join(source, "node_modules")), "Prepared editor lacks dependencies");
      editor = source;
    } else {
      await run("git", ["clone", "--no-hardlinks", "--quiet", source, editor]);
      await git(editor, ["checkout", "--quiet", "--detach", expectedRef]);
    }
  } else {
    await run("git", [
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
  const ref = await git(editor, ["rev-parse", "HEAD"]);
  assert.match(ref, /^[a-f0-9]{40}$/);
  if (supplied !== undefined) {
    assert.equal(ref, expectedRef);
  }
  assert.ok(
    existsSync(join(editor, "extensions", "apply-edits.ts")),
    "Editor source lacks its native extension",
  );
  if (!prepared) {
    // Only the editor's real third-party runtime dependencies; Pi supplies its own peers through the loader.
    await run(
      "npm",
      ["ci", "--omit=dev", "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund"],
      { cwd: editor },
    );
  }
  await git(editor, ["diff", "--exit-code"]);
  console.log(
    JSON.stringify({
      nativeEditor: {
        ref,
        source: editor,
        supplied: supplied !== undefined ? resolve(supplied) : null,
      },
    }),
  );
  return editor;
}

let root;
try {
  const env = { ...process.env };
  if (phase !== "smoke") {
    root = mkdtempSync(join(tmpdir(), "ps-editor-"));
    env["PI_EDITOR_RECEIPT_TEST_ROOT"] = await prepareEditor(root);
  }
  await run(
    "npm",
    ["run", ...(phaseArgs.length > 0 ? ["ci:runtime", "--", ...phaseArgs] : ["ci"])],
    {
      env,
      // Both test watchdogs and their cleanup must fit within the combined phase.
      ...(phase === "tests" ? { timeout: 1_600_000 } : {}),
    },
  );
} finally {
  try {
    if (root !== undefined) {
      rmSync(root, { recursive: true, force: true });
    }
  } finally {
    cancellation.finish();
  }
}
