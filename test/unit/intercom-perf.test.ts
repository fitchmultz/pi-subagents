import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe as nodeDescribe, it as nodeIt, type TestContext } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { connectIntercom } from "../../src/intercom-client.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session as BridgeSession } from "../../src/pi-intercom/bridge-session.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import {
  createMessageReader,
  sessionListFrames,
  MAX_FRAME_SIZE_BYTES,
} from "../../src/pi-intercom/broker/framing.ts";
import { ParkedSessions, type ParkablePeer } from "../../src/pi-intercom/broker/parked.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { connectOrSpawnBroker, isBrokerRunning } from "../../src/pi-intercom/broker/spawn.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { InboundDeliveryOwner } from "../../src/pi-intercom/inbound-delivery.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import intercom from "../../src/pi-intercom/index.ts";
import { IntercomOutbound } from "../../src/pi-intercom/outbound.ts";
import { formatSendReceipt } from "../../src/pi-intercom/outbound-results.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import {
  nativePeerId,
  readNativeGitHeadSnapshot,
  resolveSessionTarget,
} from "../../src/pi-intercom/session-targets.ts";
import { validateIntercomArguments } from "../../src/pi-intercom/tool-arguments.ts";
import { IntercomTools } from "../../src/pi-intercom/tools.ts";
import { PresenceDeduper } from "../../src/pi-intercom/transport.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { formatSessionListSections } from "../../src/pi-intercom/ui/session-format.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { isRecord } from "../../src/shared/unknown.ts";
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

function installCountingWrapper(
  t: TestContext,
  dir: string,
  binary: string,
  failOnce?: string,
): () => number {
  const realBin = execFileSync("which", [binary], { encoding: "utf8" }).trim();
  const failure =
    failOnce === undefined
      ? ""
      : `if rm ${JSON.stringify(failOnce)} 2>/dev/null; then exit 1; fi\n`;
  const logFile = path.join(dir, `${binary}-calls.log`);
  const fakeBin = path.join(dir, `bin-${binary}`);
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, binary),
    `#!/bin/sh\nprintf '1\\n' >> ${JSON.stringify(logFile)}\n${failure}exec ${JSON.stringify(realBin)} "$@"\n`,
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

async function connectionFixture(
  t: TestContext,
  cwd: string,
  wake: ConstructorParameters<typeof IntercomConnection>[2]["wake"] = async () => ({
    status: "failed",
    reason: "unused",
  }),
) {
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
      wake,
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

  const generation = lifecycle.start(native.context);
  assert.equal(generation, 1);
  return { native, lifecycle, connection, reporter, config, generation };
}

async function connectGitSession(t: TestContext, repo: string) {
  const { native, lifecycle, connection, generation } = await connectionFixture(t, repo);
  connection.start(native.context, generation);
  await waitFor(() => lifecycle.snapshot().connected, "eager registration");
  const client = connection.active;
  assert.ok(client);
  const row = (await client.listSessions()).find((session) => session.id === client.sessionId);
  assert.ok(row);
  const refresh = async () => {
    connection.refreshGitContext({ force: false });
    const pending = connection["gitRefresh"];
    assert.ok(pending);
    await pending.promise;
  };
  return { lifecycle, row, refresh };
}

nodeDescribe("Track 3 Intercom performance optimizations", () => {
  nodeIt("oversized presence is reported and identical updates can retry", async (t) => {
    await startIsolatedBroker(t);
    const { connection, lifecycle, native, reporter } = await connectionFixture(
      t,
      makeTempDir(t, "ic-presence-error-"),
    );
    const client = await connection.ensure();
    assert.ok(client instanceof IntercomClient);
    const name = "x".repeat(MAX_FRAME_SIZE_BYTES);
    const identity = t.mock.method(lifecycle, "identity", () => ({ name }));
    const update = t.mock.method(client, "updatePresence");
    const report = t.mock.method(reporter, "report");
    const id = native.context.sessionManager.getSessionId();

    connection.syncIdentity(id);
    connection.syncIdentity(id);
    assert.equal(update.mock.callCount(), 2);
    assert.ok(update.mock.calls.every(({ arguments: [patch] }) => patch.name === name));
    assert.deepEqual(
      report.mock.calls.map(({ arguments: [key] }) => key),
      ["presence", "presence"],
    );
    for (const {
      arguments: [, message],
    } of report.mock.calls) {
      assert.match(message, /Intercom presence update failed: Intercom message too large/u);
    }

    identity.mock.mockImplementation(() => ({ name: "Valid name" }));
    connection.syncIdentity(id);
    const row = (await client.listSessions()).find((session) => session.id === client.sessionId);
    assert.equal(row?.name, "Valid name");
  });

  nodeIt(
    "a failed post-registration connection revokes the transport and cancels wakes",
    async (t) => {
      await startIsolatedBroker(t);
      let wakeSignal: AbortSignal | undefined;
      const { connection, lifecycle } = await connectionFixture(
        t,
        makeTempDir(t, "ic-discard-"),
        async (_peer, signal) => {
          wakeSignal = signal;
          return { status: "failed", reason: "fixture wake" };
        },
      );
      t.mock.method(connection, "syncIdentity", () => {
        assert.equal(lifecycle.snapshot().connected, true);
        const client = connection.active;
        assert.ok(client instanceof IntercomClient);
        client.emit("wake_request", "peer", "request");
        assert.equal(wakeSignal?.aborted, false);
        throw new Error("post-registration failure");
      });
      await assert.rejects(connection.ensure(), /post-registration failure/u);
      assert.equal(connection.active, null);
      assert.equal(lifecycle.snapshot().connected, false);
      assert.equal(wakeSignal?.aborted, true);
    },
  );

  nodeIt(
    "overlapping parking transitions leave the broker fenced only for the latest request",
    async (t) => {
      await startIsolatedBroker(t);
      const { native, connection, lifecycle } = await connectionFixture(
        t,
        makeTempDir(t, "ic-park-"),
      );
      const client = await connection.ensure();
      assert.ok(client instanceof IntercomClient);
      const peerId = client.sessionId;
      assert.ok(peerId !== null);
      const sender = new IntercomClient();
      registerDisconnect(t, sender);
      await sender.connect({ cwd: REPO_ROOT, model: "fixture" }, "parking-sender");

      for (const repark of [false, true]) {
        const acknowledged = Promise.withResolvers<boolean>();
        const resume = Promise.withResolvers<undefined>();
        const park = client.park.bind(client);
        let first = true;
        const parked = t.mock.method(client, "park", async (on = true) => {
          const hold = on && first;
          first = false;
          const ok = await park(on);
          if (hold) {
            acknowledged.resolve(ok);
            await resume.promise;
          }
          return ok;
        });
        const pending = connection.park();
        const ok = await acknowledged.promise;
        const rollback = connection.unpark();
        const next = repark ? connection.park() : undefined;
        resume.resolve(undefined);
        assert.equal(ok, true, "the broker fenced the client");
        assert.equal(await pending, false);
        await rollback;
        if (next !== undefined) {
          assert.equal(await next, true);
        }
        parked.mock.restore();

        assert.equal(connection.parking, repark);
        await client.listSessions(); // Socket barrier: the broker processed every park/unpark.
        const receipt = await sender.send(peerId, { text: "Check the broker fence" });
        assert.equal(receipt.accepted, true);
        assert.equal(receipt.delivered, !repark);
        assert.equal(receipt.queued === true, repark);
      }

      const disconnect = client.disconnect.bind(client);
      t.mock.method(client, "disconnect", async () => {
        await disconnect();
        client.emit("disconnected", new Error("transport closed during shutdown"), false);
      });
      await connection.shutdown();
      assert.equal(connection.parking, true, "working_session_save runs after shutdown");
      assert.equal(lifecycle.snapshot().connected, false);
      await assert.rejects(connection.ensure(), /shutting down/u);

      connection.start(native.context, lifecycle.start(native.context));
      assert.equal(connection.parking, false);
    },
  );

  nodeIt("a rejected disconnect still clears the transport during shutdown", async (t) => {
    await startIsolatedBroker(t);
    const { connection, lifecycle } = await connectionFixture(t, makeTempDir(t, "ic-close-"));
    const client = await connection.ensure();
    assert.ok(client instanceof IntercomClient);
    const disconnect = client.disconnect.bind(client);
    const fault = t.mock.method(client, "disconnect", async () => {
      await disconnect();
      throw new Error("disconnect failed");
    });
    try {
      await assert.rejects(connection.shutdown(), /disconnect failed/u);
      assert.equal(connection.active, null);
      assert.equal(lifecycle.snapshot().connected, false);
    } finally {
      fault.mock.restore();
    }
  });

  nodeIt(
    "shutdown unregisters an admitted broker peer without waiting for registration acknowledgement",
    { timeout: 3500 },
    async (t) => {
      isolateRuntimeDir(t);
      const registered = Promise.withResolvers<undefined>();
      const closed = Promise.withResolvers<undefined>();
      let peer: net.Socket | undefined;
      let unregistered = false;
      const server = net.createServer({ allowHalfOpen: true }, (socket) => {
        peer = socket;
        socket.once("close", () => closed.resolve(undefined));
        socket.on(
          "data",
          createMessageReader((message) => {
            if (!isRecord(message)) {
              return;
            }
            if (message.type === "register") {
              registered.resolve(undefined);
              // Admit the peer but withhold its registration acknowledgement.
            } else if (message.type === "unregister") {
              unregistered = true;
              socket.end();
            }
          }, registered.reject),
        );
      });
      t.after(async () => {
        peer?.destroy();
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      });
      server.listen(getBrokerSocketPath());
      await once(server, "listening");
      const native = await createNativeSessionFixture({
        cwd: makeTempDir(t, "intercom-abort-"),
        agentDir: getPiAgentDir(),
      });
      t.after(native.dispose);
      const config = {
        ...loadConfig(),
        brokerCommand: path.join(native.context.cwd, "no-launcher"),
      };
      const lifecycle = new IntercomLifecycle(native.pi, config);
      const connection = new IntercomConnection(
        lifecycle,
        config,
        {
          receipt: () => ({ error: "receipt_not_found" }),
          incoming: async () => undefined,
          parkedHistory: async () => undefined,
          wake: async () => ({ status: "failed", reason: "unused" }),
        },
        new BackgroundReporter(() => null),
      );
      lifecycle.start(native.context);
      const aborted = assert.rejects(connection.ensure(), /cancelled|aborted/);
      await registered.promise;
      lifecycle.invalidate();
      await connection.shutdown();
      await aborted;
      assert.ok(unregistered, "shutdown must join the broker's removal of the admitted peer");
      await closed.promise;
      assert.equal(connection.active, null);
    },
  );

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
      const previousPath = process.env.PATH;
      const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
      process.env.PATH = `${bin}${path.delimiter}${previousPath ?? ""}`;
      process.env.PI_CODING_AGENT_DIR = root;
      t.after(() => {
        if (previousPath === undefined) {
          delete process.env.PATH;
        } else {
          process.env.PATH = previousPath;
        }
        if (previousAgentDir === undefined) {
          delete process.env.PI_CODING_AGENT_DIR;
        } else {
          process.env.PI_CODING_AGENT_DIR = previousAgentDir;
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

  nodeIt("stream frames round-trip multiline and multibyte rows at the exact byte limit", () => {
    const requestId = 'req"\\雪';
    const info = { id: "peer", name: "雪\n", cwd: ".", model: "test" };
    const frame = { type: "sessions", requestId, more: true, sessions: [info] };
    const room = MAX_FRAME_SIZE_BYTES - Buffer.byteLength(JSON.stringify(frame));
    const full = { ...info, name: info.name + "x".repeat(room) };
    const frames = sessionListFrames(requestId, [full, info], true);
    assert.equal(Buffer.byteLength(frames[0] ?? ""), MAX_FRAME_SIZE_BYTES);
    assert.deepEqual(
      frames.map((value): unknown => JSON.parse(value)),
      [{ ...frame, sessions: [full] }, frame, { ...frame, sessions: [], more: false }],
    );
    assert.throws(
      () => sessionListFrames(requestId, [info, { ...full, name: full.name + "x" }], true),
      /too large/,
    );
  });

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
        rows = next;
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
      const devices = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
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
    assert.equal(deduper.delta({ status: "tool:read" }), null, "sent delta is remembered");

    deduper.reset();
    const afterReset = deduper.delta({ name: "worker", status: "idle" });
    assert.deepEqual(
      afterReset,
      { name: "worker", status: "idle" },
      "unseeded delta sends full patch",
    );
  });

  nodeIt(
    "probes Git once on registration and branch switches, skipping unchanged HEAD refreshes",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-perf-");
      const repo = initGitRepo(root, "alpha", "main");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const gitCalls = installCountingWrapper(t, root, "git");

      const { lifecycle, row, refresh } = await connectGitSession(t, repo);
      assert.equal(row.gitBranch, "main");
      assert.equal(row.gitRepo, "alpha");
      assert.equal(row.projectId, lifecycle.gitContext?.projectId);
      assert.equal(gitCalls(), 1, "initial registration");
      assert.equal(lifecycle.gitContext?.gitBranch, "main");

      await refresh();
      assert.equal(gitCalls(), 1, "unchanged HEAD");

      execFileSync(realGit, ["-C", repo, "switch", "-q", "-c", "feat/switch"]);
      await refresh();
      assert.equal(lifecycle.gitContext.gitBranch, "feat/switch");
      assert.equal(gitCalls(), 2, "branch switch");

      await refresh();
      assert.equal(gitCalls(), 2, "unchanged HEAD after switch");
    },
  );

  nodeIt(
    "retries a failed registration or branch probe on the next unchanged HEAD refresh",
    { skip: process.platform === "win32" },
    async (t) => {
      await startIsolatedBroker(t);
      const root = makeTempDir(t, "git-retry-");
      const repo = initGitRepo(root, "alpha");
      const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const failOnce = path.join(root, "fail-next");
      const calls = installCountingWrapper(t, root, "git", failOnce);
      fs.writeFileSync(failOnce, "");
      const { lifecycle, row, refresh } = await connectGitSession(t, repo);
      assert.equal(row.gitBranch, undefined);
      assert.equal(calls(), 1);
      await refresh();
      assert.equal(calls(), 2);
      assert.equal(lifecycle.gitContext?.gitBranch, "main");
      const projectId = lifecycle.gitContext.projectId;
      assert.notEqual(projectId, row.projectId);

      execFileSync(realGit, ["-C", repo, "switch", "-q", "-c", "feature"]);
      fs.writeFileSync(failOnce, "");
      await refresh();
      assert.equal(calls(), 3);
      await refresh();
      assert.equal(calls(), 4);
      assert.equal(lifecycle.gitContext.gitBranch, "feature");
      assert.equal(lifecycle.gitContext.projectId, projectId);
      await refresh();
      assert.equal(calls(), 4);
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
          hasQueued: false,
          markNative: () => undefined,
          owns: () => false,
          queued: () => {
            queuedCalls += 1;
            return [];
          },
          reconcileConsumed: () => undefined,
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

  nodeIt(
    "InboundDeliveryOwner.sendSteers stops before touching later entries when delivery mode changes",
    async (t) => {
      const cwd = makeTempDir(t, "steer-mode-");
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
      const from = {
        id: "peer",
        name: "peer",
        cwd: "/repo",
        model: "fixture",
        startedAt: 1,
        lastSeen: 1,
        lastIntercomActivity: 1,
      };
      const entries = ["first", "second"].map((id, index) => ({
        from,
        message: { id, timestamp: index + 1, content: { text: id } },
        stage: "queued" as const,
        receivedAt: index + 1,
      }));
      let mode: "steer" | "queue" = "steer";
      const remembered: string[] = [];
      const delivery = new InboundDeliveryOwner(
        piRef,
        {
          generation: 1,
          deliveryMode: () => mode,
          live: () => native.context,
        },
        {
          size: entries.length,
          freshRuntime: () => undefined,
          hasQueued: true,
          markNative: () => undefined,
          owns: () => true,
          queued: () => entries,
          reconcileConsumed: () => undefined,
          remember: (entry) => {
            remembered.push(entry.message.id);
          },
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
      const send = t.mock.method(piRef, "sendMessage", () => {
        mode = "queue";
      });
      await delivery.flush(1);
      delivery.reset();
      assert.equal(send.mock.callCount(), 1);
      assert.deepEqual(remembered, ["first"]);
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
            cancelWakes: () => undefined,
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
            restoring: undefined,
            schedule: () => undefined,
            start: async () => undefined,
          },
          journal: {
            size: 0,
            prepareReload: () => undefined,
            clearNative: () => {
              clearNativeCalls += 1;
            },
            consume: () => undefined,
            hasQueued: false,
            reconcileConsumed: () => undefined,
            releaseNative: () => undefined,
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
    "accepted sends survive local failures, but replies never cross the case of an exact ID",
    async (t) => {
      await startIsolatedBroker(t);
      const { native, connection, lifecycle, reporter, config } = await connectionFixture(
        t,
        makeTempDir(t, "ic-send-"),
      );
      const active = await connection.ensure();
      const recipient = new IntercomClient();
      registerDisconnect(t, recipient);
      await recipient.connect({ cwd: REPO_ROOT, model: "fixture" }, "Reply-Peer");
      const outbound = new IntercomOutbound(
        {
          pi: native.pi,
          lifecycle,
          connection,
          devices: new RemoteDevices(config, false),
          journal: { isReply: () => true },
          reporter,
        },
        config,
      );
      const warnings = t.mock.method(reporter, "report", () => undefined);
      const record = t.mock.method(native.pi, "appendEntry", () => {
        throw new Error("journal unavailable");
      });
      const status = t.mock.method(connection, "syncStatus", () => {
        throw new Error("presence unavailable");
      });

      const received: Message[] = [];
      recipient.on("message", (_from: SessionInfo, message: Message) => received.push(message));
      const call = { ctx: native.context, signal: undefined };
      const result = await outbound.send(
        active,
        { action: "send", to: "Reply-Peer", message: "exact match" },
        call,
      );
      assert.equal(result.isError, false, JSON.stringify(result));
      assert.equal(result.details?.delivered, true);
      const wrongCase = await outbound.send(
        active,
        { action: "send", to: "reply-peer", message: "departed peer" },
        call,
      );
      assert.equal(wrongCase.isError, true);
      assert.equal(wrongCase.details?.accepted, false);
      await recipient.listSessions();
      assert.deepEqual(
        received.map((message) => [message.id, message.content.text]),
        [[result.details.messageId, "exact match"]],
      );
      assert.equal(record.mock.callCount(), 1);
      assert.equal(status.mock.callCount(), 1);
      assert.deepEqual(
        warnings.mock.calls.map(({ arguments: [, detail, level] }) => [detail, level]),
        [
          ["Intercom couldn't record the send: journal unavailable", "warning"],
          ["Intercom couldn't update send status: presence unavailable", "warning"],
        ],
      );
    },
  );

  nodeIt("remote last provides the exact local-only recovery call before connecting", async (t) => {
    const { native, connection, config } = await connectionFixture(t, makeTempDir(t, "ic-last-"));
    const devices = new RemoteDevices(
      { ...config, device: "desk", otherDevices: ["laptop"] },
      false,
    );
    const ensure = t.mock.method(connection, "ensure", async () => {
      throw new Error("broker unavailable");
    });
    const unused = async () => {
      throw new Error("unexpected tool operation");
    };
    const tools = new IntercomTools({
      connection,
      outbound: { destination: devices.destination.bind(devices), send: unused },
      inspection: { list: unused, listDevices: unused, status: unused },
    });
    const result = await tools.execute(
      { action: "last", to: "worker@LAPTOP", entryId: "previous", offset: 12 },
      undefined,
      native.context,
    );
    assert.equal(result.isError, true);
    assert.equal(ensure.mock.callCount(), 0);
    assert.equal(
      result.content[0]?.text,
      'last is local-only. No history read. Run intercom({"action":"last","to":"worker","entryId":"previous","offset":12}) on laptop.',
    );
    const cancelled = AbortSignal.abort();
    for (const params of [
      { action: "list" },
      { action: "status" },
      { action: "last", to: "worker" },
      { action: "send", to: "worker", message: "hello" },
      { action: "claim", message: "done" },
    ] as const) {
      const stopped = await tools.execute(params, cancelled, native.context);
      assert.equal(stopped.isError, true);
      assert.match(stopped.content[0]?.text ?? "", /cancelled/u);
    }
    for (const action of ["send", "last"] as const) {
      const invalid = await tools.execute(
        { action, to: "   ", ...(action === "send" ? { message: "hello" } : {}) },
        undefined,
        native.context,
      );
      assert.equal(invalid.isError, true);
      assert.match(invalid.content[0]?.text ?? "", /nonempty name or ID/u);
    }
    assert.equal(ensure.mock.callCount(), 0);
  });

  nodeIt(
    "the supported client rejects invalid message IDs before a guarded broker send",
    async (t) => {
      await startIsolatedBroker(t);
      const client = await connectIntercom({
        spawn: false,
        session: { cwd: REPO_ROOT, model: "fixture" },
      });
      t.after(() => client.disconnect());
      const send = t.mock.method(IntercomClient.prototype, "send");
      const guard = {
        rootSessionId: "session",
        peerId: "peer",
        incarnation: "incarnation",
        applicationGuard: "application",
      };
      for (const messageId of ["", "two\nlines"]) {
        await assert.rejects(
          client.send("peer", { text: "hello", guard, messageId }),
          /An exact guarded nonblocking send with an original message ID is required/u,
        );
      }
      assert.equal(send.mock.callCount(), 0);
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

      const lookups = t.mock.method(IntercomClient.prototype, "listSessions");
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
      assert.deepEqual(
        lookups.mock.calls.map((call) => call.arguments[0]),
        [nativePeerId(rawPiSessionId)],
      );
      await impostor.listSessions(); // Socket barrier: any delivery to impostor precedes this reply.
      assert.deepEqual(deliveredToReal, ["deliver to native id"]);
      assert.deepEqual(deliveredToImpostor, []);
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
      assert.equal(snapshot.headContent.trim(), "ref: refs/heads/branch-b");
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

      assert.equal(await readNativeGitHeadSnapshot(repo), null);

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
      connection.refreshGitContext();
      await waitFor(
        () => lifecycle.gitContext?.gitBranch === "reftable-feature",
        "reftable branch switch updates via git rev-parse instead of stale .invalid stub",
      );
      assert.equal(lifecycle.gitContext.gitBranch, "reftable-feature");
    },
  );
});
