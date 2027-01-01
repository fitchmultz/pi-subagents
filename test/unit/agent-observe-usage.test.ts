import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { savedLaunch, write } from "../../src/agent/storage.ts";
import { saveActor, saveRun } from "../support/agent-observe-model.ts";
import {
  assistantUsageEntry,
  makeUsage,
  usageTempDir,
  writeUsageJournal,
} from "../support/usage-journal-fixture.ts";

function fixture(t: TestContext) {
  const base = usageTempDir(t);
  const sessionManager = SessionManager.inMemory(base);
  const entries = sessionManager.getEntries.bind(sessionManager);
  let duringQuery: (() => void) | undefined;
  const queries = t.mock.method(sessionManager, "getEntries", () => {
    if (duringQuery !== undefined) {
      queueMicrotask(duringQuery);
      duringQuery = undefined;
    }
    return entries();
  });
  let expected: RegExp | undefined;
  let published = Promise.withResolvers<undefined>();
  const summaries: string[] = [];
  const store = new ObserverStore({
    base,
    owner: "parent",
    sessionManager,
    onUpdate: () => {
      const summary = store.usageSummary();
      if (summary !== "" && summary !== summaries.at(-1)) {
        summaries.push(summary);
      }
      if (expected?.test(summary) === true) {
        published.resolve(undefined);
      }
    },
  });
  store.setActivityLimit(0);
  t.after(() => store.dispose());
  return {
    base,
    store,
    summaries,
    queries: () => queries.mock.callCount(),
    onQuery: (action: () => void) => {
      duringQuery = action;
    },
    expect: (pattern: RegExp) => {
      expected = pattern;
      published = Promise.withResolvers<undefined>();
      return published.promise;
    },
    hint: (...ids: string[]) => store.scanNow({ runIds: new Set(ids) }),
  };
}

function journal(file: string, id: string, cost: number): void {
  writeUsageJournal(file, [
    { type: "session", version: 3, id },
    assistantUsageEntry("first", makeUsage({ cost: { total: cost } })),
  ]);
}

await test(
  "history batches do not rerun usage; overlapping exact hints only relist their runs",
  { timeout: 5000 },
  async (t) => {
    const view = fixture(t);
    const { base, store } = view;
    const active = saveRun(base, "active", 1);
    const archived = path.join(base, "archived");
    const backfill = path.join(base, "backfill");
    const file = path.join(active, "session.jsonl");
    journal(file, "session-active", 1);
    for (let i = 0; i < 50; i++) {
      saveRun(base, `history-${i}`, i);
    }
    const listings = t.mock.method(fs, "readdirSync");
    syncBuiltinESMExports();
    t.after(() => {
      listings.mock.restore();
      syncBuiltinESMExports();
    });
    const listed = () => listings.mock.calls.map(({ arguments: [dir] }) => dir);
    const cold = view.expect(/^\$1\.00/);
    store.setUsageTracking(true);
    await store.scanNow();
    assert.ok(store.hasPendingBatch);
    await nextTurn();
    assert.equal(store.hasPendingBatch, false);
    await cold;
    assert.equal(view.queries(), 1);
    assert.equal(
      listed().filter((dir) => dir === base).length,
      2,
      "inventory and usage list once each",
    );
    assert.equal(listed().length, 53, "usage alone lists the 51 run directories");
    listings.mock.resetCalls();

    // The first named query is already discovering journals when the next hints arrive.
    // Publish two journals in the queued scopes and require both in the follow-up.
    view.onQuery(() => {
      saveRun(base, "archived", 1);
      saveRun(base, "backfill", 1);
      journal(path.join(archived, "session.jsonl"), "session-archived", 2);
      journal(path.join(backfill, "session.jsonl"), "session-backfill", 3);
      store.scan({ runIds: new Set(["archived"]) });
      store.scan({ runIds: new Set(), membershipIds: new Set(["backfill"]) });
    });
    const appended = view.expect(/^\$7\.00/);
    fs.appendFileSync(
      file,
      `${JSON.stringify(assistantUsageEntry("second", makeUsage({ cost: { total: 1 } })))}\n`,
    );
    await view.hint("active");
    await appended;
    assert.equal(view.queries(), 3);
    assert.deepEqual(listed(), [base, active, base, archived, backfill]);
  },
);

await test(
  "a named active hint projects unhinted journal appends in the same usage refresh",
  { timeout: 5000 },
  async (t) => {
    const view = fixture(t);
    const { base, store } = view;
    const active = saveActor(base, "active", 1);
    const sibling = saveRun(base, "unhinted", 2);
    const activeJournal = path.join(active, "session.jsonl");
    const unhintedJournal = path.join(sibling, "session.jsonl");
    journal(activeJournal, "session-active", 1);
    journal(unhintedJournal, "session-unhinted", 2);
    write(path.join(sibling, "result.json"), {
      id: "unhinted",
      owner: "parent",
      status: "completed",
      endedAt: 3,
    });
    const cold = view.expect(/^~\$3\.00/);
    store.setUsageTracking(true);
    await store.scanNow();
    await cold;

    const append = (file: string, total: number) => {
      fs.appendFileSync(
        file,
        `${JSON.stringify(assistantUsageEntry("second", makeUsage({ cost: { total } })))}\n`,
      );
    };
    // The named append guarantees a new publication even if the unhinted append is missed.
    const refreshed = view.expect(/^~\$(?!3\.00)/);
    append(activeJournal, 2);
    view.onQuery(() => append(unhintedJournal, 4));
    write(path.join(active, "waiting.json"), {
      since: 4,
      work: [{ id: "build", description: "Running CI" }],
    });
    await view.hint("active");
    await refreshed;

    assert.equal(store.row("active")?.waitingSummary, "Running CI");
    assert.equal(store.usageSummary(), "~$9.00 · 720 tok");
    assert.equal(view.queries(), 2);
  },
);

await test(
  "named rechecks beat coarse directory stamps and recovery repairs a missed backfill and read error",
  { timeout: 5000 },
  async (t) => {
    const view = fixture(t);
    const { base, store } = view;
    const active = saveRun(base, "active", 1);
    const sibling = saveRun(base, "sibling", 1);
    const continuation = saveRun(base, "continuation", 2);
    write(path.join(continuation, "launch.json"), {
      ...savedLaunch(base, "continuation", "parent"),
      rootId: "active",
      predecessor: "active",
    });
    write(path.join(active, "successor.json"), { id: "continuation" });
    journal(path.join(active, "session.jsonl"), "session-active", 1);
    const stat = fs.statSync;
    const coarse = new Map([active, sibling].map((dir) => [dir, stat(dir, { bigint: true })]));
    t.mock.method(fs, "statSync", (...args: Parameters<typeof stat>) =>
      args[1]?.bigint === true && typeof args[0] === "string" && coarse.has(args[0])
        ? coarse.get(args[0])
        : stat(...args),
    );
    const readdir = fs.readdirSync;
    let unreadable = false;
    t.mock.method(fs, "readdirSync", (...args: Parameters<typeof readdir>) => {
      if (unreadable && args[0] === sibling) {
        throw Object.assign(new Error("fixture read error"), { code: "EACCES" });
      }
      return readdir(...args);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const cold = view.expect(/^\$1\.00/);
    store.setUsageTracking(true);
    await store.scanNow();
    await cold;

    journal(path.join(active, "backfill.jsonl"), "backfill-active", 2);
    await view.hint("continuation");
    await nextTurn();
    await nextTurn();
    assert.match(store.usageSummary(), /^\$3\.00/);

    // No event for the sibling. Recovery must still discover it, including when
    // the same watch recovery pass found other named activity.
    journal(path.join(sibling, "backfill.jsonl"), "backfill-sibling", 4);
    const partial = view.expect(/^~\$3\.00/);
    unreadable = true;
    store.recoverActivity(true);
    await partial;
    const recovered = view.expect(/^\$7\.00/);
    unreadable = false;
    store.recoverActivity(true);
    await recovered;
  },
);

await test(
  "reopening usage during discovery suppresses the old query and verifies membership again",
  { timeout: 5000 },
  async (t) => {
    const view = fixture(t);
    const { base, store } = view;
    const dir = saveRun(base, "run", 1);
    journal(path.join(dir, "session.jsonl"), "first", 1);
    view.onQuery(() => {
      store.setUsageTracking(false);
      store.recoverActivity();
      assert.equal(store.usageSummary(), "");
      journal(path.join(saveRun(base, "new", 1), "session.jsonl"), "second", 2);
      store.setUsageTracking(true);
    });
    const reopened = view.expect(/^\$3\.00/);
    store.setUsageTracking(true);
    await reopened;
    assert.deepEqual(view.summaries, ["$3.00 · 360 tok"]);
    assert.equal(view.queries(), 2);
  },
);
