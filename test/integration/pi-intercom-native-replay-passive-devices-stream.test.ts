import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { BROKER_REGISTRATION_TIMEOUT_MS } from "../../src/pi-intercom/broker/connection.ts";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import { projectRead } from "../../src/pi-intercom/broker/project-leads.ts";
import { waitFor } from "../support/native-readiness.ts";
import { record, text } from "../support/assertions.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import {
  createPassiveReplayFixtures,
  listenLeadSocket,
  observeDeviceProcesses,
} from "../support/native-intercom-replay-passive-fixtures.ts";

const fixture = await createNativeIntercomReplay();
const { agentDir } = fixture;
const publicationFixture = createPassiveReplayFixtures(fixture);

for (const outcome of ["expiry", "empty publication", "new publication"] as const) {
  nodeTest(`a planned lead EOF retains the committed snapshot until ${outcome}`, async (t) => {
    const f = publicationFixture(t);
    const { leads, peer, reader } = await f.localDevice({
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
    const endpoint = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "handoff-leads.sock");
    await using server = await listenLeadSocket(endpoint);
    const peers: net.Socket[] = [];
    const open = async () => {
      const accepted = once(server, "connection");
      const client = net.connect(endpoint);
      peers.push(client);
      const socket: unknown = (await accepted)[0];
      assert.ok(socket instanceof net.Socket);
      peers.push(socket);
      return { client, socket };
    };
    const header = { version: 1, type: "publish-leads", origin: "mobile" };
    const marker = { ...header, pong: true, handoffMs: 2 * BROKER_REGISTRATION_TIMEOUT_MS };
    const row = (id: string) => ({
      ...header,
      row: { id, cwd: ".", model: "fixture", leadSignals: f.work.leadSignals },
    });
    const ids = () => leads.matches(f.reader).map((lead) => lead.id);
    const noticed = () => once(reader, "data", { signal: AbortSignal.timeout(5_000) });
    const writes = t.mock.method(peer.socket, "write");
    try {
      const incumbent = await open();
      const published = Promise.withResolvers<unknown>();
      incumbent.client.on("data", createMessageReader(published.resolve, published.reject));
      const initial = noticed();
      leads.receive(incumbent.socket, row("committed"));
      leads.receive(incumbent.socket, header);
      const [, ack] = await Promise.all([initial, published.promise]);
      assert.deepEqual(ack, { type: "published", leadHandoff: 1 });
      assert.deepEqual(ids(), ["committed@mobile"]);
      // This fixture bypasses the list router. Mirror the successful project list boundary.
      projectRead(peer);

      t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
      leads.receive(incumbent.socket, marker);
      const ended = once(incumbent.socket, "close", { signal: AbortSignal.timeout(5_000) });
      incumbent.client.end();
      await ended;
      assert.deepEqual(ids(), ["committed@mobile"]);

      t.mock.timers.tick(BROKER_REGISTRATION_TIMEOUT_MS - 1);
      const next = await open();
      if (outcome !== "empty publication") {
        leads.receive(next.socket, row("successor"));
        leads.receive(next.socket, marker);
        assert.deepEqual(ids(), ["committed@mobile"], "no hold or visibility for uncommitted rows");
      }
      assert.equal(writes.mock.callCount(), 1, "holding the same snapshot does not invalidate it");
      const changed = noticed();
      if (outcome === "expiry") {
        t.mock.timers.tick(1);
      } else {
        leads.receive(next.socket, header);
      }
      await changed;
      assert.equal(writes.mock.callCount(), 2, "only the replacement or expiry invalidates");
      const expected = outcome === "new publication" ? ["successor@mobile"] : [];
      assert.deepEqual(ids(), expected);
      projectRead(peer);
      t.mock.timers.tick(BROKER_REGISTRATION_TIMEOUT_MS);
      assert.deepEqual(ids(), expected, "the old hold cannot change the resulting snapshot");
      assert.equal(writes.mock.callCount(), 2, "no further invalidation after the hold is gone");
      assert.deepEqual(f.devices.calls(), []);
    } finally {
      for (const socket of peers) {
        socket.destroy();
      }
    }
  });
}

nodeTest(
  "passive device leads stay silent after clean push withdrawal across turns and clock jumps",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
    const sender = await f.sender();
    const connected = once(server, "connection", { signal: AbortSignal.timeout(5000) });
    sender.client.updatePresence(f.work);
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    try {
      socket.on(
        "data",
        createMessageReader(
          (value) => receiver.receive(socket, record(value)),
          () => assert.fail("invalid publication"),
        ),
      );
      await waitFor(() => socket.bytesWritten > 0, "the receiver acknowledged the live snapshot");
      assert.deepEqual(
        receiver.matches(f.reader).map((row) => row.name),
        ["main"],
      );
      const pulls = observeDeviceProcesses(t);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      sender.client.updatePresence({ leadPaths: null });
      await closed;
      assert.deepEqual(receiver.matches(f.reader), []);
      now += 3_600_000;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      // Flush yieldToBroker and any microtask continuation before asserting zero spawns.
      await nextTurn();
      await nextTurn();
      await Promise.allSettled(pulls);
      assert.equal(pulls.length, 0, "clean withdrawal must not spawn any follow-up SSH process");
      assert.deepEqual(
        f.devices.calls().filter((line) => line.includes(" mobile ")),
        [],
        "clean withdrawal must not trigger follow-up SSH lookups",
      );
      assert.equal(f.devices.calls().length, 1);
    } finally {
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads preserve a parked cache when an uncommitted push drops",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    const children = observeDeviceProcesses(t);
    assert.deepEqual(receiver.matches(f.reader), []);
    await nextTurn();
    assert.equal(children.length, 1);
    await children[0];
    await nextTurn();

    const sockPath = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "partial-push.sock");
    await using server = await listenLeadSocket(sockPath);
    const openSocket = async () => {
      const accepted = once(server, "connection");
      const client = net.connect(sockPath);
      const socket: unknown = (await accepted)[0];
      assert.ok(socket instanceof net.Socket);
      return { client, socket };
    };
    const header = { version: 1, type: "publish-leads", origin: "mobile" };
    const first = await openSocket();
    let committed: Awaited<ReturnType<typeof openSocket>> | undefined;
    let replacement: Awaited<ReturnType<typeof openSocket>> | undefined;
    try {
      const closed = once(first.socket, "close", { signal: AbortSignal.timeout(5000) });
      receiver.receive(first.socket, {
        ...header,
        row: { id: "partial", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      first.client.destroy();
      await closed;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      await nextTurn();
      await nextTurn();
      assert.equal(
        children.length,
        1,
        "an uncommitted push drop must not erase the previously parked cache",
      );

      // A replacement stream arriving before a committed-empty stream closes must
      // also keep the device parked if the replacement drops before committing.
      committed = await openSocket();
      const firstAck = once(committed.client, "data");
      receiver.receive(committed.socket, {
        ...header,
        row: { id: "active", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      receiver.receive(committed.socket, header);
      await firstAck;
      const emptyAck = once(committed.client, "data");
      receiver.receive(committed.socket, header);
      await emptyAck;
      replacement = await openSocket();
      const committedClosed = once(committed.socket, "close", {
        signal: AbortSignal.timeout(5000),
      });
      const replacementClosed = once(replacement.socket, "close", {
        signal: AbortSignal.timeout(5000),
      });
      receiver.receive(replacement.socket, {
        ...header,
        row: { id: "partial-2", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      await committedClosed;
      replacement.client.destroy();
      await replacementClosed;
      assert.deepEqual(receiver.matches(f.reader), []);
      assert.deepEqual(receiver.matches({ ...f.reader }), []);
      await nextTurn();
      await nextTurn();
      assert.equal(
        children.length,
        1,
        "replacing a committed-empty stream with an uncommitted drop must stay parked",
      );
    } finally {
      first.client.destroy();
      first.socket.destroy();
      committed?.client.destroy();
      committed?.socket.destroy();
      replacement?.client.destroy();
      replacement?.socket.destroy();
      rmSync(sockPath, { force: true });
    }
  },
);

nodeTest(
  "passive device leads keep a committed empty withdrawal parked after a liveness timeout",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    const children = observeDeviceProcesses(t);
    const sockPath = path.join(
      text(process.env["PI_INTERCOM_RUNTIME_DIR"]),
      "blackhole-empty.sock",
    );
    await using server = await listenLeadSocket(sockPath);
    const accepted = once(server, "connection");
    const client = net.connect(sockPath);
    const socket: unknown = (await accepted)[0];
    assert.ok(socket instanceof net.Socket);
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      const header = { version: 1, type: "publish-leads", origin: "mobile" };
      const firstAck = once(client, "data");
      receiver.receive(socket, {
        ...header,
        row: { id: "first", cwd: ".", model: "pi", leadSignals: f.work.leadSignals },
      });
      receiver.receive(socket, header);
      await firstAck;
      assert.deepEqual(
        receiver.matches(f.reader).map((row) => row.id),
        ["first@mobile"],
      );
      const emptyAck = once(client, "data");
      receiver.receive(socket, header);
      await emptyAck;
      assert.deepEqual(receiver.matches(f.reader), []);

      // Blackhole the socket before EOF and let the liveness probe time out.
      client.pause();
      t.mock.timers.tick(60_000);
      assert.deepEqual(receiver.matches(f.reader), []);
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      t.mock.timers.tick(5000);
      assert.ok(socket.destroyed);
      await closed;

      for (const elapsed of [60_000, 300_000, 3_600_000]) {
        t.mock.timers.tick(elapsed);
        assert.deepEqual(receiver.matches(f.reader), []);
        assert.deepEqual(receiver.matches({ ...f.reader }), []);
        await nextTurn();
        await nextTurn();
      }
      assert.equal(
        children.length,
        0,
        "a liveness timeout after a committed empty withdrawal must stay parked",
      );
    } finally {
      t.mock.timers.reset();
      client.destroy();
      socket.destroy();
      rmSync(sockPath, { force: true });
    }
  },
);

nodeTest(
  "passive device leads are owned by the current stream, independent of snapshot age",
  async (t) => {
    const { work, reader, passiveReceiver } = publicationFixture(t);
    const discovery = passiveReceiver();
    const pathName = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "leads.sock");
    await using server = await listenLeadSocket(pathName);
    const publish = async (id: string) => {
      const accepted = once(server, "connection");
      const client = net.connect(pathName);
      const socket: unknown = (await accepted)[0];
      assert.ok(socket instanceof net.Socket);
      const header = { version: 1, type: "publish-leads", origin: "MOBILE" };
      discovery.receive(socket, {
        ...header,
        row: { id, cwd: ".", model: "pi", leadSignals: work.leadSignals },
      });
      discovery.receive(socket, header);
      await once(client, "data", { signal: AbortSignal.timeout(2000) });
      return client;
    };
    await using first = await publish("first");
    const departed = once(first, "close");
    first.resume();
    await using current = await publish("current");
    await departed;
    const future = Date.now() + 600_000;
    t.mock.method(Date, "now", () => future);
    assert.deepEqual(
      discovery.matches(reader).map((row) => row.id),
      ["current@mobile"],
    );
    assert.ok(!current.destroyed);
    const closed = once(current, "close", { signal: AbortSignal.timeout(5000) });
    const file = path.join(agentDir, "intercom/config.json");
    writeFileSync(`${file}.next`, JSON.stringify({ device: "far", otherDevices: [] }));
    renameSync(`${file}.next`, file);
    assert.deepEqual(discovery.matches(reader), [], "atomic replacement revokes a live stream");
    await closed;
  },
);

nodeTest(
  "passive device leads probe only on demand and withdraw a silent stream without EOF",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
    const sender = await f.sender();
    const connected = once(server, "connection");
    sender.client.updatePresence(f.work);
    const accepted: unknown = (await connected)[0];
    assert.ok(accepted instanceof net.Socket);
    const socket = accepted;
    const ready: PromiseWithResolvers<void> = Promise.withResolvers();
    const pong: PromiseWithResolvers<void> = Promise.withResolvers();
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          receiver.receive(socket, frame);
          if (frame["pong"] === true) {
            pong.resolve();
          } else if (frame["row"] === undefined) {
            ready.resolve();
          }
        }, ready.reject),
      );
      await ready.promise;
      const writes = t.mock.method(socket, "write");
      const matches = () => receiver.matches(f.reader).map((row) => row.name);
      t.mock.timers.tick(59_999);
      assert.deepEqual(matches(), ["main"]);
      t.mock.timers.tick(1);
      assert.equal(writes.mock.callCount(), 0, "no background ping");
      assert.deepEqual(matches(), ["main"]);
      assert.deepEqual(matches(), ["main"]);
      assert.equal(writes.mock.callCount(), 1, "concurrent readers share one ping");
      await pong.promise;
      t.mock.timers.tick(59_999);
      assert.deepEqual(matches(), ["main"], "a pong cancels the deadline and resets the age");
      assert.equal(writes.mock.callCount(), 1);
      socket.pause();
      t.mock.timers.tick(1);
      assert.deepEqual(matches(), ["main"]);
      assert.equal(writes.mock.callCount(), 2);
      t.mock.timers.tick(4999);
      assert.equal(socket.destroyed, false);
      const closed = once(socket, "close");
      t.mock.timers.tick(1);
      assert.ok(socket.destroyed);
      await closed;
      assert.deepEqual(matches(), []);
      await nextTurn();
      assert.equal(f.devices.calls().length, 1, "a probe must not start another SSH client");
    } finally {
      t.mock.timers.reset();
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

for (const transport of ["lookup", "publication"]) {
  nodeTest(
    `broker shutdown reaps a live private lead ${transport}`,
    { timeout: 10_000 },
    async (t) => {
      const f = publicationFixture(t);
      const endpoint = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "observe-ssh.sock");
      const pidFile = path.join(f.devices.fixture, "ssh.pid");
      await using observer = net.createServer().listen(endpoint);
      await once(observer, "listening", { signal: t.signal });
      writeFileSync(
        path.join(f.devices.fixture, "bin", "ssh"),
        `#!${process.execPath}
const { writeFileSync } = require("node:fs");
const { createConnection } = require("node:net");
writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
const socket = createConnection(${JSON.stringify(endpoint)});
socket.resume();
`,
        { mode: 0o700 },
      );
      const connected = once(observer, "connection", { signal: t.signal });
      const { client, child } = transport === "lookup" ? await f.receiver() : await f.sender();
      if (transport === "lookup") {
        client.updatePresence(f.watch);
        assert.deepEqual(await client.projectLeads(true), []);
      } else {
        client.updatePresence(f.work);
      }
      const socket: unknown = (await connected)[0];
      assert.ok(socket instanceof net.Socket);
      const ssh = Number(readFileSync(pidFile, "utf8"));
      assert.ok(Number.isSafeInteger(ssh) && ssh > 1 && ssh !== child.pid);
      const sshClosed = once(socket, "close", { signal: t.signal });
      try {
        process.kill(ssh, 0);
        const brokerClosed = once(child, "close", { signal: t.signal });
        child.kill("SIGTERM");
        assert.deepEqual(await brokerClosed, [0, null]);
        assert.throws(() => process.kill(ssh, 0), { code: "ESRCH" });
      } finally {
        socket.end();
        await sshClosed;
      }
    },
  );
}
