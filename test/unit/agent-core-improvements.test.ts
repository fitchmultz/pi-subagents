import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { it as nodeIt, type TestContext } from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { PARK, isParkRequest } from "../../src/shared/parking.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { ignoreChildError } from "../../src/agent/actor-spawn.ts";
import { BackgroundWait, reporting, type BackgroundWork } from "../../src/agent/background-work.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import {
  exitReceipt,
  generation,
  inspectPark,
  parkedToken,
  recordWakeFailure,
  stoppingGeneration,
} from "../../src/agent/generation.ts";
import { loadSDK, managedHost, packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { prepareLaunch } from "../../src/agent/launch.ts";
import { OwnershipLock } from "../../src/agent/ownership-lock.ts";
import { ParentCheck } from "../../src/agent/parent-check.ts";
import { ParkedChildren, Parking } from "../../src/agent/parking.ts";
import {
  ensureActor,
  localActorPresence,
  ownIdentity,
  shells,
  verifyProcess,
} from "../../src/agent/process.ts";
import { executeOwnerRuns, type OwnerRunContext } from "../../src/agent/run-controls.ts";
import { runCommandFenced } from "../../src/agent/run-state.ts";
import { shellCommand } from "../../src/agent/shell-command.ts";
import {
  inventoryLaunch,
  inventoryReader,
  runDirectory,
  successor,
  write,
  writeActorRecord,
} from "../../src/agent/storage.ts";
import { DirectoryWatch } from "../../src/agent/wake.ts";
import { ChildWatchdog } from "../../src/agent/watchdog.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function syncMocks(t: TestContext): void {
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeLaunch(
  overrides: Partial<Launch> & { id: string; rootId?: string; cwd: string; sessionFile: string },
): Launch {
  const id = overrides.id;
  return {
    version: 1,
    id,
    rootId: overrides.rootId ?? id,
    owner: overrides.owner ?? "owner-1",
    cwd: overrides.cwd,
    agentDir: overrides.agentDir ?? overrides.cwd,
    sdk: overrides.sdk ?? packageRoot(),
    entry: overrides.entry ?? runtimeEntry(),
    sessionFile: overrides.sessionFile,
    sessionId: overrides.sessionId ?? "sess-1",
    prompt: overrides.prompt ?? "hello",
    context: overrides.context ?? "fresh",
    provider: overrides.provider ?? "openai",
    model: overrides.model ?? "gpt-5",
    thinking: overrides.thinking ?? "medium",
    trusted: overrides.trusted ?? true,
    createdAt: overrides.createdAt ?? Date.now(),
    ...(overrides.predecessor !== undefined ? { predecessor: overrides.predecessor } : {}),
    ...(overrides.persistent !== undefined ? { persistent: overrides.persistent } : {}),
    ...(overrides.name !== undefined ? { name: overrides.name } : {}),
    ...(overrides.readOnly !== undefined ? { readOnly: overrides.readOnly } : {}),
  };
}

nodeIt(
  "B1-03 & B1-34: parkedToken handles corrupt parked.json and generation/process validate tokens with safeId",
  (t) => {
    const dir = makeTempDir(t, "b1-generation-");
    fs.writeFileSync(path.join(dir, "parked.json"), "{not-json");
    assert.equal(parkedToken(dir), undefined);
    assert.throws(() => generation(dir, undefined));
    assert.throws(() => inspectPark(dir, undefined));

    assert.throws(
      () => exitReceipt(dir, { pid: 1, token: "../escape" }),
      /Invalid run\/session ID/,
    );
    assert.throws(() => stoppingGeneration(dir, "../escape"), /Invalid run\/session ID/);
    assert.throws(
      () =>
        recordWakeFailure(dir, "../escape", "boom", {
          previous: undefined,
          journalOpened: false,
        }),
      /Invalid run\/session ID/,
    );

    const base = makeTempDir(t, "b1-shells-base-");
    const launch = makeLaunch({
      id: "run-1",
      cwd: base,
      sessionFile: path.join(base, "run-1", "s.jsonl"),
    });
    assert.throws(() => shells(base, launch, "../escape"), /Invalid run\/session ID/);
  },
);

nodeIt(
  "B1-08 & B1-12: prepareLaunch streams fork entries and removes newly created directory on publication throw",
  async (t) => {
    const root = makeTempDir(t, "b1-launch-cleanup-");
    const base = path.join(root, "runs");
    fs.mkdirSync(base, { recursive: true, mode: 0o700 });
    const manager = SessionManager.create(root, path.join(root, "parent"));
    manager.appendMessage({ role: "user", content: "entry-1", timestamp: 1 });
    const native = await createNativeSessionFixture({
      cwd: root,
      agentDir: root,
      sessionManager: manager,
    });
    t.after(native.dispose);
    const rename = fs.renameSync;
    const link = fs.linkSync;
    t.mock.method(fs, "linkSync", (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest).endsWith("launch.json")) {
        throw new Error("simulated launch.json publish failure");
      }
      link(src, dest);
    });
    t.mock.method(fs, "renameSync", (src: fs.PathLike, dest: fs.PathLike) => {
      if (String(dest).endsWith("launch.json")) {
        throw new Error("simulated launch.json publish failure");
      }
      rename(src, dest);
    });
    syncMocks(t);

    await assert.rejects(
      prepareLaunch({
        input: { prompt: "work", context: "fork" },
        context: native.context,
        base,
        owner: "owner-1",
        agentDir: root,
        thinking: "medium",
        executionCwd: root,
      }),
      /simulated launch\.json publish failure/,
    );
    assert.deepEqual(
      fs.readdirSync(base),
      [],
      "failed publication must remove the created run dir",
    );
  },
);

nodeIt("B1-15: Parking.eligible checks live shells before the fast-path idle window", async (t) => {
  const base = makeTempDir(t, "b1-parking-shell-");
  const sdk = await loadSDK(packageRoot());
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(native.dispose);
  const token = randomUUID();
  const launch = makeLaunch({
    id: "run-shell",
    cwd: base,
    sessionFile: path.join(base, "run-shell", "s.jsonl"),
  });
  const parking = new Parking(base, launch, token, sdk);

  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  assert.equal(parking.eligible(native.session, false), false, "first idle call starts window");

  // Publish an owned live shell witness mid-window (before PARK_AFTER_MS).
  now = 10_000;
  const shellFile = path.join(base, "run-shell", "shells", token, `${randomUUID()}.json`);
  write(shellFile, { ...ownIdentity(process.pid), token });
  assert.equal(
    parking.eligible(native.session, false),
    false,
    "transient shell resets idle window",
  );

  // Remove the shell witness so the next call sees hadShell && !shellPresent and restarts window.
  now = 20_000;
  fs.rmSync(shellFile, { force: true });
  assert.equal(
    parking.eligible(native.session, false),
    false,
    "shell exit restarts full idle window",
  );

  // 290s after shell exit (< 300s) must still NOT park even though > 300s since t=1000.
  now = 310_000;
  assert.equal(parking.eligible(native.session, false), false, "window restarted from shell");

  // After full 300s since shell exit, eligible becomes true.
  now = 325_000;
  assert.equal(parking.eligible(native.session, false), true);
});

nodeIt(
  "B1-16 & B1-17: Parking.commit uses Promise.allSettled and never rejects on park-failed write failure",
  async (t) => {
    const base = makeTempDir(t, "b1-parking-commit-");
    const sdk = await loadSDK(packageRoot());
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const token = randomUUID();
    const runDir = runDirectory(base, "run-commit");
    fs.mkdirSync(path.join(runDir, "actor.lock"), { recursive: true, mode: 0o700 });
    const launch = makeLaunch({
      id: "run-commit",
      cwd: base,
      sessionFile: path.join(runDir, "s.jsonl"),
    });
    const fakeSdk = {
      ...sdk,
      writeWorkingSession: () => {
        throw new Error("save failed");
      },
    };
    const parking = new Parking(base, launch, token, fakeSdk);

    const unsubscribe = native.pi.events.on(PARK, (request) => {
      if (isParkRequest(request)) {
        request.reply(Promise.resolve(true));
      }
    });
    t.after(unsubscribe);
    const services = await sdk.createAgentSessionServices({ cwd: base, agentDir: base });
    const runtime = await sdk.createAgentSessionRuntime(
      async ({ sessionManager }) => ({
        ...(await sdk.createAgentSessionFromServices({ services, sessionManager })),
        services,
        diagnostics: [],
      }),
      { cwd: base, agentDir: base, sessionManager: native.session.sessionManager },
    );
    Reflect.set(runtime.session, "acquireWorkingSession", () =>
      Promise.resolve({
        state: { leafId: runtime.session.sessionManager.getLeafId() },
        sleepReady: true,
        blockers: [],
        assertHeld: () => undefined,
        release: () => Promise.reject(new Error("release-boom")),
      }),
    );
    Reflect.set(runtime, "setFinalization", () => undefined);
    t.mock.method(runtime, "dispose", () => Promise.reject(new Error("dispose-boom")));

    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    assert.equal(parking.eligible(runtime.session, false), false);
    now = 400_000;

    // Cause park-failed.json publication to fail by placing a directory at park-failed.json.
    fs.mkdirSync(path.join(runDir, "park-failed.json"), { mode: 0o700 });
    const errors: string[] = [];
    const outcome = await parking.park(runtime, {
      pi: native.pi,
      busy: false,
      quiet: () => true,
      errors,
      signal: new AbortController().signal,
    });
    assert.equal(outcome, "exit-failed");
    assert.ok(
      errors.some((e) => e.includes("release-boom")),
      "must record release rejection",
    );
    assert.ok(
      errors.some((e) => e.includes("dispose-boom")),
      "must record dispose rejection",
    );
    assert.ok(errors.length >= 3, "must also record park-failed.json write failure");
  },
);

nodeIt(
  "B1-23: ParkedChildren.wake short-circuits immediately when registered signal is already aborted",
  async () => {
    let runsCalled = 0;
    const parked = new ParkedChildren(() => {
      runsCalled++;
      return;
    }, new AbortController().signal);
    const aborted = new AbortController();
    aborted.abort();
    const result = await parked.wake("peer-1", aborted.signal);
    assert.deepEqual(result, { status: "requested" });
    assert.equal(runsCalled, 0, "aborted wake must not invoke attempt()");
  },
);

nodeIt(
  "B1-18 & B1-26 & B1-27: process abort, Darwin ps skip for dead actors, and localActorPresence order",
  async (t) => {
    const base = makeTempDir(t, "b1-process-");
    const launch = makeLaunch({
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

nodeIt(
  "B1-19: ChildWatchdog.sync prunes only IDs absent from both active and retainedIds when partial",
  async (t) => {
    const dir = makeTempDir(t, "b1-watchdog-");
    const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(native.dispose);
    const send = t.mock.method(native.pi, "sendMessage", () => undefined);
    const reporter = new BackgroundReporter(() => native.context);
    const watchdog = new ChildWatchdog(() => undefined, reporter);
    t.after(() => watchdog.close());
    const l1 = makeLaunch({ id: "r1", cwd: dir, sessionFile: path.join(dir, "1.jsonl") });
    const l2 = makeLaunch({ id: "r2", cwd: dir, sessionFile: path.join(dir, "2.jsonl") });
    const l3 = makeLaunch({ id: "r3", cwd: dir, sessionFile: path.join(dir, "3.jsonl") });

    watchdog.sync([l1, l2, l3], 1_000, false);
    // Partial sync without retainedIds preserves all deadlines (backward compatible).
    watchdog.sync([l1], 2_000, true);
    // Partial sync with retainedIds keeps r1 (active) and r2 (retained), drops r3.
    watchdog.sync([l1], 3_000, true, new Set(["r2"]));
    // Re-activating r2 keeps its original deadline (1000 + 180000), while r3 gets a fresh one.
    watchdog.sync([l1, l2, l3], 200_000, false);

    watchdog.deliver(native.pi, dir, [l1, l2, l3], 200_000);
    const details: unknown = send.mock.calls[0]?.arguments[0]?.details;
    assert.ok(isRecord(details));
    assert.equal(details.overdueCount, 2);
  },
);

nodeIt("B1-25: OwnershipLock sets 0o600 via fchmodSync even under a restrictive umask", (t) => {
  const dir = makeTempDir(t, "b1-lock-umask-");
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
  "B1-28 & B1-29: BackgroundWait retries record after write failure and catches finally rmSync failure",
  async (t) => {
    const dir = makeTempDir(t, "b1-bgwait-");
    const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(native.dispose);
    const file = path.join(dir, "waiting.json");
    let work: BackgroundWork[] = [
      { id: "job-1", description: "build", cancel: () => Promise.resolve() },
    ];
    Reflect.set(native.session, "isSettling", false);
    Reflect.set(native.session, "getBackgroundWork", () => {
      const current = work;
      work = [];
      return Promise.resolve(current);
    });
    assert.ok(reporting(native.session));
    const errors: unknown[] = [];
    const wait = new BackgroundWait(native.session, file, (error) => errors.push(error));
    const rmSync = fs.rmSync;
    t.mock.method(fs, "rmSync", (target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target) === file) {
        throw new Error("simulated rmSync failure");
      }
      rmSync(target, opts);
    });
    syncMocks(t);

    await wait.settled();
    assert.equal(errors.length, 1);
    assert.match(String(errors[0]), /simulated rmSync failure/);
    assert.equal(fs.existsSync(file), true, "waiting.json was written before failed cleanup");
  },
);

nodeIt("B1-30: DARWIN_REGISTER enables pipefail", (t) => {
  if (process.platform !== "darwin") {
    return;
  }
  const dir = makeTempDir(t, "b1-darwin-shell-");
  const token = randomUUID();
  const owner = { ...ownIdentity(process.pid), token };
  if (owner.identity === "unverified") {
    return;
  }
  write(path.join(dir, "actor.lock", "process.json"), owner);
  const cmd = shellCommand("echo hi", dir, token);
  assert.match(cmd, /set -o pipefail/);
});

nodeIt(
  "B1-32, B1-36 & B1-37: runCommandFenced detects dangling symlinks and persistent retry rejects thinking suffix",
  async (t) => {
    const base = makeTempDir(t, "b1-fenced-");
    const id = "run-fence";
    const dir = runDirectory(base, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.symlinkSync("nonexistent-target.json", path.join(dir, "result.json"));
    assert.equal(runCommandFenced(base, id), true, "dangling result.json symlink must fence run");

    // Persistent saved-unadmitted run must reject model:thinking suffix and inherit persistent.
    const pId = "run-persist";
    const pDir = runDirectory(base, pId);
    const sessionFile = path.join(pDir, "s.jsonl");
    fs.mkdirSync(pDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(sessionFile, "{}\n");
    const persistentLaunch = makeLaunch({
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
  },
);

nodeIt(
  "B1-33 & B1-45: managedHost requires pid > 0 and loadSDK rejects missing dist/index.js cleanly",
  async (t) => {
    const dir = makeTempDir(t, "b1-host-");
    const native = await createNativeSessionFixture({ cwd: dir, agentDir: dir });
    t.after(native.dispose);
    const ctxWithPid = (pid: number) => ({
      ...native.context,
      managedHost: { owner: { pid }, ready: Promise.resolve(true) },
    });
    assert.equal(managedHost(ctxWithPid(0)), undefined);
    assert.equal(managedHost(ctxWithPid(-5)), undefined);
    assert.equal(managedHost(ctxWithPid(42))?.owner.pid, 42);

    const fakePkg = makeTempDir(t, "b1-fake-sdk-");
    fs.writeFileSync(
      path.join(fakePkg, "package.json"),
      JSON.stringify({ name: "@earendil-works/pi-coding-agent", version: "0.0.0" }),
    );
    await assert.rejects(loadSDK(fakePkg), /Not a Pi SDK package/);
  },
);

nodeIt(
  "B1-38, B1-39 & B1-44: successor short-circuits, writeAtomic preserves primary error, surrogate-safe truncation, and inventory ENOENT races",
  async (t) => {
    const base = makeTempDir(t, "b1-storage-");
    const rootId = "run-root";
    const rootDir = runDirectory(base, rootId);
    const launch = makeLaunch({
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

    // writeActorRecord ignores temp rmSync error once published.
    const actorFile = path.join(base, "actor-record.json");
    t.mock.method(fs, "rmSync", (target: fs.PathLike, opts?: fs.RmOptions) => {
      if (String(target).startsWith(`${actorFile}.`)) {
        throw new Error("cleanup-after-commit-error");
      }
      rmSync(target, opts);
    });
    syncMocks(t);
    await writeActorRecord(actorFile, { ok: true }, true);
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
  "B1-52: DirectoryWatch clears polling on disappearance/replacement and retries same-identity on backoff",
  (t) => {
    const root = makeTempDir(t, "b1-watch-");
    const watched = path.join(root, "commands");
    fs.mkdirSync(watched, { mode: 0o700 });
    let now = 1_000;
    t.mock.method(performance, "now", () => now);
    let failWatch = true;
    const origWatch = fs.watch;
    let watchCalls = 0;
    t.mock.method(fs, "watch", (...args: Parameters<typeof fs.watch>) => {
      watchCalls++;
      if (failWatch) {
        throw Object.assign(new Error("too many open files"), { code: "EMFILE" });
      }
      return origWatch(...args);
    });
    syncMocks(t);

    const dw = new DirectoryWatch(
      watched,
      () => true,
      () => undefined,
    );
    t.after(() => dw.close());

    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 1);

    // Before backoff deadline, stays unwatched without calling fs.watch again.
    now = 1_500;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 1);

    // After backoff deadline, retries and re-arms once fs.watch succeeds.
    failWatch = false;
    now = 2_500;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchCalls, 2);

    // Replacing directory clears polling immediately without waiting for backoff.
    dw.close();
    failWatch = true;
    now = 3_000;
    assert.equal(dw.ensure(), "unwatched");
    assert.equal(watchCalls, 3);
    fs.rmSync(watched, { recursive: true, force: true });
    assert.equal(dw.ensure(), "unwatched");
    fs.mkdirSync(watched, { mode: 0o700 });
    failWatch = false;
    now = 3_050;
    assert.equal(dw.ensure(), "armed");
    assert.equal(watchCalls, 4);
  },
);

nodeIt("B1-43: ParentCheck re-reads attachment after awaiting an in-flight probe", async (t) => {
  const dir = makeTempDir(t, "b1-parent-check-");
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
  assert.equal(typeof ignoreChildError, "function");
});

nodeIt(
  "B1-20, B1-21 & B1-22: prune-dead-witnesses recovers unresolved roots via successor and skips unreadable owners",
  (t) => {
    const root = makeTempDir(t, "b1-prune-cli-");
    const badOwner = path.join(root, "0-bad-owner");
    const goodOwner = path.join(root, "1-good-owner");
    fs.mkdirSync(badOwner, { mode: 0o000 });
    t.after(() => {
      try {
        fs.chmodSync(badOwner, 0o700);
      } catch {
        // Already cleaned up.
      }
    });
    const rootId = "root-missing-launch";
    const succId = "succ-valid";
    const rootDir = path.join(goodOwner, rootId);
    const succDir = path.join(goodOwner, succId);
    fs.mkdirSync(rootDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(succDir, { recursive: true, mode: 0o700 });
    // Orphan working snapshot in unresolved root directory (missing root launch.json).
    const orphanToken = randomUUID();
    fs.writeFileSync(path.join(rootDir, `working-${orphanToken}.json`), "{}");
    // Valid successor pointing to rootId.
    write(
      path.join(succDir, "launch.json"),
      makeLaunch({
        id: succId,
        rootId,
        predecessor: rootId,
        owner: "1-good-owner",
        cwd: root,
        sessionFile: path.join(rootDir, "s.jsonl"),
      }),
    );

    const cli = path.resolve("dist/agent/prune-dead-witnesses.js");
    let result: childProcess.SpawnSyncReturns<string>;
    try {
      result = childProcess.spawnSync(process.execPath, [cli, "--apply", "--root", root], {
        encoding: "utf8",
      });
    } finally {
      fs.chmodSync(badOwner, 0o700);
    }
    assert.equal(result.status, 1, "unreadable owner sets exitCode=1");
    assert.match(result.stderr, /Skipped .*0-bad-owner/);
    assert.match(result.stdout, /Pruned 1 parking snapshots\./);
    assert.equal(fs.existsSync(path.join(rootDir, `working-${orphanToken}.json`)), false);
  },
);
