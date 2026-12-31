import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as path from "node:path";
import { syncBuiltinESMExports } from "node:module";
import { test as nodeTest } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spy } from "sinon";
import { CompletionCoordinator } from "../../src/agent/completion-coordinator.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { published } from "../../src/agent/notifications.ts";
import { write } from "../../src/agent/storage.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { fixture } from "../support/agent-receipt-session.ts";
import { record } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";

nodeTest(
  "a restarted parent detects remote PID reuse without an exit receipt or synchronous ps",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const h = await fixture(t);
    const { launch } = h;
    const base = path.join(launch.cwd, "runs");
    const dir = path.join(base, launch.id);
    const file = path.join(dir, "actor.lock/process.json");
    const child = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    const exited = once(child, "exit");
    t.after(async () => {
      child.kill("SIGKILL");
      await exited;
    });
    await once(child, "spawn");
    assert.ok(child.pid !== undefined);
    const current = ownIdentity(child.pid);
    assert.notEqual(current.identity, "unverified");
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "admissions", `${launch.id}.json`), {
      id: launch.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    write(file, { ...current, token: "live" });
    const blocking = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const binding = {
      base,
      owner: launch.owner,
      agentDir: launch.agentDir,
      context: h.context,
      host: undefined,
    };
    const attach = () => {
      const coordinator = new CompletionCoordinator(
        h.pi,
        new BackgroundReporter(() => h.context),
        () => assert.fail("headless"),
      );
      coordinator.start(binding);
      coordinator.scan();
      return coordinator;
    };
    const first = attach();
    first.close();
    assert.equal(published(h.context, launch), undefined);
    // A claim predating the current group leader is evidence of a reused, still-live PID.
    const identity =
      process.platform === "linux"
        ? current.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) - 1n))
        : current.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    assert.notEqual(identity, current.identity);
    write(file, { ...current, identity, token: "lost" });
    fs.utimesSync(file, 1, 1);
    const other = { ...launch, id: "replacement", rootId: "replacement" };
    const otherDir = path.join(base, other.id);
    const replacing = path.join(otherDir, "actor.lock/process.json");
    write(path.join(otherDir, "launch.json"), other);
    write(path.join(otherDir, "admissions", `${other.id}.json`), {
      id: other.id,
      action: "run",
      state: "accepted",
      at: Date.now(),
    });
    write(replacing, { ...current, identity, token: "retired" });
    fs.utimesSync(replacing, 1, 1);
    const resumed = attach();
    try {
      // The scan captured both obsolete claims. Replace one before asynchronous
      // verdicts return: the same live PID now belongs to a different generation.
      write(replacing, { ...current, token: "replacement" });
      assert.equal(
        published(h.context, launch),
        undefined,
        "PID reuse requires asynchronous proof",
      );
      await waitFor(
        () => published(h.context, launch) !== undefined,
        "the native interruption receipt",
      );
      await h.session.waitForIdle();
      resumed.scan();
    } finally {
      resumed.close();
    }
    assert.equal(
      published(h.context, other),
      undefined,
      "a late verdict cannot close the replacement",
    );
    const notices = h.manager
      .getEntries()
      .filter(
        (entry) => entry.type === "custom_message" && entry.customType === "agent-completion",
      );
    assert.equal(notices.length, 1);
    const notice = notices[0];
    assert.ok(notice?.type === "custom_message" && typeof notice.content === "string");
    assert.match(notice.content, /: interrupted\./);
    assert.equal(fs.existsSync(path.join(dir, "result.json")), false);
    assert.equal(
      blocking.mock.calls.filter(({ arguments: [cmd] }) => path.basename(cmd) === "ps").length,
      0,
    );
  },
);

nodeTest(
  "physical parent receipt authority follows LF, prefix replacement, inode, shrink and recovery, not stale memory",
  async (t) => {
    const h = await fixture(t);
    const before = fs.readFileSync(h.file, "utf8");
    const receiptId = h.manager.appendCustomMessageEntry(
      "agent-completion",
      "Literal result",
      false,
      {
        owner: h.launch.owner,
        id: "run",
        completed: true,
      },
    );
    const complete = fs.readFileSync(h.file, "utf8");
    const entryCount = h.manager.getEntries().length;
    assert.equal(published(h.context, h.launch), receiptId);
    const stat = fs.statSync(h.file);
    const foreignReceipt = (journal: string) =>
      journal.replace(
        `"owner":"${h.launch.owner}"`,
        `"owner":"${"x".repeat(h.launch.owner.length)}"`,
      );
    const wrong = foreignReceipt(complete);
    assert.notEqual(wrong, complete);
    assert.equal(Buffer.byteLength(wrong), Buffer.byteLength(complete));
    fs.writeFileSync(h.file, wrong);
    fs.utimesSync(h.file, stat.atime, stat.mtime);
    assert.equal(
      published(h.context, h.launch),
      undefined,
      "same-size/stamp edit invalidates physical authority",
    );
    fs.writeFileSync(h.file, complete);
    assert.equal(published(h.context, h.launch), receiptId, "restore the valid cached prefix");
    // Same-inode growth follows the native append-only contract. An outside prefix
    // edit followed by an append between observations is outside that contract.
    SessionManager.open(h.file).appendMessage({
      role: "user",
      content: "native append",
      timestamp: 3,
    });
    assert.equal(published(h.context, h.launch), receiptId);
    const grown = fs.readFileSync(h.file, "utf8");
    fs.writeFileSync(h.file + ".replacement", `${foreignReceipt(grown)}\n`);
    fs.renameSync(h.file + ".replacement", h.file);
    assert.equal(
      published(h.context, h.launch),
      undefined,
      "a larger replacement inode cannot inherit the former receipt",
    );
    fs.writeFileSync(h.file, complete);
    assert.equal(published(h.context, h.launch), receiptId);
    fs.writeFileSync(h.file, before);
    assert.equal(published(h.context, h.launch), undefined, "truncation removes a former receipt");
    fs.appendFileSync(h.file, complete.slice(before.length).trimEnd());
    assert.equal(published(h.context, h.launch), undefined, "valid JSON without LF is unpublished");
    fs.appendFileSync(h.file, "\n");
    assert.equal(published(h.context, h.launch), receiptId);
    fs.appendFileSync(h.file, "not JSON\n");
    assert.equal(
      published(h.context, h.launch),
      receiptId,
      "a malformed appended line does not disable healthy physical receipts",
    );
    fs.writeFileSync(h.file, complete);
    assert.equal(
      published(h.context, h.launch),
      receiptId,
      "a malformed line does not poison later scans",
    );
    assert.equal(
      h.manager.getEntries().length,
      entryCount,
      "all external transitions occurred with stale native memory",
    );
  },
);

nodeTest(
  "native migration and a later append invalidate warmed physical receipt IDs",
  async (t) => {
    const h = await fixture(t);
    const before = h.manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: h.launch.owner,
      id: h.launch.id,
      completed: true,
    });
    const legacy = fs
      .readFileSync(h.file, "utf8")
      .replace('"version":3', '"version":1')
      .replace(`"id":"${before}"`, '"id":"legacy-receipt"');
    fs.writeFileSync(h.file, legacy);
    assert.equal(published(h.context, h.launch), "legacy-receipt", "warm the valid legacy prefix");
    const warmed = fs.statSync(h.file, { bigint: true });
    const migrated = SessionManager.open(h.file);
    const receipt = migrated
      .getEntries()
      .find((entry) => entry.type === "custom_message" && entry.customType === "agent-completion");
    assert.ok(receipt);
    assert.notEqual(receipt.id, "legacy-receipt", "native v1 migration assigns new entry IDs");
    migrated.appendMessage({ role: "user", content: "after migration", timestamp: 3 });
    const after = fs.statSync(h.file, { bigint: true });
    assert.ok(after.size > warmed.size, "the native rewrite plus append grew the warmed journal");
    assert.ok(
      fs
        .readFileSync(h.file, "utf8")
        .split("\n")
        .slice(0, -1)
        .some((line) => record(JSON.parse(line))["id"] === receipt.id),
      "the migrated ID is physically LF-published",
    );
    assert.equal(published(h.context, h.launch), receipt.id, "native memory is still stale");
    assert.ok(h.manager.getEntry(before), "the former receipt remains in the old manager");
  },
);

nodeTest(
  "native receipt reconciliation reads only the published suffix after ordinary appends",
  async (t) => {
    const h = await fixture(t, "x".repeat(1024 * 1024));
    const receipt = h.manager.appendCustomMessageEntry("agent-completion", "done", false, {
      owner: h.launch.owner,
      id: h.launch.id,
      completed: true,
    });
    assert.equal(published(h.context, h.launch), receipt);
    for (const id of ["first-append", "second-append"]) {
      const before = fs.statSync(h.file).size;
      const launch = { ...h.launch, id };
      const appended = h.manager.appendCustomMessageEntry("agent-completion", "later", false, {
        owner: launch.owner,
        id: launch.id,
        completed: true,
      });
      const suffix = fs.statSync(h.file).size - before;
      const reads = spy(fs, "readSync");
      syncBuiltinESMExports();
      try {
        assert.equal(published(h.context, launch), appended, "the new physical receipt is indexed");
        assert.equal(published(h.context, h.launch), receipt);
        const bytes = reads.returnValues.reduce((total, count) => total + count, 0);
        assert.ok(bytes <= suffix, `native append of ${suffix} bytes read ${bytes} bytes`);
        reads.resetHistory();
        assert.equal(published(h.context, launch), appended);
        assert.equal(reads.callCount, 0, "unchanged receipt polling reads no bytes");
      } finally {
        reads.restore();
        syncBuiltinESMExports();
      }
    }
  },
);
