import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { notifyInventory, subscribeInventory } from "../../src/agent/inventory-events.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { enqueue, inventoryLaunch, write } from "../../src/agent/storage.ts";
import { renderInspection, renderInventory, renderReceipt } from "../../src/agent/view.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, record, records, text, textAt } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { observeReads } from "../support/runtime-fs.ts";

function syncBuiltinMock(t: TestContext, mock: { readonly restore: () => void }): void {
  syncBuiltinESMExports();
  t.after(() => {
    mock.restore();
    syncBuiltinESMExports();
  });
}

function fixture(
  t: TestContext,
  owner = "parent",
  base = fs.mkdtempSync(path.join(tmpdir(), "inventory-")),
) {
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

function createActorRuns(
  t: TestContext,
  prefix: string,
  owner: string,
  specs: readonly { readonly id: string; readonly createdAt: number; readonly settled?: boolean }[],
) {
  const base = fs.mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const identity = { pid: process.pid, identity: "unverified" };
  const launches = specs.map(({ id, createdAt, settled }) => {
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
    if (settled === true) {
      write(path.join(dir, "result.json"), {
        id,
        owner,
        status: "completed",
        endedAt: createdAt + 10,
      });
    }
    return launch;
  });
  return { base, launches };
}

nodeTest("warm list reuses optional metadata without hiding replacement or deletion", async (t) => {
  const { ctx, dir } = fixture(t);
  const list = async () =>
    records(record((await executeOwnerRuns(ctx, { action: "list" })).details)["runs"])[0];
  const file = path.join(dir, "wake-failure.json");
  write(file, { at: 1, reason: "first" });
  assert.equal(record((await list())?.["lastWakeFailure"])["reason"], "first");
  const opens = t.mock.method(fs, "openSync");
  syncBuiltinMock(t, opens.mock);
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
    const base = fs.mkdtempSync(path.join(tmpdir(), "inventory-"));
    const manager = SessionManager.create(base, path.join(base, "delivery-sessions"));
    manager.appendMessage({ role: "user", content: "Delegate the work.", timestamp: 1 });
    const { dir, launch, ctx } = fixture(t, manager.getSessionId(), base);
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
    syncBuiltinMock(t, stats.mock);
    syncBuiltinMock(t, opens.mock);
    syncBuiltinMock(t, listings.mock);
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
      ...usageLaunch("fork-child.jsonl"),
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
  "renderInventory batches remote observeAlive calls per phase and isolates broken actor records",
  async (t) => {
    const { base, launches } = createActorRuns(t, "inventory-batch-", "owner-batch-observe", [
      { id: "active-1", createdAt: 300 },
      { id: "active-2", createdAt: 200 },
      { id: "broken-actor", createdAt: 250 },
      { id: "settled-1", createdAt: 150, settled: true },
      { id: "settled-2", createdAt: 100, settled: true },
    ]);
    fs.writeFileSync(path.join(base, "broken-actor", "actor.lock", "process.json"), "{corrupt");

    let execSpy: ReturnType<typeof t.mock.method<typeof childProcess, "execFile">> | undefined;
    if (process.platform === "darwin") {
      execSpy = t.mock.method(childProcess, "execFile");
      syncBuiltinMock(t, execSpy.mock);
    }

    const reply = await renderInventory(base, launches, undefined, {});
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
  "a malformed exit receipt before or during renderInventory prefetch does not taint healthy batch siblings",
  async (t) => {
    const { base, launches } = createActorRuns(
      t,
      "inventory-exit-isolation-",
      "owner-exit-isolation",
      [
        { id: "pre-corrupt-exit", createdAt: 300 },
        { id: "mid-corrupt-exit", createdAt: 200 },
        { id: "healthy-sibling", createdAt: 100 },
      ],
    );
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
      syncBuiltinMock(t, execMock.mock);
    } else {
      fs.writeFileSync(
        path.join(base, "mid-corrupt-exit", "exit-tok-mid-corrupt-exit.json"),
        "{corrupt",
      );
    }

    const reply = await renderInventory(base, launches, undefined, {});
    const rows = records(record(reply.details)["runs"]);
    assert.equal(rows.find((row) => row["id"] === "pre-corrupt-exit")?.["status"], "unavailable");
    assert.equal(rows.find((row) => row["id"] === "mid-corrupt-exit")?.["status"], "unavailable");
    assert.equal(rows.find((row) => row["id"] === "healthy-sibling")?.["status"], "running");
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
