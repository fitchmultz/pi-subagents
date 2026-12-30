import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { completionReceipts } from "../../src/agent/receipts.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { observeReads } from "../support/runtime-fs.ts";

nodeTest(
  "cold completion receipts trust only a validated cache for the exact owned journal",
  async (t) => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "agent-receipts-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "owner.jsonl");
    const cache = `${file}.agent-completions.json`;
    const owner = "owner";
    const completion = (id: string | undefined, run: string) => ({
      type: "custom_message",
      customType: "agent-completion",
      id,
      details: { id: run, owner, completed: true },
    });
    const source =
      [
        { type: "session", version: 3, id: owner, cwd: directory },
        { type: "message", id: "noise", message: { role: "user", content: "x".repeat(300_000) } },
        completion("receipt-first", "run"),
        completion("receipt-duplicate", "run"),
        completion(undefined, "missing-id"),
      ]
        .map((record) => JSON.stringify(record))
        .join("\n") + "\n";
    fs.writeFileSync(file, source);
    const manager = SessionManager.inMemory();
    t.mock.method(manager, "getSessionFile", () => file);
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
    });
    let instance = 0;
    const cold = async (requested = owner) => {
      // Independent in-memory index, like a new Pi process, without parsing the journal in the fixture.
      const url = new URL("../../src/agent/receipts.ts", import.meta.url);
      url.search = String(++instance);
      const imported: unknown = await import(url.href);
      assert.ok(isRecord(imported));
      assert.ok(typeof imported.completionReceipts === "function");
      bytes = 0;
      const receipts: unknown = Reflect.apply(imported.completionReceipts, undefined, [
        manager,
        requested,
      ]);
      return receipts;
    };
    const expected = new Map([
      ["run", "receipt-first"],
      ["missing-id", undefined],
    ]);
    assert.deepEqual(await cold("foreign"), new Map());
    assert.ok(bytes < source.length, "foreign owner should not scan the session body");
    assert.equal(fs.existsSync(cache), false);

    assert.deepEqual(await cold(), expected);
    assert.ok(bytes >= source.length, "a missing cache requires a native journal scan");
    assert.deepEqual(await cold(), expected);
    assert.ok(bytes < source.length / 2, "an unchanged journal only needs a header read");

    if (process.platform !== "win32") {
      const target = path.join(directory, "elsewhere.json");
      const snapshot = fs.readFileSync(cache, "utf8");
      fs.renameSync(cache, target);
      fs.symlinkSync(target, cache);
      assert.deepEqual(await cold(), expected);
      assert.ok(bytes >= source.length, "even a valid receipt cache behind a symlink is ignored");
      assert.equal(fs.lstatSync(cache).isFile(), true, "the native scan rebuilds a regular cache");
      assert.equal(fs.readFileSync(target, "utf8"), snapshot);
    }

    fs.writeFileSync(
      cache,
      fs.readFileSync(cache, "utf8").replace("receipt-first", "receipt-bogus"),
    );
    assert.deepEqual(await cold(), expected);
    assert.ok(bytes >= source.length, "a corrupted cache must not publish a fabricated receipt");

    fs.writeFileSync(file, source.replace("receipt-first", "receipt-other"));
    const changed = new Map([
      ["run", "receipt-other"],
      ["missing-id", undefined],
    ]);
    assert.deepEqual(await cold(), changed);
    assert.ok(
      bytes >= source.length,
      "an in-place, same-size edit invalidates the cached receipts",
    );
    assert.deepEqual(await cold(), changed);
    assert.ok(bytes < source.length / 2, "the rebuilt cache is reusable");

    fs.rmSync(cache);
    fs.mkdirSync(cache); // Atomically replacing this directory with the sidecar file must fail.
    assert.deepEqual(await cold(), changed);
    assert.ok(bytes >= source.length, "a cache write failure does not suppress journal evidence");
  },
);

nodeTest("oversized receipt indexes are not written to disk", (t) => {
  const directory = fs.mkdtempSync(path.join(tmpdir(), "agent-receipts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "owner.jsonl");
  const owner = "owner";
  const prefix = "é".repeat(4000);
  const count = 530; // Two 8,000-byte IDs per receipt exceed 8 MiB, but only in UTF-8.
  const id = (index: number) => `${prefix}${index}`;
  const rows = Array.from({ length: count }, (_, index) =>
    JSON.stringify({
      type: "custom_message",
      customType: "agent-completion",
      id: id(index),
      details: { id: id(index), owner, completed: true },
    }),
  );
  const header = JSON.stringify({ type: "session", version: 3, id: owner, cwd: directory });
  fs.writeFileSync(file, `${header}\n${rows.join("\n")}\n`);
  const manager = SessionManager.inMemory();
  t.mock.method(manager, "getSessionFile", () => file);

  const receipts = completionReceipts(manager, owner);
  assert.equal(receipts.size, count);
  assert.equal(receipts.get(id(count - 1)), id(count - 1));
  assert.deepEqual(fs.readdirSync(directory), ["owner.jsonl"]);
});
