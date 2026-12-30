import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  sessionListFrames,
  MAX_FRAME_SIZE_BYTES,
} from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { connectOrSpawnBroker } from "../../src/pi-intercom/broker/spawn.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { IntercomConnection } from "../../src/pi-intercom/connection.ts";
import { InboundDeliveryOwner } from "../../src/pi-intercom/inbound-delivery.ts";
import { IntercomLifecycle } from "../../src/pi-intercom/lifecycle.ts";
import { IntercomSessionEvents } from "../../src/pi-intercom/session-events.ts";
import { PresenceDeduper } from "../../src/pi-intercom/transport.ts";
import { BackgroundReporter } from "../../src/shared/background-reporting.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  REPO_ROOT,
  makeTempDir,
  isolateRuntimeDir,
  startIsolatedBroker,
  registerDisconnect,
  installCountingWrapper,
  connectionFixture,
} from "../support/intercom-perf.ts";

nodeDescribe("Intercom transport and inbound delivery performance", () => {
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
            if (message["type"] === "register") {
              registered.resolve(undefined);
              // Admit the peer but withhold its registration acknowledgement.
            } else if (message["type"] === "unregister") {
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
        activeSubagents: null,
        activeBackgroundJobs: null,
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
      activeSubagents: null,
      activeBackgroundJobs: null,
    });
    assert.deepEqual(toolDelta, { status: "tool:read" }, "tool boundary emits status-only delta");
    assert.equal(deduper.delta({ status: "tool:read" }), null, "sent delta is remembered");

    assert.deepEqual(
      deduper.delta({ activeSubagents: 2, activeBackgroundJobs: 1 }),
      { activeSubagents: 2, activeBackgroundJobs: 1 },
      "active count changes emit minimal delta",
    );
    assert.equal(
      deduper.delta({ activeSubagents: 2, activeBackgroundJobs: 1 }),
      null,
      "unchanged active counts produce null delta",
    );
    assert.deepEqual(
      deduper.delta({ activeSubagents: 3, activeBackgroundJobs: 1 }),
      { activeSubagents: 3 },
      "incrementing activeSubagents emits only activeSubagents",
    );
    assert.deepEqual(
      deduper.delta({ activeSubagents: null, activeBackgroundJobs: null }),
      { activeSubagents: null, activeBackgroundJobs: null },
      "clearing active counts emits null delta",
    );
    assert.equal(
      deduper.delta({ activeSubagents: null, activeBackgroundJobs: null }),
      null,
      "already-cleared active counts produce null delta",
    );

    deduper.reset();
    const afterReset = deduper.delta({ name: "worker", status: "idle" });
    assert.deepEqual(
      afterReset,
      { name: "worker", status: "idle" },
      "unseeded delta sends full patch",
    );
  });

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
            setActiveSubagents: () => false,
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
    "warm connect-first startup rejects a symlinked runtime directory before connecting",
    { skip: process.platform === "win32" },
    async (t) => {
      const { runtimeDir } = await startIsolatedBroker(t);
      const linkParent = makeTempDir(t, "symlink-rt-");
      const symlinkDir = path.join(linkParent, "link");
      fs.symlinkSync(runtimeDir, symlinkDir);
      const saved = process.env["PI_INTERCOM_RUNTIME_DIR"];
      process.env["PI_INTERCOM_RUNTIME_DIR"] = symlinkDir;
      t.after(() => {
        if (saved === undefined) {
          delete process.env["PI_INTERCOM_RUNTIME_DIR"];
        } else {
          process.env["PI_INTERCOM_RUNTIME_DIR"] = saved;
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
