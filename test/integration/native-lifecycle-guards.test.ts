import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { stopUnhealthyBrokerBeforeSpawn } from "../../src/pi-intercom/broker/spawn.ts";
import { text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, pidPath, startBroker } from "../support/pi-intercom-broker.ts";

nodeTest(
  "real broker startup writes a backward-readable PID identity and stays protected",
  async (t) => {
    isolatedAgent(t);
    const broker = await startBroker(t);
    const keeper = new IntercomClient();
    deferCleanup(t, () => keeper.disconnect());
    await keeper.connect({ name: "keeper", cwd: text(process.env["HOME"]), model: "none" });
    const file = pidPath();
    const record = readFileSync(file, "utf8");
    assert.equal(Number.parseInt(record, 10), broker.pid);
    if (process.platform === "linux") {
      assert.match(record, /^\d+\nlinux-v1 /);
    }
    // An unhealthy-socket observation must not override a matching live identity.
    const probe = t.mock.method(net, "connect", () => {
      const socket = new net.Socket();
      queueMicrotask(() => {
        socket.emit("error", new Error("controlled unhealthy socket observation"));
      });
      return socket;
    });
    try {
      await assert.rejects(stopUnhealthyBrokerBeforeSpawn(), /refusing to spawn a second broker/);
    } finally {
      probe.mock.restore();
    }
    assert.equal(readFileSync(file, "utf8"), record);
    assert.equal(keeper.isConnected(), true);
    await keeper.listSessions();
  },
);
