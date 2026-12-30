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
      assert.ok(typeof imported["completionReceipts"] === "function");
      bytes = 0;
      const receipts: unknown = Reflect.apply(imported["completionReceipts"], undefined, [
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

nodeTest(
  "receipt index preserves verified prefix on mid-read append and restores sidecar after journal replacement",
  async (t) => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "agent-receipts-imp017-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "owner.jsonl");
    const owner = "owner-imp017";
    const row = (id: string, run: string) =>
      `${JSON.stringify({
        type: "custom_message",
        customType: "agent-completion",
        id,
        details: { id: run, owner, completed: true },
      })}\n`;
    const header = `${JSON.stringify({ type: "session", version: 3, id: owner, cwd: directory })}\n`;
    const noise = `${JSON.stringify({
      type: "message",
      id: "noise",
      message: { role: "user", content: "x".repeat(200_000) },
    })}\n`;
    fs.writeFileSync(file, header + noise + row("r1", "run-1"));
    const manager = SessionManager.inMemory();
    t.mock.method(manager, "getSessionFile", () => file);

    // 1. Prime cached prefix for `file`.
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-1", "r1"]]));

    // 2. Append run-2, then append run-3 mid-read to trigger JournalChangedError.
    fs.appendFileSync(file, row("r2", "run-2"));
    let mutated = false;
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
      if (!mutated) {
        mutated = true;
        fs.appendFileSync(file, row("r3", "run-3"));
      }
    });
    assert.throws(() => completionReceipts(manager, owner), /changed while reading/);

    // Prefix cache must survive JournalChangedError so the retry reads only the tail.
    bytes = 0;
    assert.deepEqual(
      completionReceipts(manager, owner),
      new Map([
        ["run-1", "r1"],
        ["run-2", "r2"],
        ["run-3", "r3"],
      ]),
    );
    assert.ok(bytes < noise.length / 2, "verified prefix must survive mid-read append error");

    // 3. Build a replacement journal, swap it into place, then let a cold reader write its valid sidecar.
    const replacement = path.join(directory, "replacement.jsonl");
    fs.writeFileSync(replacement, header + noise + row("rep-1", "run-replaced"));
    fs.renameSync(replacement, file);
    const coldUrl = new URL("../../src/agent/receipts.ts", import.meta.url);
    coldUrl.search = "replacement-sidecar";
    const coldModule: unknown = await import(coldUrl.href);
    assert.ok(isRecord(coldModule) && typeof coldModule["completionReceipts"] === "function");
    assert.deepEqual(
      Reflect.apply(coldModule["completionReceipts"], undefined, [manager, owner]),
      new Map([["run-replaced", "rep-1"]]),
    );

    // Even with a prior cached index for `file`, replacement must restore the valid sidecar.
    bytes = 0;
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-replaced", "rep-1"]]));
    assert.ok(bytes < noise.length / 2, "replaced journal must restore its checksummed sidecar");
  },
);

nodeTest(
  "in-memory completionReceipts caches by entry count, scans incrementally, and handles shrink or absent getEntryCount",
  (t) => {
    const manager = SessionManager.inMemory();
    const owner = manager.getSessionId();
    const getEntries = t.mock.method(manager, "getEntries");
    const getEntry = t.mock.method(manager, "getEntry");

    assert.deepEqual(completionReceipts(manager, owner), new Map());
    assert.equal(getEntries.mock.callCount(), 1);
    assert.deepEqual(completionReceipts(manager, owner), new Map());
    assert.equal(getEntries.mock.callCount(), 1, "unchanged count reuses cached receipts");

    const firstId = manager.appendCustomMessageEntry("agent-completion", "done 1", false, {
      owner,
      id: "run-a",
      completed: true,
    });
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-a", firstId]]));
    assert.equal(getEntries.mock.callCount(), 2);
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-a", firstId]]));
    assert.equal(getEntries.mock.callCount(), 2);

    const secondId = manager.appendCustomMessageEntry("agent-completion", "done 2", false, {
      owner,
      id: "run-b",
      completed: true,
    });
    assert.deepEqual(
      completionReceipts(manager, owner),
      new Map([
        ["run-a", firstId],
        ["run-b", secondId],
      ]),
    );
    assert.equal(getEntries.mock.callCount(), 3);
    assert.equal(
      getEntry.mock.callCount(),
      0,
      "remembered receipts must never hydrate via getEntry",
    );

    // Fallback when getEntryCount shrinks (e.g. reset) or is absent on older Pi versions.
    const shrinkManager = SessionManager.inMemory();
    const shrinkOwner = shrinkManager.getSessionId();
    const shrinkFirst = shrinkManager.appendCustomMessageEntry(
      "agent-completion",
      "done 1",
      false,
      {
        owner: shrinkOwner,
        id: "run-s1",
        completed: true,
      },
    );
    shrinkManager.appendCustomMessageEntry("agent-completion", "done 2", false, {
      owner: shrinkOwner,
      id: "run-s2",
      completed: true,
    });
    let currentEntries = shrinkManager.getEntries();
    let count = currentEntries.length;
    t.mock.method(shrinkManager, "getEntries", () => currentEntries);
    t.mock.method(shrinkManager, "getEntryCount", () => count);
    assert.equal(completionReceipts(shrinkManager, shrinkOwner).size, 2);
    currentEntries = currentEntries.slice(0, 1);
    count = 1;
    assert.deepEqual(
      completionReceipts(shrinkManager, shrinkOwner),
      new Map([["run-s1", shrinkFirst]]),
    );

    const noCountManager = SessionManager.inMemory();
    const noCountOwner = noCountManager.getSessionId();
    const noCountId = noCountManager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: noCountOwner,
      id: "run-nc",
      completed: true,
    });
    Object.defineProperty(noCountManager, "getEntryCount", {
      value: undefined,
      configurable: true,
    });
    assert.deepEqual(
      completionReceipts(noCountManager, noCountOwner),
      new Map([["run-nc", noCountId]]),
    );

    // Resetting an in-memory session with the same owner ID and entry count must invalidate cache.
    const resetManager = SessionManager.inMemory();
    const resetOwner = resetManager.getSessionId();
    const beforeResetId = resetManager.appendCustomMessageEntry(
      "agent-completion",
      "before",
      false,
      {
        owner: resetOwner,
        id: "run-before-reset",
        completed: true,
      },
    );
    assert.deepEqual(
      completionReceipts(resetManager, resetOwner),
      new Map([["run-before-reset", beforeResetId]]),
    );
    resetManager.newSession({ id: resetOwner });
    const afterResetId = resetManager.appendCustomMessageEntry("agent-completion", "after", false, {
      owner: resetOwner,
      id: "run-after-reset",
      completed: true,
    });
    assert.equal(resetManager.getEntryCount(), 1, "same entry count after session reset");
    assert.deepEqual(
      completionReceipts(resetManager, resetOwner),
      new Map([["run-after-reset", afterResetId]]),
    );
  },
);
