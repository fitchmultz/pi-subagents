import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { loadSDK, managedHost } from "../../src/agent/host.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { ParentCheck } from "../../src/agent/parent-check.ts";
import {
  ensureActor,
  localActorPresence,
  ownIdentity,
  verifyProcess,
} from "../../src/agent/process.ts";
import { shellCommand } from "../../src/agent/shell-command.ts";
import { write } from "../../src/agent/storage.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { testDirectory } from "../support/regression-directory.ts";
import { makeRegressionLaunch } from "../support/regression-launch.ts";

function syncMocks(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

nodeIt(
  "actor cancellation and exit receipts prevent treating dead processes as live",
  async (t) => {
    const base = testDirectory(t, "process-");
    const launch = makeRegressionLaunch({
      id: "run-proc",
      cwd: base,
      sessionFile: path.join(base, "run-proc", "s.jsonl"),
    });
    const aborted = new AbortController();
    aborted.abort(new Error("already aborted"));
    await assert.rejects(ensureActor(base, launch, aborted.signal), /already aborted/);

    // Dead actor without exit receipt on Darwin must not spawn /bin/ps in verifyProcess.
    if (process.platform === "darwin") {
      const execSyncMock = t.mock.method(childProcess, "execFileSync");
      syncMocks(t);
      const deadActor = {
        pid: 999_999_999,
        identity: "Mon Jan 01 00:00:00 2020 999999999",
        token: randomUUID(),
        published: Date.now(),
        directory: base,
      };
      assert.equal(verifyProcess(deadActor), false);
      assert.equal(execSyncMock.mock.callCount(), 0, "dead Darwin actor must not call ps");
    }

    // Non-local dead actor with exit receipt still returns false via localActorPresence.
    const token = randomUUID();
    write(path.join(base, `exit-${token}.json`), {
      pid: 123456,
      code: 0,
      signal: null,
      at: Date.now(),
    });
    assert.equal(
      localActorPresence({
        pid: 123456,
        identity: "unverified",
        token,
        published: Date.now(),
        directory: base,
      }),
      false,
    );
  },
);

nodeIt("OwnershipLock sets 0o600 via fchmodSync even under a restrictive umask", (t) => {
  const dir = testDirectory(t, "lock-umask-");
  const previous = process.umask(0o177);
  t.after(() => process.umask(previous));
  const lock = new OwnershipLock(dir);
  try {
    const stat = fs.lstatSync(path.join(dir, "ownership.lock"));
    assert.equal(stat.mode & 0o777, 0o600);
  } finally {
    lock.close();
  }
});

nodeIt(
  "Darwin shell registration enables pipefail",
  { skip: process.platform !== "darwin" },
  (t) => {
    const dir = testDirectory(t, "darwin-shell-");
    const token = randomUUID();
    const owner = { ...ownIdentity(process.pid), token };
    if (owner.identity === "unverified") {
      t.skip("the host did not resolve this process identity");
      return;
    }
    write(path.join(dir, "actor.lock", "process.json"), owner);
    const cmd = shellCommand("echo hi", dir, token);
    assert.match(cmd, /set -o pipefail/);
  },
);

nodeIt("managed hosts require a positive PID and SDKs require a loadable entry", async (t) => {
  const dir = testDirectory(t, "host-");
  const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
  t.after(native.dispose);
  const ctxWithPid = (pid: number) => ({
    ...native.context,
    managedHost: { owner: { pid }, ready: Promise.resolve(true) },
  });
  assert.equal(managedHost(ctxWithPid(0)), undefined);
  assert.equal(managedHost(ctxWithPid(-5)), undefined);
  assert.equal(managedHost(ctxWithPid(42))?.owner.pid, 42);

  const fakePkg = testDirectory(t, "fake-sdk-");
  fs.writeFileSync(
    path.join(fakePkg, "package.json"),
    JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0" }),
  );
  await assert.rejects(loadSDK(fakePkg), /Not a Pi SDK package/);
});

nodeIt("ParentCheck re-reads attachment after awaiting an in-flight probe", async (t) => {
  const dir = testDirectory(t, "parent-check-");
  const file = path.join(dir, "attachment.json");
  write(file, {
    ...ownIdentity(process.pid),
    generation: "g1",
    attached: true,
  });
  let detached = 0;
  const check = new ParentCheck(file, () => {
    detached++;
  }, []);
  t.after(() => check.cancel());

  // Start a check, then detach while it is in flight; a second concurrent check must observe detachment.
  const first = check.check();
  write(file, {
    ...ownIdentity(process.pid),
    generation: "g2",
    attached: false,
  });
  await Promise.all([first, check.check()]);
  assert.equal(detached >= 1, true);
});
