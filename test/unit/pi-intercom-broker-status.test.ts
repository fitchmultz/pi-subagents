import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { renameSync, rmSync } from "node:fs";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { readBrokerStatus } from "../../src/pi-intercom/broker/spawn.ts";
import { brokerPackageVersion } from "../../src/pi-intercom/broker/version.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { brokerStatusFixture } from "../support/intercom-broker-spawn.ts";

function writeBrokerStatus(socket: net.Socket): void {
  writeMessage(socket, {
    type: "broker_status",
    pid: process.pid,
    version: brokerPackageVersion(),
  });
}

for (const replacement of [true, false]) {
  nodeTest(
    `early-close broker status ${replacement ? "recovers on replacement" : "times out without replacement"}`,
    async () => {
      const fixture = brokerStatusFixture(true);
      const firstClosed = Promise.withResolvers<Promise<void>>();
      try {
        const first = await fixture.listen((socket, connection, close) => {
          socket.destroy();
          if (connection === 2) {
            fixture.releaseClaim();
            firstClosed.resolve(close());
          }
        });
        const pending = readBrokerStatus(replacement ? 1000 : 600);
        if (replacement) {
          await Promise.race([firstClosed.promise, pending]);
          await fixture.listen(writeBrokerStatus);
          await assertStatus(pending);
        } else {
          await assert.rejects(pending, /broker status timed out/iu);
          await firstClosed.promise;
        }
        assert.equal(first.connections(), 2);
      } finally {
        await fixture.close();
      }
    },
  );
}

async function assertStatus(pending: ReturnType<typeof readBrokerStatus>): Promise<void> {
  const status = await pending;
  assert.equal(status.pid, process.pid);
  assert.equal(status.version, brokerPackageVersion());
}

nodeTest("broker status propagates transient socket errors without handoff evidence", async () => {
  const fixture = brokerStatusFixture();
  try {
    const placeholder = await fixture.listen(() => undefined);
    renameSync(fixture.socketPath, fixture.stalePath);
    await placeholder.close();
    renameSync(fixture.stalePath, fixture.socketPath);
    await assert.rejects(readBrokerStatus(1000), { code: "ECONNREFUSED" });
  } finally {
    await fixture.close();
  }
});

nodeTest("broker status waits for a missing socket during an upgrade claim", async () => {
  const fixture = brokerStatusFixture(true);
  try {
    const pending = readBrokerStatus(1000);
    await fixture.listen(writeBrokerStatus);
    await assertStatus(pending);
  } finally {
    await fixture.close();
  }
});

for (const stale of [false, true]) {
  nodeTest(
    `broker status follows a reconnect frame ${stale ? "through kernel refusal" : "to a replacement listener"}`,
    async (t) => {
      const fixture = brokerStatusFixture();
      const firstClosed = Promise.withResolvers<Promise<void>>();
      const refused = Promise.withResolvers<string | undefined>();
      if (stale) {
        const connect = net.connect;
        t.mock.method(net, "connect", (options: net.NetConnectOpts) => {
          const socket = connect(options);
          socket.once("error", (error: NodeJS.ErrnoException) => refused.resolve(error.code));
          return socket;
        });
      }
      try {
        await fixture.listen((socket, _connection, close) => {
          writeMessage(socket, { type: "reconnect" });
          if (stale) {
            renameSync(fixture.socketPath, fixture.stalePath);
          }
          firstClosed.resolve(close());
        });
        const pending = readBrokerStatus(1000);
        await Promise.race([firstClosed.promise, pending]);
        if (stale) {
          renameSync(fixture.stalePath, fixture.socketPath);
          assert.equal(await Promise.race([refused.promise, pending]), "ECONNREFUSED");
          rmSync(fixture.socketPath);
        }
        await fixture.listen(writeBrokerStatus);
        await assertStatus(pending);
      } finally {
        await fixture.close();
      }
    },
  );
}
