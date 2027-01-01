import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import { match, stub } from "sinon";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { notifications } from "../../src/agent/notifications.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { fixture } from "../support/agent-receipt-session.ts";
import { record } from "../support/assertions.ts";

function agyOwner(owner: string, cwd: string, delivered: string[]) {
  return new ExternalAgentOwner({
    owner,
    cwd: () => cwd,
    deliverNotice: (notice, callbacks) => {
      delivered.push(notice.id);
      callbacks.commit();
      return Promise.resolve();
    },
  });
}

for (const kind of ["native", "agy"]) {
  nodeTest(`${kind} retries transient accounting writes without a file edit`, async (t) => {
    const h = await fixture(t);
    const child = await fixture(t);
    const owner = kind === "agy" ? agyPeerId(h.launch.owner) : h.launch.owner;
    const base = ownerDirectory(getPiAgentDir(), owner);
    const delivered: string[] = [];
    const coordinator =
      kind === "agy"
        ? agyOwner(owner, h.launch.cwd, delivered)
        : new CompletionCoordinator(h.pi, new BackgroundReporter(() => h.context), () => {
            throw new Error("Headless fixture should not load the observer");
          });
    t.after(async () => {
      await coordinator.close();
      fs.rmSync(base, { recursive: true, force: true });
    });
    fs.mkdirSync(base, { recursive: true });
    const ledger = path.join(base, "agy-receipts.json");
    if (coordinator instanceof ExternalAgentOwner) {
      write(ledger, { version: 1, completions: ["old"] });
      await coordinator.runs({ action: "list" });
    } else {
      coordinator.start({
        base,
        owner,
        agentDir: getPiAgentDir(),
        context: h.context,
        host: undefined,
      });
    }
    const baseline = child.manager.getEntries().map((entry) => entry.id);
    const terminalCandidate = child.manager.appendCustomEntry("fixture", {});
    for (const id of ["bad", "healthy", "pending"]) {
      write(path.join(base, id, "launch.json"), {
        ...h.launch,
        id,
        rootId: id,
        owner,
        sessionFile: child.file,
        sessionId: child.manager.getSessionId(),
      });
    }
    fs.writeFileSync(path.join(base, "bad", "result.json"), "{");
    const result = { owner, status: "completed", endedAt: 2 };
    write(path.join(base, "healthy", "result.json"), { ...result, id: "healthy" });
    const pending = path.join(base, "pending", "result.json");
    write(pending, {
      ...result,
      id: "pending",
      accountingPending: { baseline, terminalCandidate },
    });
    const rename = stub(fs, "renameSync").callThrough();
    const repair = rename.withArgs(match.any, pending);
    const full = Object.assign(new Error("Disk full"), { code: "ENOSPC" });
    repair.onFirstCall().throws(full);
    repair.onSecondCall().throws(full);
    syncBuiltinESMExports();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      coordinator.scan();
      assert.equal(repair.callCount, 1);
      t.mock.timers.tick(200);
      assert.equal(repair.callCount, 2, "retry without a filesystem hint");
      t.mock.timers.tick(200);
      assert.equal(repair.callCount, 2, "repeated write failures back off");
      t.mock.timers.tick(200);
      assert.equal(
        record(JSON.parse(fs.readFileSync(pending, "utf8")))["terminalEntryId"],
        terminalCandidate,
      );
    } finally {
      t.mock.timers.reset();
      rename.restore();
      syncBuiltinESMExports();
    }
    if (coordinator instanceof ExternalAgentOwner) {
      assert.deepEqual(record(JSON.parse(fs.readFileSync(ledger, "utf8")))["completions"], [
        "old",
        "healthy",
        "pending",
      ]);
    } else {
      await h.session.waitForIdle();
      for (const entry of h.manager.getEntries()) {
        if (entry.type === "custom_message" && entry.customType === "agent-completion") {
          delivered.push(String(record(entry.details)["id"]));
        }
      }
    }
    assert.deepEqual(delivered, ["healthy", "pending"]);
  });
}

nodeTest("agy retains only previously awaited accounting retries", async (t) => {
  const child = await fixture(t);
  const owner = agyPeerId(child.launch.owner);
  const delivered: string[] = [];
  const agy = agyOwner(owner, child.launch.cwd, delivered);
  const rename = stub(fs, "renameSync").callThrough();
  syncBuiltinESMExports();
  t.after(async () => {
    rename.restore();
    syncBuiltinESMExports();
    await agy.close();
    fs.rmSync(agy.base, { recursive: true, force: true });
  });
  const baseline = child.manager.getEntries().map((entry) => entry.id);
  const terminalCandidate = child.manager.appendCustomEntry("fixture", {});
  const launch = (id: string) => {
    const dir = path.join(agy.base, id);
    write(path.join(dir, "launch.json"), {
      ...child.launch,
      id,
      rootId: id,
      owner,
      sessionId: child.manager.getSessionId(),
    });
    return path.join(dir, "result.json");
  };
  const result = (id: string) => ({ owner, id, status: "completed", endedAt: 2 });
  const failRepair = (id: string) => {
    const file = path.join(agy.base, id, "result.json");
    write(file, { ...result(id), accountingPending: { baseline, terminalCandidate } });
    const repair = rename.withArgs(match.any, file);
    repair.resetHistory();
    return repair.throws(Object.assign(new Error("Disk full"), { code: "ENOSPC" }));
  };

  launch("tracked");
  await agy.runs({ action: "list" });
  agy.scan();
  assert.ok(agy.hasActiveWork(), "initially waiting for a result");
  const repair = failRepair("tracked");
  agy.scan();
  assert.ok(repair.called);
  assert.ok(agy.hasActiveWork(), "switching conversations must not cancel the retry");
  agy.scan();
  assert.ok(agy.hasActiveWork(), "the same run stays active across repeated failures");
  repair.callThrough();
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked"]);
  assert.equal(agy.hasActiveWork(), false, "healthy delivery releases the peer");

  const bad = launch("bad");
  agy.scan();
  fs.writeFileSync(bad, "{");
  agy.scan();
  assert.equal(agy.hasActiveWork(), false, "permanent corruption ends a prior wait");
  fs.rmSync(path.dirname(bad), { recursive: true });

  // Withhold the terminal entry's publishing LF until the original notice has settled.
  fs.truncateSync(child.file, fs.statSync(child.file).size - 1);
  const accounting = launch("accounting");
  const rewrite = failRepair("accounting");
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting"]);
  assert.ok(rewrite.notCalled);
  assert.ok(agy.hasActiveWork(), "pending accounting awaits the child journal");
  fs.appendFileSync(child.file, "\n");
  agy.scan();
  assert.ok(rewrite.calledOnce);
  assert.ok(agy.hasActiveWork(), "the same run still owns the accounting retry");
  // The new run shares the journal but must not inherit the previous run's wait.
  launch("fresh");
  const fresh = failRepair("fresh");
  rewrite.callThrough();
  agy.scan();
  assert.ok(fresh.calledOnce);
  assert.equal(
    record(JSON.parse(fs.readFileSync(accounting, "utf8")))["terminalEntryId"],
    terminalCandidate,
  );
  assert.equal(
    agy.hasActiveWork(),
    false,
    "repaired accounting releases the peer without redelivery",
  );
  assert.deepEqual(delivered, ["tracked", "accounting"]);

  agy.scan();
  assert.ok(fresh.calledTwice);
  assert.equal(agy.hasActiveWork(), false, "newly discovered retries remain repair-only");

  launch("pending");
  launch("bad");
  agy.scan();
  fs.writeFileSync(bad, "{");
  const retry = failRepair("pending");
  write(launch("healthy"), result("healthy"));
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting", "healthy"]);
  assert.ok(agy.hasActiveWork(), "only the awaited retry still needs the peer");
  retry.callThrough();
  agy.scan();
  await setImmediate();
  assert.deepEqual(delivered, ["tracked", "accounting", "healthy", "pending"]);
  assert.equal(agy.hasActiveWork(), false, "neither unrelated failure keeps the peer alive");
});

nodeTest(
  "partial scans return healthy notices and repair paths without an inventory",
  async (t) => {
    const h = await fixture(t);
    const { owner } = h.launch;
    const base = path.join(h.launch.cwd, "runs");
    for (const id of ["bad", "healthy", "unfinished"]) {
      write(path.join(base, id, "launch.json"), { ...h.launch, id, rootId: id });
    }
    const broken = path.join(base, "bad", "result.json");
    fs.writeFileSync(broken, "{");
    write(path.join(base, "healthy", "result.json"), {
      id: "healthy",
      owner,
      status: "completed",
      endedAt: 2,
    });
    const { notices, awaitedRunIds, paths, outcome } = notifications(h.context, base, owner);
    assert.deepEqual(
      notices.map((notice) => notice.id),
      ["healthy"],
    );
    assert.equal(outcome.kind, "partial");
    assert.ok(outcome.error instanceof SyntaxError);
    assert.equal(outcome.retryRunIds.size, 0);
    const repairPaths = paths.get("bad");
    assert.ok(repairPaths);
    assert.ok(repairPaths.has(broken));
    assert.ok(repairPaths.has(path.join(base, "bad", "launch.json")));
    const active = path.join(base, "unfinished", "result.json");
    assert.equal(paths.get("unfinished")?.has(active), true);
    assert.deepEqual([...awaitedRunIds], ["unfinished"]);

    // The JSON projection wraps read faults in SyntaxError too.
    const read = stub(fs, "readSync").callThrough();
    read.onFirstCall().throws(Object.assign(new Error("read failed"), { code: "EIO" }));
    syncBuiltinESMExports();
    try {
      const { outcome: failed } = notifications(h.context, base, owner);
      assert.equal(failed.kind, "partial");
      assert.ok(failed.error instanceof SyntaxError);
      assert.equal(failed.retryRunIds.size, 1);
    } finally {
      read.restore();
      syncBuiltinESMExports();
    }
  },
);
