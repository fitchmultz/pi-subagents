import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { completionReceipts } from "../../src/agent/receipts.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { observeReads } from "../support/runtime-fs.ts";

function createJournalFixture(t: TestContext, prefix: string, owner: string) {
  const directory = fs.mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, "owner.jsonl");
  const cache = `${file}.agent-completions.json`;
  const manager = SessionManager.inMemory();
  t.mock.method(manager, "getSessionFile", () => file);
  const header = JSON.stringify({ type: "session", version: 3, id: owner, cwd: directory });
  const completionRow = (id: string | undefined, run: string) =>
    JSON.stringify({
      type: "custom_message",
      customType: "agent-completion",
      id,
      details: { id: run, owner, completed: true },
    });
  return { directory, file, cache, manager, header, completionRow };
}

async function loadColdCompletionReceipts(
  tag: string,
): Promise<(manager: SessionManager, owner: string) => unknown> {
  // Independent in-memory index, like a new Pi process, without parsing the journal in the fixture.
  const url = new URL("../../src/agent/receipts.ts", import.meta.url);
  url.search = tag;
  const imported: unknown = await import(url.href);
  assert.ok(isRecord(imported) && typeof imported["completionReceipts"] === "function");
  const fn = imported["completionReceipts"];
  return (manager, owner) => {
    const receipts: unknown = Reflect.apply(fn, undefined, [manager, owner]);
    return receipts;
  };
}

nodeTest(
  "cold completion receipts trust only a validated cache for the exact owned journal",
  async (t) => {
    const owner = "owner";
    const { directory, file, cache, manager, header, completionRow } = createJournalFixture(
      t,
      "agent-receipts-",
      owner,
    );
    const source =
      [
        header,
        JSON.stringify({
          type: "message",
          id: "noise",
          message: { role: "user", content: "x".repeat(300_000) },
        }),
        completionRow("receipt-first", "run"),
        completionRow("receipt-duplicate", "run"),
        completionRow(undefined, "missing-id"),
      ].join("\n") + "\n";
    fs.writeFileSync(file, source);
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
    });
    let instance = 0;
    const cold = async (requested = owner) => {
      const readReceipts = await loadColdCompletionReceipts(String(++instance));
      bytes = 0;
      return readReceipts(manager, requested);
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
  const owner = "owner";
  const { directory, file, manager, header, completionRow } = createJournalFixture(
    t,
    "agent-receipts-",
    owner,
  );
  const prefix = "é".repeat(4000);
  const count = 530; // Two 8,000-byte IDs per receipt exceed 8 MiB, but only in UTF-8.
  const id = (index: number) => `${prefix}${index}`;
  const rows = Array.from({ length: count }, (_, index) => completionRow(id(index), id(index)));
  fs.writeFileSync(file, `${header}\n${rows.join("\n")}\n`);

  const receipts = completionReceipts(manager, owner);
  assert.equal(receipts.size, count);
  assert.equal(receipts.get(id(count - 1)), id(count - 1));
  assert.deepEqual(fs.readdirSync(directory), ["owner.jsonl"]);
});

nodeTest(
  "appending native receipts and other entries never rewrites the warm sidecar",
  async (t) => {
    const directory = fs.mkdtempSync(path.join(tmpdir(), "native-receipts-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const manager = SessionManager.create(directory, directory);
    const owner = manager.getSessionId();
    const file = manager.getSessionFile();
    assert.ok(file !== undefined);
    const cache = `${file}.agent-completions.json`;
    const appendUser = (text: string) =>
      manager.appendMessage({
        role: "user",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      });
    appendUser("x".repeat(200_000));
    const expected = new Map<string, string>();
    const appendReceipt = (id: string) => {
      const entry = manager.appendCustomMessageEntry("agent-completion", "done", true, {
        owner,
        id,
        completed: true,
      });
      if (!expected.has(id)) {
        expected.set(id, entry);
      }
    };
    for (let n = 0; n < 100; n++) {
      appendReceipt(`run-${n}`);
    }
    assert.deepEqual(completionReceipts(manager, owner), expected);
    assert.ok(fs.existsSync(cache));

    const rename = t.mock.method(fs, "renameSync");
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
    });
    syncBuiltinESMExports();
    for (let n = 0; n < 12; n++) {
      appendUser("unrelated");
      assert.deepEqual(completionReceipts(manager, owner), expected);
      appendReceipt(`run-${100 + n}`);
      appendReceipt("run-0");
      assert.deepEqual(completionReceipts(manager, owner), expected);
    }
    assert.ok(bytes < 200_000, "warm updates read the journal tail");
    const cacheWrites = () => rename.mock.calls.filter(({ arguments: args }) => args[1] === cache);
    assert.equal(cacheWrites().length, 0);
    const readCold = await loadColdCompletionReceipts("cold-after-warm-appends");
    assert.deepEqual(
      readCold(manager, owner),
      expected,
      "a stale cache never hides newer receipts",
    );
    assert.equal(cacheWrites().length, 1, "one cold rebuild is reusable until the stamp changes");
  },
);

nodeTest(
  "receipt index preserves verified prefix on mid-read append and restores sidecar after journal replacement",
  async (t) => {
    const owner = "owner-imp017";
    const { directory, file, manager, header, completionRow } = createJournalFixture(
      t,
      "agent-receipts-imp017-",
      owner,
    );
    const noise = JSON.stringify({
      type: "message",
      id: "noise",
      message: { role: "user", content: "x".repeat(200_000) },
    });
    fs.writeFileSync(file, `${header}\n${noise}\n${completionRow("r1", "run-1")}\n`);

    // 1. Prime cached prefix for `file`.
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-1", "r1"]]));

    // 2. Append run-2, then append run-3 mid-read to trigger JournalChangedError.
    fs.appendFileSync(file, `${completionRow("r2", "run-2")}\n`);
    let mutated = false;
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
      if (!mutated) {
        mutated = true;
        fs.appendFileSync(file, `${completionRow("r3", "run-3")}\n`);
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
    fs.writeFileSync(
      replacement,
      `${header}\n${noise}\n${completionRow("rep-1", "run-replaced")}\n`,
    );
    fs.renameSync(replacement, file);
    const readCold = await loadColdCompletionReceipts("replacement-sidecar");
    assert.deepEqual(readCold(manager, owner), new Map([["run-replaced", "rep-1"]]));

    // Even with a prior cached index for `file`, replacement must restore the valid sidecar.
    bytes = 0;
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-replaced", "rep-1"]]));
    assert.ok(bytes < noise.length / 2, "replaced journal must restore its checksummed sidecar");
  },
);

nodeTest(
  "in-memory completionReceipts caches by entry count, scans incrementally, and handles shrink, reset, or absent getEntryCount",
  (t) => {
    const appendReceipt = (manager: SessionManager, owner: string, id: string, body = "done") =>
      manager.appendCustomMessageEntry("agent-completion", body, false, {
        owner,
        id,
        completed: true,
      });

    const manager = SessionManager.inMemory();
    const owner = manager.getSessionId();
    const getEntries = t.mock.method(manager, "getEntries");
    const getEntry = t.mock.method(manager, "getEntry");

    assert.deepEqual(completionReceipts(manager, owner), new Map());
    assert.equal(getEntries.mock.callCount(), 1);
    assert.deepEqual(completionReceipts(manager, owner), new Map());
    assert.equal(getEntries.mock.callCount(), 1, "unchanged count reuses cached receipts");

    const firstId = appendReceipt(manager, owner, "run-a", "done 1");
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-a", firstId]]));
    assert.equal(getEntries.mock.callCount(), 2);
    assert.deepEqual(completionReceipts(manager, owner), new Map([["run-a", firstId]]));
    assert.equal(getEntries.mock.callCount(), 2);

    const secondId = appendReceipt(manager, owner, "run-b", "done 2");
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
    const shrinkFirst = appendReceipt(shrinkManager, shrinkOwner, "run-s1", "done 1");
    appendReceipt(shrinkManager, shrinkOwner, "run-s2", "done 2");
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
    const noCountId = appendReceipt(noCountManager, noCountOwner, "run-nc");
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
    const beforeResetId = appendReceipt(resetManager, resetOwner, "run-before-reset", "before");
    assert.deepEqual(
      completionReceipts(resetManager, resetOwner),
      new Map([["run-before-reset", beforeResetId]]),
    );
    resetManager.newSession({ id: resetOwner });
    const afterResetId = appendReceipt(resetManager, resetOwner, "run-after-reset", "after");
    assert.equal(resetManager.getEntryCount(), 1, "same entry count after session reset");
    assert.deepEqual(
      completionReceipts(resetManager, resetOwner),
      new Map([["run-after-reset", afterResetId]]),
    );
  },
);
