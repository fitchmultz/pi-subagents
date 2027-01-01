import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
  buildConversationUsageSnapshot,
  collectSubagentSessionUsage,
  CONVERSATION_USAGE_FILE,
  writeConversationUsageSnapshot,
} from "../../src/agent/session-usage.ts";
import { runDirectory, write } from "../../src/agent/storage.ts";
import { UsageIndex } from "../../src/agent/usage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  assistantUsageEntry as assistantEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal as writeJournal,
} from "../support/usage-journal-fixture.ts";

for (const exists of [false, true]) {
  await test(`${exists ? "empty" : "missing"} usage owner returns no sources without creating files`, async (t) => {
    const base = path.join(usageTempDir(t), "owner");
    if (exists) {
      fs.mkdirSync(base);
    }
    assert.deepEqual(await collectSubagentSessionUsage({ base, owner: "owner" }), { sources: [] });
    assert.equal(fs.existsSync(base), exists);
    if (exists) {
      assert.deepEqual(fs.readdirSync(base), []);
    }
  });
}

await test("cold and warm queries read only journal bytes not covered by a usage snapshot", async (t) => {
  const base = usageTempDir(t);
  const rootId = "run-cache";
  const owner = "owner-cache";
  const dir = runDirectory(base, rootId);
  const file = path.join(dir, "child.jsonl");
  const entry = (id: string, total: number) => assistantEntry(id, makeUsage({ cost: { total } }));
  writeJournal(file, [{ type: "session", version: 3, id: "child" }, entry("t1", 0.25)]);

  const launch = { ...usageLaunch(file), id: rootId, rootId, owner };
  const index = new UsageIndex();
  index.read(launch, new Set(), "t1");
  const built = buildConversationUsageSnapshot(launch, index.prefixView());
  assert.ok(built !== undefined);
  writeConversationUsageSnapshot(base, built.rootId, built.snapshot);
  const sidecar = path.join(dir, CONVERSATION_USAGE_FILE);
  assert.ok(fs.existsSync(sidecar));

  let inode = fs.statSync(file).ino;
  const listings = t.mock.method(fs, "readdirSync");
  const listedRun = () =>
    listings.mock.calls.filter(({ arguments: [directory] }) => directory === dir).length;
  const ranges: [number, number][] = [];
  const read = fs.readSync;
  t.mock.method(
    fs,
    "readSync",
    (
      fd: number,
      buffer: Buffer,
      offset: number,
      length: number,
      position: number | bigint | null,
    ) => {
      const bytes = read(fd, buffer, { offset, length, position });
      if (position !== null && bytes > 0 && fs.fstatSync(fd).ino === inode) {
        const start = Number(position);
        const last = ranges.at(-1);
        if (last?.[1] === start) {
          last[1] += bytes;
        } else {
          ranges.push([start, start + bytes]);
        }
      }
      return bytes;
    },
  );
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const query = async (
    cost: number,
    expected: readonly [number, number][],
    queryBase = base,
    refreshDirectories: "all" | ReadonlySet<string> = new Set(),
  ) => {
    ranges.length = 0;
    const { sources } = await collectSubagentSessionUsage({
      base: queryBase,
      owner,
      refreshDirectories,
    });
    assert.equal(sources[0]?.rows[0]?.usage.cost.total, cost);
    assert.deepEqual(ranges, expected);
  };
  const coldAlias = () => {
    const alias = path.join(usageTempDir(t), "base");
    fs.symlinkSync(base, alias);
    return alias;
  };
  const append = (id: string, total: number) => {
    fs.appendFileSync(file, `${JSON.stringify(entry(id, total))}\n`);
    return fs.statSync(file).size;
  };

  const savedEnd = fs.statSync(file).size;
  await query(0.25, []);
  const coldListings = listedRun();
  assert.equal(coldListings, 1);
  await query(0.25, []);
  await query(0.25, [], base, "all");
  assert.equal(listedRun(), coldListings + 1, "authoritative refresh always lists run directories");
  await query(0.75, [[savedEnd, append("t2", 0.5)]]);
  assert.equal(
    listedRun(),
    coldListings + 1,
    "warm rollup stats the journal without listing the run again",
  );
  const newEnd = append("t3", 1);
  await query(1.75, [[savedEnd, newEnd]], coldAlias());
  fs.writeFileSync(sidecar, "{corrupt-sidecar");
  await query(1.75, [[0, newEnd]], coldAlias());
  fs.unlinkSync(file);
  assert.deepEqual(await collectSubagentSessionUsage({ base, owner }), { sources: [] });
  writeJournal(file, [{ type: "session", version: 3, id: "replacement" }, entry("r1", 8)]);
  inode = fs.statSync(file).ino;
  await query(8, [[0, fs.statSync(file).size]]);
});

await test("resident and reopened fork checkpoints keep exact usage through a trailing native compaction", async (t) => {
  const base = usageTempDir(t);
  const append = (manager: SessionManager, total: number) =>
    manager.appendMessage({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "p",
      model: "m",
      usage: makeUsage({ cost: { total } }),
      stopReason: "stop",
      timestamp: 2,
    });
  const parent = SessionManager.create(base, usageTempDir(t));
  const cutoff = append(parent, 8);
  const parentFile = parent.getSessionFile();
  assert.ok(parentFile !== undefined);
  const dir = runDirectory(base, "fork");
  const manager = SessionManager.forkFrom(parentFile, base, dir);
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  const launch = {
    ...usageLaunch(file),
    context: "fork" as const,
    id: "fork",
    rootId: "fork",
    owner: parent.getSessionId(),
    sessionId: manager.getSessionId(),
    forkParentEntryId: cutoff,
  };
  write(path.join(dir, "launch.json"), launch);

  const index = new UsageIndex();
  const first = append(manager, 2);
  assert.equal(index.read(launch, new Set([cutoff]), first).telemetry.costUsd, 2);
  const initial = buildConversationUsageSnapshot(launch, index.prefixView());
  assert.ok(initial !== undefined);
  assert.deepEqual(initial.snapshot.excludedIds, [cutoff]);
  assert.deepEqual(initial.snapshot.entryIds, [first]);

  const next = append(manager, 3);
  const summary = manager.appendCompaction(
    "summary",
    next,
    120,
    undefined,
    undefined,
    makeUsage({ cost: { total: 1 } }),
  );
  const continuation = index.read(launch, new Set([cutoff, first]), next, [summary]);
  assert.equal(continuation.telemetry.costUsd, 4);
  const warm = buildConversationUsageSnapshot(launch, index.prefixView());
  assert.ok(warm !== undefined);
  assert.deepEqual(warm.snapshot.entryIds, [first, next, summary]);
  assert.deepEqual(initial.snapshot.entryIds, [first], "the earlier snapshot does not change");
  assert.equal(initial.snapshot.rows[0]?.usage.cost.total, 2);

  const resumed = SessionManager.open(file);
  const baseline = new Set(resumed.getEntries().map(({ id }) => id));
  const last = append(resumed, 5);
  const reopened = new UsageIndex();
  assert.equal(reopened.read(launch, baseline, last).telemetry.costUsd, 5);
  const cold = buildConversationUsageSnapshot(launch, reopened.prefixView());
  assert.ok(cold !== undefined);
  assert.deepEqual(cold.snapshot.entryIds, [first, next, summary, last]);
  // Rollup resumes from the earlier checkpoint, including the reopened actor's new tail.
  writeConversationUsageSnapshot(base, warm.rootId, warm.snapshot);
  const query = { base, owner: launch.owner, sessionManager: parent };
  const withSnapshot = await collectSubagentSessionUsage(query);
  assert.equal(
    withSnapshot.sources[0]?.rows.reduce((total, row) => total + row.usage.cost.total, 0),
    11,
  );
  fs.unlinkSync(path.join(dir, CONVERSATION_USAGE_FILE));
  const alias = path.join(usageTempDir(t), "runs");
  fs.symlinkSync(base, alias);
  assert.deepEqual(await collectSubagentSessionUsage({ ...query, base: alias }), withSnapshot);
});

await test("a header-only cached journal recognizes inherited entries when its first turn arrives", async (t) => {
  const base = usageTempDir(t);
  const sessionManager = SessionManager.inMemory(base);
  const owner = sessionManager.getSessionId();
  const paid = makeUsage({ cost: { total: 5 } });
  const parent = sessionManager.appendMessage({
    role: "assistant",
    content: [],
    api: "faux",
    provider: "p",
    model: "m",
    usage: paid,
    stopReason: "stop",
    timestamp: 10,
  });
  const fresh = path.join(runDirectory(base, "fresh"), "child.jsonl");
  const fork = path.join(runDirectory(base, "fork"), "child.jsonl");
  const entry = (id: string, usage: typeof paid) =>
    assistantEntry(id, usage, { provider: "p", model: "m" });
  writeJournal(fresh, [
    { type: "session", version: 3, id: "fresh" },
    entry("f1", makeUsage({ cost: { total: 2 } })),
    entry("f2", makeUsage({ cost: { total: 3 } })),
  ]);
  writeJournal(fork, [{ type: "session", version: 3, id: "fork" }]);

  const collect = () => collectSubagentSessionUsage({ base, owner, sessionManager });
  assert.equal((await collect()).sources[0]?.rows[0]?.usage.cost.total, 5);
  fs.appendFileSync(
    fork,
    [entry(parent, paid), entry("own", makeUsage({ cost: { total: 1 } }))]
      .map((item) => JSON.stringify(item))
      .join("\n") + "\n",
  );
  assert.equal((await collect()).sources[0]?.rows[0]?.usage.cost.total, 6);
});

await test("duplicate journals yield during aggregation, deduplicate overlap, and count later appends", async (t) => {
  const base = usageTempDir(t);
  const journals = ["a", "b", "c"].map((id) => {
    const file = path.join(runDirectory(base, "copy-" + id), "child.jsonl");
    writeJournal(file, [
      { type: "session", version: 3, id: "shared-child" },
      assistantEntry("shared", makeUsage({ cost: { total: 4 } })),
      assistantEntry(id, makeUsage({ cost: { total: 1 } })),
      ...(id === "a"
        ? [
            {
              type: "compaction",
              id: "compaction",
              provider: "anthropic",
              model: "claude-haiku",
              usage: makeUsage({ cost: { total: 0.5 } }),
            },
          ]
        : []),
    ]);
    return file;
  });
  let now = 0;
  const clock = t.mock.method(performance, "now", () => {
    now += 20;
    return now;
  });
  const opened = new Map<string, number>();
  const open = fs.openSync;
  let aggregated = false;
  let yielded = false;
  const spy = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    const [file] = args;
    if (typeof file === "string" && journals.includes(file)) {
      const count = (opened.get(file) ?? 0) + 1;
      opened.set(file, count);
      if (count === 2 && !aggregated) {
        aggregated = true;
        setImmediate(() => {
          yielded = true;
        });
      }
    }
    return fd;
  });
  syncBuiltinESMExports();
  const restore = () => {
    clock.mock.restore();
    spy.mock.restore();
    syncBuiltinESMExports();
  };
  t.after(restore);

  const collect = async () =>
    (await collectSubagentSessionUsage({ base, owner: "owner" })).sources[0]?.rows.map(
      ({ provider, model, usage }) => [provider, model, usage.cost.total],
    );
  assert.deepEqual(await collect(), [
    ["anthropic", "claude-sonnet", 7],
    ["anthropic", "claude-haiku", 0.5],
  ]);
  assert.equal(yielded, true, "a pending callback ran before duplicate aggregation completed");
  restore();
  const [, file] = journals;
  assert.ok(file !== undefined);
  fs.appendFileSync(
    file,
    JSON.stringify(assistantEntry("later", makeUsage({ cost: { total: 2 } }))) + "\n",
  );
  assert.deepEqual(await collect(), [
    ["anthropic", "claude-sonnet", 9],
    ["anthropic", "claude-haiku", 0.5],
  ]);
});
