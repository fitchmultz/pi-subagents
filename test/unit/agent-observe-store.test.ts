import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spy } from "sinon";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { Observer } from "../../src/agent/observe.ts";
import { isIssueRow } from "../../src/agent/observe-model.ts";
import { savedLaunch, successor, write } from "../../src/agent/storage.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { assistantUsageEntry, makeUsage } from "../support/usage-journal-fixture.ts";
import {
  fixture,
  isolateObservationSockets,
  now,
  observationSocket,
  saveActor,
  saveRun,
  saveSettledRun,
} from "../support/agent-observe-model.ts";

function observationSnapshot(id: string, leafId: string | null = null) {
  return {
    t: "snapshot",
    v: 1,
    generation: id,
    rootId: id,
    sessionId: `session-${id}`,
    seq: 0,
    leafId,
    activity: { phase: "Working", tools: [] },
  };
}

nodeTest("exact successor scans retire only failures resolved by the saved lineage", async (t) => {
  const { base, store } = fixture(t);
  const firstDir = saveRun(base, "first-failure", now);
  const unrelatedDir = saveRun(base, "other-failure", now);
  const first = savedLaunch(base, "first-failure", "parent");
  const settle = (dir: string, status: "failed" | "stopped" | "completed") =>
    write(path.join(dir, "result.json"), {
      id: path.basename(dir),
      owner: "parent",
      status,
      endedAt: now + 20,
      ...(dir === firstDir ? { terminalEntryId: "first-terminal" } : {}),
    });
  settle(firstDir, "failed");
  settle(unrelatedDir, "failed");
  await store.scanNow();
  const issueIds = () =>
    store
      .allRows()
      .filter(isIssueRow)
      .map((row) => row.id)
      .sort();
  assert.deepEqual(issueIds(), ["first-failure", "other-failure"]);

  const retry = successor(base, first, "retry");
  assert.ok(retry);
  await store.scanNow({ runIds: new Set([retry.id]) });
  assert.ok(issueIds().includes(first.id), "a saved retry is not a successful retry");
  assert.equal(store.watch(first.id).transcriptEnd?.entryId, "first-terminal");

  settle(path.join(base, retry.id), "stopped");
  await store.scanNow({ runIds: new Set([retry.id]) });
  assert.deepEqual(issueIds(), ["first-failure", "other-failure"]);

  const last = successor(base, retry, "retry again");
  assert.ok(last);
  settle(path.join(base, last.id), "completed");
  await store.scanNow({ runIds: new Set([last.id]) });
  assert.deepEqual(issueIds(), ["other-failure"]);
  assert.equal(store.row(first.id)?.status, "failed");
  assert.equal(store.row(first.id)?.completedContinuationId, last.id);
});

nodeTest(
  "saved continuation chains hydrate across batches and only revisit affected history",
  async (t) => {
    for (const order of ["oldest-first", "newest-first"] as const) {
      const { base, store } = fixture(t);
      // Include several batches and a partial final batch.
      const ids = Array.from({ length: 121 }, (_, index) => {
        const rank = order === "oldest-first" ? index : 120 - index;
        return `history-${String(rank).padStart(3, "0")}`;
      });
      const [first] = ids;
      const last = ids.at(-1);
      assert.ok(first !== undefined && last !== undefined);
      saveRun(base, first, now);
      const root = savedLaunch(base, first, "parent");
      const settle = (id: string, status: "failed" | "completed", endedAt: number) =>
        write(path.join(base, id, "result.json"), { id, owner: root.owner, status, endedAt });
      for (const [index, id] of ids.entries()) {
        const next = ids[index + 1];
        if (index > 0) {
          write(path.join(base, id, "launch.json"), {
            ...root,
            id,
            predecessor: ids[index - 1],
            createdAt: now + index,
          });
        }
        if (next !== undefined) {
          write(path.join(base, id, "successor.json"), { id: next });
        }
        if (id !== first) {
          settle(id, "failed", now + ids.length);
        }
      }

      const get: unknown = Object.getOwnPropertyDescriptor(Map.prototype, "get")?.value;
      assert.ok(typeof get === "function");
      const attempts = new Set(ids);
      let lookups = 0;
      const lookup = t.mock.method(
        Map.prototype,
        "get",
        function (this: Map<unknown, unknown>, key: unknown): unknown {
          if (typeof key === "string" && attempts.has(key)) {
            lookups++;
          }
          return Reflect.apply(get, this, [key]);
        },
      );
      try {
        await store.scanNow();
        assert.equal(store.allRows().length, 50);
        assert.equal(store.checking(), true);
        while (store.hasPendingBatch) {
          await store.scanNow("continue");
        }
        assert.equal(store.allRows().length, ids.length);
        assert.equal(store.row(first)?.status, "interrupted");
        assert.ok(store.allRows().every((row) => isIssueRow(row)));
        assert.ok(lookups < ids.length * 30, `${order}: cold hydration used ${lookups} lookups`);

        lookups = 0;
        settle(last, "failed", now + ids.length + 1);
        await store.scanNow({ runIds: new Set([last]) });
        assert.equal(store.row(last)?.endedAt, now + ids.length + 1);
        assert.ok(lookups < 50, `${order}: unchanged tail used ${lookups} lookups`);

        lookups = 0;
        settle(last, "completed", now + ids.length + 2);
        await store.scanNow({ runIds: new Set([last]) });
        assert.equal(store.row(first)?.status, "interrupted");
        assert.equal(store.allRows().some(isIssueRow), false);
        for (const id of ids.slice(0, -1)) {
          assert.equal(store.row(id)?.completedContinuationId, last);
        }
        assert.ok(lookups < ids.length * 30, `${order}: successful tail used ${lookups} lookups`);

        fs.rmSync(path.join(base, last), { recursive: true });
        await store.scanNow({ runIds: new Set([last]), membershipIds: new Set([last]) });
        assert.equal(store.row(last), undefined);
        assert.equal(store.row(first)?.completedContinuationId, undefined);
        assert.equal(store.allRows().some(isIssueRow), true);

        const nearHead = ids[1];
        assert.ok(nearHead !== undefined);
        write(path.join(base, last, "launch.json"), {
          ...root,
          id: last,
          predecessor: ids.at(-2),
          createdAt: now + ids.length - 1,
        });
        settle(nearHead, "failed", now + ids.length + 3);
        settle(last, "completed", now + ids.length + 4);
        await store.scanNow({ runIds: new Set([nearHead, last]), membershipIds: new Set([last]) });
        assert.equal(
          store.row(first)?.completedContinuationId,
          last,
          "replacement resolves across the unchanged gap",
        );
        assert.equal(store.allRows().some(isIssueRow), false);
      } finally {
        lookup.mock.restore();
      }
    }
  },
);

nodeTest("a malformed continuation loop does not invent a successful retry", async (t) => {
  const { base, store } = fixture(t);
  saveRun(base, "loop-a", now);
  const root = savedLaunch(base, "loop-a", "parent");
  write(path.join(base, "loop-a", "launch.json"), { ...root, predecessor: "loop-b" });
  write(path.join(base, "loop-a", "successor.json"), { id: "loop-b" });
  write(path.join(base, "loop-b", "launch.json"), {
    ...root,
    id: "loop-b",
    predecessor: "loop-a",
  });
  write(path.join(base, "loop-b", "successor.json"), { id: "loop-a" });
  await store.scanNow();
  assert.equal(store.checking(), false);
  assert.deepEqual(
    store.allRows().map((row) => [row.id, row.status, row.completedContinuationId]),
    [
      ["loop-a", "interrupted", undefined],
      ["loop-b", "interrupted", undefined],
    ],
  );
  assert.equal(store.allRows().some(isIssueRow), true);
});

nodeTest(
  "opening usage tracking beside an inventory scan collects usage once",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    const dir = saveSettledRun(base, "usage-run", 100, "usage");
    fs.appendFileSync(
      path.join(dir, "session.jsonl"),
      `${JSON.stringify({
        type: "message",
        id: "usage-entry",
        parentId: "m-usage-run",
        message: {
          role: "assistant",
          provider: "hosted",
          model: "alpha",
          content: [],
          usage: {
            input: 1000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1000,
            cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
          },
          timestamp: now,
        },
      })}\n`,
    );
    const sessionManager = SessionManager.inMemory(base);
    const getEntries = t.mock.method(sessionManager, "getEntries");
    const published = Promise.withResolvers<undefined>();
    const store = new ObserverStore({
      owner: "parent",
      base,
      sessionManager,
      onUpdate: () => {
        if (store.usageSummary() !== "") {
          published.resolve(undefined);
        }
      },
    });
    t.after(() => store.dispose());
    store.setUsageTracking(true);
    await store.scanNow();
    await published.promise;
    await nextTurn();
    await nextTurn();
    assert.equal(getEntries.mock.callCount(), 1);
    store.setUsageTracking(false);
    assert.equal(store.usageSummary(), "");
  },
);

nodeTest("observer coalesces strip updates and cancels a pending render on dispose", async (t) => {
  const { base } = fixture(t);
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(native.dispose);
  const widget = t.mock.method(native.context.ui, "setWidget");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let scanned = Promise.withResolvers<undefined>();
  const observer = new Observer(native.context, base, () => scanned.resolve(undefined));
  t.after(() => observer.dispose());
  for (const id of ["broken-a", "broken-b"]) {
    write(path.join(base, id, "launch.json"), { version: 1 });
    scanned = Promise.withResolvers<undefined>();
    observer.scan();
    await scanned.promise;
  }
  t.mock.timers.tick(249);
  assert.equal(widget.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(widget.mock.callCount(), 1);
  scanned = Promise.withResolvers<undefined>();
  observer.scan();
  await scanned.promise;
  observer.dispose();
  t.mock.timers.tick(250);
  assert.equal(widget.mock.callCount(), 2);
  assert.equal(widget.mock.calls[1]?.arguments[1], undefined);
});

nodeTest("watch resolves exact names before prefixes and accepts non-hex ID prefixes", (t) => {
  const { base, store } = fixture(t);
  saveRun(base, "abcde123-first", 1, "Build");
  saveRun(base, "abcde123-second", 2, "build-tests");
  saveRun(base, "worker-NEWLINE", 4);
  assert.equal(store.watch("build").launch.id, "abcde123-first");
  assert.equal(store.watch("BUILD-t").launch.id, "abcde123-second");
  assert.equal(store.watch("WORKER-ne").launch.id, "worker-NEWLINE");
  assert.throws(() => store.watch("bui"), /Ambiguous child name/u);
  assert.throws(() => store.watch("abcde123"), /Ambiguous child run prefix/u);
  saveRun(base, "other", 3, "BUILD");
  assert.throws(() => store.watch("build"), /Ambiguous child name/u);
});

nodeTest("a run metadata wake does not walk inventory or read live siblings", async (t) => {
  const { base, store } = fixture(t);
  const changed = saveActor(base, "changed", 100);
  const sibling = saveActor(base, "sibling", 200);
  await store.scanNow();
  assert.equal(store.row("changed")?.live, true);
  assert.equal(store.row("sibling")?.live, true);

  write(path.join(changed, "telemetry.json"), { turns: 7, compactions: 1, costUsd: 0.42 });
  const opens = spy(fs, "openSync");
  const listings = spy(fs, "readdirSync");
  syncBuiltinESMExports();
  t.after(() => {
    listings.restore();
    opens.restore();
    syncBuiltinESMExports();
  });
  const wake = { runIds: new Set(["changed"]) };
  await store.scanNow(wake);
  assert.equal(store.row("changed")?.turns, 7);
  assert.deepEqual(
    opens
      .getCalls()
      .flatMap(({ args: [file] }) =>
        typeof file === "string" && file.startsWith(sibling + path.sep) ? [file] : [],
      ),
    [],
  );
  assert.equal(listings.getCalls().filter(({ args: [dir] }) => dir === base).length, 0);

  write(path.join(changed, "exit-changed.json"), {
    pid: process.pid,
    code: 0,
    signal: null,
    at: 300,
  });
  await store.scanNow(wake);
  assert.equal(store.row("changed")?.status, "interrupted");
  assert.equal(store.row("sibling")?.live, true);
});

nodeTest(
  "exact wakes queue behind outstanding batch work and a full wake still reconciles missed changes",
  async (t) => {
    const { base, store } = fixture(t);
    const ids = Array.from({ length: 51 }, (_, index) => `worker-${index}`);
    for (const [index, id] of ids.entries()) {
      saveActor(base, id, index);
    }
    await store.scanNow();
    const loaded = store.allRows();
    assert.equal(loaded.length, 50);
    assert.equal(store.hasPendingBatch, true);
    const outstanding = ids.find((id) => store.row(id) === undefined);
    assert.ok(outstanding !== undefined);
    const changed = loaded[0];
    assert.ok(changed?.live === true);
    const waiting = path.join(base, changed.id, "waiting.json");
    write(waiting, {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    await store.scanNow({
      runIds: new Set([...loaded.slice(1).map(({ id }) => id), changed.id]),
    });
    assert.equal(store.row(outstanding)?.live, true);
    assert.equal(store.row(changed.id)?.waitingSummary, undefined);
    assert.equal(store.hasPendingBatch, true);
    await store.scanNow("continue");
    assert.equal(store.row(changed.id)?.waitingSummary, "Running CI");
    assert.equal(store.hasPendingBatch, false);

    fs.unlinkSync(waiting);
    await store.scanNow();
    assert.equal(store.hasPendingBatch, true);
    await store.scanNow("continue");
    assert.equal(store.row(changed.id)?.waitingSummary, undefined);
    assert.equal(store.allRows().length, 51);
    assert.equal(store.hasPendingBatch, false, "continuation drains without starting another pass");
  },
);

nodeTest(
  "history hydration retains membership while exact additions and removals are applied",
  async (t) => {
    const { base, store } = fixture(t);
    for (let index = 0; index < 151; index += 1) {
      saveSettledRun(base, `saved-${index}`, index + 1, `Saved ${index}`);
    }
    const listings = t.mock.method(fs, "readdirSync");
    const scheduled = t.mock.method(globalThis, "setImmediate");
    syncBuiltinESMExports();
    t.after(() => {
      listings.mock.restore();
      syncBuiltinESMExports();
    });
    await store.scanNow();
    assert.equal(store.allRows().length, 50);
    assert.ok(store.row("saved-0"));
    const [firstBatch] = scheduled.mock.calls;
    assert.equal(
      firstBatch?.result?.hasRef(),
      true,
      "pending history must advance with no other I/O",
    );

    fs.rmSync(path.join(base, "saved-0"), { recursive: true });
    saveSettledRun(base, "new-run", 250, "New run");
    store.prioritize("new-run");
    const ids = new Set(["saved-0", "new-run"]);
    await store.scanNow({ runIds: ids, membershipIds: ids });
    assert.equal(store.row("saved-0"), undefined);
    assert.equal(store.row("new-run")?.status, "completed");
    await nextTurn();
    assert.equal(store.allRows().length, 149, "the first yielded turn loads one bounded batch");
    assert.equal(store.checking(), true);
    await nextTurn();
    assert.equal(store.allRows().length, 151);
    assert.equal(store.checking(), false);
    assert.equal(listings.mock.calls.filter(({ arguments: [dir] }) => dir === base).length, 1);
    assert.ok(scheduled.mock.calls.every(({ result }) => result?.hasRef() === false));

    const updates = t.mock.fn();
    const closing = new ObserverStore({ base, owner: "parent", onUpdate: updates });
    t.after(() => closing.dispose());
    await closing.scanNow();
    assert.equal(closing.allRows().length, 50);
    const pending = scheduled.mock.calls.at(-1)?.result;
    assert.ok(pending?.hasRef() === true);
    closing.dispose();
    assert.equal(pending.hasRef(), false, "disposal cancels the queued native immediate");
    await nextTurn();
    assert.equal(updates.mock.callCount(), 1);
  },
);

nodeTest("in-flight exact wakes union, and a full wake takes precedence", async (t) => {
  const { base, store } = fixture(t);
  const finish = (id: string) => {
    write(path.join(base, id, "result.json"), {
      id,
      owner: "parent",
      status: "completed",
      endedAt: 300,
    });
  };
  for (const id of ["one", "two", "three"]) {
    saveActor(base, id, 100);
  }
  const one = { runIds: new Set(["one"]) };
  const two = { runIds: new Set(["two"]) };
  await store.scanNow(one);
  assert.equal(store.totalCount(), 3, "an exact hint on a cold store discovers the inventory");
  assert.equal(store.row("three")?.live, true);

  const exact = store.scanNow(one);
  finish("one");
  store.scan(one);
  finish("two");
  store.scan(two);
  await exact;
  await store.scanNow("continue");
  assert.equal(store.row("one")?.status, "completed");
  assert.equal(store.row("two")?.status, "completed");

  const invalidated = store.scanNow(one);
  finish("three");
  store.scan();
  store.scan(two);
  await invalidated;
  await store.scanNow("continue");
  assert.equal(store.row("three")?.status, "completed");
});

nodeTest(
  "an ambiguous owner change refreshes a replaced completed row without rereading its unchanged neighbor",
  async (t) => {
    const { base, store } = fixture(t);
    const owner = "parent";
    const saveTarget = (name: string, endedAt: number): string => {
      const directory = saveRun(base, "target", 10, name);
      write(path.join(directory, "result.json"), {
        id: "target",
        owner,
        status: "completed",
        endedAt,
      });
      return directory;
    };
    const target = saveTarget("Old name", 100);
    const stable = saveSettledRun(base, "stable", 20, "Unchanged neighbor");
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    const receipts = new Map([
      ["stable", "receipt-stable"],
      ["target", "receipt-target"],
    ]);
    const scan = () => {
      const result = watches.scan({ where: "file", completions: () => receipts }, base, owner);
      watches.update(base, result.paths);
      return result;
    };
    scan();
    scan();
    await store.scanNow();
    assert.equal(store.row("target")?.name, "Old name");
    assert.equal(store.row("target")?.endedAt, 100);
    assert.equal(store.row("stable")?.status, "completed");
    const reads = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      reads.mock.restore();
      syncBuiltinESMExports();
    });

    // Reconcile before native callbacks can identify the replacement. The changed
    // membership includes an unrelated addition, not proof the older name is stable.
    fs.rmSync(target, { recursive: true });
    saveTarget("New name", 200);
    saveSettledRun(base, "unhinted", 30, "Unhinted run");
    assert.equal(scan().observerRunIds, undefined);
    await store.scanNow("invalidate");
    assert.equal(store.row("target")?.name, "New name");
    assert.equal(store.row("target")?.endedAt, 200);
    assert.equal(store.row("unhinted")?.status, "completed");
    assert.equal(
      reads.mock.calls.filter(({ arguments: [file] }) => String(file).startsWith(stable + path.sep))
        .length,
      0,
    );
  },
);

nodeTest(
  "the strip counts only live work, prioritizes waiting, and qualifies unreadable inventory",
  async (t) => {
    const { base, store } = fixture(t);
    write(path.join(base, "broken", "launch.json"), { version: 1 });
    const waiting = saveActor(base, "waiting", 2);
    write(path.join(waiting, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    for (let i = 3; i <= 25; i++) {
      saveActor(base, `worker-${i}`, i);
    }
    await store.scanNow();
    const strip = store.strip();
    assert.equal(strip.liveness, "unavailable");
    assert.equal(strip.activeCount, 24);
    assert.deepEqual(
      strip.rows.map(({ id }) => id),
      ["waiting", "worker-25", "worker-24", "worker-23"],
    );
  },
);

nodeTest(
  "history keeps raw outcomes while the strip shows live work and persistent liveness uncertainty",
  async (t) => {
    const { base, store } = fixture(t);
    const failed = saveRun(base, "failed", 100);
    write(path.join(failed, "result.json"), {
      id: "failed",
      owner: "parent",
      status: "failed",
      endedAt: 5000,
      telemetry: { turns: 7, compactions: 2, costUsd: 1.25 },
      error: "Build failed",
    });
    const completed = saveRun(base, "completed", 200);
    write(path.join(completed, "result.json"), {
      id: "completed",
      owner: "parent",
      status: "completed",
      endedAt: 6000,
    });
    saveActor(base, "live", 50);
    write(path.join(base, "broken", "launch.json"), { version: 1 });
    await store.scanNow();
    assert.equal(store.totalCount(), 4);
    assert.deepEqual(
      store.allRows().map((item) => item.status),
      ["running", "completed", "failed", "unavailable"],
    );
    assert.deepEqual(
      store.inventory().map((item) => item.id),
      ["live", "failed", "broken"],
    );
    assert.deepEqual(
      store.strip().rows.map((item) => item.id),
      ["live"],
    );
    const error = store.error();
    assert.notEqual(error, "");
    await store.scanNow({ runIds: new Set(["live"]) });
    assert.equal(
      store.strip().liveness,
      "unavailable",
      "an unrelated exact refresh cannot clear it",
    );
    assert.equal(store.error(), error);
    assert.partialDeepStrictEqual(store.row("failed"), {
      provider: "hosted",
      model: "alpha",
      thinking: "high",
      readOnly: true,
      context: "fork",
      cwd: base,
      turns: 7,
      compactions: 2,
      costUsd: 1.25,
      error: "Build failed",
      elapsedMs: 4900,
    });
    fs.rmSync(completed, { recursive: true });
    await store.scanNow();
    assert.equal(store.totalCount(), 3);
    assert.equal(store.row("completed"), undefined);
  },
);

nodeTest(
  "details distinguish an unscanned actor from a lost run and read fresh diagnostics without rescanning",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveActor(base, "active", 100);
    saveRun(base, "lost", 200);
    write(path.join(dir, "telemetry.json"), { turns: 13, compactions: 1, costUsd: 0.42 });
    const scan = store.scanNow();
    assert.equal(store.checking(), true);
    assert.equal(store.totalCount(), 2);
    assert.equal(store.row("active"), undefined);
    assert.equal(store.details("active")?.row.status, "running");
    assert.equal(store.details("lost")?.row.status, "interrupted");
    await scan;
    assert.partialDeepStrictEqual(store.strip(), { liveness: "ready", activeCount: 1 });
    assert.partialDeepStrictEqual(store.row("active"), {
      live: true,
      status: "running",
      turns: 13,
      costUsd: 0.42,
    });
    const before = store.details("active");
    assert.ok(before);
    assert.equal(before.outputBytes, undefined);
    assert.equal(before.waiting, undefined);
    const outputFile = path.join(dir, "output.txt");
    fs.writeFileSync(outputFile, "雪😀\n");
    write(path.join(dir, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    write(path.join(dir, "wake-failure.json"), { at: 500, reason: "Missing session" });
    const after = store.details("active");
    assert.ok(after);
    assert.equal(after.outputFile, outputFile);
    assert.equal(after.outputBytes, 8);
    assert.equal(after.wakeFailure, "Missing session");
    assert.deepEqual(after.waiting?.work, [{ id: "build", description: "Running CI" }]);
  },
);

nodeTest(
  "malformed optional JSON degrades per run without aborting batch commits or details()",
  async (t) => {
    const { base, store } = fixture(t);
    const activeDir = saveActor(base, "active-corrupt", 100);
    const doneDir = saveRun(base, "completed-sibling", 200);
    write(path.join(doneDir, "result.json"), {
      id: "completed-sibling",
      owner: "parent",
      status: "completed",
      endedAt: 5000,
    });
    fs.writeFileSync(path.join(activeDir, "waiting.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "telemetry.json"), "{broken json");
    await store.scanNow();
    assert.equal(store.error(), "");
    assert.equal(store.row("active-corrupt")?.status, "running");
    assert.equal(store.row("active-corrupt")?.waitingCount, undefined);
    assert.equal(store.row("completed-sibling")?.status, "completed");

    fs.writeFileSync(path.join(activeDir, "wake-failure.json"), "{broken json");
    const snapshot = store.details("active-corrupt");
    assert.ok(snapshot);
    assert.equal(snapshot.row.status, "running");
    assert.equal(snapshot.waiting, undefined);
    assert.equal(snapshot.wakeFailure, undefined);
  },
);

nodeTest(
  "raising and lowering the activity limit connects and releases the next live peer",
  { timeout: 5000 },
  async (t) => {
    const updated = Promise.withResolvers<undefined>();
    const { base, store } = fixture(t, () => updated.resolve(undefined));
    isolateObservationSockets(t, base);
    saveActor(base, "first", 200);
    saveActor(base, "second", 100);
    const incoming = await observationSocket(t, "second");
    store.setActivityLimit(1);
    await store.scanNow();
    await store.scanNow();
    assert.equal(store.row("second")?.activity, undefined);
    store.setActivityLimit(2);
    const socket = await incoming.promise;
    writeMessage(socket, {
      ...observationSnapshot("second"),
      activity: {
        phase: "Working",
        tools: ["read"],
        provider: "local",
        model: "beta",
        thinking: "xhigh",
      },
    });
    await updated.promise;
    assert.partialDeepStrictEqual(store.row("second"), {
      activity: "Working · read",
      runningTools: 1,
      liveProvider: "local",
      liveModel: "beta",
      liveThinking: "xhigh",
    });
    const closed = once(socket, "close");
    store.setActivityLimit(1);
    await closed;
    for (const field of [
      "activity",
      "runningTools",
      "liveProvider",
      "liveModel",
      "liveThinking",
    ] as const) {
      assert.equal(store.row("second")?.[field], undefined);
    }
  },
);

nodeTest(
  "Details picks up fresh terminal, successor, and end-time changes without rescanning",
  async (t) => {
    const { base, store } = fixture(t);
    const done = saveActor(base, "finishing", 100);
    const continued = saveActor(base, "continuing", 100);
    await store.scanNow();
    assert.equal(store.row("finishing")?.status, "running");
    assert.equal(store.row("continuing")?.status, "running");
    const result = { id: "finishing", owner: "parent", status: "completed", endedAt: 300 };
    write(path.join(done, "result.json"), result);
    write(path.join(continued, "successor.json"), { id: "later" });
    assert.partialDeepStrictEqual(store.details("finishing")?.row, {
      status: "completed",
      live: false,
      endedAt: 300,
      elapsedMs: 200,
    });
    assert.partialDeepStrictEqual(store.details("continuing")?.row, {
      status: "interrupted",
      live: false,
      successorId: "later",
    });
    await store.scanNow();
    write(path.join(done, "result.json"), { ...result, endedAt: 900 });
    write(path.join(continued, "successor.json"), { id: "later-again" });
    assert.equal(store.details("finishing")?.row.elapsedMs, 800);
    assert.equal(store.details("continuing")?.row.successorId, "later-again");
  },
);

nodeTest(
  "billing repairs update settled rows and settled prompts are loaded only on demand",
  async (t) => {
    const { base, store } = fixture(t);
    const id = "billing";
    const dir = saveRun(base, id, 100, "Billing run");
    const launch = store.watch(id).launch;
    const file = path.join(dir, "result.json");
    const result = { id, owner: "parent", status: "completed", endedAt: 500 };
    write(file, { ...result, accountingPending: { terminalCandidate: "m", baseline: [] } });
    await store.scanNow();
    assert.equal(store.row(id)?.status, "completed");
    assert.equal(store.row(id)?.costUsd, undefined);
    write(file, { ...result, telemetry: { turns: 4, compactions: 0, costUsd: 0.25 } });
    await store.scanNow({ runIds: new Set([id]) });
    const settled = store.row(id);
    assert.equal(settled?.costUsd, 0.25);
    for (const field of ["rootId", "predecessor", "sessionFile"]) {
      assert.equal(Object.hasOwn(settled, field), false);
    }
    assert.equal(typeof settled.promptPreview, "string");
    const launchPath = path.join(dir, "launch.json");
    const opens = spy(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.restore();
      syncBuiltinESMExports();
    });
    const launchReads = () =>
      opens.getCalls().filter(({ args: [opened] }) => opened === launchPath).length;
    assert.equal(store.watch("BILLING RUN").launch.prompt, "");
    assert.equal(store.watch(id).launch.sessionFile, launch.sessionFile);
    assert.equal(launchReads(), 0);
    write(launchPath, { ...launch, prompt: "fresh assignment" });
    assert.equal(store.details(id)?.launch.prompt, "fresh assignment");
    write(launchPath, { ...launch, prompt: "reopened assignment" });
    assert.equal(store.watch(id).launch.prompt, "");
    assert.equal(launchReads(), 1);
    assert.equal(store.details(id)?.launch.prompt, "reopened assignment");
    assert.equal(launchReads(), 2);
  },
);

nodeTest(
  "activity usage refresh trails a burst and cancels on disable and dispose",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    isolateObservationSockets(t, base);
    const dir = saveActor(base, "usage-peer", 100);
    fs.appendFileSync(
      path.join(dir, "session.jsonl"),
      `${JSON.stringify(assistantUsageEntry("usage-peer-charge", makeUsage()))}\n`,
    );
    const incoming = await observationSocket(t, "usage-peer");
    const listings = t.mock.method(fs, "readdirSync");
    syncBuiltinESMExports();
    t.after(() => {
      listings.mock.restore();
      syncBuiltinESMExports();
    });
    const runListings = () =>
      listings.mock.calls.filter(({ arguments: [directory] }) => directory === dir).length;
    const sessionManager = SessionManager.inMemory(base);
    const getEntries = sessionManager.getEntries.bind(sessionManager);
    let collected = Promise.withResolvers<undefined>();
    const reads = t.mock.method(sessionManager, "getEntries", () => {
      collected.resolve(undefined);
      return getEntries();
    });
    let activity = Promise.withResolvers<undefined>();
    let published = Promise.withResolvers<undefined>();
    const store = new ObserverStore({
      base,
      owner: "parent",
      sessionManager,
      onUpdate: () => {
        if (store.usageSummary() !== "") {
          published.resolve(undefined);
        }
      },
      onActivity: () => activity.resolve(undefined),
    });
    t.after(() => store.dispose());
    store.setUsageTracking(true);
    await store.scanNow();
    await published.promise;
    await nextTurn();
    await nextTurn();
    const socket = await incoming.promise;
    const initialListings = runListings();
    assert.ok(initialListings > 0);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const send = async (frame: unknown) => {
      activity = Promise.withResolvers<undefined>();
      writeMessage(socket, frame);
      await activity.promise;
      await nextTurn();
      await nextTurn();
    };
    const ping = (phase: string) => send({ t: "activity", activity: { phase, tools: [] } });
    await send(observationSnapshot("usage-peer"));
    await ping("Reading");
    await ping("Thinking");
    assert.equal(reads.mock.callCount(), 1);
    collected = Promise.withResolvers<undefined>();
    t.mock.timers.tick(1000);
    await collected.promise;
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 2);
    assert.equal(runListings(), initialListings, "activity only reuses unchanged membership");
    await ping("Working again");
    store.setUsageTracking(false);
    t.mock.timers.tick(1000);
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 2);
    collected = Promise.withResolvers<undefined>();
    published = Promise.withResolvers<undefined>();
    store.setUsageTracking(true);
    await published.promise;
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 3);
    assert.ok(runListings() > initialListings, "reopening usage verifies membership");
    await ping("Finishing");
    store.dispose();
    t.mock.timers.tick(1000);
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 3);
  },
);
