import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import net from "node:net";
import { test as nodeIt } from "node:test";
import { SendError } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { record } from "../support/assertions.ts";
import { REPO_ROOT, isolatedRuntime } from "../support/intercom-bridge-improvements.ts";

nodeIt(
  "RemoteDevices.send fails fast with SendError not-sent when sender.sessionId is null",
  async () => {
    const devices = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
    let listCalls = 0;
    const sender = {
      sessionId: null,
      listSessions: () => {
        listCalls++;
        return Promise.resolve([]);
      },
    };
    const target = devices.address("peer@far");
    assert.ok(target !== undefined && target.kind === "remote");
    await assert.rejects(
      () => devices.send(sender, target, { options: { text: "hello", messageId: "m-null" } }),
      (error: unknown) => {
        assert.ok(error instanceof SendError);
        assert.deepEqual(error.outcome, { kind: "not-sent", messageId: "m-null" });
        return true;
      },
    );
    assert.equal(listCalls, 0, "must not call listSessions when sessionId is null");
  },
);

nodeIt("remote-cli answer preserves RecoveryError.code on ambiguous last target", async (t) => {
  const runtimeDir = isolatedRuntime(t, "pib-cli-");
  const socketPath = getBrokerSocketPath();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on(
      "data",
      createMessageReader(
        (frame) => {
          const msg = record(frame);
          if (msg["type"] === "register") {
            writeMessage(socket, {
              type: "registered",
              brokerVersion: "1",
              sessionId: "relay-last",
              lastMessages: true,
            });
          } else if (msg["type"] === "list") {
            writeMessage(socket, {
              type: "sessions",
              requestId: msg["requestId"],
              sessions: [
                { id: "peer-1", name: "Dup", cwd: "/a", model: "fixture" },
                { id: "peer-2", name: "Dup", cwd: "/b", model: "fixture" },
              ],
            });
          }
        },
        () => socket.destroy(),
      ),
    );
  });
  server.listen(socketPath);
  await once(server, "listening");
  t.after(async () => {
    for (const s of sockets) {
      s.destroy();
    }
    await new Promise<void>((resolveClose) => {
      server.close(() => {
        resolveClose();
      });
    });
  });

  const child = spawn(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stdin.end(
    JSON.stringify({
      version: 1,
      command: "last",
      origin: "home",
      to: "Dup",
      query: { limit: 100 },
    }),
  );
  const closed: readonly unknown[] = await once(child, "close");
  assert.equal(closed[0], 1);
  const reply = record(JSON.parse(stdout));
  assert.equal(reply["code"], "ambiguous_target");
  assert.match(String(reply["error"]), /matches multiple sessions/i);
});
