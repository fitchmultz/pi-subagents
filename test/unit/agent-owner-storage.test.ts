import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import agents from "../../src/agent/index.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { executeOwnerRuns, type OwnerRunContext } from "../../src/agent/run-controls.ts";
import { AdmissionRetries } from "../../src/agent/run-state.ts";
import {
  inventoryLaunch,
  inventoryReader,
  ownerDirectory,
  runDirectory,
  successor,
  write,
  writeDurableRecord,
} from "../../src/agent/storage.ts";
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

nodeIt("persistent retry rejects model thinking changes on an unadmitted run", async (t) => {
  const base = testDirectory(t, "fenced-");
  // Persistent saved-unadmitted run must reject model:thinking suffix and inherit persistent.
  const pId = "run-persist";
  const pDir = runDirectory(base, pId);
  const sessionFile = path.join(pDir, "s.jsonl");
  fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(sessionFile, "{}\n");
  const persistentLaunch = makeRegressionLaunch({
    id: pId,
    cwd: base,
    sessionFile,
    provider: "openai",
    model: "gpt-5",
    thinking: "medium",
    persistent: true,
    prompt: "keep going",
  });
  write(path.join(pDir, "launch.json"), persistentLaunch);
  const ownerCtx: OwnerRunContext = {
    base,
    owner: "owner-1",
    shutdown: new AbortController().signal,
    scanCompletions: () => undefined,
    report: () => undefined,
  };
  await assert.rejects(
    executeOwnerRuns(ownerCtx, {
      action: "continue",
      id: pId,
      model: "openai/gpt-5:medium",
    }),
    /cannot be changed while retrying an unadmitted run/,
  );
  await assert.rejects(
    executeOwnerRuns(ownerCtx, {
      action: "continue",
      id: pId,
      model: "openai/gpt-5",
      thinking: "high",
    }),
    /persistent/i,
  );
});

nodeIt(
  "successor short-circuits, writeAtomic preserves primary error, surrogate-safe truncation, and inventory ENOENT races",
  async (t) => {
    const base = testDirectory(t, "storage-");
    const rootId = "run-root";
    const rootDir = runDirectory(base, rootId);
    const launch = makeRegressionLaunch({
      id: rootId,
      cwd: base,
      sessionFile: path.join(rootDir, "s.jsonl"),
    });
    write(path.join(rootDir, "launch.json"), launch);
    write(path.join(rootDir, "successor.json"), { id: "already-there" });
    const beforeEntries = fs.readdirSync(base);
    assert.equal(successor(base, launch, "next prompt"), undefined);
    assert.deepEqual(
      fs.readdirSync(base),
      beforeEntries,
      "must not allocate candidate dir when successor exists",
    );

    // Surrogate-safe truncation in inventoryLaunch.
    const longName = `${"a".repeat(255)}\uD83D\uDE00tail`;
    const projected = inventoryLaunch({ ...launch, name: longName });
    assert.ok(projected.name !== undefined);
    assert.equal(projected.name.isWellFormed(), true);
    assert.equal(projected.name.length, 255);

    // writeAtomic preserves primary error even if temp rmSync fails.
    const targetFile = path.join(base, "atomic-target.json");
    const rmSync = fs.rmSync;
    t.mock.method(fs, "fsyncSync", () => {
      throw new Error("primary-fsync-error");
    });
    t.mock.method(fs, "rmSync", (target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target).startsWith(`${targetFile}.`)) {
        throw new Error("secondary-rm-error");
      }
      rmSync(target, opts);
    });
    syncMocks(t);
    assert.throws(() => write(targetFile, { ok: true }), /primary-fsync-error/);
    t.mock.restoreAll();
    syncBuiltinESMExports();

    // writeDurableRecord ignores temp rmSync error once published.
    const actorFile = path.join(base, "actor-record.json");
    t.mock.method(fs, "rmSync", (target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target).startsWith(`${actorFile}.`)) {
        throw new Error("cleanup-after-commit-error");
      }
      rmSync(target, opts);
    });
    syncMocks(t);
    await writeDurableRecord(actorFile, { ok: true }, { exclusive: true });
    assert.equal(fs.existsSync(actorFile), true);
    t.mock.restoreAll();
    syncBuiltinESMExports();

    // inventoryReader commandNames returns [] on ENOENT race; launch returns undefined when launch.json disappears.
    const reader = inventoryReader({}, base, "owner-1");
    assert.deepEqual(reader.commandNames(path.join(base, "missing-commands")), []);
    const vanishId = "run-vanish";
    const vanishFile = path.join(base, vanishId, "launch.json");
    write(vanishFile, { ...launch, id: vanishId });
    const origOpenSync = fs.openSync;
    let removed = false;
    t.mock.method(fs, "openSync", (p: fs.PathLike, flags: fs.OpenMode, mode?: fs.Mode) => {
      if (!removed && String(p) === vanishFile) {
        removed = true;
        fs.rmSync(vanishFile, { force: true });
      }
      return origOpenSync(p, flags, mode);
    });
    syncMocks(t);
    assert.equal(reader.launch(vanishId), undefined);
  },
);

nodeIt(
  "retryContinuation rejects an unadmitted run fenced by a dangling result.json symlink",
  async (t) => {
    const base = testDirectory(t, "retry-fenced-");
    const id = "run-dangling";
    const dir = runDirectory(base, id);
    const sessionFile = path.join(dir, "s.jsonl");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sessionFile, "{}\n");
    const launch = makeRegressionLaunch({ id, cwd: base, sessionFile });
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "commands", `${id}.json`), {
      id,
      runId: id,
      action: "run",
      createdAt: Date.now(),
    });
    fs.symlinkSync("result.json.missing.data", path.join(dir, "result.json"));
    const ownerCtx: OwnerRunContext = {
      base,
      owner: "owner-1",
      shutdown: new AbortController().signal,
      scanCompletions: () => undefined,
      report: () => undefined,
    };
    await assert.rejects(executeOwnerRuns(ownerCtx, { action: "continue", id }), /fenced/i);
    assert.equal(fs.existsSync(path.join(dir, "actor.lock")), false);
  },
);

nodeIt(
  "AdmissionRetries recovers from transient I/O with deduped diagnostics and propagates permanent or exhausted errors",
  () => {
    const retries = new AdmissionRetries();
    const errors: string[] = [];
    const transient = (code: string) => Object.assign(new Error(`transient ${code}`), { code });
    const permanent = (code: string) => Object.assign(new Error(`permanent ${code}`), { code });

    // Transient failure defers with backoff, deduplicates diagnostics, and recovers cleanly.
    let calls = 0;
    const failTwiceThenSucceed = () => {
      calls++;
      if (calls <= 2) {
        throw transient("EBUSY");
      }
    };
    assert.equal(retries.tryPublish("cmd-1", failTwiceThenSucceed, errors, 1_000), "deferred");
    assert.equal(calls, 1);
    assert.equal(errors.length, 1);
    // Before the 100ms backoff expires, publish is not called again.
    assert.equal(retries.tryPublish("cmd-1", failTwiceThenSucceed, errors, 1_050), "deferred");
    assert.equal(calls, 1);
    assert.equal(retries.tryPublish("cmd-1", failTwiceThenSucceed, errors, 1_100), "deferred");
    assert.equal(calls, 2);
    assert.equal(errors.length, 1, "repeated transient errors must not grow diagnostics");
    // Second backoff is 200ms (nextAt = 1300).
    assert.equal(retries.tryPublish("cmd-1", failTwiceThenSucceed, errors, 1_250), "deferred");
    assert.equal(calls, 2);
    assert.equal(retries.tryPublish("cmd-1", failTwiceThenSucceed, errors, 1_300), "admitted");
    assert.equal(calls, 3);
    assert.equal(errors.length, 1);

    // Exhausting transient retries propagates the error with at most one recorded diagnostic.
    const exhaustErrors: string[] = [];
    const alwaysEnospc = () => {
      throw transient("ENOSPC");
    };
    const schedule = [0, 100, 300, 700, 1_500];
    for (const now of schedule) {
      assert.equal(retries.tryPublish("cmd-exhaust", alwaysEnospc, exhaustErrors, now), "deferred");
    }
    assert.equal(exhaustErrors.length, 1);
    assert.throws(
      () => retries.tryPublish("cmd-exhaust", alwaysEnospc, exhaustErrors, 3_100),
      /transient ENOSPC/,
    );
    assert.equal(exhaustErrors.length, 1);

    // Permanent errors propagate immediately on the first attempt without deferring.
    const permErrors: string[] = [];
    assert.throws(
      () =>
        retries.tryPublish(
          "cmd-perm",
          () => {
            throw permanent("EACCES");
          },
          permErrors,
          0,
        ),
      /permanent EACCES/,
    );
    assert.equal(permErrors.length, 0);

    // EEXIST resolves as "exists" without throwing or recording diagnostics.
    assert.equal(
      retries.tryPublish(
        "cmd-exists",
        () => {
          throw permanent("EEXIST");
        },
        permErrors,
        0,
      ),
      "exists",
    );
    assert.equal(permErrors.length, 0);
  },
);

nodeIt(
  "dispose aggregates multiple rejections when both current and retained releases fail",
  async (t) => {
    const root = testDirectory(t, "dispose-multi-");
    const agentDir = getPiAgentDir();
    const s1 = SessionManager.create(root, path.join(root, "sessions-1"));
    const s2 = SessionManager.create(root, path.join(root, "sessions-2"));
    const base1 = ownerDirectory(agentDir, s1.getSessionId());
    const base2 = ownerDirectory(agentDir, s2.getSessionId());
    fs.mkdirSync(base1, { recursive: true, mode: 0o700 });
    fs.mkdirSync(base2, { recursive: true, mode: 0o700 });
    t.after(() => {
      fs.rmSync(base1, { recursive: true, force: true });
      fs.rmSync(base2, { recursive: true, force: true });
    });
    const makeHost = async (manager: SessionManager) => {
      const handlers: Record<string, Array<(...args: unknown[]) => unknown>> = {};
      const native = await createNativeSessionFixture({
        cwd: root,
        agentDir,
        sessionManager: manager,
        bindExtensions: false,
        configure: (pi) => {
          const origOn = pi.on.bind(pi);
          t.mock.method(pi, "on", (event: string, handler: (...args: unknown[]) => unknown) => {
            (handlers[event] ??= []).push(handler);
            Reflect.apply(origOn, pi, [event, handler]);
          });
          agents(pi);
        },
      });
      t.after(async () => {
        await native.dispose();
      });
      const start = handlers["session_start"]?.at(-1);
      const shutdown = handlers["session_shutdown"]?.[0];
      assert.ok(start !== undefined && shutdown !== undefined);
      return {
        start: (previousSessionFile?: string) =>
          Promise.try(() =>
            start(
              {
                type: "session_start",
                reason: previousSessionFile === undefined ? "startup" : "new",
                ...(previousSessionFile === undefined ? {} : { previousSessionFile }),
              },
              native.context,
            ),
          ),
        shutdown: (event: {
          type: "session_shutdown";
          reason: string;
          targetSessionFile?: string | undefined;
        }) => Promise.try(() => shutdown(event)),
      };
    };

    const first = await makeHost(s1);
    const second = await makeHost(s2);
    await first.start();
    await first.shutdown({
      type: "session_shutdown",
      reason: "new",
      targetSessionFile: s2.getSessionFile(),
    });
    await second.start(s1.getSessionFile());

    // Lock BOTH bases so both releaseCurrent() and releaseRetainedAttachments() reject.
    const lock1 = new OwnershipLock(base1);
    const lock2 = new OwnershipLock(base2);
    try {
      await assert.rejects(
        second.shutdown({ type: "session_shutdown", reason: "quit" }),
        (error: unknown) => {
          assert.ok(error instanceof AggregateError, "two failures must throw AggregateError");
          assert.equal(error.errors.length, 2);
          return true;
        },
      );
    } finally {
      lock1.close();
      lock2.close();
    }
    await second.shutdown({ type: "session_shutdown", reason: "quit" });
  },
);
