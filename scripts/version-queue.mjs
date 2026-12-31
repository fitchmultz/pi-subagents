import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { isMap, isScalar, LineCounter, parseDocument } from "yaml";

const file = process.argv[2];
assert.ok(file !== undefined, "Usage: node scripts/version-queue.mjs <workflow-file>");
const lineCounter = new LineCounter();
const document = parseDocument(readFileSync(file, "utf8"), { lineCounter });
if (document.errors[0]) {
  throw document.errors[0];
}
const concurrency = document.get("concurrency", true);
assert.ok(isMap(concurrency), `${file} must define top-level concurrency`);
assert.equal(
  concurrency.get("cancel-in-progress"),
  false,
  `${file} must retain cancel-in-progress: false`,
);
assert.equal(concurrency.get("queue"), "max", `${file} must retain queue: max`);
const key = concurrency.items.find((pair) => isScalar(pair.key) && pair.key.value === "queue")?.key;
assert.ok(isScalar(key) && key.range);
const { line, col } = lineCounter.linePos(key.range[0]);
console.log(`${line}:${col}`);
