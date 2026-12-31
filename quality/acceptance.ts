import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";

const STATIC_GATES = [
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
const SMOKE_GATES = ["smoke:package", "smoke:install"];
const TEST_GATES = ["test:unit", "test:integration"];

const {
  positionals,
  values: { phase, shard },
} = parseArgs({
  options: { phase: { type: "string" }, shard: { type: "string" } },
  allowPositionals: true,
});
const [mode = "all"] = positionals;
assert.ok(
  positionals.length <= 1 && ["static", "runtime", "all"].includes(mode),
  "Expected all, static or runtime",
);
assert.ok(
  phase === undefined || (mode === "runtime" && (phase === "smoke" || phase === "tests")),
  "Only runtime supports --phase smoke or tests",
);
assert.ok(shard === undefined || phase === "tests", "--shard requires --phase tests");

const gates = [
  ...(mode === "runtime" ? [] : STATIC_GATES),
  ...(mode === "static" || phase === "tests" ? [] : SMOKE_GATES),
  ...(mode === "static" || phase === "smoke" ? [] : TEST_GATES),
];
for (const gate of gates) {
  const args = shard === undefined ? [] : ["--", "--shard", shard];
  const { status, error } = spawnSync("npm", ["run", gate, ...args], { stdio: "inherit" });
  if (error) {
    throw error;
  }
  console.log(`[acceptance] ${gate}: ${status === 0 ? "PASS" : "FAIL"} (${status ?? 1})`);
  if (status !== 0) {
    process.exitCode = status ?? 1;
    break;
  }
}
