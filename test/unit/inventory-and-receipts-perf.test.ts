import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { settledRuns } from "../../src/agent/notification-scan-cache.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { enqueue, inventoryLaunch, write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { renderInspection, renderReceipt } from "../../src/agent/view.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, record, records, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { observeReads } from "../support/runtime-fs.ts";

function fixture(t: TestContext, owner = "parent") {
  const base = fs.mkdtempSync(path.join(tmpdir(), "inventory-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const dir = path.join(base, "run");
  const launch = {
    ...usageLaunch(path.join(dir, "child.jsonl")),
    owner,
    name: "reader",
    readOnly: true,
  };
  const ctx = {
    base,
    owner,
    shutdown: new AbortController().signal,
    scanCompletions: () => undefined,
    report: () => undefined,
  };
  write(path.join(dir, "launch.json"), launch);
  return { base, dir, launch, ctx };
}

nodeTest("warm list reuses optional metadata without hiding replacement or deletion", async (t) => {
  const { ctx, dir } = fixture(t);
  const list = async () =>
    records(record((await executeOwnerRuns(ctx, { action: "list" })).details).runs)[0];
  const file = path.join(dir, "wake-failure.json");
  write(file, { at: 1, reason: "first" });
  assert.equal(record((await list())?.lastWakeFailure).reason, "first");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(record((await list())?.lastWakeFailure).reason, "first");
  assert.equal(opens.mock.callCount(), 0);
  write(file, { at: 2, reason: "second" });
  assert.equal(record((await list())?.lastWakeFailure).reason, "second");
  fs.rmSync(file);
  assert.equal((await list())?.lastWakeFailure, undefined);
});

nodeTest(
  "list reuses validated facts but observes the journal and each actor once per call",
  async (t) => {
    const manager = SessionManager.inMemory();
    const { base, dir, launch, ctx } = fixture(t, manager.getSessionId());
    const native = await createNativeSessionFixture({
      cwd: base,
      agentDir: base,
      sessionManager: manager,
    });
    t.after(native.dispose);
    const owner = { ...ctx, ctx: native.context };
    const list = () => executeOwnerRuns(owner, { action: "list" });
    const saved = {
      ...launch,
      prompt: "secret-prompt".repeat(10000),
      importedMetadata: "secret-history",
    };
    write(path.join(dir, "launch.json"), saved);
    write(path.join(base, "second", "launch.json"), {
      ...saved,
      id: "second",
      predecessor: launch.id,
    });
    const command = enqueue(base, saved, { action: "steer", prompt: "secret-steer" });
    write(path.join(dir, "admissions", `${command}.json`), { id: command, action: "steer", at: 3 });
    const stats = t.mock.method(fs, "statSync");
    const opens = t.mock.method(fs, "openSync");
    const listings = t.mock.method(fs, "readdirSync");
    const journals = t.mock.method(native.context.sessionManager, "getSessionFile");
    syncBuiltinESMExports();
    t.after(() => {
      stats.mock.restore();
      opens.mock.restore();
      listings.mock.restore();
      syncBuiltinESMExports();
    });
    const opened = (file: string) =>
      opens.mock.calls.filter((call) => call.arguments[0] === file).length;
    const actorFile = path.join(dir, "actor.lock", "process.json");
    const probes = () => stats.mock.calls.filter((call) => call.arguments[0] === actorFile).length;
    const first = await list();
    assert.equal(opened(path.join(dir, "launch.json")), 1);
    assert.equal(probes(), 1);
    assert.equal(journals.mock.callCount(), 1);
    const rows = records(record(first.details).runs);
    assert.deepEqual(
      rows.map((row) => row.status),
      ["interrupted", "interrupted"],
    );
    assert.equal(records(rows.find((row) => row.id === "run")?.guidance)[0]?.state, "accepted");
    assert.doesNotMatch(JSON.stringify(first), /secret-/);
    const receiptId = manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: ctx.owner,
      id: "run",
      completed: true,
    });
    opens.mock.resetCalls();
    stats.mock.resetCalls();
    listings.mock.resetCalls();
    journals.mock.resetCalls();
    const next = await list();
    assert.equal(journals.mock.callCount(), 1);
    assert.equal(probes(), 1);
    assert.equal(opened(path.join(dir, "launch.json")), 0);
    assert.equal(listings.mock.callCount(), 0, "unchanged owner and command directories");
    assert.equal(opened(path.join(dir, "commands", `${command}.json`)), 0);
    assert.equal(opened(path.join(dir, "admissions", `${command}.json`)), 0);
    assert.equal(
      records(json(text(next.structuredContent)).runs).find((row) => row.id === "run")
        ?.nativeReceipt,
      receiptId,
    );
    const followUp = enqueue(base, saved, { action: "steer", prompt: "Follow-up" });
    const changed = records(record((await list()).details).runs).find((row) => row.id === "run");
    assert.ok(records(changed?.guidance).some((entry) => entry.id === followUp));
    write(actorFile, { pid: process.pid, token: "old", identity: "unverified" });
    const exitFile = path.join(dir, "exit-old.json");
    write(exitFile, { pid: process.pid, code: 0, signal: null, at: 3 });
    const processOfFirst = async () =>
      record(records(record((await list()).details).runs)[0]?.process);
    assert.equal((await processOfFirst()).exitKnown, true);
    assert.equal((await processOfFirst()).exitKnown, true);
    assert.equal(opened(actorFile), 1);
    assert.equal(opened(exitFile), 1);
    write(actorFile, { pid: process.pid, token: "new", identity: "unverified" });
    assert.equal((await processOfFirst()).live, true);
    write(path.join(base, "second", "result.json"), {
      id: "second",
      owner: ctx.owner,
      status: "completed",
      endedAt: 4,
    });
    const broken = path.join(base, "broken.jsonl");
    fs.writeFileSync(broken, "invalid JSON\n");
    journals.mock.mockImplementationOnce(() => broken);
    const partial = records(record((await list()).details).runs);
    assert.deepEqual(
      partial.map((row) => [row.id, row.status, row.nativeReceipt]),
      [
        ["run", "running", null],
        ["second", "completed", null],
      ],
      "an unreadable receipt journal does not hide run status",
    );
    assert.equal(records(record((await list()).details).runs)[0]?.nativeReceipt, receiptId);
    await executeOwnerRuns(
      { ...owner, shutdown: new AbortController().signal },
      { action: "list" },
    );
    assert.equal(opened(path.join(dir, "launch.json")), 1, "a new attachment starts cold");
  },
);

nodeTest(
  "list follows publication links and invalidates replacements, repaired results and deleted records",
  async (t) => {
    const { base, dir, launch, ctx } = fixture(t);
    const file = path.join(dir, "launch.json");
    const result = path.join(dir, "result.json");
    const admission = path.join(dir, "admissions", "run.json");
    const settled = {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: 2,
      telemetry: { turns: 1, compactions: 0, costUsd: 1 },
    };
    const rows = async () =>
      records(record((await executeOwnerRuns(ctx, { action: "list" })).details).runs);
    const row = async () => record((await rows())[0]);
    const target = process.platform === "win32" ? file : `${file}.data`;
    if (target !== file) {
      fs.renameSync(file, target);
      fs.symlinkSync(path.basename(target), file);
    }
    write(admission, { id: "run", action: "run", at: 1 });
    write(result, settled);
    fs.writeFileSync(path.join(dir, "successor.json"), "invalid");
    const stamp = new Date(1000000);
    fs.utimesSync(result, stamp, stamp);
    let bytes = 0;
    observeReads(t, ({ count }) => {
      bytes += count;
    });
    const first = await row();
    assert.equal(first.admission, "admitted");
    assert.ok(bytes > 0);
    record(first.telemetry).costUsd = 500;
    bytes = 0;
    assert.equal(record((await row()).telemetry).costUsd, 1);
    assert.equal(
      bytes,
      0,
      "the unchanged inventory rereads no launch, admission or settled result bytes",
    );
    fs.writeFileSync(result, `${JSON.stringify(settled).replace('"costUsd":1', '"costUsd":2')}\n`);
    fs.utimesSync(result, stamp, stamp);
    assert.equal(record((await row()).telemetry).costUsd, 2);
    fs.unlinkSync(admission);
    assert.equal((await row()).admission, "pending");
    write(target, { ...launch, name: "writer" });
    assert.equal((await row()).name, "writer");
    write(target, { ...launch, owner: "other" });
    assert.equal((await row()).status, "unavailable");
    write(target, launch);
    fs.writeFileSync(result, "invalid");
    assert.equal((await row()).status, "unavailable");
    write(result, settled);
    assert.equal((await row()).status, "completed");
    fs.unlinkSync(file);
    fs.mkdirSync(path.join(base, ".unrelated"));
    assert.deepEqual(await rows(), []);
    write(path.join(base, "added", "launch.json"), { ...launch, id: "added", rootId: "added" });
    assert.equal((await row()).id, "added");
  },
);

nodeTest("compact receipts and follow-up inspection pages preserve structured evidence", (t) => {
  const { base, dir, launch } = fixture(t);
  const reply = renderReceipt(base, launch, undefined, {
    receipt: "launch",
    note: "Full launch details.",
  });
  const details = record(reply.details);
  const model = json(textAt(reply.content));
  assert.equal(textAt(reply.content), JSON.stringify(model));
  for (const field of [
    "id",
    "sessionId",
    "name",
    "model",
    "thinking",
    "readOnly",
    "receipt",
    "status",
    "process",
  ]) {
    assert.ok(field in model);
    assert.deepEqual(model[field], details[field]);
  }
  for (const field of [
    "owner",
    "cwd",
    "rootId",
    "sessionFile",
    "context",
    "completed",
    "nativeReceipt",
  ]) {
    assert.ok(field in details);
    assert.ok(!(field in model));
  }
  assert.equal(details.note, "Full launch details.");
  fs.writeFileSync(path.join(dir, "output.txt"), "firstsecond");
  const first = renderInspection(base, launch, undefined, { length: 5 });
  assert.match(
    textAt(first.content),
    /Interrupted: the child exited before saving a result\. Check actual work and the native journal before continuing; nothing is replayed automatically\./,
  );
  assert.match(textAt(first.content), /Native journal: .*child\.jsonl/);
  assert.doesNotMatch(textAt(first.content), /Guidance states/);
  const more = renderInspection(base, launch, undefined, { offset: 5 });
  assert.doesNotMatch(textAt(more.content), /Interrupted:|Native journal|Output file|Owner |Cwd:/);
  assert.match(textAt(more.content), /second$/);
  assert.equal(record(more.details).sessionFile, launch.sessionFile);
  enqueue(base, launch, { action: "steer", prompt: "private" });
  assert.match(textAt(renderInspection(base, launch).content), /Guidance states: pending/);
});

nodeTest(
  "inventory launch slices keep fork parent entry id while dropping prompts and unknown fields",
  () => {
    const launch = {
      ...usageLaunch("/tmp/fork-child.jsonl"),
      context: "fork" as const,
      forkParentEntryId: "entry-fork",
      prompt: "x".repeat(100_000),
      importedMetadata: "historical launch field",
    };
    const compact = inventoryLaunch(launch);
    assert.equal(compact.forkParentEntryId, "entry-fork");
    assert.equal(compact.context, "fork");
    assert.equal(compact.prompt, "");
    assert.equal("importedMetadata" in compact, false);
  },
);

nodeTest(
  "inspect and stop explain how to recover missing IDs without accepting display names",
  async (t) => {
    const { ctx } = fixture(t);
    for (const action of ["inspect", "stop"] as const) {
      for (const args of [{}, { id: "reader" }, { id: "name with spaces" }]) {
        await assert.rejects(
          executeOwnerRuns(ctx, { action, ...args }),
          /agent_runs list.*full run UUID.*unique prefix.*8 hex digits/,
        );
      }
    }
  },
);

nodeTest(
  "completion scans cache active launch payloads and skip settled historical runs unless invalidated",
  (t) => {
    const owner = "owner-scan-perf";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-perf-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const settledIds: string[] = [];
    for (let index = 0; index < 40; index++) {
      const id = `settled-${String(index).padStart(3, "0")}`;
      settledIds.push(id);
      const dir = path.join(base, id);
      write(path.join(dir, "launch.json"), {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        prompt: "historical",
      });
      write(path.join(dir, "result.json"), {
        id,
        owner,
        status: "completed",
        endedAt: 1000 + index,
      });
    }
    const activeId = "active-large";
    const activeDir = path.join(base, activeId);
    const activeLaunchPath = path.join(activeDir, "launch.json");
    write(activeLaunchPath, {
      ...usageLaunch(path.join(activeDir, "child.jsonl")),
      id: activeId,
      rootId: activeId,
      owner,
      prompt: "x".repeat(250_000),
    });
    const receipts = {
      where: "file" as const,
      completions: () => new Map(settledIds.map((id) => [id, `receipt-${id}`])),
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());

    // Initial scan populates settled run and active launch caches.
    const first = watches.scan(receipts, base, owner);
    assert.equal(first.outcome.kind, "complete");
    assert.equal(first.outcome.unfinished.length, 1);

    const opens = t.mock.method(fs, "openSync");
    const stats = t.mock.method(fs, "statSync");
    const lstats = t.mock.method(fs, "lstatSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.mock.restore();
      stats.mock.restore();
      lstats.mock.restore();
      syncBuiltinESMExports();
    });

    // Incremental scan (e.g. active telemetry/waiting tick) skips settled stats and large active launch reads.
    const second = watches.scan(receipts, base, owner);
    assert.equal(second.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === activeLaunchPath).length,
      0,
      "unchanged active launch.json must not be re-read",
    );
    const settledPrefix = `${base}${path.sep}settled-`;
    assert.equal(
      stats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix)).length,
      0,
      "settled historical runs must not be re-stat'd on incremental scans",
    );
    assert.equal(
      lstats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix))
        .length,
      0,
      "settled historical runs must not be lstat'd via list(base)",
    );

    // Direct notifications() still caches the large active launch.json and skips list(base) lstatSync.
    opens.mock.resetCalls();
    lstats.mock.resetCalls();
    const direct = notifications(receipts, base, owner);
    assert.equal(direct.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === activeLaunchPath).length,
      0,
      "direct notifications() must reuse cached active launch.json",
    );
    assert.equal(
      lstats.mock.calls.filter((call) => String(call.arguments[0]).startsWith(settledPrefix))
        .length,
      0,
      "notifications() must not call list(base) lstatSync on every run",
    );

    // Invalidating a specific settled run checks its replaced result without rereading other runs.
    const targetId = "settled-005";
    const cacheKey = JSON.stringify([base, owner]);
    write(path.join(base, targetId, "result.json"), {
      id: targetId,
      owner,
      status: "completed",
      endedAt: 4000,
    });
    assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
    assert.equal(settledRuns.get(cacheKey)?.get(targetId)?.endedAt, 1005);
    watches.invalidate(targetId);
    const invalidated = watches.scan(receipts, base, owner);
    assert.equal(invalidated.notices.length, 0);
    assert.equal(settledRuns.get(cacheKey)?.get(targetId)?.endedAt, 4000);
  },
);

nodeTest("recovery probes follow an unfinished run through pending accounting", async (t) => {
  const sessionManager = SessionManager.inMemory();
  const { base, dir, launch } = fixture(t, sessionManager.getSessionId());
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base, sessionManager });
  t.after(native.dispose);
  const coordinator = new CompletionCoordinator(
    native.pi,
    new BackgroundReporter(() => undefined),
    () => Promise.reject(new Error("observer unused")),
  );
  t.after(() => coordinator.close());
  t.mock.method(native.pi, "sendMessage", () => undefined);
  t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
  coordinator.start({
    base,
    agentDir: base,
    host: undefined,
    owner: launch.owner,
    context: { ...native.context, mode: "print" },
  });
  const checks = t.mock.method(CompletionWatches.prototype, "checkRemoteActors");
  coordinator.scan();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 1, "the result is still missing");
  const result = { id: launch.id, owner: launch.owner, status: "completed", endedAt: Date.now() };
  const file = path.join(dir, "result.json");
  write(file, { ...result, accountingPending: { terminalCandidate: "e2", baseline: [] } });
  coordinator.scan();
  coordinator.consumed();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 2, "the native accounting journal is still missing");
  write(file, result);
  coordinator.scan();
  t.mock.timers.tick(5000);
  assert.equal(checks.mock.callCount(), 2, "only the late-note watch remains");
});

nodeTest(
  "an interrupted local death retains its timestamp and is no longer probed once cached",
  (t) => {
    const owner = "owner-interrupted-cache";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-interrupted-cache-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const exited = spawnSync(process.execPath, ["-e", ""]);
    assert.ok(exited.pid > 0);
    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    const id = "interrupted-dead";
    const dir = path.join(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      prompt: "interrupted",
    });
    write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: now });
    write(path.join(dir, "actor.lock", "process.json"), {
      pid: exited.pid,
      token: "dead",
      identity: "unverified",
    });
    const receipts = {
      where: "file" as const,
      completions: () => new Map([[id, "receipt-interrupted"]]),
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    const first = watches.scan(receipts, base, owner);
    assert.equal(first.outcome.kind, "complete");
    assert.equal(first.retainedActors.size, 1, "the local death is retained for the first scan");
    const cacheKey = JSON.stringify([base, owner]);
    assert.equal(settledRuns.get(cacheKey)?.get(id)?.endedAt, now);

    now += 60_000;
    const second = watches.scan(receipts, base, owner);
    assert.equal(second.outcome.kind, "complete");
    assert.equal(second.retainedActors.size, 0, "the cached interruption retires the death probe");

    assert.equal(settledRuns.get(cacheKey)?.get(id)?.endedAt, 1_000_000);
  },
);
