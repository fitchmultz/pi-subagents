import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { test as nodeTest, type TestContext } from "node:test";
import { childEnvironment } from "../../src/agent/actor-spawn.ts";
import type { Launch } from "../../src/agent/contracts.ts";
import { generation, handoffToken, recordWakeFailure } from "../../src/agent/generation.ts";
import { packageRoot, runtimeEntry } from "../../src/agent/host.ts";
import { awaitParkRestore } from "../../src/agent/parking.ts";
import { executeOwnerRuns } from "../../src/agent/run-controls.ts";
import { readRunState } from "../../src/agent/run-state.ts";
import {
  actor,
  ensureActor,
  ownIdentity,
  parkFailure,
  wakeActor,
} from "../../src/agent/process.ts";
import { latest, launchAt, list, successor, write } from "../../src/agent/storage.ts";
import { DirectoryWatch } from "../../src/agent/wake.ts";
import { until } from "../support/single-agent-runtime.ts";
import { fixture, parkedFixture } from "../support/agent-parking-fixture.ts";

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
    const arming = t.mock.method(DirectoryWatch.prototype, "ensure");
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
    assert.equal(arming.mock.calls[0]?.result, "armed", "the restore watch is available");
    assert.equal(watching.mock.callCount(), 0, "Darwin restore must not open a directory stream");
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
  const current = launchAt(base, launch.id, launch.owner);
  assert.equal(current.sdk, packageRoot());
  assert.equal(childEnvironment(resolved)["PI_PACKAGE_DIR"], current.sdk);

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

  write(path.join(runDir, "launch.json"), launch);
  const next = successor(base, launch, "after the pruned release");
  assert.equal(next?.sdk, current.sdk);
  assert.equal(next.entry, runtimeEntry());
});
