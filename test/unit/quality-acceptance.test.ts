import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";

nodeTest("acceptance partitions the full gate and stops at the first failure", (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ps-acceptance-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const staticGates = [
    "build",
    "lint",
    "check:shell",
    "format:check",
    "typecheck",
    "typecheck:declarations",
    "check:size",
    "check:waivers",
    "check:workflow-pins",
    "check:quality",
  ];
  const runtimeGates = ["smoke:package", "smoke:install", "test:unit", "test:integration"];
  const gates = [...staticGates, ...runtimeGates];
  writeFileSync(
    join(directory, "package.json"),
    JSON.stringify({
      private: true,
      scripts: Object.fromEntries(gates.map((gate) => [gate, `node gate.cjs ${gate}`])),
    }),
  );
  writeFileSync(
    join(directory, "gate.cjs"),
    `
const fs = require("node:fs");
const gate = process.argv.slice(2).join(" ");
fs.appendFileSync("visited.txt", gate + "\\n");
process.exitCode = gate === process.env.FAIL_GATE ? 1 : 0;
`,
  );
  for (const [args, failed, expected] of [
    [[], "", gates],
    [["all"], "lint", ["build", "lint"]],
    [["static"], "check:shell", ["build", "lint", "check:shell"]],
    [["static"], "", staticGates],
    [["runtime"], "", runtimeGates],
    [["runtime", "--phase", "base"], "", runtimeGates.slice(0, -1)],
    [["runtime", "--phase", "integration", "--shard", "1/3"], "", ["test:integration --shard 1/3"]],
    [["runtime"], "smoke:package", ["smoke:package"]],
  ] as const) {
    writeFileSync(join(directory, "visited.txt"), "");
    const run = spawnSync(
      process.execPath,
      [join(import.meta.dirname, "../../quality/acceptance.ts"), ...args],
      {
        cwd: directory,
        env: { ...process.env, FAIL_GATE: failed },
        encoding: "utf8",
      },
    );
    assert.equal(run.error, undefined);
    assert.equal(run.status, failed === "" ? 0 : 1, run.stdout + run.stderr);
    assert.deepEqual(
      readFileSync(join(directory, "visited.txt"), "utf8").trim().split("\n"),
      expected,
    );
    if (failed !== "") {
      assert.ok(run.stdout.includes(`[acceptance] ${failed}: FAIL (1)`), run.stdout);
    }
  }
});
