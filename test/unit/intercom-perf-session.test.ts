import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { hash } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { ParkedSessions, type ParkablePeer } from "../../src/pi-intercom/broker/parked.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import intercom from "../../src/pi-intercom/index.ts";
import { readNativeGitHeadSnapshot } from "../../src/pi-intercom/session-targets.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { formatSessionListSections } from "../../src/pi-intercom/ui/session-format.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  REPO_ROOT,
  makeTempDir,
  startIsolatedBroker,
  registerDisconnect,
  installCountingWrapper,
  connectionFixture,
} from "../support/intercom-perf.ts";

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

async function connectGitSession(t: TestContext, repo: string) {
  const { native, lifecycle, connection, generation } = await connectionFixture(t, repo);
  connection.start(native.context, generation);
  await waitFor(() => lifecycle.snapshot().connected, "eager registration");
  const client = connection.active;
  assert.ok(client);
  const row = (await client.listSessions()).find((session) => session.id === client.sessionId);
  assert.ok(row);
  const refresh = async (force = false) => {
    connection.refreshGitContext({ force });
    await connection.syncGitContextIfCwdChanged(native.context);
  };
  return {
    connection,
    lifecycle,
    row,
    refresh,
    sync: () => connection.syncGitContextIfCwdChanged(native.context),
    client,
  };
}

nodeDescribe("Intercom session and presence performance", () => {
  nodeIt(
    "/peers reports live work without sending a message or starting a model turn",
    async (t) => {
      await startIsolatedBroker(t);
      const cwd = makeTempDir(t, "peers-");
      const peer = new IntercomClient();
      registerDisconnect(t, peer);
      await peer.connect(
        {
          name: "audit",
          cwd,
          model: "fixture",
          status: "working",
          workingOn: "Reviewing the cache",
        },
        "fixture-peer",
      );
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: intercom,
      });
      try {
        const before = native.session.sessionManager.getLeafId();
        const log = t.mock.method(console, "log", () => undefined);
        await native.session.prompt("/peers");
        assert.equal(native.faux.state.callCount, 0);
        assert.equal(log.mock.callCount(), 1);
        assert.match(
          String(log.mock.calls[0]?.arguments[0]),
          /audit · working · Reviewing the cache/u,
        );
        assert.equal(native.session.sessionManager.getLeafId(), before);
      } finally {
        await native.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
        await native.dispose();
      }
    },
  );

  nodeIt(
    "preserves parked children during main reload grace window and evicts empty orphans after TTL expiry",
    async (t) => {
      // 1. Live broker: immediate main disconnect preserves parked children for sibling mail + returning main.
      await startIsolatedBroker(t);
      const sibling = new IntercomClient();
      const main = new IntercomClient();
      const child = new IntercomClient();
      for (const client of [sibling, main, child]) {
        registerDisconnect(t, client);
      }

      const rootId = "main-reload-root";
      const childId = "child-reload-keep";
      const base = { cwd: REPO_ROOT, model: "fixture", status: "idle" };

      await main.connect({ ...base, name: "main-parent", rootSessionId: rootId }, rootId);
      await sibling.connect(
        { ...base, name: "sibling-peer", rootSessionId: rootId, parentSessionId: rootId },
        "sibling-peer-id",
      );
      await child.connect(
        { ...base, name: "child-parked", rootSessionId: rootId, parentSessionId: rootId },
        childId,
      );

      assert.equal(await child.park(), true);
      await child.disconnect();

      const mainLeft = once(sibling, "session_left");
      await main.disconnect();
      await mainLeft;

      // Sibling queues mail while parent main is briefly disconnected (e.g. /reload).
      const receipt = await sibling.send(childId, { text: "reload retained wake" });
      assert.equal(receipt.accepted, true);
      assert.equal(receipt.queued, true);

      const returningMain = new IntercomClient();
      registerDisconnect(t, returningMain);
      const wakeEvent = once(returningMain, "wake");
      await returningMain.connect({ ...base, name: "main-parent", rootSessionId: rootId }, rootId);
      assert.deepEqual(await wakeEvent, [childId]);

      // 2. ParkedSessions TTL: empty orphans survive <10m, clear on mail/returning main, evict >=10m.
      let clock = 1_000_000;
      t.mock.method(Date, "now", () => clock);
      const liveSocket = (): net.Socket => {
        const sock = new net.Socket();
        sock.write = () => true;
        t.after(() => sock.destroy());
        return sock;
      };
      const sessions = new Map<string, ParkablePeer>();
      const parking = new ParkedSessions(sessions, () => null);
      const makePeer = (
        id: string,
        parentSessionId?: string,
      ): ParkablePeer & { readonly socket: net.Socket } => ({
        lastMessages: true,
        receiptReads: true,
        socket: liveSocket(),
        info: {
          id,
          name: id,
          cwd: REPO_ROOT,
          model: "fixture",
          status: "idle",
          lastSeen: clock,
          rootSessionId: "ttl-root",
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        },
        parking: true,
        wakeResults: true,
        wakeNotices: true,
      });

      const mainA = makePeer("ttl-main-a");
      const mainB = makePeer("ttl-main-b");
      const emptyChild = makePeer("ttl-child-empty", "ttl-root");
      const mailChild = makePeer("ttl-child-mail", "ttl-root");
      const fencedChild = makePeer("ttl-child-fenced", "ttl-root");
      for (const peer of [mainA, mainB, emptyChild, mailChild, fencedChild]) {
        sessions.set(peer.info.id, peer);
      }

      // Park emptyChild & mailChild while mains are live; fence fencedChild.
      assert.equal(parking.handle(emptyChild.socket, emptyChild.info.id, { type: "park" }), true);
      assert.equal(parking.handle(mailChild.socket, mailChild.info.id, { type: "park" }), true);
      assert.equal(parking.handle(fencedChild.socket, fencedChild.info.id, { type: "park" }), true);
      assert.equal(parking.closed(emptyChild.info.id), true);
      assert.equal(parking.closed(mailChild.info.id), true);

      // Disconnecting mainA while mainB is live must NOT start orphan countdown.
      sessions.delete(mainA.info.id);
      parking.mainDisconnected(mainA.info, mainA.socket);
      clock += 20 * 60_000;
      assert.deepEqual(parking.evictExpiredOrphans(clock), []);

      // Disconnecting last live main (mainB) starts orphan countdown on parked empty children.
      sessions.delete(mainB.info.id);
      parking.mainDisconnected(mainB.info, mainB.socket);
      // Closing fencedChild after last main left also starts its orphan countdown without immediate eviction.
      assert.equal(parking.closed(fencedChild.info.id), true);
      assert.equal(parking.nextOrphanExpiryAt(), clock + 10 * 60_000);

      // Retained mail arriving during grace period rescues mailChild from eviction.
      clock += 5 * 60_000;
      assert.deepEqual(parking.evictExpiredOrphans(clock), []);
      assert.equal(
        parking.retain(
          mailChild,
          mainA.info,
          { id: "msg-1", content: { text: "keep alive" }, timestamp: clock },
          256,
        ),
        null,
      );

      // Past 10m TTL with no intervening list: evicting before main reconnect prevents revival.
      clock += 6 * 60_000;
      const expiredIds = parking
        .evictExpiredOrphans(clock)
        .map((peer) => peer.info.id)
        .sort();
      assert.deepEqual(expiredIds, ["ttl-child-empty", "ttl-child-fenced"]);
      for (const id of expiredIds) {
        sessions.delete(id);
      }
      assert.equal(parking.nextOrphanExpiryAt(), undefined);
      // Returning main reconnects after expiry: evicted children do not reappear; mailChild wakes.
      const returnedMain = makePeer("ttl-main-returned");
      sessions.set(returnedMain.info.id, returnedMain);
      parking.registered(returnedMain.info.id);
      assert.equal(sessions.has("ttl-child-empty"), false);
      assert.equal(sessions.has("ttl-child-fenced"), false);
      assert.equal(sessions.has("ttl-child-mail"), true);
    },
  );

  nodeIt("backfills orphan deadlines for imported parked children without a live main", (t) => {
    const clock = 1_000_000;
    t.mock.method(Date, "now", () => clock);
    const sessions = new Map<string, ParkablePeer>();
    const parking = new ParkedSessions(sessions, () => null);
    const info = (id: string, parentSessionId?: string, root = "backfill-root"): SessionInfo => ({
      id,
      cwd: REPO_ROOT,
      model: "fixture",
      lastSeen: clock,
      rootSessionId: root,
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
    });
    const makePeer = (
      id: string,
      parentSessionId?: string,
      parked?: ParkablePeer["parked"],
      root?: string,
    ): ParkablePeer => ({
      socket: undefined,
      info: info(id, parentSessionId, root),
      lastMessages: true,
      receiptReads: true,
      parking: true,
      wakeResults: true,
      wakeNotices: true,
      ...(parked === undefined ? {} : { parked }),
    });
    const main = makePeer("backfill-main", undefined, undefined, "with-main-root");
    const orphan = makePeer("backfill-orphan", "backfill-root", {
      kind: "parked",
      retained: [],
      wake: { kind: "idle" },
    });
    const kept = makePeer("backfill-kept", "backfill-root", {
      kind: "parked",
      retained: [],
      wake: { kind: "idle" },
      orphanedAt: clock + 5_000,
    });
    const withMain = makePeer(
      "backfill-with-main",
      "with-main-root",
      { kind: "parked", retained: [], wake: { kind: "idle" } },
      "with-main-root",
    );
    const parkedMain = makePeer(
      "backfill-parked-main",
      undefined,
      { kind: "parked", retained: [], wake: { kind: "idle" } },
      "parked-main-root",
    );
    const mail = makePeer("backfill-mail", "backfill-root", {
      kind: "parked",
      retained: [
        {
          from: main.info,
          sender: undefined,
          size: 256,
          message: { id: "mail-1", timestamp: clock, content: { text: "kept" } },
        },
      ],
      wake: { kind: "idle" },
    });
    for (const peer of [main, orphan, kept, withMain, mail, parkedMain]) {
      sessions.set(peer.info.id, peer);
    }
    parking.backfillOrphans(clock);
    assert.equal(orphan.parked?.kind === "parked" ? orphan.parked.orphanedAt : undefined, clock);
    assert.equal(
      kept.parked?.kind === "parked" ? kept.parked.orphanedAt : undefined,
      clock + 5_000,
    );
    assert.equal(
      withMain.parked?.kind === "parked" ? withMain.parked.orphanedAt : undefined,
      undefined,
    );
    assert.equal(mail.parked?.kind === "parked" ? mail.parked.orphanedAt : undefined, undefined);
    assert.equal(
      parkedMain.parked?.kind === "parked" ? parkedMain.parked.orphanedAt : undefined,
      undefined,
    );
    assert.equal(parking.nextOrphanExpiryAt(), clock + 10 * 60_000);
    assert.deepEqual(
      parking
        .evictExpiredOrphans(clock + 10 * 60_000)
        .map((peer) => peer.info.id)
        .sort(),
      ["backfill-orphan"],
    );
    assert.deepEqual(
      parking
        .evictExpiredOrphans(clock + 10 * 60_000 + 5_000)
        .map((peer) => peer.info.id)
        .sort(),
      ["backfill-kept", "backfill-orphan"],
    );
  });

  nodeIt(
    "broker device leads reload intercom config on demand",
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeTempDir(t, "device-leads-");
      const bin = path.join(root, "bin");
      fs.mkdirSync(bin);
      const ref = "a".repeat(64);
      const response = JSON.stringify({
        version: 1,
        now: Date.now(),
        sessions: [
          {
            id: "remote-peer",
            name: "remote",
            cwd: ".",
            model: "pi",
            leadSignals: { refs: [ref], dependencies: [] },
          },
        ],
      });
      fs.writeFileSync(
        path.join(bin, "ssh"),
        `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(`${response}\n`)});\n`,
        { mode: 0o755 },
      );
      const previousPath = process.env["PATH"];
      const previousAgentDir = process.env["PI_CODING_AGENT_DIR"];
      process.env["PATH"] = `${bin}${path.delimiter}${previousPath ?? ""}`;
      process.env["PI_CODING_AGENT_DIR"] = root;
      t.after(() => {
        if (previousPath === undefined) {
          delete process.env["PATH"];
        } else {
          process.env["PATH"] = previousPath;
        }
        if (previousAgentDir === undefined) {
          delete process.env["PI_CODING_AGENT_DIR"];
        } else {
          process.env["PI_CODING_AGENT_DIR"] = previousAgentDir;
        }
      });
      const configPath = path.join(root, "intercom", "config.json");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ device: "home", otherDevices: ["far"] }));
      const deviceLeads = new DeviceLeads(new Map());
      t.after(() => deviceLeads.stop());
      const reader = {
        lead: { signals: { refs: [ref], dependencies: [] }, devices: ["far"], paths: [] },
      };
      await waitFor(() => deviceLeads.matches(reader).length > 0, "remote device lead loaded");
      assert.equal(deviceLeads.matches(reader)[0]?.id, "remote-peer@far");
      fs.writeFileSync(configPath, JSON.stringify({ device: "home", otherDevices: [] }));
      assert.deepEqual(deviceLeads.matches(reader), []);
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
    "conditional sibling lists invalidate on join, claim, status, rename and departure",
    async (t) => {
      await startIsolatedBroker(t);
      const first = new IntercomClient();
      const second = new IntercomClient();
      registerDisconnect(t, first);
      registerDisconnect(t, second);
      const info = {
        name: "one",
        cwd: REPO_ROOT,
        model: "test",
        rootSessionId: "fixture-main",
        parentSessionId: "fixture-main",
        status: "working",
      };
      await first.connect(info, "child-one");
      const before = await first.listSiblings();
      assert.equal(before.length, 1);
      const main = new IntercomClient();
      const other = new IntercomClient();
      registerDisconnect(t, main);
      registerDisconnect(t, other);
      await main.connect({ name: "main", cwd: REPO_ROOT, model: "test" }, info.rootSessionId);
      await other.connect(
        { ...info, rootSessionId: "other", parentSessionId: "other" },
        "unrelated",
      );
      const unrelated = await other.listSiblings();
      assert.deepEqual(
        unrelated.map((row) => row.id),
        ["unrelated"],
      );
      assert.equal(await first.listSiblings(), before);
      await second.connect({ ...info, name: "two" }, "child-two");
      let rows = await first.listSiblings();
      assert.equal(rows.length, 2);
      for (const update of [{ workingOn: "task" }, { status: "idle" }, { name: "three" }]) {
        second.updatePresence(update);
        await second.listSessions();
        const next = await first.listSiblings();
        assert.notEqual(next, rows);
        assert.equal(await first.listSiblings(), next);
        const sibling = next.find((row) => row.id === "child-two");
        assert.partialDeepStrictEqual(sibling, update);
        rows = next;
      }
      for (const update of [
        { activeSubagents: 2 },
        { activeBackgroundJobs: 1 },
        { activeSubagents: null },
        { activeBackgroundJobs: null },
      ]) {
        second.updatePresence(update);
        const roster = await second.listSessions();
        assert.equal(await first.listSiblings(), rows);
        const sibling = roster.find((row) => row.id === "child-two");
        assert.ok(sibling !== undefined);
        if ("activeSubagents" in update) {
          if (update.activeSubagents === null) {
            assert.equal(Object.hasOwn(sibling, "activeSubagents"), false);
          } else {
            assert.equal(sibling.activeSubagents, update.activeSubagents);
          }
        }
        if ("activeBackgroundJobs" in update) {
          if (update.activeBackgroundJobs === null) {
            assert.equal(Object.hasOwn(sibling, "activeBackgroundJobs"), false);
          } else {
            assert.equal(sibling.activeBackgroundJobs, update.activeBackgroundJobs);
          }
        }
      }
      const left = once(first, "session_left");
      const mainSawDeparture = once(main, "session_left");
      await second.disconnect();
      await left;
      assert.deepEqual(await mainSawDeparture, ["child-two"]);
      assert.equal((await first.listSiblings()).length, 1);
      assert.equal(await other.listSiblings(), unrelated);
    },
  );

  nodeIt(
    "a reused child ID leaves its previous sibling snapshot before joining another root",
    async (t) => {
      await startIsolatedBroker(t);
      const oldPeer = new IntercomClient();
      const newPeer = new IntercomClient();
      const child = new IntercomClient();
      for (const client of [oldPeer, newPeer, child]) {
        registerDisconnect(t, client);
      }
      const info = { name: "child", cwd: REPO_ROOT, model: "test" };
      const oldRoot = { ...info, rootSessionId: "old-root", parentSessionId: "old-root" };
      const newRoot = { ...info, rootSessionId: "new-root", parentSessionId: "new-root" };
      const id = "reused-child";
      await oldPeer.connect(oldRoot, "old-peer");
      await child.connect(oldRoot, id);
      const before = await oldPeer.listSiblings();
      assert.ok(before.some((row) => row.id === id));
      await newPeer.connect(newRoot, id);
      assert.notEqual(newPeer.sessionId, id, "an active ID cannot be claimed across roots");
      assert.equal(await oldPeer.listSiblings(), before);
      const left = once(oldPeer, "session_left");
      await child.disconnect();
      await left;
      await child.connect(newRoot, id);
      assert.equal(child.sessionId, id);
      const after = await oldPeer.listSiblings();
      assert.notEqual(after, before);
      assert.deepEqual(
        after.map((row) => row.id),
        ["old-peer"],
      );
      assert.ok((await newPeer.listSiblings()).some((row) => row.id === id));
    },
  );

  nodeIt(
    "skips unchanged Git probes and republishes config-only origin edits on routine sync",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-perf-");
      const repo = initGitRepo(root, "alpha", "main");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/alpha.git",
      ]);
      const gitCalls = installCountingWrapper(t, root, "git");

      const { lifecycle, row, refresh, sync, client } = await connectGitSession(t, repo);
      assert.equal(row.gitBranch, "main");
      assert.equal(row.gitRepo, "alpha");
      assert.equal(row.projectId, lifecycle.gitContext?.projectId);
      const combined =
        spawnSync(realGit, ["-C", repo, "var", "-z", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"], {
          stdio: "ignore",
        }).status === 0;
      const initial = 2 + (combined ? 1 : 3);
      assert.equal(gitCalls(), initial, "initial branch, origin and config root probes");
      assert.equal(lifecycle.gitContext?.gitBranch, "main");

      await refresh();
      assert.equal(gitCalls(), initial, "unchanged HEAD and config");

      execFileSync(realGit, ["-C", repo, "switch", "-q", "-c", "feat/switch"]);
      await refresh();
      assert.equal(lifecycle.gitContext.gitBranch, "feat/switch");
      assert.equal(gitCalls(), initial + 2, "branch switch probes both branch and origin");

      await refresh();
      assert.equal(gitCalls(), initial + 2, "unchanged HEAD and config after switch");
      const repoKey = async () =>
        (await client.listSessions()).find((session) => session.id === client.sessionId)?.repoKey;
      assert.match(row.repoKey ?? "", /^[0-9a-f]{64}$/u);
      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "set-url",
        "origin",
        "git@github.com-work:DEMO/Beta.git",
      ]);
      await sync();
      const changed = await repoKey();
      assert.match(changed ?? "", /^[0-9a-f]{64}$/u);
      assert.notEqual(changed, row.repoKey);
      const callsAfterSetUrl = gitCalls();
      await sync();
      assert.equal(gitCalls(), callsAfterSetUrl, "unchanged config skips routine Git probes");
      execFileSync(realGit, ["-C", repo, "remote", "remove", "origin"]);
      await sync();
      assert.equal(await repoKey(), undefined);
      const callsAfterRemove = gitCalls();
      await sync();
      assert.equal(gitCalls(), callsAfterRemove, "unchanged originless config skips probes");
      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/alpha.git",
      ]);
      await sync();
      assert.equal(await repoKey(), row.repoKey);
    },
  );

  nodeIt(
    "resyncs a main worktree origin edited through config --worktree",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-main-config-");
      const repo = initGitRepo(root, "repo");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const git = (...args: string[]) => execFileSync(realGit, ["-C", repo, ...args]);
      git("config", "extensions.worktreeConfig", "true");
      git("config", "--worktree", "remote.origin.url", "https://github.com/demo/first.git");
      const calls = installCountingWrapper(t, root, "git");
      const { row, sync, client } = await connectGitSession(t, repo);
      assert.match(row.repoKey ?? "", /^[a-f0-9]{64}$/u);
      const initial = calls();
      git("config", "--worktree", "remote.origin.url", "https://github.com/demo/second.git");
      await sync();
      const updated = (await client.listSessions()).find((peer) => peer.id === row.id);
      assert.ok(updated);
      assert.match(updated.repoKey ?? "", /^[a-f0-9]{64}$/u);
      assert.notEqual(updated.repoKey, row.repoKey);
      assert.equal(calls(), initial + 2, "known config roots need no new discovery probe");
      await sync();
      assert.equal(
        calls(),
        initial + 2,
        "no Git subprocesses when the checkout and config are unchanged",
      );
    },
  );

  for (const [scope, startsAbsent, addsInclude] of [
    ["home", true, true],
    ["xdg", false, false],
    ["global override", true, false],
    ["system override", false, true],
    ["Git-reported system", true, true],
  ] as const) {
    nodeIt(
      `refreshes a warm origin after an initially ${startsAbsent ? "absent" : "irrelevant"} ${scope} config changes`,
      { skip: process.platform === "win32" },
      async (t) => {
        await startIsolatedBroker(t);
        const root = makeTempDir(t, "git-config-root-");
        const home = path.join(root, "home");
        const xdg = path.join(root, "xdg");
        const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
        const system = path.join(root, "system.gitconfig");
        const global = path.join(root, "global.gitconfig");
        const files = {
          home: path.join(home, ".gitconfig"),
          xdg: path.join(xdg, "git", "config"),
          "global override": global,
          "system override": system,
          "Git-reported system": system,
        };
        const config = files[scope];
        const env: NodeJS.ProcessEnv = {
          ...process.env,
          HOME: home,
          XDG_CONFIG_HOME: xdg,
          GIT_CONFIG_NOSYSTEM: "1",
        };
        delete env["GIT_CONFIG_GLOBAL"];
        delete env["GIT_CONFIG_SYSTEM"];
        if (scope === "global override") {
          env["GIT_CONFIG_GLOBAL"] = global;
        } else if (scope === "system override" || scope === "Git-reported system") {
          delete env["GIT_CONFIG_NOSYSTEM"];
          env["GIT_CONFIG_SYSTEM"] = system;
        }
        const oracleEnv = { ...env };
        if (scope === "Git-reported system") {
          // Exercise a system root unknown to Node without modifying Git's installed config.
          delete env["GIT_CONFIG_SYSTEM"];
          const bin = path.join(root, "bin");
          fs.mkdirSync(bin);
          fs.writeFileSync(
            path.join(bin, "git"),
            `#!/bin/sh\nexport GIT_CONFIG_SYSTEM=${JSON.stringify(system)}\nexec ${JSON.stringify(git)} "$@"\n`,
            { mode: 0o755 },
          );
          env["PATH"] = `${bin}${path.delimiter}${env["PATH"] ?? ""}`;
        }
        t.mock.property(process, "env", env);
        fs.mkdirSync(home);
        fs.mkdirSync(path.dirname(files.xdg), { recursive: true });
        if (!startsAbsent) {
          fs.writeFileSync(config, "[core]\n  quotePath = true\n");
        }

        const repo = initGitRepo(root, "repo");
        const cwd = path.join(repo, "nested");
        fs.mkdirSync(cwd);
        const raw = addsInclude ? "https://original.example/team/repo.git" : "project/repo.git";
        execFileSync(git, ["-C", cwd, "config", "remote.origin.url", raw], { env: oracleEnv });
        const calls = installCountingWrapper(t, root, "git");
        const { row, sync, client } = await connectGitSession(t, cwd);
        const listed = async () => (await client.listSessions()).find(({ id }) => id === row.id);
        assert.equal(
          row.repoKey,
          addsInclude ? hash("sha256", "original.example/team/repo", "hex") : undefined,
        );
        const initial = calls();
        await sync();
        assert.equal(calls(), initial, "unchanged checkout does not spawn Git");

        const url = "https://updated.example/team/repo.git";
        if (addsInclude) {
          fs.writeFileSync(
            path.join(path.dirname(config), "origin.inc"),
            `[remote "origin"]\n  url = ${url}\n`,
          );
          fs.writeFileSync(config, "[include]\n  path = origin.inc\n");
        } else {
          fs.writeFileSync(
            config,
            '[url "https://updated.example/team/"]\n  insteadOf = project/\n',
          );
        }
        assert.equal(
          execFileSync(git, ["-C", cwd, "ls-remote", "--get-url", "--", "origin"], {
            env: oracleEnv,
            encoding: "utf8",
          }).trim(),
          url,
        );
        await sync();
        assert.equal((await listed())?.repoKey, hash("sha256", "updated.example/team/repo", "hex"));
        const updated = calls();
        assert.ok(updated > initial, "a non-forced sync re-reads changed Git config");
        await sync();
        assert.equal(calls(), updated, "unchanged roots stay warm after the edit");
        fs.rmSync(config);
        await sync();
        assert.equal((await listed())?.repoKey, row.repoKey);
      },
    );
  }

  nodeIt(
    "refreshes relative Git config and includes from the actual Git setup directory",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-relative-");
      const repo = initGitRepo(root, "repo");
      const cwd = path.join(repo, "sub");
      const tree = path.join(root, "tree");
      fs.mkdirSync(cwd);
      fs.mkdirSync(tree);
      const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(git, ["-C", repo, "config", "core.worktree", tree]);
      execFileSync(git, ["-C", repo, "config", "remote.origin.url", "project/repo.git"]);
      const cfg = path.join(cwd, "cfg");
      const include = path.join(cwd, "include.conf");
      const rewrite = (host: string) => `[url "https://${host}/team/"]\n  insteadOf = project/\n`;
      fs.writeFileSync(path.join(repo, "cfg"), rewrite("decoy.example"));
      fs.writeFileSync(cfg, "[include]\n  path = include.conf\n");
      fs.writeFileSync(include, rewrite("first.example"));
      const env = {
        ...process.env,
        GIT_CONFIG_GLOBAL: "cfg",
        GIT_CONFIG_NOSYSTEM: "1",
      };
      t.mock.property(process, "env", env);
      const calls = installCountingWrapper(t, root, "git");
      const { row, sync, client } = await connectGitSession(t, cwd);
      const key = (host: string) => hash("sha256", `${host}/team/repo`, "hex");
      assert.equal(row.repoKey, key("first.example"));
      for (const [file, host] of [
        [include, "second.example"],
        [cfg, "third.example"],
      ] as const) {
        fs.writeFileSync(file, rewrite(host));
        assert.equal(
          execFileSync(git, ["-C", cwd, "ls-remote", "--get-url", "--", "origin"], {
            env,
            encoding: "utf8",
          }).trim(),
          `https://${host}/team/repo.git`,
        );
        await sync();
        assert.equal(
          (await client.listSessions()).find(({ id }) => id === row.id)?.repoKey,
          key(host),
        );
        const settled = calls();
        await sync();
        assert.equal(calls(), settled);
      }
    },
  );

  nodeIt(
    "does not cache an origin read during a branch switch away and back",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-branch-race-");
      const repo = initGitRepo(root, "repo", "start");
      const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(git, ["-C", repo, "branch", "next"]);
      for (const branch of ["start", "next"]) {
        const include = `${branch}.conf`;
        fs.writeFileSync(
          path.join(repo, ".git", include),
          `[remote "origin"]\n  url = https://example.com/${branch}/repo.git\n`,
        );
        execFileSync(git, ["-C", repo, "config", `includeIf.onbranch:${branch}.path`, include]);
      }
      const bin = path.join(root, "bin");
      const arm = path.join(root, "armed");
      const capture = path.join(root, "capture");
      fs.mkdirSync(bin);
      fs.writeFileSync(
        path.join(bin, "git"),
        `#!/bin/sh
set -e
if [ "$3" = config ] && [ "$6" = --get-regexp ] && [ -f ${JSON.stringify(arm)} ]; then
  /bin/rm ${JSON.stringify(arm)}
  ${JSON.stringify(git)} -C "$2" switch -q next
  ${JSON.stringify(git)} "$@" > ${JSON.stringify(capture)}
  ${JSON.stringify(git)} -C "$2" switch -q start
  exec /bin/cat ${JSON.stringify(capture)}
fi
exec ${JSON.stringify(git)} "$@"
`,
        { mode: 0o755 },
      );
      t.mock.property(process, "env", {
        ...process.env,
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
      });
      const calls = installCountingWrapper(t, root, "git");
      const { row, refresh, sync, client } = await connectGitSession(t, repo);
      const startKey = hash("sha256", "example.com/start/repo", "hex");
      const lookup = async () => (await client.listSessions()).find(({ id }) => id === row.id);
      assert.equal(row.repoKey, startKey);
      fs.writeFileSync(arm, "");
      await refresh(true);
      assert.match(fs.readFileSync(capture, "utf8"), /https:\/\/example\.com\/next\/repo\.git/u);
      assert.notEqual((await lookup())?.repoKey, hash("sha256", "example.com/next/repo", "hex"));
      await sync();
      assert.equal((await lookup())?.repoKey, startKey);
      const settled = calls();
      await sync();
      assert.equal(calls(), settled);
    },
  );

  for (const setting of ["include.path", "includeIf.onbranch:main.path"]) {
    nodeIt(
      `republishes an origin edited through ${setting} without another prompt`,
      { skip: process.platform === "win32" },
      async (t) => {
        await startIsolatedBroker(t);
        const root = makeTempDir(t, "git-include-");
        const repo = initGitRepo(root, "repo");
        const cwd = path.join(repo, "subdir");
        fs.mkdirSync(cwd);
        const relative = setting === "include.path";
        execFileSync("git", [
          "-C",
          repo,
          "config",
          setting,
          relative ? "origin.conf" : "~/origin.conf",
        ]);
        const include = path.join(relative ? path.join(repo, ".git") : os.homedir(), "origin.conf");
        fs.writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/demo/first.git\n');
        const calls = installCountingWrapper(t, root, "git");
        const { row, sync, client } = await connectGitSession(t, cwd);
        assert.equal(row.repoKey, hash("sha256", "github.com/demo/first", "hex"));
        const initial = calls();
        await sync();
        assert.equal(calls(), initial, "unchanged includes do not spawn Git on routine sync");

        fs.writeFileSync(
          include,
          '[remote "origin"]\n\turl = https://github.com/demo/second.git\n',
        );
        await sync();
        const listed = async () => (await client.listSessions()).find(({ id }) => id === row.id);
        const edited = await listed();
        assert.equal(edited?.repoKey, hash("sha256", "github.com/demo/second", "hex"));
        fs.rmSync(include);
        await sync();
        assert.equal((await listed())?.repoKey, undefined);
        fs.writeFileSync(include, '[remote "origin"]\n\turl = https://github.com/demo/first.git\n');
        await sync();
        assert.equal((await listed())?.repoKey, row.repoKey);
      },
    );
  }

  for (const phase of ["registration", "forced refresh"]) {
    for (const mode of ["included origin", "included rewrite"]) {
      nodeIt(
        `does not cache a stale ${mode} changed during ${phase}`,
        { skip: process.platform === "win32" },
        async (t) => {
          await startIsolatedBroker(t);
          const root = makeTempDir(t, "git-include-race-");
          const repo = initGitRepo(root, "repo");
          execFileSync("git", ["-C", repo, "config", "include.path", "origin.conf"]);
          const include = path.join(repo, ".git", "origin.conf");
          const replacement = path.join(root, "replacement.conf");
          const config = (owner: string) =>
            mode === "included origin"
              ? `[remote "origin"]\n\turl = https://github.com/${owner}/repo.git\n`
              : `[url "https://github.com/${owner}/"]\n\tinsteadOf = project/\n`;
          if (mode === "included rewrite") {
            execFileSync("git", ["-C", repo, "config", "remote.origin.url", "project/repo.git"]);
          }
          fs.writeFileSync(include, config("old"));
          const log = path.join(root, "git-calls");
          const git = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
          const shim = path.join(root, "race");
          fs.mkdirSync(shim);
          // The real origin query already exited. Replace the file before letting
          // the next real Git invocation expand the include paths.
          fs.writeFileSync(
            path.join(shim, "git"),
            `#!/bin/sh
set -e
printf . >> ${JSON.stringify(log)}
if [ "$6" = "--type=path" ] && [ -f ${JSON.stringify(replacement)} ]; then
  /bin/mv ${JSON.stringify(replacement)} ${JSON.stringify(include)}
fi
exec ${JSON.stringify(git)} "$@"
`,
            { mode: 0o755 },
          );
          const previousPath = process.env["PATH"];
          process.env["PATH"] = `${shim}${path.delimiter}${previousPath ?? ""}`;
          t.after(() => {
            if (previousPath === undefined) {
              delete process.env["PATH"];
            } else {
              process.env["PATH"] = previousPath;
            }
          });
          if (phase === "registration") {
            fs.writeFileSync(replacement, config("new"));
          }
          const { row, refresh, sync, client } = await connectGitSession(t, repo);
          if (phase === "forced refresh") {
            assert.equal(row.repoKey, hash("sha256", "github.com/old/repo", "hex"));
            fs.writeFileSync(replacement, config("new"));
            await refresh(true);
          }
          assert.equal(fs.existsSync(replacement), false, "Git reached the gated include query");
          await sync();
          const peers = await client.listSessions();
          assert.equal(
            peers.find(({ id }) => id === row.id)?.repoKey,
            hash("sha256", "github.com/new/repo", "hex"),
          );
          const settled = fs.statSync(log).size;
          await sync();
          assert.equal(fs.statSync(log).size, settled, "the next unchanged sync skips Git");
        },
      );
    }
  }

  for (const failed of ["rev-parse", "config"]) {
    nodeIt(
      `idle Git registration recovers after one failed ${failed} probe`,
      { skip: process.platform === "win32" },
      async (t) => {
        await startIsolatedBroker(t);
        const root = makeTempDir(t, "idle-git-");
        const repo = initGitRepo(root, "repo");
        execFileSync("git", [
          "-C",
          repo,
          "config",
          "remote.origin.url",
          "https://github.com/demo/repo.git",
        ]);
        const fail = path.join(root, "fail");
        installCountingWrapper(t, root, "git", fail);
        fs.writeFileSync(fail, failed);
        const observer = new IntercomClient();
        registerDisconnect(t, observer);
        await observer.connect({ name: "observer", cwd: root, model: "fixture" });
        const { connection, lifecycle } = await connectionFixture(t, repo);
        const client = await connection.ensure();
        assert.equal(fs.existsSync(fail), false, "registration hit the failed Git command");
        assert.equal(lifecycle.gitContext?.repoKey, undefined, "first lookup had no origin");
        await waitFor(
          async () =>
            (await observer.listSessions()).some(
              ({ id, repoKey }) =>
                id === client.sessionId &&
                repoKey === hash("sha256", "github.com/demo/repo", "hex"),
            ),
          "the idle peer publishes recovered Git identity without its own request",
        );
      },
    );
  }

  nodeIt(
    "a broker reconnect does not reregister the origin of a replaced checkout",
    { skip: process.platform === "win32" },
    async (t) => {
      const { child, runtimeDir } = await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-reconnect-");
      const repo = initGitRepo(root, "repo");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(realGit, ["-C", repo, "remote", "add", "origin", "https://github.com/demo/a"]);
      const fail = path.join(root, "fail");
      installCountingWrapper(t, root, "git", fail);
      const { row, connection, sync } = await connectGitSession(t, repo);
      assert.match(row.repoKey ?? "", /^[a-f0-9]{64}$/u);
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit;
      await waitFor(() => connection.active === null, "initial broker disconnected");
      connection.clearTimers();
      await startIsolatedBroker(t, runtimeDir);

      fs.renameSync(path.join(repo, ".git"), path.join(root, "old.git"));
      execFileSync(realGit, ["init", "-q", "-b", "main", repo]);
      fs.writeFileSync(fail, "rev-parse");
      const client = await connection.ensure();
      const reconnectedRow = (await client.listSessions()).find((peer) => peer.id === row.id);
      assert.ok(reconnectedRow, "reconnect registers the same exact peer ID");
      assert.notEqual(reconnectedRow.projectId, row.projectId);
      assert.equal(reconnectedRow.repoKey, undefined);
      await sync();
      const recovered = (await client.listSessions()).find((peer) => peer.id === row.id);
      assert.ok(recovered);
      assert.equal(recovered.projectId, row.projectId, "the replacement uses the same Git path");
      assert.equal(recovered.gitBranch, "main");
      assert.equal(recovered.repoKey, undefined);
    },
  );

  nodeIt(
    "retries a failed registration or branch probe without losing prior same-checkout identity",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-retry-");
      const repo = initGitRepo(root, "alpha");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/alpha.git",
      ]);
      const failOnce = path.join(root, "fail-next");
      const calls = installCountingWrapper(t, root, "git", failOnce);
      fs.writeFileSync(failOnce, "");
      const { lifecycle, row, refresh, client } = await connectGitSession(t, repo);
      const selfRow = async () =>
        (await client.listSessions()).find((session) => session.id === client.sessionId);
      assert.equal(row.gitBranch, undefined);
      assert.equal(calls(), 1);
      await refresh();
      const firstRecovery = calls();
      assert.ok(firstRecovery >= 3);
      assert.equal(lifecycle.gitContext?.gitBranch, "main");
      const projectId = lifecycle.gitContext.projectId;
      const repoKey = lifecycle.gitContext.repoKey;
      assert.notEqual(projectId, row.projectId);
      assert.match(repoKey ?? "", /^[0-9a-f]{64}$/u);

      execFileSync(realGit, ["-C", repo, "switch", "-q", "-c", "feature"]);
      fs.writeFileSync(failOnce, "");
      await refresh();
      assert.equal(calls(), firstRecovery + 1);
      assert.equal(lifecycle.gitContext.projectId, projectId);
      assert.equal(lifecycle.gitContext.repoKey, repoKey);
      assert.equal(lifecycle.gitContext.gitRepo, "alpha");
      assert.equal(lifecycle.gitContext.gitBranch, "main");
      assert.equal(lifecycle.gitContext.gitPending, true);
      const duringTransient = await selfRow();
      assert.ok(duringTransient);
      assert.equal(duringTransient.projectId, projectId);
      assert.equal(duringTransient.repoKey, repoKey);

      await refresh();
      // Both retries rediscover roots because the failed checkout probe could not cache them.
      const after = firstRecovery * 2;
      assert.equal(calls(), after);
      assert.equal(lifecycle.gitContext.gitBranch, "feature");
      assert.equal(lifecycle.gitContext.projectId, projectId);
      assert.equal(lifecycle.gitContext.repoKey, repoKey);
      assert.equal(lifecycle.gitContext.gitPending, undefined);
      const afterRecovery = await selfRow();
      assert.ok(afterRecovery);
      assert.equal(afterRecovery.gitBranch, "feature");
      assert.equal(afterRecovery.projectId, projectId);
      assert.equal(afterRecovery.repoKey, repoKey);
      await refresh();
      assert.equal(calls(), after);
    },
  );

  nodeIt(
    "detects symlinked worktree moves and shared config origin edits without stale identity",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-wt-link-");
      const repo = initGitRepo(root, "alpha", "main");
      const worktree = path.join(root, "linked");
      const link = path.join(root, "active-link");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/alpha.git",
      ]);
      execFileSync(realGit, ["-C", repo, "worktree", "add", "-q", "-b", "wt-branch", worktree]);
      fs.symlinkSync(repo, link, "dir");

      const failOnce = path.join(root, "fail-next");
      installCountingWrapper(t, root, "git", failOnce);

      const session = await connectGitSession(t, link);
      const git = () => session.lifecycle.gitContext;
      assert.equal(git()?.gitBranch, "main");
      const alphaKey = git()?.repoKey;
      assert.match(alphaKey ?? "", /^[0-9a-f]{64}$/u);

      fs.unlinkSync(link);
      fs.symlinkSync(worktree, link, "dir");
      fs.writeFileSync(failOnce, "");
      await session.sync();
      assert.equal(git()?.gitBranch, undefined);
      assert.equal(git()?.repoKey, undefined);
      assert.equal(git()?.gitPending, true);

      await session.sync();
      assert.equal(git()?.gitBranch, "wt-branch");
      assert.equal(git()?.repoKey, alphaKey);

      execFileSync(realGit, [
        "-C",
        repo,
        "remote",
        "set-url",
        "origin",
        "https://github.com/demo/beta.git",
      ]);
      await session.sync();
      const betaKey = git()?.repoKey;
      assert.match(betaKey ?? "", /^[0-9a-f]{64}$/u);
      assert.notEqual(betaKey, alphaKey);
    },
  );

  nodeIt(
    "remembers the newly discovered checkout when its origin probe fails",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-origin-retry-");
      const first = initGitRepo(root, "first");
      const second = initGitRepo(root, "second", "other");
      const link = path.join(root, "cwd");
      fs.symlinkSync(first, link, "dir");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      execFileSync(realGit, ["-C", first, "remote", "add", "origin", "https://github.com/demo/a"]);
      execFileSync(realGit, ["-C", second, "remote", "add", "origin", "https://github.com/demo/b"]);
      const fail = path.join(root, "fail");
      installCountingWrapper(t, root, "git", fail);
      const { client, row, sync } = await connectGitSession(t, link);
      assert.match(row.repoKey ?? "", /^[a-f0-9]{64}$/u);
      const current = async () => {
        const peer = (await client.listSessions()).find(({ id }) => id === row.id);
        assert.ok(peer);
        return peer;
      };
      fs.unlinkSync(link);
      fs.symlinkSync(second, link, "dir");
      fs.writeFileSync(fail, "config");
      await sync();
      assert.equal(fs.existsSync(fail), false, "origin probe reached Git");
      const secondRow = await current();
      assert.notEqual(secondRow.projectId, row.projectId);
      assert.equal(secondRow.gitBranch, "other");
      assert.equal(secondRow.repoKey, undefined);
      fs.writeFileSync(fail, "rev-parse");
      await sync();
      assert.equal(fs.existsSync(fail), false, "checkout retry reached Git");
      const pending = await current();
      assert.equal(pending.projectId, secondRow.projectId);
      assert.equal(pending.gitBranch, secondRow.gitBranch);
      assert.equal(pending.repoKey, undefined);
      await sync();
      const recovered = await current();
      assert.equal(recovered.projectId, secondRow.projectId);
      assert.match(recovered.repoKey ?? "", /^[a-f0-9]{64}$/u);
      assert.notEqual(recovered.repoKey, row.repoKey);
    },
  );

  nodeIt(
    "clears stale identity on replaced repo and removed checkout during routine sync",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-checkout-clear-");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const failOnce = path.join(root, "fail-next");
      installCountingWrapper(t, root, "git", failOnce);

      // 1. Replaced repo at the exact same path and branch clears old origin even on transient error.
      const replaced = initGitRepo(root, "replaced", "main");
      execFileSync(realGit, [
        "-C",
        replaced,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/replaced.git",
      ]);
      const replacedSession = await connectGitSession(t, replaced);
      const replacedGit = () => replacedSession.lifecycle.gitContext;
      assert.match(replacedGit()?.repoKey ?? "", /^[0-9a-f]{64}$/u);
      fs.rmSync(path.join(replaced, ".git"), { recursive: true, force: true });
      execFileSync(realGit, ["init", "-q", "-b", "main", replaced]);
      fs.writeFileSync(failOnce, "");
      await replacedSession.sync();
      assert.equal(replacedGit()?.repoKey, undefined);
      assert.equal(replacedGit()?.gitPending, true);
      await replacedSession.sync();
      assert.equal(replacedGit()?.gitBranch, "main");
      assert.equal(replacedGit()?.repoKey, undefined);
      assert.equal(replacedGit()?.gitPending, undefined);

      // 2. Ordinary removed .git clears repo identity immediately on routine sync.
      fs.rmSync(path.join(replaced, ".git"), { recursive: true, force: true });
      await replacedSession.sync();
      assert.equal(replacedGit()?.gitRepo, undefined);
      assert.equal(replacedGit()?.gitBranch, undefined);
      assert.equal(replacedGit()?.repoKey, undefined);
      assert.equal(replacedGit()?.gitPending, undefined);
      const clearedRow = (await replacedSession.client.listSessions()).find(
        (session) => session.id === replacedSession.client.sessionId,
      );
      assert.ok(clearedRow);
      assert.equal(clearedRow.gitRepo, undefined);
      assert.equal(clearedRow.repoKey, undefined);

      // 3. Deleting the checkout directory itself also clears repo identity on routine sync.
      const removable = initGitRepo(root, "removable", "main");
      execFileSync(realGit, [
        "-C",
        removable,
        "remote",
        "add",
        "origin",
        "https://github.com/demo/removable.git",
      ]);
      const removableSession = await connectGitSession(t, removable);
      const removableGit = () => removableSession.lifecycle.gitContext;
      assert.match(removableGit()?.repoKey ?? "", /^[0-9a-f]{64}$/u);
      fs.rmSync(removable, { recursive: true, force: true });
      await removableSession.sync();
      assert.equal(removableGit()?.gitRepo, undefined);
      assert.equal(removableGit()?.repoKey, undefined);
      assert.equal(removableGit()?.gitPending, undefined);
    },
  );

  nodeIt(
    "a linked checkout bypasses the HEAD cache when only the resolved gitdir has a different owner",
    { skip: process.platform === "win32" },
    async (t) => {
      const root = makeTempDir(t, "git-owner-");
      const repo = initGitRepo(root, "repo");
      const linked = path.join(root, "linked");
      execFileSync("git", ["-C", repo, "worktree", "add", "-q", "-b", "feature", linked]);
      const gitDir = execFileSync("git", ["-C", linked, "rev-parse", "--absolute-git-dir"], {
        encoding: "utf8",
      }).trim();
      assert.equal((await readNativeGitHeadSnapshot(linked))?.headPath, path.join(gitDir, "HEAD"));
      const stat = fs.promises.stat;
      // Exercise a foreign gitdir without requiring chown privileges in CI.
      const owner = t.mock.method(fs.promises, "stat", async (file: fs.PathLike) => {
        const entry = await stat(file);
        if (file === gitDir) {
          entry.uid += 1;
        }
        return entry;
      });
      syncBuiltinESMExports();
      try {
        assert.equal(await readNativeGitHeadSnapshot(linked), null);
      } finally {
        owner.mock.restore();
        syncBuiltinESMExports();
      }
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

      const previousCodexExe = process.env["PI_INTERCOM_CODEX_EXE"];
      process.env["PI_INTERCOM_CODEX_EXE"] = fakeCodex;
      t.after(() => {
        if (previousCodexExe === undefined) {
          delete process.env["PI_INTERCOM_CODEX_EXE"];
        } else {
          process.env["PI_INTERCOM_CODEX_EXE"] = previousCodexExe;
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
      const toolReply = await readLineFromSocket(
        controlSocket,
        JSON.stringify({
          type: "tool",
          harness: "codex",
          tool: "intercom",
          args: { action: "status" },
          context: { threadId, cwd: REPO_ROOT, codexHome },
        }),
        5000,
      );
      assert.match(toolReply.line ?? "", /Intercom Status/);
      await delay(50);
      assert.equal(
        readCount(),
        readsBeforeTool,
        "MCP tool call skips redundant thread/read when title is already populated",
      );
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
    "reftable repositories bypass native .git/HEAD caching and track branch switches via git",
    async (t) => {
      const root = makeTempDir(t, "reftable-repo-");
      const repo = path.join(root, "reftable-proj");
      fs.mkdirSync(repo, { recursive: true });
      try {
        execFileSync("git", ["init", "-q", "--ref-format=reftable", "-b", "main", repo], {
          stdio: "ignore",
        });
      } catch {
        t.skip("git on this host does not support --ref-format=reftable");
        return;
      }

      await startIsolatedBroker(t);
      let piRef: ExtensionAPI | undefined;
      const native = await createNativeSessionFixture({
        cwd: repo,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          piRef = pi;
        },
      });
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
      t.after(async () => {
        try {
          await connection.shutdown();
        } finally {
          await native.dispose();
        }
      });

      lifecycle.start(native.context);
      await connection.ensure();
      assert.equal(lifecycle.gitContext?.gitRepo, "reftable-proj");
      assert.equal(lifecycle.gitContext.gitBranch, "main");

      execFileSync("git", ["-C", repo, "checkout", "-q", "-b", "reftable-feature"], {
        stdio: "ignore",
      });
      await connection.syncGitContextIfCwdChanged(native.context);
      assert.equal(lifecycle.gitContext.gitBranch, "reftable-feature");
    },
  );

  nodeIt(
    "registration omits activeSubagents for older-broker compatibility while post-connect presence publishes and clears it",
    async (t) => {
      await startIsolatedBroker(t);
      const cwd = makeTempDir(t, "active-subagents-register-");
      let piRef: ExtensionAPI | undefined;
      const native = await createNativeSessionFixture({
        cwd,
        agentDir: getPiAgentDir(),
        configure: (pi) => {
          piRef = pi;
        },
      });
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
      t.after(async () => {
        try {
          await connection.shutdown();
        } finally {
          await native.dispose();
        }
      });

      lifecycle.start(native.context);
      lifecycle.setActiveSubagents(2);
      const { registration } = await lifecycle.registration();
      assert.equal(
        Object.hasOwn(registration, "activeSubagents"),
        false,
        "initial register must omit activeSubagents so older brokers never stick on stale counts",
      );

      const transport = await connection.ensure();
      await waitFor(async () => {
        const self = (await transport.listSessions()).find((row) => row.id === transport.sessionId);
        return self?.activeSubagents === 2;
      }, "post-connect presence publishes activeSubagents on current brokers");

      lifecycle.setActiveSubagents(0);
      connection.syncStatus();
      await waitFor(async () => {
        const self = (await transport.listSessions()).find((row) => row.id === transport.sessionId);
        return self !== undefined && !Object.hasOwn(self, "activeSubagents");
      }, "clearing activeSubagents removes the key cleanly");
    },
  );
});
