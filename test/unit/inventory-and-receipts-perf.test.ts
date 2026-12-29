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
import {
  drainNoteEvents,
  flushNoteHints,
  LATE_OVERSEER_NOTE_WINDOW_MS,
  noteEventsBaseline,
  OVERSEER_NOTE_EVENTS,
  queueNoteHint,
  settledRuns,
  shouldCheckLateNotes,
  stamp as fileStamp,
} from "../../src/agent/notification-scan-cache.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { enqueue, notificationLaunch, write } from "../../src/agent/storage.ts";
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
    activeOverseer: () => null,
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
      standingRules: "secret-rules",
      ownerContext: "secret-history",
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
  "notification launch slices keep fork parent entry id while dropping owner context",
  () => {
    const launch = {
      ...usageLaunch("/tmp/fork-child.jsonl"),
      context: "fork" as const,
      forkParentEntryId: "entry-fork",
      prompt: "x".repeat(100_000),
      ownerContext: "owner transcript",
    };
    const compact = notificationLaunch(launch);
    assert.equal(compact.forkParentEntryId, "entry-fork");
    assert.equal(compact.context, "fork");
    assert.equal(compact.prompt, "");
    assert.equal(compact.ownerContext, undefined);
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
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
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

    // Invalidating a specific settled run detects newly written overseer-notes.json.
    const targetId = "settled-005";
    write(path.join(base, targetId, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-late",
          runId: targetId,
          owner,
          at: 2000,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/a.ts",
              excerpt: "const x = 1;",
              why: "Late note.",
              blocking: false,
            },
          ],
        },
      ],
    });
    assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
    watches.invalidate(targetId);
    const invalidated = watches.scan(receipts, base, owner);
    assert.equal(invalidated.notices.length, 1);
    assert.equal(invalidated.notices[0]?.id, "note:note-late");
  },
);

nodeTest(
  "recently settled Overseer runs observe late notes without full invalidation or launch re-reads",
  (t) => {
    const owner = "owner-late-overseer-note";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-late-note-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const now = Date.now();

    const recentId = "settled-recent-overseer";
    const recentDir = path.join(base, recentId);
    const recentLaunchPath = path.join(recentDir, "launch.json");
    write(recentLaunchPath, {
      ...usageLaunch(path.join(recentDir, "child.jsonl")),
      id: recentId,
      rootId: recentId,
      owner,
      prompt: "x".repeat(250_000),
      overseer: { enabled: true, judge: "auto" },
    });
    write(path.join(recentDir, "result.json"), {
      id: recentId,
      owner,
      status: "completed",
      endedAt: now,
    });

    const oldId = "settled-old-overseer";
    const oldDir = path.join(base, oldId);
    write(path.join(oldDir, "launch.json"), {
      ...usageLaunch(path.join(oldDir, "child.jsonl")),
      id: oldId,
      rootId: oldId,
      owner,
      prompt: "historical",
      overseer: { enabled: true, judge: "auto" },
    });
    write(path.join(oldDir, "result.json"), {
      id: oldId,
      owner,
      status: "completed",
      endedAt: now - 10 * 60_000,
    });

    const receipts = {
      where: "file" as const,
      completions: () => new Map([recentId, oldId].map((id) => [id, `receipt-${id}`])),
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());

    const initial = watches.scan(receipts, base, owner);
    assert.equal(initial.outcome.kind, "complete");
    assert.equal(initial.notices.length, 0);
    assert.equal(
      initial.watchPaths.has(path.join(recentDir, "overseer-notes.json")),
      true,
      "recently settled Overseer run must keep overseer-notes.json watched",
    );
    assert.equal(
      initial.watchPaths.has(path.join(oldDir, "overseer-notes.json")),
      false,
      "long-settled Overseer run must not keep overseer-notes.json watched",
    );

    const opens = t.mock.method(fs, "openSync");
    const stats = t.mock.method(fs, "statSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.mock.restore();
      stats.mock.restore();
      syncBuiltinESMExports();
    });

    // Incremental tick with no notes skips long-settled run completely and does not re-read launch.json.
    const quiet = watches.scan(receipts, base, owner);
    assert.equal(quiet.notices.length, 0);
    assert.equal(
      stats.mock.calls.filter((call) =>
        String(call.arguments[0]).startsWith(`${oldDir}${path.sep}`),
      ).length,
      0,
      "long-settled Overseer run must not be re-stat'd on incremental ticks",
    );
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === recentLaunchPath).length,
      0,
      "incremental note check must not re-read launch.json",
    );

    // Writing a late note without calling watches.invalidate() is observed on the next incremental scan.
    write(path.join(recentDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-final-late",
          runId: recentId,
          owner,
          at: now + 1000,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/late.ts",
              excerpt: "const y = 2;",
              why: "Arrived after settlement.",
              blocking: false,
            },
          ],
        },
      ],
    });
    const observed = watches.scan(receipts, base, owner);
    assert.equal(observed.notices.length, 1);
    assert.equal(observed.notices[0]?.id, "note:note-final-late");
    assert.equal(
      observed.watchPaths.has(path.join(recentDir, "overseer-notes.json")),
      true,
      "recently settled run must stay watched so a second late note is still detected",
    );

    // Once all notes are published, incremental scans must not reread launch.json.
    const seenAll = {
      ...receipts,
      notes: () => new Set(["note-final-late"]),
    };
    opens.mock.resetCalls();
    assert.equal(watches.scan(seenAll, base, owner).notices.length, 0);
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === recentLaunchPath).length,
      0,
      "published notes must not trigger a launch.json reread",
    );

    // A second late note arriving inside the late-note window is still detected without invalidation.
    write(path.join(recentDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-final-late",
          runId: recentId,
          owner,
          at: now + 1000,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/late.ts",
              excerpt: "const y = 2;",
              why: "Arrived after settlement.",
              blocking: false,
            },
          ],
        },
        {
          id: "note-second-late",
          runId: recentId,
          owner,
          at: now + 2000,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/late2.ts",
              excerpt: "const z = 3;",
              why: "Second late note.",
              blocking: false,
            },
          ],
        },
      ],
    });
    const second = watches.scan(seenAll, base, owner);
    assert.equal(second.notices.length, 1);
    assert.equal(second.notices[0]?.id, "note:note-second-late");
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
  "mid-run Overseer notes, cross-process note hints after the window, and idle watcher retirement all work",
  async (t) => {
    const owner = "owner-late-note-window";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-late-window-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const now = Date.now();

    // No overseer field in launch.json (simulating Overseer enabled mid-run).
    const recentId = "settled-midrun";
    const recentDir = path.join(base, recentId);
    write(path.join(recentDir, "launch.json"), {
      ...usageLaunch(path.join(recentDir, "child.jsonl")),
      id: recentId,
      rootId: recentId,
      owner,
      prompt: "mid-run",
    });
    write(path.join(recentDir, "result.json"), {
      id: recentId,
      owner,
      status: "completed",
      endedAt: now,
    });

    const oldId = "settled-ancient";
    const oldDir = path.join(base, oldId);
    write(path.join(oldDir, "launch.json"), {
      ...usageLaunch(path.join(oldDir, "child.jsonl")),
      id: oldId,
      rootId: oldId,
      owner,
      prompt: "ancient",
      overseer: { enabled: true, judge: "auto" },
    });
    write(path.join(oldDir, "result.json"), {
      id: oldId,
      owner,
      status: "completed",
      endedAt: now - 10 * 60_000,
    });

    const receipts = {
      where: "file" as const,
      completions: () => new Map([recentId, oldId].map((id) => [id, `receipt-${id}`])),
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());

    // Pre-create the event log so appending a late note ID does not change base's directory mtime.
    const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(eventsPath, "");

    const initial = watches.scan(receipts, base, owner);
    assert.equal(initial.watchPaths.has(path.join(recentDir, "overseer-notes.json")), true);
    assert.equal(initial.watchPaths.has(path.join(oldDir, "overseer-notes.json")), false);
    assert.equal(watches.lateNoteExpiry, now + LATE_OVERSEER_NOTE_WINDOW_MS);
    assert.equal(watches.update(base, initial.watchPaths), "rescan");
    const baseMtimeBefore = fs.statSync(base).mtimeMs;

    // A cross-process note for a long-settled run leaves base's directory mtime unchanged;
    // the owner rescan required after arming surfaces it through the event log hint.
    write(path.join(oldDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-ancient",
          runId: oldId,
          owner,
          at: now + 1000,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/old.ts",
              excerpt: "const old = 1;",
              why: "Arrived after 5 minutes.",
              blocking: false,
            },
          ],
        },
      ],
    });
    fs.appendFileSync(eventsPath, `${JSON.stringify(oldId)}\n`);
    assert.equal(fs.statSync(base).mtimeMs, baseMtimeBefore);
    const afterHint = watches.scan(receipts, base, owner);
    assert.ok(
      afterHint.notices.some((notice) => notice.id === "note:note-ancient"),
      "cross-process note event log must surface late notes for long-settled runs",
    );

    // A healthy watch needs just one deadline, even if the owner stays idle.
    const coordBase = fs.mkdtempSync(path.join(tmpdir(), "scan-coord-retire-"));
    t.after(() => fs.rmSync(coordBase, { recursive: true, force: true }));
    const native = await createNativeSessionFixture({ cwd: coordBase, agentDir: coordBase });
    t.after(native.dispose);
    const coordinator = new CompletionCoordinator(
      native.pi,
      new BackgroundReporter(() => undefined),
      () => Promise.reject(new Error("observer unused")),
    );
    t.after(() => coordinator.close());
    t.mock.timers.enable({ apis: ["Date", "setInterval", "setTimeout"] });
    const startNow = Date.now();
    t.mock.timers.setTime(startNow);
    const expiredId = "settled-expiring";
    const expiredDir = path.join(coordBase, expiredId);
    write(path.join(expiredDir, "launch.json"), {
      ...usageLaunch(path.join(expiredDir, "child.jsonl")),
      id: expiredId,
      rootId: expiredId,
      owner: native.session.sessionId,
      prompt: "expiring",
    });
    fs.writeFileSync(path.join(expiredDir, "output.txt"), "unconsumed inline report");
    write(path.join(expiredDir, "result.json"), {
      id: expiredId,
      owner: native.session.sessionId,
      status: "completed",
      endedAt: startNow,
    });
    coordinator.start({
      base: coordBase,
      agentDir: coordBase,
      host: undefined,
      owner: native.session.sessionId,
      context: {
        ...native.context,
        mode: "print",
        isIdle: () => true,
        hasPendingMessages: () => false,
      },
    });
    coordinator.scan();
    const initialInputs: unknown = Reflect.get(coordinator, "inputs");
    assert.ok(initialInputs instanceof Set);
    assert.equal(initialInputs.has(path.join(expiredDir, "overseer-notes.json")), true);
    const coordinatorWatches: unknown = Reflect.get(coordinator, "watches");
    assert.ok(coordinatorWatches instanceof CompletionWatches);
    assert.equal(coordinatorWatches.lateNoteExpiry, startNow + LATE_OVERSEER_NOTE_WINDOW_MS);
    const remoteChecks = t.mock.method(CompletionWatches.prototype, "checkRemoteActors");
    try {
      t.mock.timers.tick(5000);
      assert.equal(remoteChecks.mock.callCount(), 1, "the parent has not consumed the report yet");
      coordinator.consumed();
      remoteChecks.mock.resetCalls();
      t.mock.timers.tick(LATE_OVERSEER_NOTE_WINDOW_MS - 5000);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      assert.equal(
        remoteChecks.mock.callCount(),
        0,
        "healthy late-note watches must not wake every five seconds",
      );
      assert.equal(coordinatorWatches.lateNoteExpiry, startNow + LATE_OVERSEER_NOTE_WINDOW_MS);
      t.mock.timers.tick(1);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      const remaining: unknown = Reflect.get(coordinator, "inputs");
      assert.ok(remaining instanceof Set);
      assert.equal(
        remaining.size,
        0,
        `expired late-note watchers must retire at their deadline; got ${JSON.stringify([...remaining])}`,
      );
      assert.equal(coordinatorWatches.lateNoteExpiry, undefined);
      remoteChecks.mock.resetCalls();
      t.mock.timers.tick(60_000);
      await new Promise<void>((resolve) => {
        setImmediate(resolve);
      });
      assert.equal(
        remoteChecks.mock.callCount(),
        0,
        "the 5-second recovery probe must stop after the last late-note window expires",
      );
    } finally {
      remoteChecks.mock.restore();
    }

    // A dropped fs.watch event appending to .overseer-note-events.jsonl inside the window
    // is recovered by the final deadline scan without directory mtime changing.
    const dropBase = fs.mkdtempSync(path.join(tmpdir(), "scan-coord-drop-"));
    t.after(() => fs.rmSync(dropBase, { recursive: true, force: true }));
    const dropEvents = path.join(dropBase, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(dropEvents, "");
    const dropId = "settled-dropped-watch";
    const dropDir = path.join(dropBase, dropId);
    write(path.join(dropDir, "launch.json"), {
      ...usageLaunch(path.join(dropDir, "child.jsonl")),
      id: dropId,
      rootId: dropId,
      owner: native.session.sessionId,
      prompt: "dropped",
    });
    write(path.join(dropDir, "result.json"), {
      id: dropId,
      owner: native.session.sessionId,
      status: "completed",
      endedAt: startNow,
    });
    const delivered: string[] = [];
    const dropCoord = new CompletionCoordinator(
      native.pi,
      new BackgroundReporter(() => undefined),
      () => Promise.reject(new Error("observer unused")),
    );
    t.after(() => dropCoord.close());
    const watchMock = t.mock.method(fs, "watch", () => {
      return {
        on() {
          return this;
        },
        close() {
          return;
        },
      };
    });
    syncBuiltinESMExports();
    try {
      dropCoord.start({
        base: dropBase,
        agentDir: dropBase,
        host: undefined,
        owner: native.session.sessionId,
        context: {
          ...native.context,
          mode: "print",
          isIdle: () => true,
          hasPendingMessages: () => false,
        },
      });
      const sendSpy = t.mock.method(native.pi, "sendMessage", (message: { content?: unknown }) => {
        delivered.push(typeof message.content === "string" ? message.content : "");
      });
      try {
        t.mock.timers.setTime(startNow + 10_000);
        dropCoord.scan();
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        const dropInputs: unknown = Reflect.get(dropCoord, "inputs");
        assert.ok(dropInputs instanceof Set);
        assert.equal(dropInputs.has(path.join(dropDir, "overseer-notes.json")), true);
        const dropBaseMtime = fs.statSync(dropBase).mtimeMs;
        write(path.join(dropDir, "overseer-notes.json"), {
          version: 1,
          notes: [
            {
              id: "note-before-expiry",
              runId: dropId,
              owner: native.session.sessionId,
              at: startNow + 11_000,
              model: "test/model",
              findings: [
                {
                  kind: "bug",
                  file: "src/drop.ts",
                  excerpt: "const dropped = 1;",
                  why: "Late note appended with dropped watch before expiry.",
                  blocking: false,
                },
              ],
            },
          ],
        });
        fs.appendFileSync(dropEvents, `${JSON.stringify(dropId)}\n`);
        assert.equal(fs.statSync(dropBase).mtimeMs, dropBaseMtime);
        t.mock.timers.tick(LATE_OVERSEER_NOTE_WINDOW_MS - 10_000 + 1);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        assert.ok(
          delivered.some((body) => body.includes("before expiry.")),
          `final scan must recover in-window dropped hint; delivered=${JSON.stringify(delivered)}`,
        );
        const afterExpireInputs: unknown = Reflect.get(dropCoord, "inputs");
        assert.ok(afterExpireInputs instanceof Set && afterExpireInputs.size === 0);
        const dropWatches: unknown = Reflect.get(dropCoord, "watches");
        assert.ok(dropWatches instanceof CompletionWatches);
        assert.equal(dropWatches.lateNoteExpiry, undefined);
        const deliveredBefore = delivered.length;
        write(path.join(dropDir, "overseer-notes.json"), {
          version: 1,
          notes: [
            {
              id: "note-after-expiry",
              runId: dropId,
              owner: native.session.sessionId,
              at: startNow + LATE_OVERSEER_NOTE_WINDOW_MS + 2000,
              model: "test/model",
              findings: [
                {
                  kind: "bug",
                  file: "src/drop.ts",
                  excerpt: "const dropped = 2;",
                  why: "Post-expiry dropped hint must not keep a probe alive.",
                  blocking: false,
                },
              ],
            },
          ],
        });
        fs.appendFileSync(dropEvents, `${JSON.stringify(dropId)}\n`);
        t.mock.timers.tick(5000);
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
        assert.equal(
          delivered.length,
          deliveredBefore,
          "post-expiry dropped hints must not wake through a retired probe",
        );
        dropCoord.scan();
        assert.ok(
          delivered.some((body) => body.includes("Post-expiry dropped hint")),
          "per-run notes remain authoritative on the next explicit scan",
        );
      } finally {
        sendSpy.mock.restore();
      }
    } finally {
      watchMock.mock.restore();
      syncBuiltinESMExports();
    }

    // Same-size replacement of .overseer-note-events.jsonl invalidates CompletionWatches.
    const sameSizeBase = fs.mkdtempSync(path.join(tmpdir(), "scan-same-size-"));
    t.after(() => fs.rmSync(sameSizeBase, { recursive: true, force: true }));
    const sameSizeId = "run-a";
    const sameSizeDir = path.join(sameSizeBase, sameSizeId);
    write(path.join(sameSizeDir, "launch.json"), {
      ...usageLaunch(path.join(sameSizeDir, "child.jsonl")),
      id: sameSizeId,
      rootId: sameSizeId,
      owner,
      prompt: "same-size",
    });
    write(path.join(sameSizeDir, "result.json"), {
      id: sameSizeId,
      owner,
      status: "completed",
      endedAt: startNow - 10 * 60_000,
    });
    const sameSizeEvents = path.join(sameSizeBase, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(sameSizeEvents, `${JSON.stringify("other")}\n`);
    const sameSizeWatches = new CompletionWatches(
      new BackgroundReporter(() => undefined),
      () => undefined,
    );
    t.after(() => sameSizeWatches.close());
    const sameSizeReceipts = {
      where: "file" as const,
      completions: () => new Map([[sameSizeId, "receipt-run-a"]]),
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
    };
    assert.equal(sameSizeWatches.scan(sameSizeReceipts, sameSizeBase, owner).notices.length, 0);
    const sameSizeBaseStampBefore = fileStamp(sameSizeBase);
    const sameSizeEventsStatBefore = fs.statSync(sameSizeEvents, { bigint: true });
    const sameSizeEventsStampBefore = fileStamp(sameSizeEvents);
    write(path.join(sameSizeDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-same-size",
          runId: sameSizeId,
          owner,
          at: startNow,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/same.ts",
              excerpt: "const same = 1;",
              why: "Same-size rewrite.",
              blocking: false,
            },
          ],
        },
      ],
    });
    // Overwrite in place with the same byte length so base's directory stamp never changes.
    fs.writeFileSync(sameSizeEvents, `${JSON.stringify(sameSizeId)}\n`);
    if (fileStamp(sameSizeEvents) === sameSizeEventsStampBefore) {
      const bumped = new Date(Number(sameSizeEventsStatBefore.mtimeMs) + 1000);
      fs.utimesSync(sameSizeEvents, bumped, bumped);
    }
    const sameSizeEventsStatAfter = fs.statSync(sameSizeEvents, { bigint: true });
    assert.equal(sameSizeEventsStatAfter.ino, sameSizeEventsStatBefore.ino);
    assert.equal(sameSizeEventsStatAfter.size, sameSizeEventsStatBefore.size);
    assert.notEqual(fileStamp(sameSizeEvents), sameSizeEventsStampBefore);
    assert.equal(fileStamp(sameSizeBase), sameSizeBaseStampBefore);
    const afterSameSize = sameSizeWatches.scan(sameSizeReceipts, sameSizeBase, owner);
    assert.ok(
      afterSameSize.notices.some((notice) => notice.id === "note:note-same-size"),
      "same-size in-place rewrite of .overseer-note-events.jsonl must revalidate",
    );

    // Baseline scan leaves an incomplete trailing line unread until its terminating newline arrives.
    const partialBase = fs.mkdtempSync(path.join(tmpdir(), "scan-partial-line-"));
    t.after(() => fs.rmSync(partialBase, { recursive: true, force: true }));
    const partialId = "run-partial";
    const partialDir = path.join(partialBase, partialId);
    write(path.join(partialDir, "launch.json"), {
      ...usageLaunch(path.join(partialDir, "child.jsonl")),
      id: partialId,
      rootId: partialId,
      owner,
      prompt: "partial",
    });
    write(path.join(partialDir, "result.json"), {
      id: partialId,
      owner,
      status: "completed",
      endedAt: startNow - 10 * 60_000,
    });
    const partialEvents = path.join(partialBase, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(partialEvents, JSON.stringify(partialId));
    const partialWatches = new CompletionWatches(
      new BackgroundReporter(() => undefined),
      () => undefined,
    );
    t.after(() => partialWatches.close());
    const partialReceipts = {
      where: "file" as const,
      completions: () => new Map([[partialId, "receipt-run-partial"]]),
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
    };
    assert.equal(partialWatches.scan(partialReceipts, partialBase, owner).notices.length, 0);
    write(path.join(partialDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-partial",
          runId: partialId,
          owner,
          at: startNow,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/partial.ts",
              excerpt: "const partial = 1;",
              why: "Completed trailing line after baseline.",
              blocking: false,
            },
          ],
        },
      ],
    });
    fs.appendFileSync(partialEvents, "\n");
    const afterPartial = partialWatches.scan(partialReceipts, partialBase, owner);
    assert.ok(
      afterPartial.notices.some((notice) => notice.id === "note:note-partial"),
      "baseline scan must not skip an incomplete trailing line in .overseer-note-events.jsonl",
    );
  },
);

nodeTest("note-event watcher hints wake without draining until one coalesced scan", (t) => {
  const owner = "owner-note-event-wake";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-note-event-wake-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const now = Date.now();
  const runId = "settled-older";
  const runDir = path.join(base, runId);
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "old",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt: now - 10 * 60_000,
  });
  const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
  fs.writeFileSync(eventsPath, "");
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const wakes: number[] = [];
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
    wakes.push(Date.now());
  });
  t.after(() => watches.close());
  const initial = watches.scan(receipts, base, owner);
  assert.equal(initial.notices.length, 0);

  const listeners = new Map<string, (event: string, file: string | null) => void>();
  const watchMock = t.mock.method(
    fs,
    "watch",
    (
      directory: fs.PathLike,
      _options: fs.WatchOptions,
      listener: (event: string, file: string | null) => void,
    ) => {
      listeners.set(String(directory), listener);
      return {
        on() {
          return this;
        },
        close() {
          return;
        },
      };
    },
  );
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    watchMock.mock.restore();
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  watches.update(base, initial.watchPaths);
  const listener = listeners.get(base);
  assert.ok(listener);
  const eventsOpens = () =>
    opens.mock.calls.filter((call) => String(call.arguments[0]) === eventsPath).length;
  write(path.join(runDir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-coalesced",
        runId,
        owner,
        at: now,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/coalesced.ts",
            excerpt: "const coalesced = 1;",
            why: "Appended while watching.",
            blocking: false,
          },
        ],
      },
    ],
  });
  fs.appendFileSync(eventsPath, `${JSON.stringify(runId)}\n`);
  opens.mock.resetCalls();
  listener("change", OVERSEER_NOTE_EVENTS);
  listener("change", OVERSEER_NOTE_EVENTS);
  listener("change", OVERSEER_NOTE_EVENTS);
  assert.equal(wakes.length, 3, "each hint wakes the coalescing schedule");
  assert.equal(eventsOpens(), 0, "watch callbacks must not synchronously drain the hint log");
  const after = watches.scan(receipts, base, owner);
  assert.ok(after.notices.some((notice) => notice.id === "note:note-coalesced"));
  assert.equal(eventsOpens(), 1, "one scan drains the hint log once");
  seenNotes.add("note-coalesced");
  assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
  assert.equal(eventsOpens(), 1, "the consumed hint cursor skips redundant reads");
});

nodeTest("late-note observation follows endedAt alone and covers interrupted runs", (t) => {
  const owner = "owner-late-note-age";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-late-age-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const now = Date.now();
  const addInterrupted = (id: string, exitAt: number) => {
    const dir = path.join(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      prompt: id,
    });
    write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: exitAt });
    write(path.join(dir, "actor.lock", "process.json"), {
      pid: process.pid,
      token: "dead",
      identity: "unverified",
    });
    write(path.join(dir, "exit-dead.json"), {
      pid: process.pid,
      code: 0,
      signal: null,
      at: exitAt,
    });
    return dir;
  };
  const recentId = "interrupted-recent";
  const recentDir = addInterrupted(recentId, now);
  const oldId = "interrupted-old";
  const oldDir = addInterrupted(oldId, now - LATE_OVERSEER_NOTE_WINDOW_MS - 1);
  assert.equal(shouldCheckLateNotes({ endedAt: now }, now), true);
  assert.equal(
    shouldCheckLateNotes({ endedAt: now - LATE_OVERSEER_NOTE_WINDOW_MS - 1 }, now),
    false,
  );
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([recentId, oldId].map((id) => [id, `receipt-${id}`])),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const initial = watches.scan(receipts, base, owner);
  assert.equal(initial.outcome.kind, "complete");
  assert.equal(
    initial.watchPaths.has(path.join(recentDir, "overseer-notes.json")),
    true,
    "recent interruption must stay watched for late notes without a completion opt-in",
  );
  assert.equal(
    initial.watchPaths.has(path.join(oldDir, "overseer-notes.json")),
    false,
    "expired interruption must retire its late-note watch",
  );
  write(path.join(recentDir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-interrupted",
        runId: recentId,
        owner,
        at: now + 1000,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/interrupted.ts",
            excerpt: "const interrupted = 1;",
            why: "Arrived after interruption.",
            blocking: false,
          },
        ],
      },
    ],
  });
  const after = watches.scan(receipts, base, owner);
  assert.ok(after.notices.some((notice) => notice.id === "note:note-interrupted"));
});

nodeTest(
  "an interrupted local death stabilizes its timestamp and retires its late-note probe",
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
      escalations: () => new Set<string>(),
      notes: () => new Set<string>(),
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    const first = watches.scan(receipts, base, owner);
    assert.equal(first.outcome.kind, "complete");
    assert.equal(first.lateNoteExpiry, now + LATE_OVERSEER_NOTE_WINDOW_MS);
    assert.equal(first.retainedActors.size, 1, "the local death is retained for the first scan");
    const cacheKey = JSON.stringify([base, owner]);
    assert.equal(settledRuns.get(cacheKey)?.get(id)?.endedAt, now);

    now += 60_000;
    const second = watches.scan(receipts, base, owner);
    assert.equal(second.outcome.kind, "complete");
    assert.equal(second.lateNoteExpiry, 1_000_000 + LATE_OVERSEER_NOTE_WINDOW_MS);
    assert.equal(second.retainedActors.size, 0, "the cached interruption retires the death probe");

    now = 1_000_000 + LATE_OVERSEER_NOTE_WINDOW_MS + 1;
    const expired = watches.scan(receipts, base, owner);
    assert.equal(expired.outcome.kind, "complete");
    assert.equal(expired.lateNoteExpiry, undefined);
    assert.equal(expired.watchPaths.has(path.join(dir, "overseer-notes.json")), false);
    const stats = t.mock.method(fs, "statSync");
    syncBuiltinESMExports();
    try {
      const later = watches.scan(receipts, base, owner);
      assert.equal(later.outcome.kind, "complete");
      assert.equal(
        stats.mock.calls.filter(
          (call) => call.arguments[0] === path.join(dir, "overseer-notes.json"),
        ).length,
        0,
        "the retired expiration watch is not rechecked",
      );
    } finally {
      stats.mock.restore();
      syncBuiltinESMExports();
    }
  },
);

nodeTest(
  "note-event hint reads are bounded and oversized input falls back to full reconciliation",
  (t) => {
    const owner = "owner-bounded-note-hints";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-bounded-hints-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const now = Date.now();
    const runId = "settled-run";
    const runDir = path.join(base, runId);
    write(path.join(runDir, "launch.json"), {
      ...usageLaunch(path.join(runDir, "child.jsonl")),
      id: runId,
      rootId: runId,
      owner,
      prompt: "historical",
    });
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner,
      status: "completed",
      endedAt: now - 10 * 60_000,
    });
    const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(eventsPath, "");
    const seenNotes = new Set<string>();
    const receipts = {
      where: "file" as const,
      completions: () => new Map([[runId, `receipt-${runId}`]]),
      escalations: () => new Set<string>(),
      notes: () => seenNotes,
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    assert.equal(watches.scan(receipts, base, owner).notices.length, 0);

    const reads: {
      readonly count: number;
      readonly length: number;
      readonly position: number | bigint | null;
    }[] = [];
    observeReads(t, (observation) => {
      reads.push(observation);
    });

    // An unterminated tail larger than the read budget is an invalid hint stream.
    fs.writeFileSync(eventsPath, "x".repeat(256 * 1024));
    reads.length = 0;
    assert.equal(noteEventsBaseline(base), undefined);
    assert.deepEqual(
      reads.map((read) => read.length),
      [64 * 1024],
      "baseline tail search uses one bounded read",
    );
    reads.length = 0;
    assert.equal(drainNoteEvents(base, 0), undefined);
    assert.equal(reads.length, 0, "oversized delta falls back before allocating it");

    // A complete backlog larger than the budget reconciles fully, then advances its cursor.
    const backlog = `${Array.from({ length: 10_000 }, () => JSON.stringify("other")).join("\n")}\n`;
    fs.writeFileSync(eventsPath, backlog);
    write(path.join(runDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-bounded",
          runId,
          owner,
          at: now,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/bounded.ts",
              excerpt: "const bounded = 1;",
              why: "Oversized hint backlog must fall back to authoritative notes.",
              blocking: false,
            },
          ],
        },
      ],
    });
    reads.length = 0;
    const fallback = watches.scan(receipts, base, owner);
    assert.ok(fallback.notices.some((notice) => notice.id === "note:note-bounded"));
    assert.ok(
      reads.every((read) => read.length <= 64 * 1024),
      "oversized hint delta must not allocate or read the whole backlog",
    );
    seenNotes.add("note-bounded");
    reads.length = 0;
    assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
    assert.ok(
      reads.every((read) => read.position === 0),
      "the reconciled baseline consumes the backlog cursor without rereading it",
    );
  },
);

nodeTest(
  "an oversized incomplete note-event tail falls back to reconciliation without repeated backward scans",
  (t) => {
    const owner = "owner-invalid-note-tail";
    const base = fs.mkdtempSync(path.join(tmpdir(), "scan-invalid-tail-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const now = Date.now();
    const runId = "settled-tail";
    const runDir = path.join(base, runId);
    write(path.join(runDir, "launch.json"), {
      ...usageLaunch(path.join(runDir, "child.jsonl")),
      id: runId,
      rootId: runId,
      owner,
      prompt: "historical",
    });
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner,
      status: "completed",
      endedAt: now - 10 * 60_000,
    });
    const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
    fs.writeFileSync(eventsPath, "");
    const seenNotes = new Set<string>();
    const receipts = {
      where: "file" as const,
      completions: () => new Map([[runId, `receipt-${runId}`]]),
      escalations: () => new Set<string>(),
      notes: () => seenNotes,
    };
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    assert.equal(watches.scan(receipts, base, owner).notices.length, 0);

    fs.writeFileSync(eventsPath, "x".repeat(256 * 1024));
    write(path.join(runDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "note-tail",
          runId,
          owner,
          at: now,
          model: "test/model",
          findings: [
            {
              kind: "bug",
              file: "src/tail.ts",
              excerpt: "const tail = 1;",
              why: "Malformed oversized tail must not hide authoritative notes.",
              blocking: false,
            },
          ],
        },
      ],
    });
    const reads: {
      readonly count: number;
      readonly length: number;
      readonly position: number | bigint | null;
    }[] = [];
    observeReads(t, (observation) => {
      reads.push(observation);
    });
    const scan = () => {
      reads.length = 0;
      const result = watches.scan(receipts, base, owner);
      const requested = reads.reduce((total, read) => total + read.length, 0);
      assert.ok(requested <= 128 * 1024, `expected bounded reads, requested ${requested} bytes`);
      return result;
    };
    assert.ok(scan().notices.some((notice) => notice.id === "note:note-tail"));
    seenNotes.add("note-tail");
    assert.equal(scan().notices.length, 0);
  },
);

nodeTest("late-note observation follows active windows and retires after the last one", (t) => {
  const owner = "owner-late-window-age";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-late-window-age-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"] });
  t.after(() => t.mock.timers.reset());
  const baseNow = Date.now();
  t.mock.timers.setTime(baseNow);
  const addSettled = (id: string, endedAt: number) => {
    const dir = path.join(base, id);
    write(path.join(dir, "launch.json"), {
      ...usageLaunch(path.join(dir, "child.jsonl")),
      id,
      rootId: id,
      owner,
      prompt: id,
    });
    write(path.join(dir, "result.json"), {
      id,
      owner,
      status: "completed",
      endedAt,
    });
    return dir;
  };
  const firstId = "settled-first";
  const firstDir = addSettled(firstId, baseNow - 4 * 60_000);
  const secondId = "settled-second";
  const secondDir = addSettled(secondId, baseNow);
  const receipts = {
    where: "file" as const,
    completions: () => new Map([firstId, secondId].map((id) => [id, `receipt-${id}`])),
    escalations: () => new Set<string>(),
    notes: () => new Set<string>(),
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const initial = watches.scan(receipts, base, owner);
  assert.equal(initial.lateNoteExpiry, baseNow + 60_000);
  assert.equal(initial.watchPaths.has(path.join(firstDir, "overseer-notes.json")), true);
  assert.equal(initial.watchPaths.has(path.join(secondDir, "overseer-notes.json")), true);
  t.mock.timers.setTime(baseNow + 60_000 + 1);
  const next = watches.scan(receipts, base, owner);
  assert.equal(next.lateNoteExpiry, baseNow + LATE_OVERSEER_NOTE_WINDOW_MS);
  assert.equal(next.watchPaths.has(path.join(firstDir, "overseer-notes.json")), false);
  assert.equal(next.watchPaths.has(path.join(secondDir, "overseer-notes.json")), true);
  t.mock.timers.setTime(baseNow + LATE_OVERSEER_NOTE_WINDOW_MS + 1);
  const done = watches.scan(receipts, base, owner);
  assert.equal(done.lateNoteExpiry, undefined);
  assert.equal(done.watchPaths.has(path.join(secondDir, "overseer-notes.json")), false);
  assert.equal(watches.lateNoteExpiry, undefined);
});

nodeTest("late-note watch paths and expiry share one scan clock", (t) => {
  const owner = "owner-shared-scan-clock";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-shared-clock-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const runId = "settled-boundary";
  const runDir = path.join(base, runId);
  const boundary = 1_000_000;
  const endedAt = boundary - LATE_OVERSEER_NOTE_WINDOW_MS;
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "boundary",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt,
  });
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => new Set<string>(),
  };
  assert.equal(notifications(receipts, base, owner).outcome.kind, "complete");
  let calls = 0;
  const now = t.mock.method(Date, "now", () => {
    calls += 1;
    return calls <= 2 ? boundary : boundary + 1;
  });
  try {
    const result = notifications(receipts, base, owner);
    assert.equal(result.outcome.kind, "complete");
    assert.equal(
      result.watchPaths.has(path.join(runDir, "overseer-notes.json")),
      true,
      "the run at the exact window boundary stays watched",
    );
    assert.equal(
      result.lateNoteExpiry,
      boundary,
      "a retained late-note watch must have a matching expiry wakeup",
    );
  } finally {
    now.mock.restore();
  }
});

nodeTest("hint log replacement reconciles when an oversized batch drops the first ID", (t) => {
  const owner = "owner-oversized-first-id";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-oversized-first-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const now = Date.now();
  const runId = "settled-first-id";
  const runDir = path.join(base, runId);
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "historical",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt: now - 10 * 60_000,
  });
  const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
  fs.writeFileSync(eventsPath, "");
  const beforeIdentity = noteEventsBaseline(base)?.identity;
  assert.ok(beforeIdentity !== undefined && beforeIdentity !== "");
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
  write(path.join(runDir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-oversized-first",
        runId,
        owner,
        at: now,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/first.ts",
            excerpt: "const first = 1;",
            why: "First ID of an oversized batch must stay observable.",
            blocking: false,
          },
        ],
      },
    ],
  });
  queueNoteHint(base, runId);
  for (let index = 0; index < 3000; index++) {
    queueNoteHint(base, `other-${String(index).padStart(4, "0")}-${"z".repeat(40)}`);
  }
  assert.equal(flushNoteHints(base), true);
  const afterIdentity = noteEventsBaseline(base)?.identity;
  assert.ok(afterIdentity !== undefined && afterIdentity !== "");
  assert.notEqual(
    afterIdentity,
    beforeIdentity,
    "dropping hints must replace the log inode for readers",
  );
  const drained = drainNoteEvents(base, 0);
  assert.ok(drained);
  assert.equal(
    drained.runIds.includes(runId),
    false,
    "the trimmed tail drops the first ID to exercise fallback reconciliation",
  );
  const after = watches.scan(receipts, base, owner);
  assert.ok(after.notices.some((notice) => notice.id === "note:note-oversized-first"));
  seenNotes.add("note-oversized-first");
  assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
});

nodeTest("expiry scan rechecks a missed late-note file once before retiring its watch", (t) => {
  const owner = "owner-expiry-recheck";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-expiry-recheck-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"] });
  t.after(() => t.mock.timers.reset());
  const startNow = Date.now();
  t.mock.timers.setTime(startNow);
  const runId = "settled-expiry-recheck";
  const runDir = path.join(base, runId);
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "recent",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt: startNow,
  });
  const notesPath = path.join(runDir, "overseer-notes.json");
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const initial = watches.scan(receipts, base, owner);
  assert.equal(initial.notices.length, 0);
  assert.equal(initial.watchPaths.has(notesPath), true);
  assert.equal(watches.lateNoteExpiry, startNow + LATE_OVERSEER_NOTE_WINDOW_MS);

  // A direct writer publishes the first note just before cutoff; fs.watch misses it.
  t.mock.timers.setTime(startNow + LATE_OVERSEER_NOTE_WINDOW_MS - 1);
  write(notesPath, {
    version: 1,
    notes: [
      {
        id: "note-just-before-expiry",
        runId,
        owner,
        at: startNow + LATE_OVERSEER_NOTE_WINDOW_MS - 1,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/cutoff.ts",
            excerpt: "const cutoff = 1;",
            why: "Written just before the late-note cutoff.",
            blocking: false,
          },
        ],
      },
    ],
  });
  // The one-shot deadline wakes after expiry and triggers the expiry scan.
  t.mock.timers.setTime(startNow + LATE_OVERSEER_NOTE_WINDOW_MS + 1);
  const stats = t.mock.method(fs, "statSync");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  try {
    const statsNotes = () =>
      stats.mock.calls.filter((call) => String(call.arguments[0]) === notesPath).length;
    const opensNotes = () =>
      opens.mock.calls.filter((call) => String(call.arguments[0]) === notesPath).length;
    const expiry = watches.scan(receipts, base, owner);
    assert.ok(expiry.notices.some((notice) => notice.id === "note:note-just-before-expiry"));
    assert.equal(expiry.watchPaths.has(notesPath), false);
    assert.equal(watches.lateNoteExpiry, undefined);
    assert.equal(
      statsNotes(),
      2,
      "the expiry watcher recheck and the race-safe read guard each check the file once",
    );
    assert.equal(opensNotes(), 1);
    seenNotes.add("note-just-before-expiry");
    stats.mock.resetCalls();
    opens.mock.resetCalls();
    const later = watches.scan(receipts, base, owner);
    assert.equal(later.notices.length, 0);
    assert.equal(opensNotes(), 1, "the pending confirmation reads the notes file once");
    stats.mock.resetCalls();
    opens.mock.resetCalls();
    const stable = watches.scan(receipts, base, owner);
    assert.equal(stable.notices.length, 0);
    assert.equal(opensNotes(), 0, "confirmed aged notes are not re-read on subsequent scans");
    assert.equal(statsNotes(), 1, "an existing aged notes file only checks presence");
    fs.rmSync(notesPath);
    stats.mock.resetCalls();
    opens.mock.resetCalls();
    const removed = watches.scan(receipts, base, owner);
    assert.equal(removed.outcome.kind, "complete");
    assert.equal(removed.outcome.liveNotes.has("note-just-before-expiry"), false);
    assert.equal(opensNotes(), 0);
    stats.mock.resetCalls();
    const afterRemoval = watches.scan(receipts, base, owner);
    assert.equal(afterRemoval.notices.length, 0);
    assert.equal(statsNotes(), 0, "after notes are removed the aged run needs no stats");
  } finally {
    stats.mock.restore();
    opens.mock.restore();
    syncBuiltinESMExports();
  }
});

nodeTest("expiry scan delivers a note appended after an earlier note was seen", (t) => {
  const owner = "owner-expiry-append";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-expiry-append-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.timers.enable({ apis: ["Date"] });
  t.after(() => t.mock.timers.reset());
  const startNow = Date.now();
  t.mock.timers.setTime(startNow);
  const runId = "settled-expiry-append";
  const runDir = path.join(base, runId);
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "recent",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt: startNow,
  });
  const note = (id: string, at: number) => ({
    id,
    runId,
    owner,
    at,
    model: "test/model",
    findings: [
      {
        kind: "bug",
        file: "src/cutoff.ts",
        excerpt: "const cutoff = 1;",
        why: "Written near the late-note cutoff.",
        blocking: false,
      },
    ],
  });
  const notesPath = path.join(runDir, "overseer-notes.json");
  write(notesPath, { version: 1, notes: [note("note-seen-first", startNow)] });
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  const initial = watches.scan(receipts, base, owner);
  assert.ok(initial.notices.some((notice) => notice.id === "note:note-seen-first"));
  seenNotes.add("note-seen-first");

  t.mock.timers.setTime(startNow + LATE_OVERSEER_NOTE_WINDOW_MS - 1);
  write(notesPath, {
    version: 1,
    notes: [note("note-seen-first", startNow), note("note-appended-late", startNow + 1)],
  });
  t.mock.timers.setTime(startNow + LATE_OVERSEER_NOTE_WINDOW_MS + 1);
  const expiry = watches.scan(receipts, base, owner);
  assert.ok(expiry.notices.some((notice) => notice.id === "note:note-appended-late"));
  assert.equal(expiry.watchPaths.has(notesPath), false);
  assert.equal(watches.lateNoteExpiry, undefined);
});

nodeTest("aged completed note ids stay live for external receipt pruning", (t) => {
  const owner = "owner-aged-notes-live";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-aged-notes-live-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const now = Date.now();
  const id = "aged-notes";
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
    endedAt: now - LATE_OVERSEER_NOTE_WINDOW_MS - 1_000,
  });
  write(path.join(dir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-aged",
        runId: id,
        owner,
        at: now - LATE_OVERSEER_NOTE_WINDOW_MS - 1_000,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/aged.ts",
            excerpt: "const aged = 1;",
            why: "Historical note must keep its receipt alive.",
            blocking: false,
          },
        ],
      },
    ],
  });
  const seenNotes = new Set(["note-aged"]);
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[id, "receipt-aged"]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const first = notifications(receipts, base, owner);
  assert.equal(first.outcome.kind, "complete");
  assert.equal(first.outcome.liveNotes.has("note-aged"), true);
  const second = notifications(receipts, base, owner, { dirtyRunIds: new Set() });
  assert.equal(second.outcome.kind, "complete");
  assert.equal(second.outcome.liveNotes.has("note-aged"), true);
});

nodeTest("note-event log compaction bounds growth and preserves cross-process hints", (t) => {
  const owner = "owner-compact-hints";
  const base = fs.mkdtempSync(path.join(tmpdir(), "scan-compact-hints-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const now = Date.now();
  const runId = "settled-compact";
  const runDir = path.join(base, runId);
  write(path.join(runDir, "launch.json"), {
    ...usageLaunch(path.join(runDir, "child.jsonl")),
    id: runId,
    rootId: runId,
    owner,
    prompt: "historical",
  });
  write(path.join(runDir, "result.json"), {
    id: runId,
    owner,
    status: "completed",
    endedAt: now - 10 * 60_000,
  });
  const eventsPath = path.join(base, OVERSEER_NOTE_EVENTS);
  fs.writeFileSync(eventsPath, `${JSON.stringify("x".repeat(63))}\n`.repeat(1100));
  assert.ok(fs.statSync(eventsPath).size > 64 * 1024);
  const seenNotes = new Set<string>();
  const receipts = {
    where: "file" as const,
    completions: () => new Map([[runId, `receipt-${runId}`]]),
    escalations: () => new Set<string>(),
    notes: () => seenNotes,
  };
  const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
  t.after(() => watches.close());
  assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
  write(path.join(runDir, "overseer-notes.json"), {
    version: 1,
    notes: [
      {
        id: "note-compact",
        runId,
        owner,
        at: now,
        model: "test/model",
        findings: [
          {
            kind: "bug",
            file: "src/compact.ts",
            excerpt: "const compact = 1;",
            why: "Compacted hint log still wakes the authoritative note.",
            blocking: false,
          },
        ],
      },
    ],
  });
  queueNoteHint(base, runId);
  assert.equal(flushNoteHints(base), true);
  const compactedSize = fs.statSync(eventsPath).size;
  assert.equal(compactedSize, Buffer.byteLength(`${JSON.stringify(runId)}\n`));
  assert.ok(compactedSize <= 64 * 1024);
  const drained = drainNoteEvents(base, 0);
  assert.ok(drained);
  assert.deepEqual(drained.runIds, [runId]);
  const after = watches.scan(receipts, base, owner);
  assert.ok(after.notices.some((notice) => notice.id === "note:note-compact"));
  seenNotes.add("note-compact");

  for (let index = 0; index < 3000; index++) {
    queueNoteHint(base, `other-${String(index).padStart(4, "0")}-${"y".repeat(40)}`);
  }
  assert.equal(flushNoteHints(base), true);
  const batchSize = fs.statSync(eventsPath).size;
  assert.ok(batchSize > 0 && batchSize <= 64 * 1024, `bounded hint batch; got ${batchSize}`);
  const batch = drainNoteEvents(base, 0);
  assert.ok(batch);
  assert.ok(batch.runIds.length > 0);
  assert.ok(
    batch.runIds.every((id) => id === runId || id.includes("-yyyy")),
    JSON.stringify(batch.runIds.filter((id) => id !== runId && !id.includes("-yyyy")).slice(0, 5)),
  );
  assert.equal(
    batch.runIds.at(-1),
    `other-2999-${"y".repeat(40)}`,
    "the newest hint survives log compaction",
  );
  assert.equal(watches.scan(receipts, base, owner).notices.length, 0);
});
