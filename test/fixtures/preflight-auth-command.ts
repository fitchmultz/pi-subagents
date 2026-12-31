import assert from "node:assert/strict";
import { appendFileSync, existsSync } from "node:fs";

const [gate, attempts, key] = process.argv.slice(2);
assert.ok(gate !== undefined && attempts !== undefined && key !== undefined);
const ready = existsSync(gate);
appendFileSync(attempts, ready ? "succeeded\n" : "failed\n");
if (!ready) {
  process.exit(1);
}
process.stdout.write(`${key}\n`);
