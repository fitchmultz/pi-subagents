import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { ParkedSessions, type ParkablePeer } from "../../src/pi-intercom/broker/parked.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import intercom from "../../src/pi-intercom/index.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { deferCleanup, removeTempDir, setTestEnv } from "../support/cleanup.ts";
import { initGitRepo, originHash, realGitPath, runRealGit } from "../support/git-probe-fixtures.ts";
import {
  REPO_ROOT,
  connectionFixture,
  installCountingWrapper,
  makeTempDir,
  registerDisconnect,
  startIsolatedBroker,
} from "../support/intercom-perf.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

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

function makeParkablePeer(options: {
  readonly id: string;
  readonly clock: number;
  readonly rootSessionId: string;
  readonly parentSessionId?: string;
  readonly socket?: net.Socket;
  readonly parked?: ParkablePeer["parked"];
  readonly status?: SessionInfo["status"];
}): ParkablePeer {
  const { id, clock, rootSessionId, parentSessionId, socket, parked, status } = options;
  return {
    socket,
    info: {
      id,
      name: id,
      cwd: REPO_ROOT,
      model: "fixture",
      lastSeen: clock,
      rootSessionId,
      ...(status === undefined ? {} : { status }),
      ...(parentSessionId === undefined ? {} : { parentSessionId }),
    },
    lastMessages: true,
    receiptReads: true,
    parking: true,
    wakeResults: true,
    wakeNotices: true,
    ...(parked === undefined ? {} : { parked }),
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
      const mainLeft = once(sibling, "session_left");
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

      await main.disconnect();
      assert.deepEqual(await mainLeft, [rootId]);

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
      const makeLivePeer = (id: string, parentSessionId?: string) => {
        const socket = liveSocket();
        const peer = makeParkablePeer({
          id,
          clock,
          rootSessionId: "ttl-root",
          status: "idle",
          socket,
          ...(parentSessionId === undefined ? {} : { parentSessionId }),
        });
        return { peer, socket };
      };

      const mainA = makeLivePeer("ttl-main-a");
      const mainB = makeLivePeer("ttl-main-b");
      const emptyChild = makeLivePeer("ttl-child-empty", "ttl-root");
      const mailChild = makeLivePeer("ttl-child-mail", "ttl-root");
      const fencedChild = makeLivePeer("ttl-child-fenced", "ttl-root");
      for (const { peer } of [mainA, mainB, emptyChild, mailChild, fencedChild]) {
        sessions.set(peer.info.id, peer);
        parking.index(peer);
      }

      // Park emptyChild & mailChild while mains are live; fence fencedChild.
      assert.equal(
        parking.handle(emptyChild.socket, emptyChild.peer.info.id, { type: "park" }),
        true,
      );
      assert.equal(
        parking.handle(mailChild.socket, mailChild.peer.info.id, { type: "park" }),
        true,
      );
      assert.equal(
        parking.handle(fencedChild.socket, fencedChild.peer.info.id, { type: "park" }),
        true,
      );
      assert.equal(parking.closed(emptyChild.peer.info.id), true);
      assert.equal(parking.closed(mailChild.peer.info.id), true);

      // Disconnecting mainA while mainB is live must NOT start orphan countdown.
      sessions.delete(mainA.peer.info.id);
      parking.delete(mainA.peer);
      parking.mainDisconnected(mainA.peer.info, mainA.socket);
      clock += 20 * 60_000;
      assert.deepEqual(parking.evictExpiredOrphans(clock), []);

      // Disconnecting last live main (mainB) starts orphan countdown on parked empty children.
      sessions.delete(mainB.peer.info.id);
      parking.delete(mainB.peer);
      parking.mainDisconnected(mainB.peer.info, mainB.socket);
      // Closing fencedChild after last main left also starts its orphan countdown without immediate eviction.
      assert.equal(parking.closed(fencedChild.peer.info.id), true);
      assert.equal(parking.nextOrphanExpiryAt(), clock + 10 * 60_000);

      // Retained mail arriving during grace period rescues mailChild from eviction.
      clock += 5 * 60_000;
      assert.deepEqual(parking.evictExpiredOrphans(clock), []);
      assert.equal(
        parking.retain(
          mailChild.peer,
          mainA.peer.info,
          { id: "msg-1", content: { text: "keep alive" }, timestamp: clock },
          256,
        ),
        null,
      );

      // Past 10m TTL with no intervening list: evicting before main reconnect prevents revival.
      clock += 6 * 60_000;
      const expired = parking.evictExpiredOrphans(clock);
      const expiredIds = expired.map((peer) => peer.info.id).sort();
      assert.deepEqual(expiredIds, ["ttl-child-empty", "ttl-child-fenced"]);
      for (const peer of expired) {
        sessions.delete(peer.info.id);
        parking.delete(peer);
      }
      assert.equal(parking.nextOrphanExpiryAt(), undefined);
      // Returning main reconnects after expiry: evicted children do not reappear; mailChild wakes.
      const returnedMain = makeLivePeer("ttl-main-returned");
      sessions.set(returnedMain.peer.info.id, returnedMain.peer);
      parking.index(returnedMain.peer);
      parking.registered(returnedMain.peer.info.id);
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
    const main = makeParkablePeer({
      id: "backfill-main",
      clock,
      rootSessionId: "with-main-root",
    });
    const orphan = makeParkablePeer({
      id: "backfill-orphan",
      clock,
      rootSessionId: "backfill-root",
      parentSessionId: "backfill-root",
      parked: { kind: "parked", retained: [], wake: { kind: "idle" } },
    });
    const kept = makeParkablePeer({
      id: "backfill-kept",
      clock,
      rootSessionId: "backfill-root",
      parentSessionId: "backfill-root",
      parked: { kind: "parked", retained: [], wake: { kind: "idle" }, orphanedAt: clock + 5_000 },
    });
    const withMain = makeParkablePeer({
      id: "backfill-with-main",
      clock,
      rootSessionId: "with-main-root",
      parentSessionId: "with-main-root",
      parked: { kind: "parked", retained: [], wake: { kind: "idle" } },
    });
    const parkedMain = makeParkablePeer({
      id: "backfill-parked-main",
      clock,
      rootSessionId: "parked-main-root",
      parked: { kind: "parked", retained: [], wake: { kind: "idle" } },
    });
    const mail = makeParkablePeer({
      id: "backfill-mail",
      clock,
      rootSessionId: "backfill-root",
      parentSessionId: "backfill-root",
      parked: {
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
      },
    });
    for (const peer of [main, orphan, kept, withMain, mail, parkedMain]) {
      sessions.set(peer.info.id, peer);
      parking.index(peer);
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
      setTestEnv(t, {
        PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
        PI_CODING_AGENT_DIR: root,
      });
      const configPath = path.join(root, "intercom", "config.json");
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      fs.writeFileSync(configPath, JSON.stringify({ device: "home", otherDevices: ["far"] }));
      const deviceLeads = new DeviceLeads(new Map());
      deferCleanup(t, () => deviceLeads.stop());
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
    "conditional sibling lists invalidate on join, claim, status, rename and departure",
    async (t) => {
      await startIsolatedBroker(t);
      const first = new IntercomClient();
      const left = once(first, "session_left");
      const second = new IntercomClient();
      const main = new IntercomClient();
      const mainSawDeparture = once(main, "session_left");
      const other = new IntercomClient();
      for (const client of [first, second, main, other]) {
        registerDisconnect(t, client);
      }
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
      await second.disconnect();
      assert.deepEqual(await left, ["child-two"]);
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
      const left = once(oldPeer, "session_left");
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
      await child.disconnect();
      assert.deepEqual(await left, [id]);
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
    "registration omits activeSubagents for older-broker compatibility while post-connect presence publishes and clears it",
    async (t) => {
      await startIsolatedBroker(t);
      const cwd = makeTempDir(t, "active-subagents-register-");
      const { lifecycle, connection } = await connectionFixture(t, cwd);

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

  nodeIt(
    "Codex harness refreshes renamed thread titles on UserPromptSubmit/Stop while skipping redundant reads on MCP tool calls",
    { skip: process.platform === "win32" },
    async (t) => {
      const { runtimeDir } = await startIsolatedBroker(t);
      deferCleanup(t, () => removeTempDir(`${runtimeDir}-harness`));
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
      setTestEnv(t, { PI_INTERCOM_CODEX_EXE: fakeCodex });

      const readCount = () =>
        fs.existsSync(readsLog)
          ? fs.readFileSync(readsLog, "utf8").trim().split("\n").filter(Boolean).length
          : 0;

      const hub = new ExternalHarnessHub({ config: loadConfig() });
      const controlSocket = await hub.start();
      assert.ok(controlSocket !== null);
      deferCleanup(t, () => hub.close());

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

      // Read-only MCP tool call must skip extra thread/read once a title is already known.
      // Ordering Stop after the tool call on the single-threaded FIFO app-server proves all
      // prior work completed without sleeping.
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
      assert.match(toolReply.line ?? "", /Intercom Status/u);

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

      assert.equal(
        readCount(),
        readsBeforeTool + 1,
        "MCP tool call skips redundant thread/read when title is already populated",
      );
    },
  );

  nodeIt(
    "skips unchanged Git probes and republishes config-only origin edits on routine sync",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-perf-");
      const repo = initGitRepo(path.join(root, "alpha"), {
        origin: "https://github.com/demo/alpha.git",
      });
      const gitCalls = installCountingWrapper(t, root, "git");

      const { lifecycle, row, refresh, sync, client } = await connectGitSession(t, repo);
      assert.equal(row.gitBranch, "main");
      assert.equal(row.gitRepo, "alpha");
      assert.equal(row.projectId, lifecycle.gitContext?.projectId);
      const combined =
        spawnSync(
          realGitPath(),
          ["-C", repo, "var", "-z", "GIT_CONFIG_SYSTEM", "GIT_CONFIG_GLOBAL"],
          { stdio: "ignore" },
        ).status === 0;
      const initial = 2 + (combined ? 1 : 3);
      assert.equal(gitCalls(), initial, "initial branch, origin and config root probes");
      assert.equal(lifecycle.gitContext?.gitBranch, "main");

      await refresh();
      assert.equal(gitCalls(), initial, "unchanged HEAD and config");

      runRealGit(repo, ["switch", "-q", "-c", "feat/switch"]);
      await refresh();
      assert.equal(lifecycle.gitContext.gitBranch, "feat/switch");
      assert.equal(gitCalls(), initial + 2, "branch switch probes both branch and origin");

      await refresh();
      assert.equal(gitCalls(), initial + 2, "unchanged HEAD and config after switch");
      const repoKey = async () =>
        (await client.listSessions()).find((session) => session.id === client.sessionId)?.repoKey;
      assert.match(row.repoKey ?? "", /^[0-9a-f]{64}$/u);
      runRealGit(repo, ["remote", "set-url", "origin", "git@github.com-work:DEMO/Beta.git"]);
      await sync();
      const changed = await repoKey();
      assert.match(changed ?? "", /^[0-9a-f]{64}$/u);
      assert.notEqual(changed, row.repoKey);
      const callsAfterSetUrl = gitCalls();
      await sync();
      assert.equal(gitCalls(), callsAfterSetUrl, "unchanged config skips routine Git probes");
      runRealGit(repo, ["remote", "remove", "origin"]);
      await sync();
      assert.equal(await repoKey(), undefined);
      const callsAfterRemove = gitCalls();
      await sync();
      assert.equal(gitCalls(), callsAfterRemove, "unchanged originless config skips probes");
      runRealGit(repo, ["remote", "add", "origin", "https://github.com/demo/alpha.git"]);
      await sync();
      assert.equal(await repoKey(), row.repoKey);
    },
  );

  for (const failed of ["rev-parse", "config"] as const) {
    nodeIt(
      `idle Git registration recovers after one failed ${failed} probe`,
      { skip: process.platform === "win32" },
      async (t) => {
        await startIsolatedBroker(t);
        const root = makeTempDir(t, "idle-git-");
        const repo = initGitRepo(path.join(root, "repo"), {
          origin: "https://github.com/demo/repo.git",
        });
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
                id === client.sessionId && repoKey === originHash("github.com/demo/repo"),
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
      const repo = initGitRepo(path.join(root, "repo"), { origin: "https://github.com/demo/a" });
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
      execFileSync(realGitPath(), ["init", "-q", "-b", "main", repo], { stdio: "ignore" });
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
});
