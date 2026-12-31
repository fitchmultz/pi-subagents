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
const UNIT_GATE = "test:unit";
const INTEGRATION_GATE = "test:integration";
const TEST_GATES = [UNIT_GATE, INTEGRATION_GATE];
const RUNTIME_PHASES = new Map([
  ["smoke", SMOKE_GATES],
  ["tests", TEST_GATES],
  ["base", [...SMOKE_GATES, UNIT_GATE]],
  ["integration", [INTEGRATION_GATE]],
]);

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
const runtimeGates =
  phase === undefined ? [...SMOKE_GATES, ...TEST_GATES] : RUNTIME_PHASES.get(phase);
assert.ok(
  runtimeGates !== undefined && (phase === undefined || mode === "runtime"),
  "Only runtime supports --phase smoke, tests, base or integration",
);
assert.ok(
  shard === undefined || phase === "tests" || phase === "integration",
  "--shard requires --phase tests or integration",
);

const gates = [
  ...(mode === "runtime" ? [] : STATIC_GATES),
  ...(mode === "static" ? [] : runtimeGates),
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
