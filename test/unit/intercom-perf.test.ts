import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { connectOrSpawnBroker, isBrokerRunning } from "../../src/pi-intercom/broker/spawn.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { InboundDeliveryOwner } from "../../src/pi-intercom/inbound-delivery.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { formatSendReceipt } from "../../src/pi-intercom/outbound-results.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { PresenceDeduper } from "../../src/pi-intercom/transport.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { formatSessionListSections } from "../../src/pi-intercom/ui/session-format.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const BROKER_ENTRY = path.join(REPO_ROOT, "src/pi-intercom/broker/broker.ts");
const SCRATCH_ROOT = "/Volumes/Scratch";

function scratchBase(): string {
  return fs.existsSync(SCRATCH_ROOT) ? SCRATCH_ROOT : os.tmpdir();
}

function makeTempDir(t: TestContext, prefix: string): string {
  const dir = fs.mkdtempSync(path.join(scratchBase(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function isolateRuntimeDir(t: TestContext): string {
  const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
  const runtimeDir = makeTempDir(t, "ic-");
  process.env.PI_INTERCOM_RUNTIME_DIR = runtimeDir;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.PI_INTERCOM_RUNTIME_DIR;
    } else {
      process.env.PI_INTERCOM_RUNTIME_DIR = previous;
    }
  });
  return runtimeDir;
}

async function startIsolatedBroker(t: TestContext): Promise<{
  readonly runtimeDir: string;
  readonly child: ChildProcess;
}> {
  const runtimeDir = isolateRuntimeDir(t);
  const child = spawn(process.execPath, [BROKER_ENTRY], {
    env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
    stdio: ["ignore", "pipe", "pipe"],
  });
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGTERM");
      await exited;
    }
  });
  await waitFor(async () => await isBrokerRunning(), "isolated perf broker listening");
  return { runtimeDir, child };
}

function registerDisconnect(t: TestContext, client: IntercomClient): void {
  client.on("error", () => undefined);
  t.after(async () => {
    await client.disconnect().catch(() => {
      // Ignore cleanup errors for already-closed test clients.
    });
  });
}

function initGitRepo(root: string, name: string, branch = "main"): string {
  const repo = path.join(root, name);
  fs.mkdirSync(repo, { recursive: true });
  fs.writeFileSync(path.join(repo, "README.md"), "perf test\n");
  execFileSync("git", ["init", "-q", "-b", branch, repo], { stdio: "ignore" });
  execFileSync("git", ["-C", repo, "add", "."], { stdio: "ignore" });
  execFileSync(
    "git",
    [
      "-C",
      repo,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-qm",
      "init",
    ],
    { stdio: "ignore" },
  );
  return repo;
}

function installCountingWrapper(t: TestContext, dir: string, binary: string): () => number {
  const realBin = execFileSync("which", [binary], { encoding: "utf8" }).trim();
  const logFile = path.join(dir, `${binary}-calls.log`);
  const fakeBin = path.join(dir, `bin-${binary}`);
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, binary),
    `#!/bin/sh\nprintf '1\\n' >> ${JSON.stringify(logFile)}\nexec ${JSON.stringify(realBin)} "$@"\n`,
    { mode: 0o755 },
  );
  const previousPath = process.env.PATH;
  process.env.PATH = `${fakeBin}${path.delimiter}${previousPath ?? ""}`;
  t.after(() => {
    if (previousPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = previousPath;
    }
  });
  return () =>
    fs.existsSync(logFile)
      ? fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).length
      : 0;
}

nodeDescribe("Track 3 Intercom performance optimizations", () => {
  nodeIt(
    "evicts orphaned parked children with empty retained queues on main disconnect while keeping retained mail",
    async (t) => {
      await startIsolatedBroker(t);
      const observer = new IntercomClient();
      const main = new IntercomClient();
      const emptyChild = new IntercomClient();
      const retainedChild = new IntercomClient();
      for (const client of [observer, main, emptyChild, retainedChild]) {
        registerDisconnect(t, client);
      }

      const rootId = "main-evict-root";
      const emptyId = "child-evict-empty";
      const retainedId = "child-evict-retained";
      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };

      await observer.connect(
        { ...base, name: "observer", rootSessionId: "observer-root" },
        "observer-peer",
      );
      await main.connect({ ...base, name: "main-parent", rootSessionId: rootId }, rootId);
      await emptyChild.connect(
        { ...base, name: "child-empty", rootSessionId: rootId, parentSessionId: rootId },
        emptyId,
      );
      await retainedChild.connect(
        { ...base, name: "child-retained", rootSessionId: rootId, parentSessionId: rootId },
        retainedId,
      );

      assert.equal(await emptyChild.park(), true);
      assert.equal(await retainedChild.park(), true);
      await emptyChild.disconnect();
      await retainedChild.disconnect();

      // Queue one message to retainedChild so it must survive main disconnect.
      const receipt = await main.send(retainedId, { text: "must survive disconnect" });
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.queued, true);

      // Disconnect the parent main session.
      await main.disconnect();

      // Reconnect a main with the same lineage and inspect visible children.
      const reconnectedMain = new IntercomClient();
      registerDisconnect(t, reconnectedMain);
      const wakeEvent = once(reconnectedMain, "wake");
      await reconnectedMain.connect(
        { ...base, name: "main-parent", rootSessionId: rootId },
        rootId,
      );

      const sessions = await reconnectedMain.listSessions();
      const ids = new Set(sessions.map((s) => s.id));
      assert.equal(
        ids.has(emptyId),
        false,
        "orphaned parked child with 0 retained mail must be evicted",
      );
      assert.equal(ids.has(retainedId), true, "parked child with retained mail must be preserved");
      assert.deepEqual(
        await wakeEvent,
        [retainedId],
        "preserved parked child still wakes returning main",
      );
    },
  );

  nodeIt(
    "formats compact grouped list output, shortens $HOME, and folds stale idle children unless filtered by to",
    (t) => {
      const now = 2_000_000_000;
      t.mock.timers.enable({ apis: ["Date"], now });
      const home = os.homedir();
      const repoCwd = path.join(home, "Projects", "pi-subagents");
      const rootId = "lead-root";
      const make = (id: string, name: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
        id,
        name,
        cwd: repoCwd,
        model: "claude-opus-4-6",
        projectId: "proj-1",
        gitRepo: "pi-subagents",
        gitBranch: "perf/intercom",
        status: "idle",
        lastSeen: now - 5_000,
        lastIntercomActivity: 0,
        startedAt: now - 3_600_000,
        ...extra,
      });

      const sessions: SessionInfo[] = [
        make("lead0000-1", "lead", { rootSessionId: rootId }),
        make("peer1000-1", "worker-a", { status: "tool:bash", workingOn: "track 3" }),
        make("peer2000-1", "worker-b", { lastTurnError: "429 rate limit" }),
        make("kid10000-1", "kid-active", {
          rootSessionId: rootId,
          parentSessionId: rootId,
          status: "thinking",
          lastSeen: now - 30 * 60_000,
        }),
        make("kid20000-1", "kid-fresh-idle", {
          rootSessionId: rootId,
          parentSessionId: rootId,
          status: "idle",
          lastSeen: now - 2 * 60_000,
        }),
        make("kid30000-1", "kid-stale-1", {
          rootSessionId: rootId,
          parentSessionId: rootId,
          status: "idle",
          lastSeen: now - 20 * 60_000,
        }),
        make("kid40000-1", "kid-stale-2", {
          rootSessionId: rootId,
          parentSessionId: rootId,
          status: "idle",
          lastSeen: now - 45 * 60_000,
        }),
      ];

      const expanded = formatSessionListSections(sessions, "lead0000-1", { children: true });
      // Shortens $HOME to ~/ and groups same-worktree peers under one header.
      assert.match(
        expanded,
        /▸ git: pi-subagents \(perf\/intercom\) · ~\/Projects\/pi-subagents \[same cwd\]/,
      );
      assert.equal(
        expanded.split("~/Projects/pi-subagents").length - 1,
        3,
        "self + main group header + child group header (deduped across peers in each group)",
      );
      // Drops static bloat while preserving actionable cues.
      assert.doesNotMatch(
        expanded,
        /Native session cwd:|state:|last_intercom_activity:none|worker_started:|\*\*Delivery:\*\*|self target unavailable/,
      );
      assert.match(expanded, /working_on:track 3/);
      assert.match(expanded, /last_turn_error:429 rate limit/);
      // Folds stale idle children (>10m) while keeping busy and fresh idle children visible.
      assert.match(expanded, /• kid-active \(/);
      assert.match(expanded, /• kid-fresh-idle \(/);
      assert.doesNotMatch(expanded, /• kid-stale-1 \(/);
      assert.doesNotMatch(expanded, /• kid-stale-2 \(/);
      assert.match(expanded, /2 idle children unseen >10m folded/);

      // Passing `to` still finds and prints folded stale children with stale last_seen age.
      const searched = formatSessionListSections(sessions, "lead0000-1", { query: "kid-stale" });
      assert.match(searched, /• kid-stale-1 \(kid30000\).*last_seen:20m ago/);
      assert.match(searched, /• kid-stale-2 \(kid40000\).*last_seen:45m ago/);
    },
  );

  nodeIt(
    "connect-first broker startup avoids spawning /bin/ps when a healthy current broker is warm",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const wrapDir = makeTempDir(t, "ps-wrap-");
      const psCalls = installCountingWrapper(t, wrapDir, "ps");
      const client = await connectOrSpawnBroker(process.execPath, [], {
        create: () => {
          const next = new IntercomClient();
          registerDisconnect(t, next);
          return next;
        },
        connect: (next) =>
          next.connect(
            { name: "warm-peer", cwd: REPO_ROOT, model: "fixture", status: "idle" },
            "warm-peer-1",
          ),
        discard: async (next) => {
          await next.disconnect();
        },
        isCurrent: () => true,
      });
      assert.equal(client.isConnected(), true);
      assert.equal(client.sessionId, "warm-peer-1");
      assert.equal(psCalls(), 0, "warm current broker must connect directly without /bin/ps");
    },
  );

  nodeIt(
    "broker resolves exact sessionId in O(1) and devices.send skips listSessions when senderInfo is supplied",
    async (t) => {
      await startIsolatedBroker(t);
      const clients: IntercomClient[] = [];
      for (let i = 0; i < 6; i += 1) {
        const client = new IntercomClient();
        registerDisconnect(t, client);
        await client.connect(
          { name: `peer-${i}`, cwd: REPO_ROOT, model: "fixture", status: "idle" },
          `exact-peer-${i}`,
        );
        clients.push(client);
      }
      const caller = clients[0];
      assert.ok(caller);

      // Exact ID lookup returns strictly the single target session.
      const resolved = await caller.listSessions("exact-peer-4");
      assert.equal(resolved.length, 1);
      assert.equal(resolved[0]?.id, "exact-peer-4");

      // RemoteDevices.send uses explicit `from` without calling sender.listSessions().
      let listCalls = 0;
      const devices = new RemoteDevices(
        { device: "home", otherDevices: ["far"], sendTimeoutMs: 1000 },
        false,
      );
      const fakeSender = {
        sessionId: "exact-peer-0",
        listSessions: async () => {
          listCalls += 1;
          return [];
        },
      };
      const controller = new AbortController();
      controller.abort();
      await assert.rejects(
        devices.send(
          fakeSender,
          { kind: "remote", device: "far", name: "far-main", origin: "home" },
          {
            options: { text: "hello" },
            signal: controller.signal,
            from: { id: "exact-peer-0", name: "peer-0", cwd: REPO_ROOT },
          },
        ),
      );
      assert.equal(listCalls, 0, "devices.send must not call listSessions when `from` is supplied");
    },
  );

  nodeIt("PresenceDeduper.delta emits only changed fields after seeding", () => {
    const deduper = new PresenceDeduper();
    deduper.seed({
      name: "worker",
      cwd: "/repo",
      model: "claude-opus-4-6",
      status: "idle",
      projectId: "proj-1",
      gitRepo: "pi-subagents",
      gitBranch: "main",
      startedAt: 100,
      lastIntercomActivity: 0,
    });

    assert.equal(
      deduper.delta({
        name: "worker",
        cwd: "/repo",
        model: "claude-opus-4-6",
        status: "idle",
        projectId: "proj-1",
        gitRepo: "pi-subagents",
        gitBranch: "main",
        startedAt: 100,
        lastIntercomActivity: 0,
        workingOn: null,
        workingOnUpdatedAt: null,
        lastTurnError: null,
        applicationGuard: null,
      }),
      null,
      "identical presence produces null delta",
    );

    const toolDelta = deduper.delta({
      name: "worker",
      cwd: "/repo",
      model: "claude-opus-4-6",
      status: "tool:read",
      projectId: "proj-1",
      gitRepo: "pi-subagents",
      gitBranch: "main",
      startedAt: 100,
      lastIntercomActivity: 0,
      workingOn: null,
      workingOnUpdatedAt: null,
      lastTurnError: null,
      applicationGuard: null,
    });
    assert.deepEqual(toolDelta, { status: "tool:read" }, "tool boundary emits status-only delta");

    deduper.reset();
    const afterReset = deduper.delta({ name: "worker", status: "idle" });
    assert.deepEqual(
      afterReset,
      { name: "worker", status: "idle" },
      "unseeded delta sends full patch",
    );
  });

  nodeIt(
    "skips redundant git spawns on settled turns and detects branch changes natively from .git/HEAD",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-perf-");
      const repo = initGitRepo(root, "alpha", "main");
      const gitCalls = installCountingWrapper(t, root, "git");

      let piRef: ExtensionAPI | undefined;
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          piRef = pi;
        },
      });
      t.after(() => native.dispose());
      assert.ok(piRef);

      const config = loadConfig();
      const lifecycle = new IntercomLifecycle(piRef, config);
      const reporter = new BackgroundReporter(() => lifecycle.live());
      const connection = new IntercomConnection(
        lifecycle,
        config,
        {
          receipt: () => ({ error: "receipt_not_found" }),
          incoming: async () => undefined,
          parkedHistory: async () => undefined,
          wake: async () => ({ status: "failed", reason: "unused" }),
        },
        reporter,
      );
      t.after(() => connection.shutdown());

      const generation = lifecycle.start(native.context);
      assert.equal(generation, 1);
      await connection.ensure();
      const spawnsAfterConnect = gitCalls();
      assert.equal(spawnsAfterConnect, 1, "initial registration uses one git spawn");
      assert.equal(lifecycle.gitContext?.gitBranch, "main");

      // Non-forced settled refreshes with unchanged .git/HEAD spawn 0 git subprocesses.
      connection.refreshGitContext({ force: false });
      connection.refreshGitContext({ force: false });
      await delay(60);
      assert.equal(gitCalls(), spawnsAfterConnect, "unchanged .git/HEAD spawns 0 git processes");

      // Switching branch in .git/HEAD updates gitBranch natively with 0 git subprocesses!
      fs.writeFileSync(path.join(repo, ".git", "HEAD"), "ref: refs/heads/feat/native-head\n");
      connection.refreshGitContext({ force: false });
      await waitFor(
        () => lifecycle.gitContext?.gitBranch === "feat/native-head",
        "native .git/HEAD branch update",
      );
      assert.equal(
        gitCalls(),
        spawnsAfterConnect,
        "symbolic branch switch via .git/HEAD spawns 0 git processes",
      );
    },
  );

  nodeIt(
    "InboundDeliveryOwner.flush short-circuits with zero queue/lifecycle calls when journal is empty",
    async (t) => {
      const cwd = makeTempDir(t, "flush-perf-");
      let piRef: ExtensionAPI | undefined;
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          piRef = pi;
        },
      });
      t.after(() => native.dispose());
      assert.ok(piRef);

      let queuedCalls = 0;
      let liveCalls = 0;
      const delivery = new InboundDeliveryOwner(
        piRef,
        {
          generation: 1,
          deliveryMode: () => "trigger",
          live: () => {
            liveCalls += 1;
            return null;
          },
        },
        {
          size: 0,
          freshRuntime: () => undefined,
          markNative: () => undefined,
          owns: () => false,
          queued: () => {
            queuedCalls += 1;
            return [];
          },
          reconcileConsumed: () => undefined,
          reload: () => undefined,
          remember: () => undefined,
          reset: () => undefined,
          restore: function* () {
            // Empty generator.
          },
          unconsumed: () => [],
        },
        {
          syncStatus: () => undefined,
          reporter: new BackgroundReporter(() => null),
        },
      );

      assert.equal(delivery.flush(), undefined);
      assert.equal(queuedCalls, 0, "empty journal must not allocate/scan queued()");
      assert.equal(liveCalls, 0, "empty journal must not inspect lifecycle.live()");
    },
  );

  nodeIt("turn_end skips event.context.pendingMessages when journal.size is 0", async (t) => {
    const cwd = makeTempDir(t, "turn-end-perf-");
    let pendingReads = 0;
    let clearNativeCalls = 0;
    const holder: {
      ctx?: Awaited<ReturnType<typeof createNativeSessionFixture>>["context"];
    } = {};

    const native = await createNativeSessionFixture({
      cwd,
      agentDir: getPiAgentDir(),
      configure: (pi) => {
        const events = new IntercomSessionEvents(pi, {
          lifecycle: {
            agentSettled: () => undefined,
            agentStart: () => undefined,
            clear: () => undefined,
            currentSessionId: "s1",
            generation: 1,
            hasNewExplicitContextReset: () => false,
            identity: () => ({ name: "self" }),
            invalidate: () => undefined,
            live: () => holder.ctx ?? null,
            recordTurnOutcome: () => false,
            selectModel: () => undefined,
            start: () => 1,
            status: () => "idle",
            syncTurnError: () => undefined,
            toolEnd: () => undefined,
            toolStart: () => undefined,
            workingOn: undefined,
          },
          connection: {
            active: null,
            clearTimers: () => undefined,
            refreshGitContext: () => undefined,
            setWorkingOn: () => undefined,
            shutdown: async () => undefined,
            start: () => undefined,
            syncIdentity: () => undefined,
            syncModel: () => undefined,
            syncStatus: () => undefined,
          },
          delivery: {
            clearTimer: () => undefined,
            drain: async () => undefined,
            flush: () => undefined,
            redeliver: async () => undefined,
            reset: () => undefined,
            schedule: () => undefined,
            start: async () => undefined,
          },
          journal: {
            size: 0,
            clearNative: () => {
              clearNativeCalls += 1;
            },
            consume: () => undefined,
            queued: () => [],
            reconcileConsumed: () => undefined,
            reset: () => undefined,
          },
        });
        events.register();
      },
    });
    holder.ctx = native.context;
    t.after(() => native.dispose());

    await native.session.extensionRunner.emitBoundary(
      {
        type: "turn_end",
        turnIndex: 0,
        message: {
          role: "assistant",
          content: [{ type: "text", text: "ok" }],
          api: "openai-responses",
          provider: "faux",
          model: "faux-1",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: Date.now(),
        },
        toolResults: [],
        messageEntryId: "m1",
        toolResultEntryIds: [],
        outcome: "completed",
      },
      () => ({
        contextEntries: [],
        contextMessages: [],
        llmMessages: [],
        get pendingMessages() {
          pendingReads += 1;
          return [];
        },
        canContinue: false,
      }),
    );
    assert.equal(pendingReads, 0, "empty journal must not touch event.context.pendingMessages");
    assert.equal(clearNativeCalls, 0, "empty journal must skip clearNative()");
  });

  nodeIt(
    "slim send receipts drop SEND_HINT and list limit/offset gives a crisp repair hint",
    () => {
      const receipt = formatSendReceipt("worker", {
        id: "12345678-9abc-def0-1234-56789abcdef0",
        accepted: true,
        delivered: true,
      });
      assert.equal(receipt, "Message sent to worker (12345678)");
      assert.doesNotMatch(receipt, /wakes idle recipients/);

      const listLimitError = validateIntercomArguments({ action: "list", limit: 10 });
      assert.ok(listLimitError !== undefined);
      assert.equal(listLimitError.isError, true);
      assert.equal(
        listLimitError.content[0]?.text,
        'limit/offset apply only to action:"last"; use to or omit children:true to narrow list.',
      );

      const listOffsetError = validateIntercomArguments({ action: "list", offset: 5 });
      assert.ok(listOffsetError !== undefined);
      assert.equal(listOffsetError.isError, true);
      assert.match(
        listOffsetError.content[0]?.text ?? "",
        /limit\/offset apply only to action:"last"/,
      );
    },
  );
});
