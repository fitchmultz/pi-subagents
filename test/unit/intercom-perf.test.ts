import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session as BridgeSession } from "../../src/pi-intercom/bridge-session.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { getPreviousBrokerSocketPaths } from "../../src/pi-intercom/broker/paths.ts";
import { connectOrSpawnBroker, isBrokerRunning } from "../../src/pi-intercom/broker/spawn.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { InboundDeliveryOwner } from "../../src/pi-intercom/inbound-delivery.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { formatSendReceipt } from "../../src/pi-intercom/outbound-results.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import {
  nativePeerId,
  readNativeGitHeadSnapshot,
  resolveSessionTarget,
} from "../../src/pi-intercom/session-targets.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { PresenceDeduper } from "../../src/pi-intercom/transport.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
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

  nodeIt(
    "bridge send prioritizes exact native Pi session ID over a peer using that ID as its display name",
    async (t) => {
      await startIsolatedBroker(t);
      const rawPiSessionId = "native-session-uuid-9876";
      const realTarget = new IntercomClient();
      const impostor = new IntercomClient();
      registerDisconnect(t, realTarget);
      registerDisconnect(t, impostor);

      await realTarget.connect(
        { name: "real-native-peer", cwd: REPO_ROOT, model: "fixture", status: "idle" },
        nativePeerId(rawPiSessionId),
      );
      await impostor.connect(
        { name: rawPiSessionId, cwd: REPO_ROOT, model: "fixture", status: "idle" },
        "impostor-peer-1",
      );

      const deliveredToReal: string[] = [];
      const deliveredToImpostor: string[] = [];
      const realGotMessage = once(realTarget, "message");
      realTarget.on("message", (_from: SessionInfo, message: Message) => {
        deliveredToReal.push(message.content.text);
      });
      impostor.on("message", (_from: SessionInfo, message: Message) => {
        deliveredToImpostor.push(message.content.text);
      });

      const bridge = new BridgeSession(
        {
          allowed: () => true,
          lost: () => undefined,
          retired: () => undefined,
          losses: () => 0,
        },
        {
          name: "bridge-sender",
          fingerprint256: "a".repeat(64),
          cwd: REPO_ROOT,
        },
        Date.now() + 60_000,
      );
      t.after(async () => {
        bridge.close(new Fault(410, "test_done", "test cleanup"));
        await bridge.settled();
      });

      const controller = new AbortController();
      await bridge.execute(
        { route: "POST /v1/send", to: rawPiSessionId, message: "deliver to native id" },
        {
          requestId: "req-1",
          signal: controller.signal,
          onPeer: () => undefined,
          onEmptyInboxTimeout: () => undefined,
        },
      );

      await realGotMessage;
      await impostor.listSessions(); // Socket barrier: any delivery to impostor precedes this reply.
      assert.deepEqual(deliveredToReal, ["deliver to native id"]);
      assert.deepEqual(deliveredToImpostor, []);
    },
  );

  nodeIt(
    "keeps parked children alive when one of two live mains sharing a root disconnects and evicts only after the last main leaves",
    async (t) => {
      await startIsolatedBroker(t);
      const main1 = new IntercomClient();
      const main2 = new IntercomClient();
      const child = new IntercomClient();
      for (const client of [main1, main2, child]) {
        registerDisconnect(t, client);
      }

      const rootId = "shared-root-main";
      const childId = "child-shared-root-1";
      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };

      await main1.connect({ ...base, name: "main-1", rootSessionId: rootId }, rootId);
      await main2.connect({ ...base, name: "main-2", rootSessionId: rootId }, rootId);
      assert.notEqual(
        main1.sessionId,
        main2.sessionId,
        "second live main sharing a root receives a distinct broker ID",
      );

      await child.connect(
        { ...base, name: "shared-child", rootSessionId: rootId, parentSessionId: rootId },
        childId,
      );
      assert.equal(await child.park(), true);
      await child.disconnect();

      const main1Left = once(main2, "session_left");
      await main1.disconnect();
      await main1Left;

      const visibleToMain2 = await main2.listSessions();
      assert.equal(
        visibleToMain2.some((s) => s.id === childId),
        true,
        "parked child must survive while a second live main shares its root",
      );

      // Once the last remaining live main disconnects, the empty parked child is evicted.
      await main2.disconnect();
      const main3 = new IntercomClient();
      registerDisconnect(t, main3);
      await main3.connect({ ...base, name: "main-3", rootSessionId: rootId }, rootId);
      const visibleToMain3 = await main3.listSessions();
      assert.equal(
        visibleToMain3.some((s) => s.id === childId),
        false,
        "parked child with 0 retained mail must be evicted after the last live main leaves",
      );
    },
  );

  nodeIt(
    "evicts a fenced child on close when its main already disconnected, while keeping fenced children with retained mail",
    async (t) => {
      await startIsolatedBroker(t);
      const observer = new IntercomClient();
      const main = new IntercomClient();
      const emptyFenced = new IntercomClient();
      const retainedFenced = new IntercomClient();
      for (const client of [observer, main, emptyFenced, retainedFenced]) {
        registerDisconnect(t, client);
      }

      const rootId = "fenced-orphan-root";
      const emptyId = "child-fenced-empty";
      const retainedId = "child-fenced-retained";
      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };

      await observer.connect(
        { ...base, name: "observer", rootSessionId: "obs-fenced-root" },
        "obs-fenced-peer",
      );
      await main.connect({ ...base, name: "fenced-main", rootSessionId: rootId }, rootId);
      await emptyFenced.connect(
        { ...base, name: "empty-fenced", rootSessionId: rootId, parentSessionId: rootId },
        emptyId,
      );
      await retainedFenced.connect(
        { ...base, name: "retained-fenced", rootSessionId: rootId, parentSessionId: rootId },
        retainedId,
      );

      // Both children enter `fenced` state while still connected.
      assert.equal(await emptyFenced.park(), true);
      assert.equal(await retainedFenced.park(), true);

      // Queue one message to retainedFenced before main disconnects.
      const receipt = await main.send(retainedId, { text: "keep fenced child" });
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.queued, true);

      // Main disconnects BEFORE either fenced child closes its socket.
      const mainLeft = once(observer, "session_left");
      await main.disconnect();
      await mainLeft;

      // Now both fenced children close their sockets.
      await emptyFenced.disconnect();
      await retainedFenced.disconnect();

      const returningMain = new IntercomClient();
      registerDisconnect(t, returningMain);
      const wakeEvent = once(returningMain, "wake");
      await returningMain.connect({ ...base, name: "fenced-main", rootSessionId: rootId }, rootId);

      const sessions = await returningMain.listSessions();
      const ids = new Set(sessions.map((s) => s.id));
      assert.equal(
        ids.has(emptyId),
        false,
        "fenced child with 0 retained mail must be evicted immediately when closing without a live main",
      );
      assert.equal(
        ids.has(retainedId),
        true,
        "fenced child with retained mail must remain parked for a returning main",
      );
      assert.deepEqual(await wakeEvent, [retainedId]);
    },
  );

  nodeIt(
    "warm connect-first startup still emits the legacy-namespace migration warning when a legacy broker socket is live",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const legacySocket = getPreviousBrokerSocketPaths()[0];
      assert.ok(legacySocket !== undefined);
      fs.mkdirSync(path.dirname(legacySocket), { recursive: true, mode: 0o700 });
      fs.rmSync(legacySocket, { force: true });

      const legacyServer = net.createServer();
      await new Promise<void>((resolve, reject) => {
        legacyServer.once("error", reject);
        legacyServer.listen(legacySocket, () => resolve());
      });
      t.after(async () => {
        await new Promise<void>((resolve) => {
          legacyServer.close(() => resolve());
        });
        fs.rmSync(legacySocket, { force: true });
      });

      const warnings: Array<string | undefined> = [];
      const client = await connectOrSpawnBroker(process.execPath, [], {
        create: () => {
          const next = new IntercomClient();
          registerDisconnect(t, next);
          return next;
        },
        connect: (next) =>
          next.connect(
            { name: "warm-legacy-check", cwd: REPO_ROOT, model: "fixture", status: "idle" },
            "warm-legacy-peer",
          ),
        discard: async (next) => {
          await next.disconnect();
        },
        isCurrent: () => true,
        warning: (message) => warnings.push(message),
      });
      assert.equal(client.isConnected(), true);
      assert.equal(warnings.length, 1);
      assert.match(
        warnings[0] ?? "",
        /older agent-directory Intercom broker/i,
        "warm current broker must still surface live legacy-namespace warning",
      );
    },
  );

  nodeIt(
    "forced git refresh detects git init inside a nested directory of an existing repository",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-nested-");
      const outer = initGitRepo(root, "outer-repo", "main");
      const nested = path.join(outer, "inner-repo");
      fs.mkdirSync(nested, { recursive: true });

      let piRef: ExtensionAPI | undefined;
      const native = await createNativeSessionFixture({
        cwd: nested,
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

      lifecycle.start(native.context);
      await connection.ensure();
      const outerProjectId = lifecycle.gitContext?.projectId;
      assert.equal(lifecycle.gitContext?.gitRepo, "outer-repo");
      assert.equal(lifecycle.gitContext.gitBranch, "main");
      assert.ok(outerProjectId !== undefined);

      // Initialize a new repository directly inside the nested directory.
      execFileSync("git", ["init", "-q", "-b", "nested-branch", nested], { stdio: "ignore" });
      connection.refreshGitContext({ force: true });

      await waitFor(
        () =>
          lifecycle.gitContext?.gitRepo === "inner-repo" &&
          lifecycle.gitContext.gitBranch === "nested-branch" &&
          lifecycle.gitContext.projectId !== outerProjectId,
        "forced refresh discovers newly initialized nested git repo",
      );
      assert.equal(lifecycle.gitContext.gitRepo, "inner-repo");
      assert.equal(lifecycle.gitContext.gitBranch, "nested-branch");
      assert.notEqual(lifecycle.gitContext.projectId, outerProjectId);
    },
  );

  nodeIt(
    "readNativeGitHeadSnapshot follows realpath ancestry when cwd enters a repo via a symlink inside another repo",
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeTempDir(t, "git-symlink-");
      const repoA = initGitRepo(root, "repo-a", "branch-a");
      const repoB = initGitRepo(root, "repo-b", "branch-b");
      const repoBSub = path.join(repoB, "sub");
      fs.mkdirSync(repoBSub, { recursive: true });

      const symlinkInA = path.join(repoA, "link-to-b");
      fs.symlinkSync(repoBSub, symlinkInA, "dir");

      const snapshot = await readNativeGitHeadSnapshot(symlinkInA);
      assert.ok(snapshot !== null);
      assert.equal(snapshot.headPath, path.join(fs.realpathSync(repoB), ".git", "HEAD"));
      assert.equal(snapshot.headContent?.trim(), "ref: refs/heads/branch-b");
    },
  );

  nodeIt(
    "Codex harness refreshes renamed thread titles on UserPromptSubmit/Stop while skipping redundant reads on MCP tool calls",
    { skip: process.platform === "win32" },
    async (t) => {
      const { runtimeDir } = await startIsolatedBroker(t);
      t.after(() => fs.rmSync(`${runtimeDir}-harness`, { recursive: true, force: true }));
      const tempDir = makeTempDir(t, "codex-title-");
      const codexHome = path.join(tempDir, "codex-home");
      fs.mkdirSync(codexHome, { recursive: true });
      const stateFile = path.join(tempDir, "thread-state.json");
      const readsLog = path.join(tempDir, "thread-reads.log");
      fs.writeFileSync(
        stateFile,
        JSON.stringify({ preview: "Initial prompt preview", createdAt: 1_700_000_000 }),
      );

      const fakeCodex = path.join(tempDir, "fake-codex.mjs");
      fs.writeFileSync(
        fakeCodex,
        `#!${process.execPath}
import { createInterface } from "node:readline";
import { appendFileSync, readFileSync } from "node:fs";
if (process.argv[2] !== "app-server") process.exit(1);
const stateFile = ${JSON.stringify(stateFile)};
const readsLog = ${JSON.stringify(readsLog)};
const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.id === undefined) return;
  if (req.method === "initialize") {
    process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + "\\n");
    return;
  }
  if (req.method === "thread/read") {
    appendFileSync(readsLog, "1\\n");
    const thread = JSON.parse(readFileSync(stateFile, "utf8"));
    process.stdout.write(JSON.stringify({ id: req.id, result: { thread } }) + "\\n");
    return;
  }
  process.stdout.write(JSON.stringify({ id: req.id, result: {} }) + "\\n");
});
`,
        { mode: 0o755 },
      );

      const previousCodexExe = process.env.PI_INTERCOM_CODEX_EXE;
      process.env.PI_INTERCOM_CODEX_EXE = fakeCodex;
      t.after(() => {
        if (previousCodexExe === undefined) {
          delete process.env.PI_INTERCOM_CODEX_EXE;
        } else {
          process.env.PI_INTERCOM_CODEX_EXE = previousCodexExe;
        }
      });

      const readCount = () =>
        fs.existsSync(readsLog)
          ? fs.readFileSync(readsLog, "utf8").trim().split("\n").filter(Boolean).length
          : 0;

      const hub = new ExternalHarnessHub({ config: loadConfig() });
      const controlSocket = await hub.start();
      assert.ok(controlSocket !== null);
      t.after(async () => {
        await hub.close();
      });

      const sendHook = async (payload: Record<string, unknown>) => {
        await new Promise<void>((resolve, reject) => {
          const socket = net.connect(controlSocket);
          socket.resume();
          socket.once("error", reject);
          socket.once("close", () => resolve());
          socket.write(
            `${JSON.stringify({ type: "hook", harness: "codex", payload, codexHome })}\n`,
          );
        });
      };

      const observer = new IntercomClient();
      registerDisconnect(t, observer);
      await observer.connect(
        { name: "codex-observer", cwd: REPO_ROOT, model: "fixture", status: "idle" },
        "codex-observer-1",
      );

      const threadId = "codex-thread-rename-1";
      await sendHook({
        hook_event_name: "SessionStart",
        thread_id: threadId,
        cwd: REPO_ROOT,
      });

      await waitFor(async () => {
        const peers = await observer.listSessions();
        return peers.some((peer) => peer.name === "Initial prompt preview");
      }, "initial Codex thread preview published");

      // Rename the thread in Codex app-server and trigger UserPromptSubmit.
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          name: "Renamed Codex Thread",
          preview: "Initial prompt preview",
          createdAt: 1_700_000_000,
        }),
      );
      await sendHook({
        hook_event_name: "UserPromptSubmit",
        thread_id: threadId,
        cwd: REPO_ROOT,
      });

      await waitFor(async () => {
        const peers = await observer.listSessions();
        return peers.some((peer) => peer.name === "Renamed Codex Thread");
      }, "UserPromptSubmit refreshes renamed Codex thread title");

      // Rename again and verify Stop also refreshes the title.
      fs.writeFileSync(
        stateFile,
        JSON.stringify({
          name: "Stop Renamed Thread",
          preview: "Initial prompt preview",
          createdAt: 1_700_000_000,
        }),
      );
      await sendHook({
        hook_event_name: "Stop",
        thread_id: threadId,
        cwd: REPO_ROOT,
      });

      await waitFor(async () => {
        const peers = await observer.listSessions();
        return peers.some((peer) => peer.name === "Stop Renamed Thread");
      }, "Stop refreshes renamed Codex thread title");

      // Read-only MCP tool call must skip extra thread/read once a title is already known.
      const readsBeforeTool = readCount();
      await hub.executeToolDirect({
        harness: "codex",
        tool: "intercom",
        args: { action: "status" },
        context: { threadId, cwd: REPO_ROOT, codexHome },
      });
      await delay(50);
      assert.equal(
        readCount(),
        readsBeforeTool,
        "MCP tool call skips redundant thread/read when title is already populated",
      );
    },
  );

  nodeIt(
    "broker exact-ID fast path falls back to ambiguity resolution when case-insensitive session IDs collide",
    async (t) => {
      await startIsolatedBroker(t);
      const caller = new IntercomClient();
      const upper = new IntercomClient();
      const lower = new IntercomClient();
      for (const client of [caller, upper, lower]) {
        registerDisconnect(t, client);
      }

      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };
      await caller.connect({ ...base, name: "caller" }, "caller-case-1");
      await upper.connect({ ...base, name: "upper-peer" }, "Test1234");
      await lower.connect({ ...base, name: "lower-peer" }, "test1234");

      const rowsForUpper = await caller.listSessions("Test1234");
      const resolutionUpper = resolveSessionTarget(rowsForUpper, "Test1234");
      assert.equal(resolutionUpper.status, "ambiguous");
      assert.equal(resolutionUpper.matches.length, 2);

      const rowsForLower = await caller.listSessions("test1234");
      const resolutionLower = resolveSessionTarget(rowsForLower, "test1234");
      assert.equal(resolutionLower.status, "ambiguous");
      assert.equal(resolutionLower.matches.length, 2);

      // Once the colliding peer disconnects, the remaining ID resolves in O(1) to the single match.
      const upperLeft = once(caller, "session_left");
      await upper.disconnect();
      await upperLeft;

      const uniqueRows = await caller.listSessions("test1234");
      assert.equal(uniqueRows.length, 1);
      assert.equal(uniqueRows[0]?.id, "test1234");
    },
  );

  nodeIt(
    "reassigns an in-flight wake to a surviving same-root main when the original main disconnects",
    async (t) => {
      await startIsolatedBroker(t);
      const main1 = new IntercomClient();
      const main2 = new IntercomClient();
      const child = new IntercomClient();
      for (const client of [main1, main2, child]) {
        registerDisconnect(t, client);
      }

      const rootId = "reassign-wake-root";
      const childId = "reassign-wake-child";
      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };

      const main1Wakes: string[] = [];
      const main2Wakes: string[] = [];
      const main1GotWake = new Promise<void>((resolve) => {
        main1.on("wake", (sessionId: string) => {
          main1Wakes.push(sessionId);
          resolve();
        });
      });
      const main2GotWake = new Promise<void>((resolve) => {
        main2.on("wake", (sessionId: string) => {
          main2Wakes.push(sessionId);
          resolve();
        });
      });

      await main1.connect({ ...base, name: "main-1", rootSessionId: rootId }, rootId);
      await main2.connect({ ...base, name: "main-2", rootSessionId: rootId }, rootId);
      await child.connect(
        { ...base, name: "parked-child", rootSessionId: rootId, parentSessionId: rootId },
        childId,
      );

      assert.equal(await child.park(), true);
      await child.disconnect();

      const queued = await main2.send(childId, { text: "wake me after failover" });
      assert.equal(queued.accepted, true);
      assert.equal(queued.queued, true);
      await main1GotWake;
      assert.deepEqual(main1Wakes, [childId]);
      assert.deepEqual(main2Wakes, []);

      // Original main disconnects before answering wake_result; surviving main2 must get woken.
      await main1.disconnect();
      await main2GotWake;
      assert.deepEqual(main2Wakes, [childId]);
    },
  );

  nodeIt(
    "warm connect-first startup rejects a symlinked runtime directory before connecting",
    { skip: process.platform === "win32" },
    async (t) => {
      const { runtimeDir } = await startIsolatedBroker(t);
      const linkParent = makeTempDir(t, "symlink-rt-");
      const symlinkDir = path.join(linkParent, "link");
      fs.symlinkSync(runtimeDir, symlinkDir);
      const saved = process.env.PI_INTERCOM_RUNTIME_DIR;
      process.env.PI_INTERCOM_RUNTIME_DIR = symlinkDir;
      t.after(() => {
        if (saved === undefined) {
          delete process.env.PI_INTERCOM_RUNTIME_DIR;
        } else {
          process.env.PI_INTERCOM_RUNTIME_DIR = saved;
        }
      });

      let connectCalls = 0;
      await assert.rejects(
        connectOrSpawnBroker(process.execPath, [], {
          create: () => {
            const next = new IntercomClient();
            registerDisconnect(t, next);
            return next;
          },
          connect: async (next) => {
            connectCalls += 1;
            await next.connect(
              { name: "symlink-probe", cwd: REPO_ROOT, model: "fixture", status: "idle" },
              "symlink-probe-1",
            );
          },
          isCurrent: () => true,
          discard: async (next) => {
            await next.disconnect().catch(() => undefined);
          },
        }),
        { message: `Unsafe intercom socket directory: ${symlinkDir}` },
      );
      assert.equal(connectCalls, 0);
    },
  );
});
