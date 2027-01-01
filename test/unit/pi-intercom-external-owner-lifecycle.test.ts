import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { usageLaunch } from "../support/agent-launch.ts";
import { readJson, record, text, textAt } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { spawnHarnessProcess } from "../support/intercom-harness-fixtures.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { CompletionWatches } from "../../src/agent/completion-watches.ts";
import {
  ExternalAgentOwner,
  type ExternalNoticeDeliverer,
} from "../../src/pi-intercom/harness/agent-runs.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  parseHubToolResult,
  readLineFromSocket,
  sendHubRequest,
  waitHubInbound,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";

const cwd = text(process.env["HOME"]);

function makeOwner(
  t: TestContext,
  id: string,
  deliverNotice: ExternalNoticeDeliverer,
): ExternalAgentOwner {
  isolatedAgent(t);
  const owner = new ExternalAgentOwner({ owner: `claude-${id}`, cwd: () => cwd, deliverNotice });
  deferCleanup(t, () => owner.close());
  return owner;
}

function seedRun(owner: ExternalAgentOwner, id: string, livePid?: number): void {
  const run = path.join(owner.base, id);
  fs.mkdirSync(run, { recursive: true });
  const journal = path.join(run, "session.jsonl");
  fs.writeFileSync(journal, "");
  write(path.join(run, "launch.json"), {
    ...usageLaunch(journal),
    id,
    rootId: id,
    owner: owner.owner,
  });
  if (livePid === undefined) {
    write(path.join(run, "result.json"), {
      id,
      owner: owner.owner,
      status: "completed",
      endedAt: 2,
    });
  } else {
    write(path.join(run, "actor.lock", "process.json"), {
      ...ownIdentity(livePid),
      token: "test-actor",
    });
    fs.writeFileSync(path.join(run, "waiting.json"), "not JSON");
  }
}

nodeTest("pre-aborted external delegate and runs do not publish an owner attachment", async (t) => {
  const owner = makeOwner(t, "abort-before-attach", async () => assert.fail("unexpected delivery"));
  const signal = AbortSignal.abort(new Error("cancelled before attachment"));
  assert.match(
    textAt((await owner.delegate({ prompt: "do not launch" }, signal)).content),
    /cancelled before attachment/,
  );
  assert.equal(fs.existsSync(owner.base), false);
  fs.mkdirSync(owner.base, { recursive: true });
  assert.match(
    textAt((await owner.runs({ action: "list" }, signal)).content),
    /cancelled before attachment/,
  );
  assert.equal(fs.existsSync(path.join(owner.base, "attachment.json")), false);
});

nodeTest("external completion watches stay inside the owner's inventory", async (t) => {
  const delivered: string[] = [];
  const owner = makeOwner(t, "watch-owner", async (notice, callbacks) => {
    assert.equal(callbacks.commit(), true);
    delivered.push(notice.id);
  });
  fs.mkdirSync(owner.base, { recursive: true });
  const stats = t.mock.method(fs, "statSync");
  // An unrelated recovery tick cannot stand in for the owner's active watch.
  t.mock.method(CompletionWatches.prototype, "recover", () => false);
  syncBuiltinESMExports();
  t.after(() => {
    stats.mock.restore();
    syncBuiltinESMExports();
  });
  await owner.runs({ action: "list" });
  owner.scan();
  await setImmediate();
  seedRun(owner, "owned-completion");
  await t.waitFor(() => assert.deepEqual(delivered, ["owned-completion"]));
  const directories = new Set(stats.mock.calls.map((call) => call.arguments[0]));
  assert.ok(directories.has(owner.base), "the owner directory is checked");
  assert.ok(!directories.has(path.dirname(owner.base)), "the shared inventory is not checked");
});

nodeTest(
  "a failed async completion wake retries without another filesystem event",
  { timeout: 5000 },
  async (t) => {
    const attempted = Promise.withResolvers<undefined>();
    const first = Promise.withResolvers<undefined>();
    const retried = Promise.withResolvers<undefined>();
    let attempts = 0;
    const owner = makeOwner(t, "failed-delivery", async (_notice, callbacks) => {
      attempts += 1;
      if (attempts === 1) {
        attempted.resolve(undefined);
        await first.promise;
      } else {
        assert.equal(callbacks.commit(), true);
        retried.resolve(undefined);
      }
    });
    deferCleanup(t, () => first.resolve(undefined));
    seedRun(owner, "delivery-retry");
    owner.resumeIfPresent();
    await attempted.promise;
    owner.scan(); // Consume the already-armed rescan while the first attempt holds the notice.
    await setImmediate();
    first.reject(new Error("transient wake failure"));
    await retried.promise;
    assert.equal(attempts, 2);
  },
);

nodeTest(
  "external shutdown waits for active delivery yet never records its late receipt",
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let lateCommit: boolean | undefined;
    const owner = makeOwner(t, "delivery-close", async (_notice, callbacks) => {
      started.resolve(undefined);
      await release.promise;
      lateCommit = callbacks.commit();
    });
    deferCleanup(t, () => release.resolve(undefined));
    seedRun(owner, "late-receipt");
    owner.resumeIfPresent();
    await started.promise;
    let stopped = false;
    const closing = owner.close().then(() => {
      stopped = true;
      return stopped;
    });
    try {
      await setImmediate();
      assert.equal(stopped, false);
      assert.equal(record(readJson(path.join(owner.base, "attachment.json")))["attached"], true);
    } finally {
      release.resolve(undefined);
    }
    await closing;
    assert.equal(lateCommit, false);
    assert.equal(fs.existsSync(path.join(owner.base, "claude-receipts.json")), false);
  },
);

nodeTest(
  "corrupt receipts do not block status recovery, and corrupt waiting metadata does not block delivery",
  {
    skip: process.platform === "win32",
    timeout: 9000,
  },
  async (t) => {
    const active = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const gone = once(active, "close");
    t.after(async () => {
      active.kill("SIGKILL");
      await gone;
    });
    await once(active, "spawn");
    assert.ok(active.pid !== undefined);
    const delivered = Promise.withResolvers<string>();
    let deliveries = 0;
    const owner = makeOwner(t, "status-recovery", async (notice, callbacks) => {
      deliveries += 1;
      assert.equal(callbacks.commit(), true);
      delivered.resolve(notice.id);
    });
    const readStatus = () => readHarnessSubagentsStatus("claude", "status-recovery");
    const statusFile = harnessSubagentsStatusPath("claude", "status-recovery");
    seedRun(owner, "has-corrupt-wait", active.pid);
    seedRun(owner, "has-completion");
    const ledger = path.join(owner.base, "claude-receipts.json");
    fs.writeFileSync(ledger, "{broken");
    owner.resumeIfPresent();
    const status = await waitForValue(readStatus, 4000);
    assert.deepEqual(
      status.active.map(({ id, waiting }) => [id, waiting]),
      [["has-corrupt-wait", undefined]],
    );
    assert.equal(deliveries, 0);
    assert.equal(fs.readFileSync(ledger, "utf8"), "{broken");
    write(ledger, { version: 1, completions: [] });
    assert.equal(await delivered.promise, "has-completion");
    assert.deepEqual(readJson(ledger), { version: 1, completions: ["has-completion"] });
    fs.unlinkSync(statusFile);
    const restored = await waitForValue(readStatus, 4000);
    assert.deepEqual(restored.active, status.active);
    active.kill("SIGKILL");
    await gone;
  },
);

async function connect(t: TestContext, id: string, readHistory = false): Promise<IntercomClient> {
  const client = new IntercomClient();
  if (readHistory) {
    client.on("last_request", () => {});
  }
  deferCleanup(t, () => client.disconnect());
  await client.connect({ cwd, model: "fixture" }, id);
  return client;
}

async function startHub(t: TestContext): Promise<{ hub: ExternalHarnessHub; socket: string }> {
  isolatedAgent(t);
  await startBroker(t);
  const hub = new ExternalHarnessHub();
  deferCleanup(t, () => hub.close());
  return { hub, socket: text(await hub.start()) };
}

function manualOwnerSweep(t: TestContext): () => void {
  let sweep: (() => void) | undefined;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof interval>) => {
    if (args[1] === 5000) {
      sweep = args[0];
    }
    return interval(...args);
  });
  return () => {
    assert.ok(sweep);
    sweep();
  };
}

async function claudeHook(socket: string, sessionId: string, event: string, ownerPid?: number) {
  const request = {
    type: "hook",
    harness: "claude",
    ownerPid,
    payload: { hook_event_name: event, session_id: sessionId, cwd },
  };
  return await readLineFromSocket(socket, JSON.stringify(request), 3000);
}

nodeTest(
  "hub shutdown retires idle waiters before draining in-flight tools",
  { timeout: 8000 },
  async (t) => {
    const { hub, socket } = await startHub(t);
    const history = await connect(t, "drain-history", true);
    await claudeHook(socket, "drain-peer", "SessionStart");
    const waiter = waitHubInbound({ sessionId: "drain-peer" });
    const call = async (args: object) =>
      parseHubToolResult(
        await sendHubRequest({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args,
          context: { sessionId: "drain-peer" },
        }),
      );
    await waitForValue(
      async () =>
        textAt((await call({ action: "status" })).content).includes("Idle wake: Ready")
          ? true
          : undefined,
      2500,
    );
    const requested: Promise<unknown[]> = once(history, "last_request");
    const pending = call({ action: "last", to: "drain-history", exact: true });
    const [request] = await requested;
    const closing = hub.close();
    assert.equal(fs.existsSync(socket), false);
    assert.deepEqual(await waiter, { wake: false });
    const page = "The in-flight history page";
    history.respondLast(text(record(request)["requestId"]), {
      session: { id: "drain-history", cwd, model: "fixture" },
      entryId: "drained-entry",
      text: page,
      offset: 0,
      totalLength: page.length,
    });
    assert.match(textAt((await pending).content), /The in-flight history page/u);
    await closing;
  },
);

nodeTest(
  "ownerless resumption clears a dead recorded PID before the next liveness sweep",
  { timeout: 8000 },
  async (t) => {
    const sweep = manualOwnerSweep(t);
    const { socket } = await startHub(t);
    await claudeHook(socket, "resumed-peer", "SessionStart", 2_147_483_647);
    await claudeHook(socket, "resumed-peer", "CwdChanged");
    sweep();
    const client = await connect(t, "resumed-observer");
    const pending = waitHubInbound({ sessionId: "resumed-peer" });
    assert.equal(
      (await client.send("claude-resumed-peer", { text: "still alive" })).delivered,
      true,
    );
    const wake = await pending;
    assert.equal(wake.wake, true);
    assert.match(text(wake.text), /still alive/);
  },
);

nodeTest(
  "macOS hub probes a non-group-leader owner only once for repeated hooks",
  { skip: process.platform !== "darwin", timeout: 8000 },
  async (t) => {
    const { proc } = spawnHarnessProcess(t, ["--eval", "process.stdin.resume()"]);
    await once(proc, "spawn");
    const pid = proc.pid;
    assert.ok(pid !== undefined);
    assert.notEqual(Number(execFileSync("/bin/ps", ["-p", String(pid), "-o", "pgid="])), pid);
    const lookups = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      lookups.mock.restore();
      syncBuiltinESMExports();
    });
    const { socket } = await startHub(t);
    for (const event of ["SessionStart", "CwdChanged", "Stop"]) {
      assert.equal((await claudeHook(socket, "unqualified-owner", event, pid)).line, "{}");
    }
    const birthLookups = lookups.mock.calls.filter(
      ({ arguments: [command, args] }) =>
        command === "/bin/ps" && args?.[1] === String(pid) && args.includes("lstart="),
    );
    assert.equal(birthLookups.length, 1);
  },
);

nodeTest(
  "macOS hub batches owner sweeps and does not retire a peer whose owner changed",
  { skip: process.platform !== "darwin", timeout: 12_000 },
  async (t) => {
    const sweep = manualOwnerSweep(t);
    const { proc } = spawnHarnessProcess(t, ["--eval", "process.stdin.resume()"]);
    await once(proc, "spawn");
    const pid = proc.pid;
    assert.ok(pid !== undefined);
    const { socket } = await startHub(t);
    let releaseRoster: (() => void) | undefined;
    deferCleanup(t, () => releaseRoster?.());
    const peers = [
      ["sweep-reaped", 2_147_483_647],
      ["sweep-exited", pid],
      ["sweep-refreshed", pid],
      ["sweep-live", process.pid],
    ] as const;
    for (const [id, ownerPid] of peers) {
      assert.equal((await claudeHook(socket, id, "SessionStart", ownerPid)).line, "{}");
    }
    const observer = await connect(t, "sweep-observer");
    const roster = async () =>
      (await observer.listSessions())
        .map(({ id }) => id)
        .filter((id) => id.startsWith("claude-sweep-"));
    const all = peers.map(([id]) => `claude-${id}`);
    await waitForValue(async () => ((await roster()).length === all.length ? true : undefined));

    const execFile = childProcess.execFile;
    const rosters: string[] = [];
    t.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
      const [command, flags, , reply] = args;
      if (
        command === "/bin/ps" &&
        flags?.includes("pid=") === true &&
        typeof reply === "function"
      ) {
        rosters.push(text(flags[1]));
        releaseRoster = () => reply(null, `${pid} Z\n${process.pid} S\n`, "");
        return;
      }
      return execFile(...args);
    });
    const syncPs = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    sweep();
    sweep();
    assert.equal(syncPs.mock.callCount(), 0);
    assert.deepEqual(rosters, [`${pid},${process.pid}`]);
    assert.equal(
      (await claudeHook(socket, "sweep-refreshed", "CwdChanged", process.pid)).line,
      "{}",
    );
    assert.ok(releaseRoster);
    releaseRoster();
    releaseRoster = undefined;
    const remaining = await waitForValue(async () => {
      const visible = await roster();
      return visible.length <= 2 ? visible : undefined;
    });
    assert.deepEqual(remaining.toSorted(), ["claude-sweep-live", "claude-sweep-refreshed"]);
  },
);
