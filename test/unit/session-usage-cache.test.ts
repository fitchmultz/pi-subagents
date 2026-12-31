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
import { runDirectory } from "../../src/agent/storage.ts";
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

  const inode = fs.statSync(file).ino;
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

  const query = async (cost: number, expected: readonly [number, number][], queryBase = base) => {
    ranges.length = 0;
    const { sources } = await collectSubagentSessionUsage({ base: queryBase, owner });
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
  await query(0.25, []);
  await query(0.75, [[savedEnd, append("t2", 0.5)]]);
  const newEnd = append("t3", 1);
  await query(1.75, [[savedEnd, newEnd]], coldAlias());
  fs.writeFileSync(sidecar, "{corrupt-sidecar");
  await query(1.75, [[0, newEnd]], coldAlias());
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
