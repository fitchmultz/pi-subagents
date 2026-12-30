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
const RUNTIME_GATES = ["smoke:package", "smoke:install", "test:unit", "test:integration"];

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
  phase === undefined || (mode === "runtime" && (phase === "base" || phase === "integration")),
  "Only runtime supports --phase base or integration",
);
assert.ok(shard === undefined || phase === "integration", "--shard requires --phase integration");

const gates = [
  ...(mode === "runtime" ? [] : STATIC_GATES),
  ...(mode === "static"
    ? []
    : RUNTIME_GATES.filter(
        (gate) =>
          phase === undefined ||
          (gate === "test:integration" ? phase === "integration" : phase === "base"),
      )),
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
