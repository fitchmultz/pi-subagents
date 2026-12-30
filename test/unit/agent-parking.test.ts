import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { generation, handoffToken, recordWakeFailure } from "../../src/agent/generation.ts";
import { loadSDK, packageRoot, runtimeEntry, type WorkingState } from "../../src/agent/host.ts";
import { awaitParkRestore, ParkedChildren, Parking } from "../../src/agent/parking.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { pendingActorReset, readRunState } from "../../src/agent/run-state.ts";
import {
  actor,
  ensureActor,
  ownIdentity,
  parkFailure,
  pruneParkingSnapshots,
  wakeActor,
} from "../../src/agent/process.ts";
import {
  enqueue,
  latest,
  launchAt,
  list,
  ownerDirectory,
  successor,
  write,
} from "../../src/agent/storage.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { until } from "../support/single-agent-runtime.ts";

function fixture(t: TestContext) {
  const agentDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "child-parking-")));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  const cwd = path.join(agentDir, "worktree");
  const base = ownerDirectory(agentDir, "parent");
  const runDir = path.join(base, "run");
  fs.mkdirSync(cwd);
  fs.mkdirSync(runDir, { recursive: true });
  const launch = { ...usageLaunch(path.join(runDir, "child.jsonl")), agentDir, cwd };
  return { agentDir, base, cwd, launch, runDir };
}

function resume(base: string, launch: Launch, persistent = false, signal?: AbortSignal) {
  return executeOwnerRuns(
    {
      base,
      owner: launch.owner,
      shutdown: new AbortController().signal,
      scanCompletions: () => undefined,
      report: () => undefined,
    },
    { action: "continue", id: launch.id, prompt: "next task", persistent },
    signal,
  );
}

function parkedFixture(
  dir: string,
  launch: Launch,
  { bytes = 4096, ageMs = 0, settled = true, malformedResult = false } = {},
) {
  const token = "parked-generation";
  const authority = path.join(dir, "parked.json");
  const state = path.join(dir, `working-${token}.json`);
  const now = Date.now();
  // Maintenance uses snapshot metadata; it must not load this payload.
  fs.writeFileSync(state, Buffer.alloc(bytes));
  fs.utimesSync(state, now / 1000, (now - ageMs) / 1000);
  write(authority, {
    token,
    cwd: launch.cwd,
    state,
    digest: "digest",
    sessionId: launch.sessionId,
    leafId: null,
  });
  write(path.join(dir, "launch.json"), launch);
  if (malformedResult) {
    write(path.join(dir, "result.json"), {});
  } else if (settled) {
    write(path.join(dir, "result.json"), {
      id: launch.id,
      owner: launch.owner,
      status: "completed",
      endedAt: now,
    });
  }
  return { authority, state, token };
}

nodeTest(
  "parked lookup skips damaged and foreign siblings and stops at the matching run",
  async (t) => {
    const { base, launch, runDir } = fixture(t);
    const file = path.join(runDir, "launch.json");
    const peer = nativePeerId(launch.sessionId);
    const children = new ParkedChildren(() => ({ base, owner: launch.owner }), t.signal);
    const sibling = (id: string) => path.join(base, id, "launch.json");
    const unusedSDK = path.join(base, "unused-sdk");
    const last = sibling("z-later");
    fs.mkdirSync(path.dirname(sibling("a-broken")));
    fs.writeFileSync(sibling("a-broken"), "{broken");
    write(sibling("b-foreign"), { ...launch, id: "b-foreign", owner: "another-owner" });
    write(sibling("c-mismatch"), launch);
    write(sibling("d-unrelated"), {
      ...launch,
      id: "d-unrelated",
      sessionId: "other-session",
      sdk: unusedSDK,
    });
    write(last, { ...launch, id: "z-later" });
    write(file, launch);
    const open = t.mock.method(fs, "openSync");
    const readFile = t.mock.method(fs, "readFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    assert.equal(await children.history(peer), undefined);
    const wake = await children.wake(peer);
    assert.equal(wake.status, "failed");
    assert.match(wake.reason, /No parked working state for this configuration/);
    assert.ok(open.mock.calls.some(({ arguments: [name] }) => name === file));
    assert.ok(!open.mock.calls.some(({ arguments: [name] }) => name === last));
    assert.ok(
      !readFile.mock.calls.some(
        ({ arguments: [name] }) => name === path.join(unusedSDK, "package.json"),
      ),
    );

    write(file, { ...launch, prompt: 1 });
    await assert.rejects(children.history(peer), /prompt/);
  },
);

nodeTest("parked history only loads the SDK when the parked authority exists", async (t) => {
  const { base, launch, runDir } = fixture(t);
  const sdk = packageRoot();
  write(path.join(runDir, "launch.json"), { ...launch, sdk });
  const children = new ParkedChildren(() => ({ base, owner: launch.owner }), t.signal);
  const peer = nativePeerId(launch.sessionId);
  const readFile = t.mock.method(fs, "readFileSync");
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  assert.equal(await children.history(peer), undefined);
  assert.ok(
    !readFile.mock.calls.some(({ arguments: [name] }) => name === path.join(sdk, "package.json")),
  );

  fs.writeFileSync(path.join(runDir, "parked.json"), "{broken");
  await assert.rejects(children.history(peer), /Invalid JSON file .*parked\.json/);
});

nodeTest("parked history follows the saved leaf's branch in root-to-leaf order", async (t) => {
  const sdkRoot = packageRoot();
  const sdk = await loadSDK(sdkRoot);
  if (!sdk.writeWorkingSession) {
    t.skip("native working-session parking requires Fitch Pi");
    return;
  }
  const { agentDir, base, cwd, runDir } = fixture(t);
  const manager = sdk.SessionManager.create(cwd, runDir);
  const native = await createNativeSessionFixture({ cwd, agentDir, sessionManager: manager });
  t.after(() => native.dispose());
  const initialBranch = manager.getBranch().map(({ id }) => id);
  const root = manager.appendMessage({ role: "user", content: "Root", timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Discarded branch"));
  manager.branch(root);
  const middle = manager.appendMessage(fauxAssistantMessage("Retained branch"));
  const leaf = manager.appendMessage({ role: "user", content: "Leaf", timestamp: 2 });
  const sessionFile = manager.getSessionFile();
  assert.ok(sessionFile !== undefined);
  const launch = {
    ...usageLaunch(sessionFile),
    agentDir,
    cwd,
    sdk: sdkRoot,
    sessionId: manager.getSessionId(),
  };
  const token = "captured-branch";
  const state = path.join(runDir, `working-${token}.json`);
  const canCapture = (
    session: object,
  ): session is {
    readonly acquireWorkingSession: (options: {
      boundary: "settled";
      entries: "journal";
    }) => Promise<{
      readonly state: WorkingState;
      readonly release: () => Promise<void>;
    }>;
  } => "acquireWorkingSession" in session && typeof session.acquireWorkingSession === "function";
  assert.ok(canCapture(native.session));
  const hold = await native.session.acquireWorkingSession({
    boundary: "settled",
    entries: "journal",
  });
  try {
    sdk.writeWorkingSession(state, hold.state);
  } finally {
    await hold.release();
  }
  write(path.join(runDir, "launch.json"), launch);
  write(path.join(runDir, "parked.json"), {
    token,
    cwd,
    state,
    sessionId: launch.sessionId,
    leafId: leaf,
    digest: createHash("sha256").update(fs.readFileSync(state)).digest("hex"),
  });
  const children = new ParkedChildren(() => ({ base, owner: launch.owner }), t.signal);
  const history = await children.history(nativePeerId(launch.sessionId));
  assert.ok(history);
  assert.deepEqual(
    history.getBranch().map(({ id }) => id),
    [...initialBranch, root, middle, leaf],
  );
});

nodeTest("pruning retires a stale parking marker with no working files", (t) => {
  const { base, launch, runDir } = fixture(t);
  const token = "stale-marker";
  write(path.join(runDir, "actor.lock", "process.json"), {
    pid: 1234,
    token,
    identity: "unverified",
  });
  write(path.join(runDir, `exit-${token}.json`), {
    pid: 1234,
    code: 0,
    signal: null,
    at: Date.now(),
  });
  const marker = path.join(runDir, "actor.lock", "parking.json");
  write(marker, {});
  assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 0);
  assert.equal(fs.existsSync(marker), false);
});

nodeTest(
  "pruning withdraws parked authority first and reopens the unchanged native journal",
  async (t) => {
    const { agentDir, base, cwd, runDir } = fixture(t);
    const sdk = await loadSDK(packageRoot());
    const manager = sdk.SessionManager.create(cwd, runDir);
    manager.appendMessage({
      role: "assistant",
      content: [],
      api: "faux",
      provider: "p",
      model: "m",
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: 1,
    });
    const file = manager.getSessionFile();
    assert.ok(file !== undefined, "expected a persisted child journal");
    const launch = { ...usageLaunch(file), agentDir, cwd, sessionId: manager.getSessionId() };
    const entries = manager.getEntries();
    const journal = fs.readFileSync(file);
    const { authority, state } = parkedFixture(runDir, launch, { ageMs: 60_000 });
    const remove = fs.rmSync;
    const removed: string[] = [];
    t.mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      if (target === state || target === authority) {
        if (target === state) {
          assert.equal(fs.existsSync(authority), false);
        }
        removed.push(target);
      }
      remove(target, options);
    });
    syncBuiltinESMExports();
    try {
      assert.equal(pruneParkingSnapshots(base, launch, { apply: true, ttlMs: 30_000 }), 1);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.deepEqual(removed, [authority, state]);
    assert.deepEqual(fs.readFileSync(file), journal);
    assert.ok(fs.existsSync(path.join(runDir, "launch.json")));
    assert.ok(fs.existsSync(path.join(runDir, "result.json")));
    const reopened = new Parking(base, launch, "generation", sdk).open();

    assert.equal(reopened.getSessionFile(), file);
    assert.equal(reopened.getSessionDir(), runDir);
    assert.deepEqual(reopened.getEntries(), entries);
  },
);

nodeTest("prunes orphaned snapshots without deleting current parking authority", (t) => {
  const { base, launch, runDir } = fixture(t);
  const { authority, state } = parkedFixture(runDir, launch);
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  fs.symlinkSync(orphan, path.join(runDir, "working-link.json"));
  assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 1);
  assert.equal(fs.existsSync(orphan), false);
  assert.ok(fs.lstatSync(path.join(runDir, "working-link.json")).isSymbolicLink());
  assert.ok(fs.existsSync(authority));
  assert.ok(fs.existsSync(state));
});

nodeTest(
  "fast between-tick turn reclaims the warm slot while journal-only entries do not",
  async (t) => {
    const sdk = await loadSDK(packageRoot());
    if (typeof sdk.writeWorkingSession !== "function") {
      t.skip("native working-session parking requires Fitch Pi");
      return;
    }
    const { agentDir, base, cwd, launch } = fixture(t);
    const older = await createNativeSessionFixture({ cwd, agentDir });
    const newer = await createNativeSessionFixture({ cwd, agentDir });
    t.after(async () => {
      await older.dispose();
      await newer.dispose();
    });
    const markerDir = path.join(agentDir, "sessions", ".agent-idle");
    const lastIdleToken = () => {
      const files = fs.readdirSync(markerDir).filter((name) => name.endsWith(".json"));
      assert.equal(files.length, 1, "one last-idle hint per owner");
      const [file] = files;
      assert.ok(file !== undefined);
      const value: unknown = JSON.parse(fs.readFileSync(path.join(markerDir, file), "utf8"));
      assert.ok(isRecord(value) && typeof value["token"] === "string");
      return value["token"];
    };
    const parkingOlder = new Parking(base, launch, "token-older", sdk);
    const parkingNewer = new Parking(base, launch, "token-newer", sdk);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(lastIdleToken(), "token-older");
    assert.equal(parkingNewer.eligible(newer.session, false), false);
    assert.equal(lastIdleToken(), "token-newer");

    // A full turn settles between runner checks, so neither busy nor !isIdle is observed.
    older.faux.setResponses([fauxAssistantMessage("FAST_TURN_DONE")]);
    await older.session.prompt("FAST_TURN", { expandPromptTemplates: false });
    assert.equal(older.session.isIdle, true);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(lastIdleToken(), "token-older", "the newly active sibling reclaims the warm slot");
    assert.equal(
      parkingNewer.eligible(newer.session, false),
      true,
      "the reclaimed warm slot displaces the newer sibling",
    );

    // A journal-only entry changes the leaf but not the conversation; it cannot reclaim.
    const newerAgain = new Parking(base, launch, "token-newer-again", sdk);
    assert.equal(newerAgain.eligible(newer.session, false), false);
    assert.equal(lastIdleToken(), "token-newer-again");
    const leaf = older.session.sessionManager.getLeafId();
    const messageCount = older.session.messages.length;
    older.session.sessionManager.appendCustomEntry("park-journal-only", { at: 1 });
    assert.notEqual(older.session.sessionManager.getLeafId(), leaf);
    assert.equal(older.session.messages.length, messageCount);
    assert.equal(parkingOlder.eligible(older.session, false), false);
    assert.equal(
      lastIdleToken(),
      "token-newer-again",
      "journal-only entry cannot steal the warm slot",
    );
    assert.equal(
      parkingOlder.eligible(older.session, false),
      true,
      "the displaced sibling still parks after the journal-only entry",
    );
  },
);

nodeTest(
  "only a dead failed wake with explicit before-open evidence can hand off parked state",
  (t) => {
    const { launch, runDir } = fixture(t);
    const parked = parkedFixture(runDir, launch);
    const failed = { pid: 1234, token: "failed" };
    const receipt = path.join(runDir, "wake-failure-failed.json");
    const ready = path.join(runDir, "ready.json");
    const handoff = (alive = false, expected = failed.token) =>
      handoffToken(generation(runDir, failed), alive, expected);
    write(ready, { token: parked.token });
    assert.equal(handoff(), undefined, "no wake failure");
    const failure = { at: Date.now(), reason: "extension failed to load" };
    write(receipt, failure);
    assert.equal(handoff(), undefined, "parked readiness alone cannot authorize handoff");
    const beforeOpen = { actorToken: failed.token, parkedToken: parked.token };
    write(receipt, { ...failure, beforeOpen, journalOpened: true });
    assert.equal(handoff(), undefined, "journal open can never hand off parked state");
    write(receipt, { ...failure, beforeOpen });
    assert.equal(handoff(), parked.token, "explicit handoff");
    assert.equal(handoff(true), undefined);
    assert.equal(handoff(false, "other"), undefined);

    // Adoption failed to remove parked.json after the waking actor published readiness.
    write(ready, { token: failed.token });
    assert.equal(handoff(), undefined, "readiness overrides even an explicit handoff");
    recordWakeFailure(runDir, failed.token, "adoption failed", {
      previous: parked.token,
      journalOpened: false,
    });
    const recorded = generation(runDir, failed).wakeFailure;
    assert.equal(recorded?.reason, "adoption failed");
    assert.equal(recorded.beforeOpen, undefined);
    assert.equal(handoff(), undefined);
  },
);

nodeTest(
  "a pending cwd move cannot wake or hand off a parked child after journal open",
  async (t) => {
    const { agentDir, base, launch, runDir } = fixture(t);
    write(path.join(base, "attachment.json"), {
      ...ownIdentity(),
      generation: "parent",
      attached: true,
    });
    const parked = parkedFixture(runDir, launch);
    write(path.join(runDir, "ready.json"), { token: parked.token });
    const next = successor(base, launch, "move", { cwd: agentDir });
    assert.ok(next);
    await assert.rejects(wakeActor(base, next), /No parked working state/);
    assert.equal(actor(base, launch), undefined);

    // A direct continuation may move. Force the native journal open to fail before readiness.
    fs.writeFileSync(launch.sessionFile, "not a session\n");
    await ensureActor(base, next);
    const failed = actor(base, launch);
    assert.ok(failed);
    await until(() => generation(runDir, failed).exit !== undefined, "failed journal actor exits");
    const failure = generation(runDir, failed).wakeFailure;
    assert.equal(failure?.journalOpened, true);
    assert.equal(failure.beforeOpen, undefined);
    assert.throws(() => parkFailure(base, next, failed), /another actor generation/);
    const published = list(base);
    await assert.rejects(resume(base, next), /another actor generation/);
    assert.deepEqual(list(base), published);
    assert.equal(fs.existsSync(path.join(base, next.id, "successor.json")), false);

    assert.throws(() => parkFailure(base, launch, failed), /another actor generation/);
    await assert.rejects(wakeActor(base, launch), /another actor generation/);
    assert.ok(fs.existsSync(parked.authority));
    assert.ok(fs.existsSync(parked.state));
  },
);

nodeTest("a ready actor that failed adoption cannot strand a queued successor", async (t) => {
  const { base, launch, runDir } = fixture(t);
  const parked = parkedFixture(runDir, launch);
  fs.writeFileSync(launch.sessionFile, "");
  const failed = { ...ownIdentity(), token: "failed" };
  write(path.join(runDir, "actor.lock/process.json"), failed);
  write(path.join(runDir, "exit-failed.json"), {
    pid: failed.pid,
    code: 1,
    signal: null,
    at: Date.now(),
  });
  write(path.join(runDir, "ready.json"), { token: failed.token });
  recordWakeFailure(runDir, failed.token, "cannot adopt", {
    previous: parked.token,
    journalOpened: false,
  });
  await assert.rejects(resume(base, launch), /another actor generation/);
  assert.deepEqual(list(base), [launch.id]);
  assert.equal(fs.existsSync(path.join(runDir, "commands")), false);
});

function restoringFixture(t: TestContext) {
  const { base, launch, runDir } = fixture(t);
  const parked = parkedFixture(runDir, launch);
  fs.writeFileSync(launch.sessionFile, "");
  const current = { ...ownIdentity(), token: "restoring" };
  const claim = path.join(runDir, "actor.lock/process.json");
  write(claim, current);
  write(path.join(runDir, "ready.json"), { token: parked.token });
  const probe = t.mock.method(process, "kill");
  const probes = () =>
    probe.mock.calls.filter(({ arguments: [pid, signal] }) => pid === current.pid && signal === 0)
      .length;
  const publishExit = () =>
    write(path.join(runDir, `exit-${current.token}.json`), {
      pid: current.pid,
      code: 1,
      signal: null,
      at: Date.now(),
    });
  return { base, launch, runDir, parked, current, claim, probes, publishExit };
}

for (const outcome of ["adopt", "exit", "cancel"] as const) {
  nodeTest(`a continuation waits for an Intercom restore: ${outcome}`, async (t) => {
    const { base, launch, runDir, parked, current, claim, probes, publishExit } =
      restoringFixture(t);
    const controller = new AbortController();
    const timeout = t.mock.method(AbortSignal, "timeout");
    const pending = resume(base, launch, false, controller.signal);
    await until(() => probes() > 0, "the continuation checks the live restore claim");
    assert.deepEqual(list(base), [launch.id]);
    if (outcome === "adopt") {
      const previous = probes();
      write(claim, {
        ...current,
        cwd: launch.cwd,
        trusted: launch.trusted,
        model: {
          provider: launch.provider,
          id: launch.model,
          api: "faux",
          compat: { supportsPersistentMode: false },
        },
        hostedDeadline: false,
      });
      write(path.join(runDir, "ready.json"), { token: current.token });
      await until(() => probes() > previous, "a slow wake still owns its cut after readiness");
      assert.deepEqual(list(base), [launch.id]);
      fs.unlinkSync(parked.authority);
      await pending;
      assert.deepEqual(
        timeout.mock.calls.map((call) => call.arguments),
        [[60_000]],
      );
      assert.equal(list(base).length, 2);
      assert.equal(actor(base, launch)?.token, current.token);
      return;
    }
    if (outcome === "exit") {
      // No failure receipt authorizes handing the old cut to another worker.
      publishExit();
      await assert.rejects(pending, /another actor generation/);
    } else {
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    }
    assert.deepEqual(list(base), [launch.id]);
    assert.equal(fs.existsSync(path.join(runDir, "successor.json")), false);
    assert.equal(fs.existsSync(path.join(runDir, "commands")), false);
  });
}

nodeTest("a hung startup releases the continuation lock without disturbing the wake", async (t) => {
  // An awaited startup hook keeps this live claim and the previous cut, without readiness.
  const { base, launch, runDir, parked, current, probes } = restoringFixture(t);
  const authority = fs.readFileSync(parked.authority);
  const snapshot = fs.readFileSync(parked.state);
  const budgets: AbortController[] = [];
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 60_000);
    const budget = new AbortController();
    budgets.push(budget);
    return budget.signal;
  });
  const second = new AbortController();
  const expired = assert.rejects(resume(base, launch, false, t.signal), {
    message: "The child is still restoring its parked state. No continuation was launched.",
  });
  await until(() => probes() > 0, "the first request observes the hung startup");
  const cancelled = new Error("caller cancelled the retry");
  const queued = assert.rejects(
    resume(base, launch, false, second.signal),
    (error) => error === cancelled,
  );
  const budget = budgets[0];
  assert.ok(budget);
  const previous = probes();
  budget.abort(new DOMException("expired", "TimeoutError"));
  await expired;
  await until(
    () => budgets.length === 2 && probes() > previous,
    "the queued retry acquires the same successor lock and observes the wake",
  );
  const retryBudget = budgets[1];
  assert.ok(retryBudget);
  second.abort(cancelled);
  retryBudget.abort(new DOMException("expired", "TimeoutError"));
  await queued;
  assert.equal(actor(base, launch)?.token, current.token);
  assert.deepEqual(fs.readFileSync(parked.authority), authority);
  assert.deepEqual(fs.readFileSync(parked.state), snapshot);
  assert.deepEqual(list(base), [launch.id]);
  assert.equal(fs.existsSync(path.join(runDir, "successor.json")), false);
  assert.equal(fs.existsSync(path.join(runDir, "commands")), false);
  assert.equal(fs.existsSync(path.join(runDir, `stopping-${current.token}.json`)), false);
});

nodeTest("an exit receipt during the final live probe wins over an expired budget", async (t) => {
  const { base, launch, runDir, parked, current, probes, publishExit } = restoringFixture(t);
  recordWakeFailure(runDir, current.token, "startup failed", {
    previous: parked.token,
    journalOpened: false,
  });
  const pending = awaitParkRestore(base, launch, t.signal, AbortSignal.abort());
  // The probe has checked for an exit and found the live test PID. Publish before it resumes.
  assert.equal(probes(), 1);
  publishExit();
  assert.equal(await pending, parked.token);
});

nodeTest("a new wake cannot invalidate the dead wake's already observed handoff", async (t) => {
  const { base, launch, runDir, parked, current, claim, publishExit } = restoringFixture(t);
  recordWakeFailure(runDir, current.token, "startup failed", {
    previous: parked.token,
    journalOpened: false,
  });
  publishExit();
  const receipt = path.join(runDir, `wake-failure-${current.token}.json`);
  const replacement = { ...current, token: "replacement-wake" };
  const open = fs.openSync;
  let reads = 0;
  t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
    const fd = open(...args);
    // Publish the new claim after the post-probe snapshot has opened the old handoff.
    if (args[0] === receipt && ++reads === 2) {
      write(claim, replacement);
    }
    return fd;
  });
  syncBuiltinESMExports();
  try {
    assert.equal(await awaitParkRestore(base, launch, t.signal, AbortSignal.abort()), parked.token);
    assert.equal(actor(base, launch)?.token, replacement.token);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

nodeTest("slow preflight cannot time out a dead wake's valid handoff", async (t) => {
  const { base, launch, runDir, parked, current, publishExit } = restoringFixture(t);
  const saved = generation(runDir, current).parked;
  assert.ok(saved);
  // A pending project move preflights the journal on both hosts. The failed wake
  // never opened it and left its claim and exact handoff on disk.
  write(parked.authority, { ...saved, cwd: launch.agentDir });
  recordWakeFailure(runDir, current.token, "startup failed", {
    previous: parked.token,
    journalOpened: false,
  });
  publishExit();
  write(launch.sessionFile, {
    type: "session",
    version: 3,
    id: launch.sessionId,
    timestamp: new Date().toISOString(),
    cwd: launch.cwd,
  });
  const extensions = path.join(launch.agentDir, "extensions");
  fs.mkdirSync(extensions);
  fs.writeFileSync(
    path.join(extensions, "offline.js"),
    `
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
export default function fixture(pi) {
  const provider = fauxProvider({provider: "p", models: [{id: "selected", reasoning: false}]});
  provider.setResponses([fauxAssistantMessage("continued")]);
  pi.registerProvider(provider.provider);
}
`,
  );
  const attachment = path.join(base, "attachment.json");
  const owner = { ...ownIdentity(), generation: "parent" };
  write(attachment, { ...owner, attached: true });
  const budget = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => budget.signal);
  const open = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (...args: Parameters<typeof open>) => {
    const stream = open(...args);
    if (args[0] === launch.sessionFile) {
      stream.once("open", () => budget.abort(new DOMException("expired", "TimeoutError")));
    }
    return stream;
  });
  syncBuiltinESMExports();
  try {
    await resume(base, launch);
    assert.equal(budget.signal.aborted, true);
    const next = latest(base, launch);
    assert.notEqual(next.id, launch.id);
    await until(() => readRunState(base, next).kind === "settled", "the replacement completes");
    const state = readRunState(base, next);
    assert.ok(state.kind === "settled");
    assert.equal(state.result.status, "completed", state.result.error);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    write(attachment, { ...owner, attached: false });
    const worker = actor(base, launch);
    if (worker && worker.token !== current.token) {
      await until(() => generation(runDir, worker).exit !== undefined, "the replacement exits");
    }
  }
});

nodeTest(
  "waiting for an external restoring actor never runs synchronous ps",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { base, launch, runDir } = fixture(t);
    parkedFixture(runDir, launch);
    fs.writeFileSync(launch.sessionFile, "");
    const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], {
      detached: true,
      stdio: ["pipe", "ignore", "ignore"],
    });
    await once(child, "spawn");
    const exited = once(child, "exit");
    t.after(async () => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
      child.stdin.end();
      await exited;
    });
    assert.ok(child.pid !== undefined);
    const current = { ...ownIdentity(child.pid), token: "restoring" };
    assert.notEqual(current.identity, "unverified");
    write(path.join(runDir, "actor.lock/process.json"), current);
    const blocking = t.mock.method(childProcess, "execFileSync");
    const observing = t.mock.method(childProcess, "execFile");
    const watching = t.mock.method(fs, "watch");
    syncBuiltinESMExports();
    const controller = new AbortController();
    const pending = resume(base, launch, false, controller.signal);
    try {
      await until(
        () => observing.mock.callCount() + blocking.mock.callCount() >= 2,
        "the continuation rechecks the live claim",
      );
    } finally {
      controller.abort();
      await assert.rejects(pending, { name: "AbortError" });
    }
    assert.equal(blocking.mock.callCount(), 0);
    assert.ok(watching.mock.calls.some(({ arguments: [directory] }) => directory === runDir));
    assert.deepEqual(list(base), [launch.id]);
  },
);

for (const parking of [false, true]) {
  nodeTest(
    `a ready pre-persistent resident refuses persistent mode (parking: ${parking})`,
    async (t) => {
      const { base, launch, runDir } = fixture(t);
      fs.writeFileSync(launch.sessionFile, "");
      write(path.join(runDir, "launch.json"), launch);
      write(path.join(runDir, "result.json"), {
        id: launch.id,
        owner: launch.owner,
        status: "completed",
        endedAt: Date.now(),
      });
      write(path.join(runDir, "actor.lock/process.json"), {
        ...ownIdentity(),
        token: "old",
        cwd: launch.cwd,
      });
      write(path.join(runDir, "ready.json"), { token: "old" });
      if (parking) {
        write(path.join(runDir, "actor.lock/parking.json"), {});
      }
      await assert.rejects(resume(base, launch, true), /resident child.*persistent mode support/);
      assert.deepEqual(list(base), [launch.id]);
      assert.equal(fs.existsSync(path.join(runDir, "successor.json")), false);
      assert.equal(fs.existsSync(path.join(runDir, "commands")), false);
    },
  );
}

nodeTest(
  "a settled startup failure cannot turn an unadmitted move into a same-project wake",
  async (t) => {
    const { agentDir, base, launch, runDir } = fixture(t);
    parkedFixture(runDir, launch);
    const move = successor(base, launch, "move", { cwd: agentDir });
    assert.ok(move);
    write(path.join(base, move.id, "result.json"), {
      id: move.id,
      owner: move.owner,
      status: "failed",
      endedAt: Date.now(),
    });
    const retry = successor(base, move, "retry");
    assert.ok(retry);
    const sdk = await loadSDK(packageRoot());
    fs.writeFileSync(
      launch.sessionFile,
      JSON.stringify({
        type: "session",
        version: 3,
        id: launch.sessionId,
        timestamp: new Date().toISOString(),
        cwd: launch.cwd,
      }) + "\n",
    );
    assert.equal(pendingActorReset(base, move), true);
    assert.equal(pendingActorReset(base, retry), true);
    await assert.rejects(wakeActor(base, retry), /No parked working state/);
    const parking = new Parking(base, retry, "retry", sdk);
    assert.equal(parking.open().getCwd(), agentDir);
    assert.equal(parking.saved, undefined);
  },
);

nodeTest("a pruned host release is replaced before wake and successor publication", (t) => {
  const { base, launch, runDir } = fixture(t);
  launch.sdk = path.join(runDir, "pruned-sdk");
  launch.entry = path.join(runDir, "retired-entry.js");
  write(path.join(runDir, "launch.json"), launch);
  assert.equal(launchAt(base, launch.id, launch.owner).sdk, packageRoot());
  const next = successor(base, launch, "next");
  assert.equal(next?.sdk, packageRoot());
  assert.equal(next.entry, runtimeEntry());
});

nodeTest("runner captures parked authority before launch lookup and SDK rollover", (t) => {
  const { base, launch, runDir } = fixture(t);
  write(path.join(base, "attachment.json"), {
    ...ownIdentity(),
    generation: "parent",
    attached: true,
  });
  launch.sdk = path.join(runDir, "release");
  fs.symlinkSync(packageRoot(), launch.sdk, "dir");
  const parked = parkedFixture(runDir, launch);
  const resolved = launchAt(base, launch.id, launch.owner);
  const inherited = childEnvironment(resolved);
  assert.equal(inherited["PI_PACKAGE_DIR"], launch.sdk);
  fs.unlinkSync(launch.sdk);
  assert.equal(childEnvironment(resolved)["PI_PACKAGE_DIR"], packageRoot());

  const runner = fileURLToPath(new URL("../../dist/agent/runner.js", import.meta.url));
  const failedWake = (token: string) => {
    const result = spawnSync(process.execPath, [runner, base, launch.rootId, token, launch.id], {
      env: inherited,
      cwd: launch.cwd,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.equal(result.status, 1, result.stderr);
    const failure = generation(runDir, { token, pid: result.pid }).wakeFailure;
    assert.deepEqual(failure?.beforeOpen, { actorToken: token, parkedToken: parked.token });
    return failure.reason;
  };
  // This deliberately unusable snapshot is reached only after the SDK is loaded.
  assert.match(failedWake("pruned"), /needs the Pi fork|not this child's saved generation/);
  fs.unlinkSync(path.join(runDir, "launch.json"));
  assert.match(failedWake("missing-launch"), /Missing saved launch/);
  assert.ok(fs.existsSync(parked.authority));
});

nodeTest("adopting a journal removes orphaned snapshots in the actor directory", async (t) => {
  const { base, launch, runDir } = fixture(t);
  const sdk = await loadSDK(packageRoot());
  const manager = sdk.SessionManager.create(launch.cwd, runDir);
  const file = manager.getSessionFile();
  assert.ok(file !== undefined);
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  const parking = new Parking(base, { ...launch, sessionFile: file }, "generation", sdk);
  assert.equal(parking.preservesParkedCut, true);
  parking.open();
  assert.equal(parking.preservesParkedCut, false);
  parking.adopt();
  assert.equal(fs.existsSync(orphan), false);
});

const dayMs = 24 * 60 * 60_000;
for (const condition of [
  "fresh",
  "unsettled",
  "malformed-result",
  "live",
  "pending",
  "parking",
  "successor",
]) {
  nodeTest(`preserves a ${condition} parked snapshot`, (t) => {
    const { base, launch, runDir } = fixture(t);
    const { authority, state, token } = parkedFixture(runDir, launch, {
      ageMs: condition === "fresh" ? dayMs / 2 : 2 * dayMs,
      settled: condition !== "unsettled",
      malformedResult: condition === "malformed-result",
    });
    if (condition === "live") {
      write(path.join(runDir, "actor.lock", "process.json"), { ...ownIdentity(), token });
    } else if (condition === "pending") {
      enqueue(base, launch, { action: "steer", prompt: "Queued guidance" });
    } else if (condition === "parking") {
      write(path.join(runDir, "actor.lock", "parking.json"), {});
    } else if (condition === "successor") {
      const id = "next";
      write(path.join(base, id, "launch.json"), { ...launch, id });
      write(path.join(runDir, "successor.json"), { id });
    }
    assert.equal(pruneParkingSnapshots(base, launch, { apply: true }), 0);
    assert.ok(fs.existsSync(authority));
    assert.ok(fs.existsSync(state));
  });
}

nodeTest("maintenance CLI reclaims a fresh oversized snapshot left by a closed actor", (t) => {
  const { base, launch, runDir } = fixture(t);
  const { authority, state, token } = parkedFixture(runDir, launch, { bytes: 2 * 1024 ** 2 + 1 });
  const marker = path.join(runDir, "actor.lock", "parking.json");
  const pid = 1;
  write(path.join(runDir, "actor.lock", "process.json"), { pid, token, identity: "unverified" });
  write(path.join(runDir, `exit-${token}.json`), { pid, code: 0, signal: null, at: Date.now() });
  write(marker, {});
  const orphan = path.join(runDir, "working-orphan.json");
  write(orphan, {});
  const cli = fileURLToPath(new URL("../../dist/agent/prune-dead-witnesses.js", import.meta.url));
  const run = (mode: string) =>
    execFileSync(process.execPath, [cli, "--root", path.dirname(base), mode], {
      encoding: "utf8",
    }).trim();
  const candidates = [authority, state, marker, orphan];
  assert.match(run("--dry-run"), /Would prune 2 parking snapshots\.$/);
  assert.ok(candidates.every(fs.existsSync));
  const inaccessible = path.join(base, "disappearing-run");
  fs.mkdirSync(inaccessible);
  // Replace the directory after enumeration so probing its launch really raises ENOTDIR.
  const preload = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readdirSync;
    fs.readdirSync = (dir, options) => {
      const entries = read(dir, options);
      if (dir === ${JSON.stringify(base)}) {
        fs.rmdirSync(${JSON.stringify(inaccessible)});
        fs.writeFileSync(${JSON.stringify(inaccessible)}, "");
      }
      return entries;
    };
    syncBuiltinESMExports();
  `;
  const applied = spawnSync(
    process.execPath,
    [
      `--import=data:text/javascript,${encodeURIComponent(preload)}`,
      cli,
      "--root",
      path.dirname(base),
      "--apply",
    ],
    { encoding: "utf8" },
  );
  assert.equal(applied.status, 1);
  assert.match(applied.stderr, /Skipped .*disappearing-run: ENOTDIR/);
  assert.match(applied.stdout.trim(), /Pruned 2 parking snapshots\.$/);
  assert.ok(candidates.every((file) => !fs.existsSync(file)));
});
