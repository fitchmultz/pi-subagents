import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { getEventListeners, once } from "node:events";
import fs from "node:fs";
import { Session } from "node:inspector/promises";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { ownIdentity } from "../../src/agent/process.ts";
import { OwnershipLock, serializeLocalOwnership } from "../../src/agent/ownership-lock.ts";
import type { Attachment } from "../../src/agent/contracts.ts";
import { ParentCheck } from "../../src/agent/parent-check.ts";
import { hasErrorCode } from "../../src/shared/unknown.ts";

nodeTest(
  "a cancelled continuation leaves the queue without letting its successor overtake preflight",
  async () => {
    const key = "blocked-preflight";
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const order: string[] = [];
    const first = serializeLocalOwnership(key, async () => {
      order.push("first");
      started.resolve(undefined);
      await release.promise;
      order.push("released");
    });
    await started.promise;
    const cancelled = new AbortController();
    const enqueueSecond = () => {
      const operation = () => Promise.resolve(order.push("second"));
      return {
        callback: new WeakRef(operation),
        second: serializeLocalOwnership(key, operation, cancelled.signal),
      };
    };
    const { callback, second } = enqueueSecond();
    const reason = new Error("cancel only the second call");
    cancelled.abort(reason);
    const active = new AbortController();
    const third = serializeLocalOwnership(
      key,
      () => {
        assert.deepEqual(getEventListeners(active.signal, "abort"), []);
        return Promise.resolve(order.push("third"));
      },
      active.signal,
    );
    try {
      await assert.rejects(second, (error: unknown) => error === reason);
      assert.deepEqual(getEventListeners(cancelled.signal, "abort"), []);
      // WeakRef keeps its target alive for the creating job. Collect in the next
      // turn while the first operation is still blocked, without global GC flags.
      await nextTurn();
      const inspector = new Session();
      inspector.connect();
      try {
        await inspector.post("HeapProfiler.collectGarbage");
      } finally {
        inspector.disconnect();
      }
      assert.equal(callback.deref(), undefined);
      assert.deepEqual(order, ["first"]);
    } finally {
      release.resolve(undefined);
    }
    await Promise.all([first, third]);
    assert.deepEqual(order, ["first", "released", "third"]);
  },
);

nodeTest("Windows ownership accepts profile files without POSIX metadata", (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-ownership-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const directory = path.join(base, "owner");
  const lock = path.join(directory, "ownership.lock");
  fs.mkdirSync(directory);
  t.mock.property(process, "platform", "win32");
  if ("getuid" in process) {
    t.mock.property(process, "getuid", undefined);
  }
  new OwnershipLock(directory).close();
  fs.chmodSync(lock, 0o666);
  new OwnershipLock(directory).close();
});

nodeTest("Windows ownership rejects linked directories and lock files", async (t) => {
  const windows = process.platform === "win32";
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-windows-ownership-"));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  t.mock.property(process, "platform", "win32");
  const directory = path.join(base, "owner");
  const alias = path.join(base, "alias");
  fs.mkdirSync(directory);
  fs.symlinkSync(directory, alias, "junction");
  assert.throws(() => new OwnershipLock(alias), /Unsafe agent ownership directory/);

  await t.test("rejects a linked lock file when file symlinks are available", (linkTest) => {
    const other = path.join(base, "other");
    fs.writeFileSync(other, "");
    try {
      fs.symlinkSync(other, path.join(directory, "ownership.lock"), "file");
    } catch (error) {
      if (windows && hasErrorCode(error, "EPERM")) {
        linkTest.skip("Creating file symlinks requires Windows privileges");
        return;
      }
      throw error;
    }
    assert.throws(() => new OwnershipLock(directory), /Unsafe agent ownership lock/);
  });
});

nodeTest(
  "a parent check acts once, only while current and for the attachment generation it observed",
  { skip: process.platform === "android" && "Android replacement needs a native clock bound" },
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "parent-check-"));
    const file = path.join(root, "attachment.json");
    const parents = [0, 1].map(() =>
      spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" }),
    );
    t.after(() => {
      for (const { pid } of parents) {
        // A failed spawn has no PID; never signal the runner's own group.
        if (pid !== undefined && pid > 0) {
          try {
            process.kill(-pid, "SIGKILL");
          } catch {
            // Already reaped.
          }
        }
      }
      fs.rmSync(root, { recursive: true, force: true });
    });
    await Promise.all(parents.map((child) => once(child, "spawn")));
    const [goneChild, adopterChild] = parents;
    assert.ok(goneChild !== undefined && adopterChild !== undefined, "expected two parents");
    assert.ok(goneChild.pid !== undefined && adopterChild.pid !== undefined);
    const gone = ownIdentity(goneChild.pid);
    const adopter = ownIdentity(adopterChild.pid);
    // The permission model allows fixture files but forbids the publisher's fsync.
    const publish = (attachment: Attachment) => fs.writeFileSync(file, JSON.stringify(attachment));
    const attach = (parent: typeof gone, generation: string, attached = true) => {
      publish({ ...parent, generation, attached });
    };
    const exited = once(goneChild, "exit");
    process.kill(-gone.pid, "SIGKILL");
    await exited;
    let stops = 0;
    const stop = () => {
      stops += 1;
    };
    const check = new ParentCheck(file, stop, []);

    attach(gone, "old");
    const first = check.check();
    // A check in flight absorbs later ticks instead of starting another observation.
    await Promise.all([first, check.check()]);
    assert.equal(stops, 1, "a dead parent detaches the child once");

    attach(adopter, "new");
    await Promise.all([check.check(), check.check()]);
    assert.equal(stops, 1, "a live parent keeps the child");

    attach(gone, "old");
    const stale = check.check();
    // A newer parent adopts the child before the old parent's death is settled.
    attach(adopter, "new");
    await stale;
    assert.equal(stops, 1, "a verdict about a replaced attachment never stops the child");

    attach(gone, "new");
    const abandoned = check.check();
    check.cancel();
    await abandoned;
    assert.equal(stops, 1, "a check settling after its loop ended no longer acts");

    publish({ ...adopter, generation: "switched", attached: false, retainsChildren: true });
    await check.check();
    assert.equal(
      stops,
      1,
      "a switched-away live parent retaining children keeps the child running",
    );

    publish({ ...gone, generation: "switched-gone", attached: false, retainsChildren: true });
    await check.check();
    assert.equal(stops, 2, "a switched-away parent that has exited stops the retained child");

    attach(adopter, "new", false);
    const released = check.check();
    assert.equal(stops, 3, "a released attachment detaches at once");
    await released;

    if (process.platform === "darwin") {
      // The same live PID now represents a process born after this older publication.
      const earlier = adopter.identity.replace(/\d{4} (\d+)$/, "2000 $1");
      attach({ ...adopter, identity: earlier }, "reused");
      fs.utimesSync(file, 1, 1);
      await check.check();
      assert.equal(stops, 4, "a fresh kernel birth must not obscure proven PID reuse");
    }
  },
);
