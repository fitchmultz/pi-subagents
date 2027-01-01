import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net, { createConnection } from "node:net";
import { it as nodeIt } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { agyConversationIndexPath } from "../../src/pi-intercom/agy/paths.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  parseJsonRecord,
  readLineFromSocket,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { waitFor } from "../support/native-readiness.ts";

for (const harness of ["agy", "claude"]) {
  nodeIt(`${harness} concurrent binds publish only one listener`, async (t) => {
    const hubs = Array.from({ length: 2 }, () =>
      harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub(),
    );
    t.after(async () => {
      await Promise.all(hubs.map((hub) => hub.close()));
    });
    const results = await Promise.all(hubs.map((hub) => hub.start()));
    assert.equal(results.filter((socketPath) => socketPath !== null).length, 1);
  });

  nodeIt(`${harness} shutdown joins an in-flight socket bind`, async (t) => {
    const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
    const create = t.mock.method(net, "createServer");
    const started = hub.start();
    const listener = create.mock.calls[0]?.result;
    assert.equal(listener?.listening, true);
    await hub.close();
    assert.equal(listener.listening, false);
    assert.equal(await started, null);
  });

  nodeIt(`${harness} closes the listener without unlinking its successor`, async (t) => {
    const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
    const create = t.mock.method(net, "createServer");
    t.after(() => hub.close());
    const socketPath = await hub.start();
    assert.ok(socketPath !== null);
    const listener = create.mock.calls[0]?.result;
    assert.equal(listener?.listening, true);
    fs.unlinkSync(socketPath);
    await using successor = net.createServer((socket) => {
      socket.once("data", () => socket.end("successor\n"));
    });
    successor.listen(socketPath);
    await once(successor, "listening");
    await hub.close();
    assert.equal(listener.listening, false);
    assert.equal((await readLineFromSocket(socketPath, "ping", 2000)).line, "successor");
  });

  nodeIt(`${harness} shutdown stops admission and joins active and retired peers`, async (t) => {
    const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
    const retired = Promise.withResolvers<undefined>();
    const current = Promise.withResolvers<undefined>();
    const start = t.mock.method(ExternalPeer.prototype, "start", () => undefined);
    const close = t.mock.method(ExternalPeer.prototype, "close", () => retired.promise);
    const socketPath = await hub.start();
    assert.ok(socketPath !== null);
    const idle = createConnection(socketPath);
    t.after(async () => {
      idle.destroy();
      retired.resolve(undefined);
      current.resolve(undefined);
      await hub.close();
    });
    await once(idle, "connect");
    idle.write('{"type":"hook"');
    const hook = async (id: string, event: string) => {
      const payload =
        harness === "agy"
          ? { conversationId: id, hookEventName: event, fullyIdle: event === "Stop" }
          : { session_id: id, hook_event_name: event };
      const response = await readLineFromSocket(
        socketPath,
        JSON.stringify({ type: "hook", harness, payload }),
        2000,
      );
      assert.equal(response.line, "{}");
    };
    await hook("retired-peer", harness === "agy" ? "Stop" : "SessionEnd");
    await hook("active-peer", "UserPromptSubmit");
    assert.equal(close.mock.callCount(), 1);
    close.mock.mockImplementation(() => current.promise);
    const lateSocket = hub instanceof AgyBridgeHub ? undefined : createConnection(socketPath);
    t.after(() => lateSocket?.destroy());
    let lateReply: Promise<string | undefined> | undefined;
    if (lateSocket !== undefined) {
      await once(lateSocket, "connect");
      lateSocket.setEncoding("utf8");
      lateReply = new Promise<string | undefined>((resolve) => {
        let buffer = "";
        lateSocket.on("data", (chunk: string) => {
          buffer += chunk;
          const newline = buffer.indexOf("\n");
          if (newline !== -1) {
            resolve(buffer.slice(0, newline));
          }
        });
        lateSocket.once("close", () => resolve(undefined));
        lateSocket.once("error", () => resolve(undefined));
      });
    }
    const closing = hub.close();
    assert.equal(hub.close(), closing);
    assert.equal(fs.existsSync(socketPath), false);
    if (hub instanceof AgyBridgeHub) {
      const result = await hub.executeTool(
        { action: "status" },
        { conversationId: "late-peer" },
        undefined,
      );
      assert.equal(result.isError, true);
    } else {
      assert.ok(lateSocket !== undefined);
      assert.ok(lateReply !== undefined);
      lateSocket.write(
        `${JSON.stringify({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args: { action: "status" },
          context: { sessionId: "late-peer" },
        })}\n`,
      );
      const replyText = await lateReply;
      if (replyText !== undefined) {
        const reply = parseJsonRecord(replyText);
        assert.ok(reply !== undefined);
        assert.equal(reply["isError"], true);
      }
    }
    assert.equal(start.mock.callCount(), 2);
    assert.equal(close.mock.callCount(), 2);
    const settled = t.mock.fn();
    const done = closing.then(settled);
    current.resolve(undefined);
    if (!idle.destroyed) {
      await once(idle, "close", { signal: AbortSignal.timeout(2000) });
    }
    await nextTurn();
    assert.equal(settled.mock.callCount(), 0);
    retired.resolve(undefined);
    await done;
    assert.equal(hub.close(), closing);
  });
}

for (const retireBeforeArm of [true, false]) {
  nodeIt(
    `agy reclaims the control socket when its owner exits ${retireBeforeArm ? "before" : "after"} watch setup`,
    async (t) => {
      const owner = new AgyBridgeHub(process.pid);
      const successor = new AgyBridgeHub(process.pid);
      t.after(async () => {
        await Promise.all([owner.close(), successor.close()]);
      });
      const socketPath = await owner.start();
      assert.ok(socketPath !== null);
      const watch = t.mock.method(fs, "watch");
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const connect = t.mock.method(net, "createConnection");
      let retiring: Promise<void> | undefined;
      const started = successor.start();
      if (retireBeforeArm) {
        // Let the real probe connect successfully, but remove its endpoint before the watch arms.
        const probe = connect.mock.calls[0]?.result;
        assert.ok(probe !== undefined);
        probe.prependOnceListener("connect", () => {
          retiring = owner.close();
        });
      }
      assert.equal(await started, null);
      await (retiring ?? owner.close());
      await waitFor(() => successor.controlSocketPath === socketPath, "agy socket reclaim", 3500);
      assert.equal((await readLineFromSocket(socketPath, "{}", 2000)).line, "{}");
      if (process.platform === "darwin") {
        assert.equal(watch.mock.callCount(), 0, "Darwin socket reclaim must not call fs.watch");
      }
    },
  );
}

nodeIt("AgyBridgeHub retires non-active peers when they become idle on Stop", async (t) => {
  const lsPid = 900000 + (process.pid % 10000);
  const hub = new AgyBridgeHub(lsPid);
  t.after(async () => {
    await hub.close();
  });
  const socketPath = await hub.start();
  assert.ok(socketPath !== null);

  const sendHook = async (payload: Record<string, unknown>) => {
    await new Promise<void>((resolve, reject) => {
      const sock = createConnection(socketPath);
      sock.once("error", reject);
      sock.on("connect", () => {
        sock.write(`${JSON.stringify({ type: "hook", payload })}\n`);
      });
      sock.once("data", () => {
        sock.end();
        resolve();
      });
    });
  };

  const convA = "conv-retire-aaaa";
  const convB = "conv-retire-bbbb";
  const convC = "conv-retire-cccc";
  await sendHook({
    hookEventName: "PreToolUse",
    conversationId: convA,
    toolCall: { name: "bash" },
  });
  await sendHook({ hookEventName: "SessionStart", conversationId: convB });
  await sendHook({ hookEventName: "Stop", conversationId: convB, fullyIdle: true });
  await sendHook({ hookEventName: "SessionStart", conversationId: convC });
  assert.equal(fs.existsSync(agyConversationIndexPath(convA)), true, "busy convA stayed alive");
  assert.equal(
    fs.existsSync(agyConversationIndexPath(convB)),
    false,
    "idle convB retired on switch",
  );
  assert.equal(fs.existsSync(agyConversationIndexPath(convC)), true, "active convC alive");

  // Stop with fullyIdle:false keeps convA working and does not retire idle peers.
  await sendHook({ hookEventName: "Stop", conversationId: convA, fullyIdle: false });
  assert.equal(
    fs.existsSync(agyConversationIndexPath(convA)),
    true,
    "convA stays alive while not fully idle",
  );

  // Once convA finishes its turn with Stop while convC is active, convA must retire immediately.
  await sendHook({ hookEventName: "Stop", conversationId: convA, fullyIdle: true });
  assert.equal(
    fs.existsSync(agyConversationIndexPath(convA)),
    false,
    "non-active convA retired on Stop",
  );
  assert.equal(fs.existsSync(agyConversationIndexPath(convC)), true, "active convC remains");
});
