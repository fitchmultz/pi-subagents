import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import { notifyInventory, subscribeInventory } from "../../src/agent/inventory-events.ts";
import { settledRuns } from "../../src/agent/notification-scan-cache.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { enqueue, inventoryLaunch, write } from "../../src/agent/storage.ts";
import { readResult } from "../../src/agent/usage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { readBootId } from "../../src/shared/linux-process.ts";
import { renderInspection, renderInventory, renderReceipt } from "../../src/agent/view.ts";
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
    records(record((await executeOwnerRuns(ctx, { action: "list" })).details)["runs"])[0];
  const file = path.join(dir, "wake-failure.json");
  write(file, { at: 1, reason: "first" });
  assert.equal(record((await list())?.["lastWakeFailure"])["reason"], "first");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  assert.equal(record((await list())?.["lastWakeFailure"])["reason"], "first");
  assert.equal(opens.mock.callCount(), 0);
  write(file, { at: 2, reason: "second" });
  assert.equal(record((await list())?.["lastWakeFailure"])["reason"], "second");
  fs.rmSync(file);
  assert.equal((await list())?.["lastWakeFailure"], undefined);
});

nodeTest(
  "list marks saved results pending delivery only when publication is known absent",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const manager = SessionManager.create(cwd, path.join(cwd, "delivery-sessions"));
    manager.appendMessage({ role: "user", content: "Delegate the work.", timestamp: 1 });
    const { base, dir, launch, ctx } = fixture(t, manager.getSessionId());
    const native = await createNativeSessionFixture({
      cwd: base,
      agentDir: base,
      sessionManager: manager,
    });
    t.after(native.dispose);
    const owner = { ...ctx, ctx: native.context };
    const list = () => executeOwnerRuns(owner, { action: "list" });
    const pending = /\[delivery pending\]/u;
    const listText = async () => textAt((await list()).content);
    assert.doesNotMatch(await listText(), pending, "interruption without a result is not delivery");
    write(path.join(dir, "result.json"), {
      id: launch.id,
      owner: ctx.owner,
      status: "completed",
      endedAt: 2,
    });
    fs.writeFileSync(path.join(dir, "output.txt"), "Work completed.");
    const unpublished = await list();
    assert.match(textAt(unpublished.content), /^run completed \[delivery pending\]/mu);
    const [row] = records(record(unpublished.details)["runs"]);
    assert.ok(row);
    assert.equal(row["nativeReceipt"], null);
    assert.equal(row["handled"], undefined);
    const withoutNativeOwner = await executeOwnerRuns(ctx, { action: "list" });
    assert.doesNotMatch(textAt(withoutNativeOwner.content), pending);

    const file = path.join(base, "invalid-owner.jsonl");
    fs.writeFileSync(file, "invalid JSON\n");
    const journals = t.mock.method(manager, "getSessionFile");
    journals.mock.mockImplementationOnce(() => file);
    const unknownText = await listText();
    assert.match(unknownText, /^run completed/mu);
    assert.doesNotMatch(
      unknownText,
      pending,
      "an invalid receipt index is not evidence of absence",
    );
    assert.equal(journals.mock.callCount(), 1, "no extra receipt scan");
    journals.mock.mockImplementationOnce(() => base);
    assert.doesNotMatch(
      await listText(),
      pending,
      "a journal read error is not evidence of absence",
    );

    const parent = manager.appendCustomEntry("before-publication", {});
    const receipt = manager.appendCustomMessageEntry("agent-completion", "Work completed.", true, {
      owner: ctx.owner,
      id: launch.id,
      completed: true,
      reportVersion: 1,
      result: { status: "completed" },
    });
    assert.match(await listText(), /^run completed \[unhandled\]/mu);
    manager.branch(parent);
    const offBranch = await list();
    assert.doesNotMatch(textAt(offBranch.content), /\[(?:delivery pending|unhandled)\]/u);
    const [offBranchRow] = records(record(offBranch.details)["runs"]);
    assert.ok(offBranchRow);
    assert.equal(offBranchRow["nativeReceipt"], receipt);
    assert.equal(offBranchRow["handled"], undefined);
  },
);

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
    const branches = t.mock.method(native.context.sessionManager, "getBranch");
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
    assert.equal(branches.mock.callCount(), 0, "no report was published");
    const rows = records(record(first.details)["runs"]);
    assert.deepEqual(
      rows.map((row) => row["status"]),
      ["interrupted", "interrupted"],
    );
    assert.equal(
      records(rows.find((row) => row["id"] === "run")?.["guidance"])[0]?.["state"],
      "accepted",
    );
    assert.doesNotMatch(JSON.stringify(first), /secret-/);
    const receiptId = manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: ctx.owner,
      id: "run",
      completed: true,
    });
    manager.appendCustomMessageEntry("agent-completion", "stopped", true, {
      owner: ctx.owner,
      id: "second",
      completed: true,
      reportVersion: 1,
      result: { status: "stopped" },
    });
    opens.mock.resetCalls();
    stats.mock.resetCalls();
    listings.mock.resetCalls();
    journals.mock.resetCalls();
    branches.mock.resetCalls();
    const next = await list();
    assert.equal(journals.mock.callCount(), 1);
    assert.equal(branches.mock.callCount(), 1, "read the branch once for both published runs");
    assert.equal(probes(), 1);
    assert.equal(opened(path.join(dir, "launch.json")), 0);
    assert.equal(listings.mock.callCount(), 0, "unchanged owner and command directories");
    assert.equal(opened(path.join(dir, "commands", `${command}.json`)), 0);
    assert.equal(opened(path.join(dir, "admissions", `${command}.json`)), 0);
    const nextRows = records(json(text(next.structuredContent))["runs"]);
    assert.equal(nextRows.find((row) => row["id"] === "run")?.["nativeReceipt"], receiptId);
    assert.equal(nextRows.find((row) => row["id"] === "run")?.["handled"], undefined);
    assert.equal(nextRows.find((row) => row["id"] === "second")?.["handled"], false);
    branches.mock.mockImplementationOnce(() => {
      throw new Error("Branch read unavailable.");
    });
    const unknown = records(record((await list()).details)["runs"]);
    assert.deepEqual(
      unknown.map((row) => [row["status"], row["handled"]]),
      [
        ["interrupted", undefined],
        ["interrupted", undefined],
      ],
    );
    const followUp = enqueue(base, saved, { action: "steer", prompt: "Follow-up" });
    const changed = records(record((await list()).details)["runs"]).find(
      (row) => row["id"] === "run",
    );
    assert.ok(records(changed?.["guidance"]).some((entry) => entry["id"] === followUp));
    write(actorFile, { pid: process.pid, token: "old", identity: "unverified" });
    const exitFile = path.join(dir, "exit-old.json");
    write(exitFile, { pid: process.pid, code: 0, signal: null, at: 3 });
    const processOfFirst = async () =>
      record(records(record((await list()).details)["runs"])[0]?.["process"]);
    assert.equal((await processOfFirst())["exitKnown"], true);
    assert.equal((await processOfFirst())["exitKnown"], true);
    assert.equal(opened(actorFile), 1);
    assert.equal(opened(exitFile), 1);
    write(actorFile, { pid: process.pid, token: "new", identity: "unverified" });
    assert.equal((await processOfFirst())["live"], true);
    write(path.join(base, "second", "result.json"), {
      id: "second",
      owner: ctx.owner,
      status: "completed",
      endedAt: 4,
    });
    const broken = path.join(base, "broken.jsonl");
    fs.writeFileSync(broken, "invalid JSON\n");
    journals.mock.mockImplementationOnce(() => broken);
    const partial = records(record((await list()).details)["runs"]);
    assert.deepEqual(
      partial.map((row) => [row["id"], row["status"], row["nativeReceipt"]]),
      [
        ["run", "running", null],
        ["second", "completed", null],
      ],
      "an unreadable receipt journal does not hide run status",
    );
    assert.equal(records(record((await list()).details)["runs"])[0]?.["nativeReceipt"], receiptId);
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
      records(record((await executeOwnerRuns(ctx, { action: "list" })).details)["runs"]);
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
    assert.equal(first["admission"], "admitted");
    assert.ok(bytes > 0);
    record(first["telemetry"])["costUsd"] = 500;
    bytes = 0;
    assert.equal(record((await row())["telemetry"])["costUsd"], 1);
    assert.equal(
      bytes,
      0,
      "the unchanged inventory rereads no launch, admission or settled result bytes",
    );
    fs.writeFileSync(result, `${JSON.stringify(settled).replace('"costUsd":1', '"costUsd":2')}\n`);
    fs.utimesSync(result, stamp, stamp);
    assert.equal(record((await row())["telemetry"])["costUsd"], 2);
    fs.unlinkSync(admission);
    assert.equal((await row())["admission"], "pending");
    write(target, { ...launch, name: "writer" });
    assert.equal((await row())["name"], "writer");
    write(target, { ...launch, owner: "other" });
    assert.equal((await row())["status"], "unavailable");
    write(target, launch);
    fs.writeFileSync(result, "invalid");
    assert.equal((await row())["status"], "unavailable");
    write(result, settled);
    assert.equal((await row())["status"], "completed");
    fs.unlinkSync(file);
    fs.mkdirSync(path.join(base, ".unrelated"));
    assert.deepEqual(await rows(), []);
    write(path.join(base, "added", "launch.json"), { ...launch, id: "added", rootId: "added" });
    assert.equal((await row())["id"], "added");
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
  assert.equal(details["note"], "Full launch details.");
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
  assert.equal(record(more.details)["sessionFile"], launch.sessionFile);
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

nodeTest(
  "the completion scan reports admitted previous-boot Android runs before probing reused PIDs",
  (t) => {
    const { base, launch } = fixture(t, "owner-android-reboot");
    const currentBoot = readBootId() ?? "11111111-2222-4333-8444-555555555555";
    const previousClock = {
      boot: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee",
      namespace: "time:[42]",
      at: "1000",
    };
    for (const { id, pid, identity, clock } of [
      { id: launch.id, pid: 501, identity: "unverified", clock: previousClock },
      {
        id: "with-birth",
        pid: 502,
        identity: "Mon Jan 01 00:00:00 2024 502",
        clock: previousClock,
      },
      {
        id: "same-boot",
        pid: 503,
        identity: "unverified",
        clock: { ...previousClock, boot: currentBoot },
      },
    ]) {
      const dir = path.join(base, id);
      write(path.join(dir, "launch.json"), {
        ...launch,
        id,
        rootId: id,
        sessionFile: path.join(dir, "child.jsonl"),
      });
      write(path.join(dir, "actor.lock", "process.json"), { pid, identity, clock, token: id });
      write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: 1 });
    }

    t.mock.property(process, "platform", "android");
    const readFile = fs.readFileSync;
    t.mock.method(fs, "readFileSync", (...args: Parameters<typeof fs.readFileSync>) =>
      args[0] === "/proc/sys/kernel/random/boot_id" ? `${currentBoot}\n` : readFile(...args),
    );
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const pidProbe = t.mock.method(process, "kill", () => {
      throw Object.assign(new Error("Permission denied"), { code: "EPERM" });
    });
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => undefined);
    t.after(() => watches.close());
    const receipts = { where: "memory" as const, completions: () => new Map<string, string>() };
    const scan = watches.scan(receipts, base, launch.owner);

    assert.deepEqual(
      pidProbe.mock.calls.map(({ arguments: args }) => args),
      [[503, 0]],
    );
    assert.deepEqual(scan.awaitedRunIds, new Set(["same-boot"]));
    assert.equal(scan.remoteActors.length, 0);
    assert.deepEqual(
      new Map(scan.notices.map(({ id, message }) => [id, record(message.details)["status"]])),
      new Map([
        [launch.id, "interrupted"],
        ["with-birth", "interrupted"],
      ]),
    );
  },
);

nodeTest(
  "renderInventory batches remote observeAlive calls per phase and isolates broken actor records",
  async (t) => {
    const owner = "owner-batch-observe";
    const base = fs.mkdtempSync(path.join(tmpdir(), "inventory-batch-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const identity = { pid: process.pid, identity: "unverified" };
    const makeLaunch = (id: string, createdAt: number, settled: boolean) => {
      const dir = path.join(base, id);
      const launch = {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        createdAt,
      };
      write(path.join(dir, "launch.json"), launch);
      write(path.join(dir, "actor.lock", "process.json"), { ...identity, token: `tok-${id}` });
      if (settled) {
        write(path.join(dir, "result.json"), {
          id,
          owner,
          status: "completed",
          endedAt: createdAt + 10,
        });
      }
      return launch;
    };

    const active1 = makeLaunch("active-1", 300, false);
    const active2 = makeLaunch("active-2", 200, false);
    const broken = makeLaunch("broken-actor", 250, false);
    fs.writeFileSync(path.join(base, "broken-actor", "actor.lock", "process.json"), "{corrupt");
    const settled1 = makeLaunch("settled-1", 150, true);
    const settled2 = makeLaunch("settled-2", 100, true);

    let execSpy: ReturnType<typeof t.mock.method<typeof childProcess, "execFile">> | undefined;
    if (process.platform === "darwin") {
      execSpy = t.mock.method(childProcess, "execFile");
      syncBuiltinESMExports();
      t.after(() => {
        execSpy?.mock.restore();
        syncBuiltinESMExports();
      });
    }

    const reply = await renderInventory(
      base,
      [active1, active2, broken, settled1, settled2],
      undefined,
      {},
    );
    const rows = records(record(reply.details)["runs"]);
    assert.equal(rows.find((row) => row["id"] === "broken-actor")?.["status"], "unavailable");
    assert.equal(rows.find((row) => row["id"] === "active-1")?.["status"], "running");
    assert.equal(rows.find((row) => row["id"] === "active-2")?.["status"], "running");
    assert.equal(rows.find((row) => row["id"] === "settled-1")?.["status"], "completed");
    assert.equal(rows.find((row) => row["id"] === "settled-2")?.["status"], "completed");
    if (execSpy !== undefined) {
      // One batched ps call for unfinished runs in inventoryOrder + one for settled runs on page.
      assert.equal(execSpy.mock.callCount(), 2);
    }
  },
);

nodeTest(
  "notifications watches specific command and admission files once their directories exist",
  (t) => {
    const owner = "owner-watch-dirs";
    const base = fs.mkdtempSync(path.join(tmpdir(), "notifications-watch-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const rootDir = path.join(base, "root");
    const contDir = path.join(base, "cont");
    write(path.join(rootDir, "launch.json"), {
      ...usageLaunch(path.join(rootDir, "child.jsonl")),
      id: "root",
      rootId: "root",
      owner,
    });
    write(path.join(rootDir, "result.json"), {
      id: "root",
      owner,
      status: "completed",
      endedAt: 100,
    });
    write(path.join(rootDir, "successor.json"), { id: "cont" });
    write(path.join(rootDir, "actor.lock", "process.json"), {
      pid: process.pid,
      identity: "unverified",
      token: "tok-watch",
    });
    write(path.join(contDir, "launch.json"), {
      ...usageLaunch(path.join(rootDir, "child.jsonl")),
      id: "cont",
      rootId: "root",
      predecessor: "root",
      owner,
    });
    const receipts = {
      where: "file" as const,
      completions: () => new Map([["root", "r-root"]]),
    };

    const commandsDir = path.join(rootDir, "commands");
    const admissionsDir = path.join(rootDir, "admissions");
    const before = notifications(receipts, base, owner);
    assert.equal(before.watchPaths.has(commandsDir), true);
    assert.equal(before.watchPaths.has(path.join(commandsDir, "cont.json")), false);
    assert.equal(before.watchPaths.has(admissionsDir), true);
    assert.equal(before.watchPaths.has(path.join(admissionsDir, "cont.json")), false);

    fs.mkdirSync(commandsDir, { recursive: true });
    fs.mkdirSync(admissionsDir, { recursive: true });
    const after = notifications(receipts, base, owner);
    assert.equal(after.watchPaths.has(commandsDir), true);
    assert.equal(after.watchPaths.has(path.join(commandsDir, "cont.json")), true);
    assert.equal(after.watchPaths.has(admissionsDir), true);
    assert.equal(after.watchPaths.has(path.join(admissionsDir, "cont.json")), true);
  },
);

nodeTest(
  "CompletionWatches preserves numeric exit timestamps and immediately re-checks newly added remote actors",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const owner = "owner-watches-imp015";
    const base = fs.mkdtempSync(path.join(tmpdir(), "watches-imp015-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const identity = { pid: process.pid, identity: "Mon Jan 01 00:00:00 2024 1" };
    const addRemoteRun = (id: string, token: string) => {
      const dir = path.join(base, id);
      write(path.join(dir, "launch.json"), {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
      });
      write(path.join(dir, "admissions", `${id}.json`), { id, action: "run", at: 1 });
      write(path.join(dir, "actor.lock", "process.json"), { ...identity, token });
    };
    addRemoteRun("run-1", "tok-1");

    const callbacks: Array<(...args: readonly unknown[]) => void> = [];
    const execMock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
      const cb = args.at(-1);
      if (typeof cb !== "function") {
        throw new Error("Expected execFile callback");
      }
      callbacks.push((...cbArgs) => {
        Reflect.apply(cb, undefined, cbArgs);
      });
      return new childProcess.ChildProcess();
    });
    syncBuiltinESMExports();
    t.after(() => {
      execMock.mock.restore();
      syncBuiltinESMExports();
    });

    let now = 1_000_000;
    t.mock.method(Date, "now", () => now);
    let wakes = 0;
    const watches = new CompletionWatches(new BackgroundReporter(() => undefined), () => {
      wakes += 1;
    });
    t.after(() => watches.close());
    const receipts = { where: "file" as const, completions: () => new Map<string, string>() };

    // First scan launches async observeAlive for run-1.
    watches.scan(receipts, base, owner);
    assert.equal(callbacks.length, 1);

    // While run-1's check is in flight, run-2 appears and updates remoteActors.
    addRemoteRun("run-2", "tok-2");
    watches.scan(receipts, base, owner);
    assert.equal(callbacks.length, 1, "in-flight guard holds until first batch settles");

    // Settle first batch reporting zombie (exited) at now=1_000_000 -> must immediately launch batch 2!
    callbacks[0]?.(null, `${identity.pid} Z Mon Jan 01 00:00:00 2024\n`);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(callbacks.length, 2, "newly added unobserved remote actor re-checked immediately");
    assert.equal(wakes, 1);

    // Settle second batch (still zombie for same PID) at later timestamp: run-1's exit time must stay 1_000_000!
    now = 2_000_000;
    callbacks[1]?.(null, `${identity.pid} Z Mon Jan 01 00:00:00 2024\n`);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    assert.equal(wakes, 2, "only run-2 wakes; run-1's numeric exit timestamp is preserved");

    const settled = watches.scan(receipts, base, owner);
    assert.equal(settled.outcome.kind, "complete");
    const cacheKey = JSON.stringify([base, owner]);
    assert.equal(settledRuns.get(cacheKey)?.get("run-1")?.endedAt, 1_000_000);
    assert.equal(settledRuns.get(cacheKey)?.get("run-2")?.endedAt, 2_000_000);
  },
);

nodeTest(
  "subscribeInventory double-unsubscribe of a stale listener never drops a replacement bucket",
  (t) => {
    const base = fs.mkdtempSync(path.join(tmpdir(), "inventory-events-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const received: string[] = [];
    const unsubA = subscribeInventory(base, () => {
      received.push("A");
    });
    unsubA();
    const unsubB = subscribeInventory(base, (runId) => {
      received.push(`B:${runId ?? ""}`);
    });
    t.after(unsubB);

    // Stale second unsubscribe of A must not delete B's bucket.
    unsubA();
    notifyInventory(base, "run-1");
    assert.deepEqual(received, ["B:run-1"]);
  },
);

nodeTest(
  "notifications opens a pending-accounting result.json only once per scan via readResult canonical reuse",
  (t) => {
    const { base, dir, launch } = fixture(t, "owner-pending-once");
    const resultFile = path.join(dir, "result.json");
    write(resultFile, {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: 500,
      accountingPending: { terminalCandidate: "e1", baseline: [] },
    });
    const opens = t.mock.method(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.mock.restore();
      syncBuiltinESMExports();
    });
    const receipts = { where: "file" as const, completions: () => new Map<string, string>() };
    const scan = notifications(receipts, base, launch.owner);
    assert.equal(scan.outcome.kind, "complete");
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === resultFile).length,
      1,
      "pending-accounting result.json must be opened once per scan, not twice",
    );

    // Direct readResult with pre-read canonical also preserves pending result when journal is absent.
    const preRead = readResult(base, launch);
    assert.ok(preRead?.accountingPending !== undefined);
    opens.mock.resetCalls();
    const reused = readResult(base, launch, preRead);
    assert.equal(reused?.id, launch.id);
    assert.equal(
      opens.mock.calls.filter((call) => call.arguments[0] === resultFile).length,
      0,
      "pre-read canonical skips re-opening result.json",
    );
  },
);

nodeTest(
  "a malformed exit receipt before or during renderInventory prefetch does not taint healthy batch siblings",
  async (t) => {
    const owner = "owner-exit-isolation";
    const base = fs.mkdtempSync(path.join(tmpdir(), "inventory-exit-isolation-"));
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    const identity = { pid: process.pid, identity: "unverified" };
    const makeLaunch = (id: string, createdAt: number) => {
      const dir = path.join(base, id);
      const launch = {
        ...usageLaunch(path.join(dir, "child.jsonl")),
        id,
        rootId: id,
        owner,
        createdAt,
      };
      write(path.join(dir, "launch.json"), launch);
      write(path.join(dir, "actor.lock", "process.json"), { ...identity, token: `tok-${id}` });
      return launch;
    };

    const preCorrupt = makeLaunch("pre-corrupt-exit", 300);
    const midCorrupt = makeLaunch("mid-corrupt-exit", 200);
    const healthy = makeLaunch("healthy-sibling", 100);
    fs.writeFileSync(path.join(base, "pre-corrupt-exit", "exit-tok-pre-corrupt-exit.json"), "{bad");

    if (process.platform === "darwin") {
      let corruptedMidFlight = false;
      const execMock = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
        if (!corruptedMidFlight) {
          corruptedMidFlight = true;
          fs.writeFileSync(
            path.join(base, "mid-corrupt-exit", "exit-tok-mid-corrupt-exit.json"),
            "{corrupt-during-prefetch",
          );
        }
        const cb = args.at(-1);
        if (typeof cb === "function") {
          setImmediate(() => {
            Reflect.apply(cb, undefined, [null, `${process.pid} S Mon Jan 01 00:00:00 2024\n`]);
          });
        }
        return new childProcess.ChildProcess();
      });
      syncBuiltinESMExports();
      t.after(() => {
        execMock.mock.restore();
        syncBuiltinESMExports();
      });
    } else {
      fs.writeFileSync(
        path.join(base, "mid-corrupt-exit", "exit-tok-mid-corrupt-exit.json"),
        "{corrupt",
      );
    }

    const reply = await renderInventory(base, [preCorrupt, midCorrupt, healthy], undefined, {});
    const rows = records(record(reply.details)["runs"]);
    assert.equal(rows.find((row) => row["id"] === "pre-corrupt-exit")?.["status"], "unavailable");
    assert.equal(rows.find((row) => row["id"] === "mid-corrupt-exit")?.["status"], "unavailable");
    assert.equal(rows.find((row) => row["id"] === "healthy-sibling")?.["status"], "running");
  },
);
