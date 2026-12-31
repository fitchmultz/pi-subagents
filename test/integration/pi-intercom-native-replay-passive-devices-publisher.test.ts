import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { waitFor } from "../support/native-readiness.ts";
import { record } from "../support/assertions.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import {
  createPassiveReplayFixtures,
  listenLeadSocket,
  observeDeviceProcesses,
} from "../support/native-intercom-replay-passive-fixtures.ts";

const fixture = await createNativeIntercomReplay();
const publicationFixture = createPassiveReplayFixtures(fixture);

nodeTest(
  "passive device leads back off disconnected publications across real lead changes",
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await f.localDevice({
      device: "mobile",
      otherDevices: ["quiet", "far", "down"],
      publishLeads: true,
    });
    const children = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const change = async (elapsed: number) => {
      now += elapsed;
      peer.info.name = randomUUID();
      leads.changed();
      await nextTurn();
      await Promise.allSettled(children);
    };
    await change(0);
    await change(1000);
    await change(1000);
    assert.equal(f.devices.calls().length, 3);
    await change(28_000);
    assert.equal(f.devices.calls().length, 6);
    await change(30_000);
    assert.equal(f.devices.calls().length, 6);
    await change(30_000);
    assert.equal(f.devices.calls().length, 9);
  },
);

for (const withdrawDuringProbe of [false, true]) {
  nodeTest(
    `passive device lead publishers time out a silent probe ${withdrawDuringProbe ? "after a canceled withdrawal" : "on an unchanged turn"}`,
    { timeout: 10_000 },
    async (t) => {
      const f = publicationFixture(t);
      const { peer, leads } = await f.localDevice({
        device: "mobile",
        otherDevices: ["far"],
        publishLeads: true,
      });
      await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
      const children = observeDeviceProcesses(t);
      const connected = once(server, "connection");
      t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
      t.mock.method(performance, "now", () => Date.now());
      leads.changed();
      const socket: unknown = (await connected)[0];
      assert.ok(socket instanceof net.Socket);
      const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers();
      const ping: PromiseWithResolvers<void> = Promise.withResolvers();
      let probes = 0;
      try {
        socket.on(
          "data",
          createMessageReader((value) => {
            const frame = record(value);
            if (frame["row"] !== undefined) {
              return;
            }
            if (frame["ping"] === true) {
              probes++;
              ping.resolve();
            } else if (frame["pong"] === true) {
              acknowledged.resolve();
            } else {
              writeMessage(socket, { type: "published" });
              // The pong proves the publisher processed the preceding ACK.
              writeMessage(socket, { type: "ping" });
            }
          }, acknowledged.reject),
        );
        await acknowledged.promise;
        t.mock.timers.tick(withdrawDuringProbe ? 60_000 : 300_000);
        assert.equal(probes, 0);
        leads.matches(f.reader);
        leads.matches(f.reader);
        await ping.promise;
        if (withdrawDuringProbe) {
          t.mock.timers.tick(1000);
          peer.lead = undefined;
          leads.changed();
          await nextTurn();
          t.mock.timers.tick(1000);
          peer.lead = f.reader.lead;
          leads.changed();
          await nextTurn();
        }
        // A canceled withdrawal must not restart the original 5s probe deadline.
        t.mock.timers.tick(withdrawDuringProbe ? 2999 : 4999);
        assert.equal(socket.destroyed, false);
        t.mock.timers.tick(1);
        await children[0];
        assert.equal(probes, 1);
        assert.equal(children.length, 1);
      } finally {
        leads.stop();
        socket.destroy();
        t.mock.timers.reset();
      }
    },
  );
}

nodeTest("passive device leads never start a legacy stdin reader for a publication", async (t) => {
  const f = publicationFixture(t);
  mkdirSync(path.dirname(f.devices.legacyCli), { recursive: true });
  writeFileSync(f.devices.legacyCli, "process.stdin.resume();");
  const { leads } = await f.localDevice({
    device: "mobile",
    otherDevices: ["legacy"],
    publishLeads: true,
  });
  await using _server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
  const children = observeDeviceProcesses(t);
  leads.changed();
  await nextTurn();
  await waitFor(
    () => f.devices.boots().length > 0 || existsSync(path.join(f.devices.fixture, "ended.log")),
    "legacy capability check",
  );
  assert.deepEqual(f.devices.boots(), []);
  await children[0];
  leads.changed();
  await nextTurn();
  assert.equal(children.length, 1);
  const later = Date.now() + 30_000;
  t.mock.method(Date, "now", () => later);
  writeFileSync(
    path.join(path.dirname(f.devices.legacyCli), "publish-leads.js"),
    "process.stdin.once('data', () => process.stdin.destroy());",
  );
  leads.changed();
  await nextTurn();
  assert.equal(children.length, 2, "the publisher retries on demand after an upgrade");
  await children[1];
  assert.deepEqual(f.devices.boots(), [f.devices.farRuntime]);
});

nodeTest(
  "passive device leads restore the publish ACK deadline when a withdrawal is canceled",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await f.localDevice({
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    t.mock.method(performance, "now", () => Date.now());
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    let commits = 0;
    const commitArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    const emptyCommitArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    const pongArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame["pong"] === true) {
            pongArrived.resolve();
          } else if (frame["row"] === undefined) {
            commits++;
            if (commits === 1) {
              commitArrived.resolve();
            } else if (commits === 2) {
              emptyCommitArrived.resolve();
            }
          }
        }, pongArrived.reject),
      );
      await commitArrived.promise;
      // Withdraw while the initial ACK is still pending, then resume before 5s.
      t.mock.timers.tick(1000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      // Passing the canceled withdrawal's 5s window must not kill the live stream.
      t.mock.timers.tick(6000);
      assert.equal(socket.destroyed, false);
      assert.equal(children.length, 1);
      writeMessage(socket, { type: "published" });
      writeMessage(socket, { type: "ping" });
      await pongArrived.promise;
      assert.equal(children.length, 1);

      // Repeated withdraw/update cycles while an empty flush is unacknowledged
      // must still enforce the original 30s budget rather than resetting it.
      peer.lead = undefined;
      leads.changed();
      await emptyCommitArrived.promise;
      t.mock.timers.tick(2000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(15_000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(11_999);
      assert.equal(socket.destroyed, false);
      t.mock.timers.tick(1);
      await children[0];
      assert.equal(children.length, 1);
    } finally {
      leads.stop();
      socket.destroy();
      t.mock.timers.reset();
    }
  },
);
