import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { hash, randomUUID } from "node:crypto";
import { channel as diagnosticChannel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { listDeviceLeads } from "../../src/pi-intercom/devices.ts";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { waitFor } from "../support/native-readiness.ts";
import { readJson, record, records, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const { root, agentDir, launchBroker } = fixture;
const { standInDevices } = createReplayDevices(fixture);

function publicationFixture(t: TestContext) {
  const original = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
  const configPath = path.join(agentDir, "intercom/config.json");
  mkdirSync(path.dirname(configPath), { recursive: true });
  const brokers: ChildProcess[] = [];
  const clients: InstanceType<typeof IntercomClient>[] = [];
  t.after(async () => {
    process.env["PI_INTERCOM_RUNTIME_DIR"] = original;
    rmSync(configPath, { force: true });
    for (const client of clients) {
      await client.disconnect();
    }
    for (const child of brokers) {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.kill();
        await exited;
      }
    }
  });
  const devices = standInDevices(t);
  const startDevice = async (runtime: string, config: object) => {
    let log = "";
    const profile = path.join(devices.fixture, path.basename(runtime));
    const profileFile = path.join(profile, "intercom/config.json");
    mkdirSync(path.join(profile, "intercom"), { recursive: true });
    writeFileSync(profileFile, JSON.stringify(config));
    const child = launchBroker(
      runtime,
      (chunk) => {
        log += text(chunk);
      },
      profile,
    );
    brokers.push(child);
    await waitFor(() => log.includes("Intercom broker started"), "isolated device broker");
    process.env["PI_INTERCOM_RUNTIME_DIR"] = runtime;
    const client = new IntercomClient();
    clients.push(client);
    const registration = { name: "main", cwd: root, model: "fixture", incarnation: randomUUID() };
    await client.connect(registration);
    return { client, child, registration, profileFile };
  };
  const receiver = (passiveDevices: readonly string[] = ["mobile"]) =>
    startDevice(devices.farRuntime, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices,
    });
  const sender = (
    runtime = "local",
    passiveDevices: readonly string[] = [],
    otherDevices = ["far"],
  ) =>
    startDevice(path.join(original, runtime), {
      device: "mobile",
      otherDevices,
      passiveDevices,
      publishLeads: true,
    });
  const work = {
    leadPaths: ["private.ts"],
    leadSignals: { refs: [hash("sha256", "MOB-421", "hex")], dependencies: [] },
  };
  const watch = { ...work, leadDevices: ["mobile"] };
  const change = async (
    client: InstanceType<typeof IntercomClient>,
    act: () => void | Promise<void>,
    expected: string[],
  ) => {
    const signal = AbortSignal.timeout(5000);
    const changed = once(client, "project_changed", { signal });
    await act();
    await changed;
    const rows = await client.projectLeads(false);
    assert.deepEqual(
      rows?.map((row) => row.name),
      expected,
    );
    assert.ok(rows.every((row) => row.id.endsWith("@mobile")));
  };
  const reader = {
    lead: { signals: work.leadSignals, devices: watch.leadDevices, paths: work.leadPaths },
  };
  return { receiver, sender, work, watch, change, devices, reader };
}

function observeDeviceProcesses(t: TestContext) {
  const children: Promise<unknown>[] = [];
  const spawned = (message: unknown) => {
    const child = record(message)["process"];
    assert.ok(child instanceof ChildProcess);
    children.push(once(child, "close"));
  };
  const processes = diagnosticChannel("child_process");
  processes.subscribe(spawned);
  t.after(() => {
    processes.unsubscribe(spawned);
  });
  return children;
}

async function localDevice(
  t: TestContext,
  f: ReturnType<typeof publicationFixture>,
  config: object,
) {
  const file = path.join(agentDir, "intercom/config.json");
  writeFileSync(file, JSON.stringify(config));
  const endpoint = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "local-test.sock");
  const server = net.createServer().listen(endpoint);
  await once(server, "listening");
  const accepted = once(server, "connection");
  const reader = net.connect(endpoint);
  const socket: unknown = (await accepted)[0];
  assert.ok(socket instanceof net.Socket);
  const peer: {
    lead: typeof f.reader.lead | undefined;
    socket: net.Socket;
    info: { id: string; cwd: string; model: string; name: string };
    parking: boolean;
    wakeResults: boolean;
    wakeNotices: boolean;
    lastMessages: boolean;
    receiptReads: boolean;
  } = {
    lead: f.reader.lead,
    socket,
    info: { id: "local", cwd: root, model: "fixture", name: "first" },
    parking: false,
    wakeResults: false,
    wakeNotices: false,
    lastMessages: false,
    receiptReads: false,
  };
  const leads = new DeviceLeads(new Map([["local", peer]]));
  t.after(async () => {
    leads.stop();
    reader.destroy();
    socket.destroy();
    await server[Symbol.asyncDispose]();
    rmSync(endpoint, { force: true });
  });
  return { peer, leads, file, reader };
}

nodeTest(
  "passive device leads back off disconnected publications across real lead changes",
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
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

nodeTest("passive device leads bootstrap the requesting alias only", async (t) => {
  const f = publicationFixture(t);
  const { client } = await f.sender("local", [], ["quiet", "far"]);
  client.updatePresence(f.work);
  const ended = path.join(f.devices.fixture, "ended.log");
  await t.waitFor(() => assert.equal(readFileSync(ended, "utf8").trim().split("\n").length, 2));
  const receiver = await f.receiver();
  receiver.client.updatePresence(f.watch);
  await receiver.client.listSessions();
  await f.change(
    receiver.client,
    async () => {
      await listDeviceLeads("mobile", "FAR", undefined, true);
    },
    ["main"],
  );
  assert.equal(f.devices.calls().filter((line) => line.includes(" quiet ")).length, 1);
});

nodeTest(
  "passive device leads probe a silent publisher transport on an unchanged turn",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers();
    const ping: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      const frames: unknown[] = [];
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame["row"] !== undefined) {
            return;
          }
          if (frame["ping"] === true) {
            frames.push("ping");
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
      t.mock.timers.tick(300_000);
      assert.deepEqual(frames, []);
      leads.matches(f.reader);
      leads.matches(f.reader);
      await ping.promise;
      t.mock.timers.tick(4999);
      assert.equal(socket.destroyed, false);
      t.mock.timers.tick(1);
      await children[0];
      assert.deepEqual(frames, ["ping"]);
      assert.equal(children.length, 1);
    } finally {
      leads.stop();
      socket.destroy();
      t.mock.timers.reset();
    }
  },
);

nodeTest("passive device leads never start a legacy stdin reader for a publication", async (t) => {
  const f = publicationFixture(t);
  mkdirSync(path.dirname(f.devices.legacyCli), { recursive: true });
  writeFileSync(f.devices.legacyCli, "process.stdin.resume();");
  const { leads } = await localDevice(t, f, {
    device: "mobile",
    otherDevices: ["legacy"],
    publishLeads: true,
  });
  mkdirSync(f.devices.farRuntime, { recursive: true });
  await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
  await once(server, "listening");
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
  "passive device leads discard an in-flight lookup when its alias is removed",
  async (t) => {
    const f = publicationFixture(t);
    const config = { device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] };
    const { leads, file } = await localDevice(t, f, config);
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    await sender.client.listSessions();
    const children = observeDeviceProcesses(t);
    leads.matches(f.reader);
    await nextTurn();
    assert.equal(children.length, 1);
    writeFileSync(file, JSON.stringify({ device: "far", otherDevices: [] }));
    await children[0];
    await nextTurn();
    assert.ok(
      records(record(readJson(path.join(f.devices.fixture, "reply-mobile.json")))["sessions"])
        .length > 0,
    );
    writeFileSync(file, JSON.stringify(config));
    assert.deepEqual(leads.matches(f.reader), []);
  },
);

for (const edit of ["remove pulled", "switch pulled", "remove pushed"] as const) {
  nodeTest(`device profile edits invalidate lead readers: ${edit}`, async (t) => {
    const f = publicationFixture(t);
    const pushed = edit === "remove pushed";
    const switchMode = edit === "switch pulled";
    const sender = await f.sender("local", [], pushed ? ["far"] : []);
    const { client, profileFile, registration } = await f.receiver(pushed ? ["mobile"] : []);
    const unrelated = new IntercomClient();
    t.after(() => unrelated.disconnect());
    await unrelated.connect({ ...registration, incarnation: randomUUID() });
    client.updatePresence(f.watch);
    await client.listSessions();
    await f.change(client, async () => {
      sender.client.updatePresence(f.work);
      await sender.client.listSessions();
      if (!pushed) {
        assert.deepEqual(await client.projectLeads(true), []);
      }
    }, ["main"]);
    unrelated.updatePresence({
      ...f.watch,
      leadSignals: { refs: [hash("sha256", "unrelated", "hex")], dependencies: [] },
    });
    assert.deepEqual(await unrelated.projectLeads(true), []);
    let changes = 0;
    client.on("project_changed", () => changes++);
    const calls = f.devices.calls().length;
    writeFileSync(
      profileFile,
      JSON.stringify({
        device: "far",
        otherDevices: switchMode ? ["mobile"] : [],
        passiveDevices: ["mobile"],
      }),
    );
    // Another main's presence triggers the config reload before the reader's next turn.
    unrelated.updatePresence({ name: "reload-profile" });
    await unrelated.listSessions();
    if (pushed) {
      await waitFor(() => existsSync(path.join(f.devices.fixture, "ended.log")), "stream closed");
    }
    await client.listSessions();
    assert.equal(changes, 1, "the affected reader should get one invalidation");
    assert.equal(unrelated.hasProjectLeadChanges, false);
    assert.equal(f.devices.calls().length, calls, "reloading should not initiate an SSH lookup");
    assert.deepEqual(
      await client.projectLeads(false),
      [],
      "continuing turns clear the cached lead",
    );
    if (switchMode) {
      await waitFor(() => client.hasProjectLeadChanges, "on-demand pull after the mode switch");
      assert.deepEqual(
        (await client.projectLeads(false))?.map((row) => row.name),
        ["main"],
      );
    }
  });
}

nodeTest(
  "passive device leads notify on a matching publication after the cached pull expired",
  async (t) => {
    const f = publicationFixture(t);
    const { leads, reader, peer } = await localDevice(t, f, {
      device: "far",
      otherDevices: ["mobile"],
      passiveDevices: ["mobile"],
    });
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    await sender.client.listSessions();
    const children = observeDeviceProcesses(t);
    const notices: unknown[] = [];
    reader.on(
      "data",
      createMessageReader(
        (msg) => notices.push(record(msg)["type"]),
        () => assert.fail("bad frame"),
      ),
    );
    leads.matches(f.reader);
    await nextTurn();
    await children[0];
    await waitFor(() => notices.length === 1, "initial match");
    const reply = record(readJson(path.join(f.devices.fixture, "reply-mobile.json")));
    const future = Date.now() + 61_000;
    t.mock.method(Date, "now", () => future);
    assert.deepEqual(leads.matches(f.reader), []);
    const header = { type: "publish-leads", version: 1, origin: "mobile" };
    leads.receive(peer.socket, { ...header, row: records(reply["sessions"])[0] });
    leads.receive(peer.socket, header);
    await waitFor(() => notices.includes("published"), "snapshot accepted");
    assert.deepEqual(notices, ["project_changed", "project_changed", "published"]);
  },
);

nodeTest(
  "passive device leads back off failed bootstraps and park after bounded retries",
  async (t) => {
    const { devices, work } = publicationFixture(t);
    const config = { device: "desk", otherDevices: ["offline"], passiveDevices: ["offline"] };
    writeFileSync(path.join(agentDir, "intercom/config.json"), JSON.stringify(config));
    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const children = observeDeviceProcesses(t);
    const reader = {
      lead: { signals: work.leadSignals, devices: ["offline"], paths: work.leadPaths },
    };
    const request = async (elapsed: number, expected: number, caller = reader) => {
      now += elapsed;
      discovery.matches(caller);
      await nextTurn();
      assert.equal(children.length, expected);
      await children.at(-1);
      await nextTurn();
    };
    await request(0, 1);
    await request(59_999, 1);
    await request(1, 2);
    await request(299_999, 2);
    await request(1, 3);
    await request(3_600_000, 3);
    await request(3_600_000, 3, { ...reader });

    // A device that answers empty on a retry also parks immediately.
    const recovering = new DeviceLeads(new Map());
    t.after(() => recovering.stop());
    const retry = async (elapsed: number, expected: number, caller = reader) => {
      now += elapsed;
      recovering.matches(caller);
      await nextTurn();
      assert.equal(children.length, expected);
      await children.at(-1);
      await nextTurn();
    };
    await retry(0, 4);
    writeFileSync(path.join(devices.fixture, "online"), "");
    await retry(60_000, 5);
    await retry(3_600_000, 5);
    await retry(3_600_000, 5, { ...reader });
  },
);

function passiveReceiver(t: TestContext, passive = "mobile") {
  const config = { device: "far", otherDevices: ["mobile"], passiveDevices: [passive] };
  writeFileSync(path.join(agentDir, "intercom/config.json"), JSON.stringify(config));
  const receiver = new DeviceLeads(new Map());
  t.after(() => receiver.stop());
  return receiver;
}

nodeTest(
  "passive device leads stay visible over one-way SSH at 30s and park once empty",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    const ended = path.join(f.devices.fixture, "ended.log");
    await waitFor(() => existsSync(ended), "reverse SSH can't reach the desktop");
    const pulls = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const turn = async (elapsed: number, expected: number, reader = f.reader) => {
      now += elapsed;
      const names = receiver.matches(reader).map((row) => row.name);
      await nextTurn();
      assert.equal(pulls.length, expected);
      await pulls.at(-1);
      await nextTurn();
      return names;
    };
    assert.deepEqual(await turn(0, 1), []);
    assert.deepEqual(await turn(29_999, 1), ["main"]);
    assert.deepEqual(await turn(1, 2), ["main"]);
    assert.deepEqual(await turn(30_000, 3), ["main"]);
    sender.client.updatePresence({ leadPaths: null });
    await sender.client.listSessions();
    assert.deepEqual(await turn(30_000, 4), ["main"]);
    assert.deepEqual(await turn(30_000, 4), []);
    assert.deepEqual(await turn(3_600_000, 4), []);
    assert.deepEqual(await turn(0, 4, { ...f.reader }), []);
    assert.deepEqual(await turn(3_600_000, 4, { ...f.reader }), []);
  },
);

nodeTest(
  "passive device leads park silently after an empty bootstrap across clock jumps and new mains",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t, "MOBILE");
    const children = observeDeviceProcesses(t);
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const matches = (reader = f.reader) =>
      receiver.matches({ lead: { ...reader.lead, devices: ["MOBILE"] } }).map((row) => row.name);
    assert.deepEqual(matches(), []);
    await nextTurn();
    assert.equal(children.length, 1);
    await children[0];
    await nextTurn();
    assert.deepEqual(f.devices.boots(), [], "no Node process on the idle phone");
    assert.match(
      text(f.devices.calls()[0]),
      /-o BatchMode=yes -o ConnectTimeout=10 -S none -o ControlMaster=no -o ServerAliveInterval=0 -o TCPKeepAlive=no mobile /u,
    );

    for (const [elapsed, reader] of [
      [300_000, f.reader],
      [3_600_000, { ...f.reader }],
      [86_400_000, { ...f.reader }],
    ] as const) {
      now += elapsed;
      assert.deepEqual(matches(reader), []);
      await nextTurn();
    }
    assert.equal(
      f.devices.calls().filter((line) => line.includes(" mobile ")).length,
      1,
      "idle passive device stays silent across clock jumps and new mains",
    );

    // Later active work on the passive device is discovered via reverse push with zero desktop pulls.
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const sender = await f.sender();
    const connected = once(server, "connection", { signal: AbortSignal.timeout(5000) });
    sender.client.updatePresence(f.work);
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    try {
      socket.on(
        "data",
        createMessageReader(
          (value) => receiver.receive(socket, record(value)),
          () => assert.fail("invalid publication"),
        ),
      );
      await waitFor(() => socket.bytesWritten > 0, "the receiver acknowledged the live snapshot");
      now += 3_600_000;
      assert.deepEqual(matches(), ["main"]);
      await nextTurn();
      assert.equal(
        f.devices.calls().filter((line) => line.includes(" mobile ")).length,
        1,
        "push discovery requires no follow-up pull",
      );
    } finally {
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads stay silent after clean push withdrawal across turns and clock jumps",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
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
  "passive device leads restore the publish ACK deadline when a withdrawal is canceled",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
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

nodeTest(
  "passive device leads preserve the 5s ping deadline when a withdrawal is canceled during a probe",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { peer, leads } = await localDevice(t, f, {
      device: "mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const children = observeDeviceProcesses(t);
    const connected = once(server, "connection");
    t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
    t.mock.method(performance, "now", () => Date.now());
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    const acknowledged: PromiseWithResolvers<void> = Promise.withResolvers();
    const pingArrived: PromiseWithResolvers<void> = Promise.withResolvers();
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame["row"] !== undefined) {
            return;
          }
          if (frame["ping"] === true) {
            pingArrived.resolve();
          } else if (frame["pong"] === true) {
            acknowledged.resolve();
          } else {
            writeMessage(socket, { type: "published" });
            writeMessage(socket, { type: "ping" });
          }
        }, acknowledged.reject),
      );
      await acknowledged.promise;
      t.mock.timers.tick(60_000);
      leads.matches(f.reader);
      await pingArrived.promise;

      // Withdraw and resume while the 5s liveness probe is still unanswered.
      t.mock.timers.tick(1000);
      peer.lead = undefined;
      leads.changed();
      await nextTurn();
      t.mock.timers.tick(1000);
      peer.lead = f.reader.lead;
      leads.changed();
      await nextTurn();
      // The remaining 3s of the original 5s probe deadline must still expire on time.
      t.mock.timers.tick(2999);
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

nodeTest(
  "passive device leads preserve a parked cache when an uncommitted push drops",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = passiveReceiver(t);
    const children = observeDeviceProcesses(t);
    assert.deepEqual(receiver.matches(f.reader), []);
    await nextTurn();
    assert.equal(children.length, 1);
    await children[0];
    await nextTurn();

    const sockPath = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "partial-push.sock");
    await using server = net.createServer().listen(sockPath);
    await once(server, "listening");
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
    const receiver = passiveReceiver(t);
    const children = observeDeviceProcesses(t);
    const sockPath = path.join(
      text(process.env["PI_INTERCOM_RUNTIME_DIR"]),
      "blackhole-empty.sock",
    );
    await using server = net.createServer().listen(sockPath);
    await once(server, "listening");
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
    const { work, reader } = publicationFixture(t);
    const discovery = passiveReceiver(t);
    const pathName = path.join(text(process.env["PI_INTERCOM_RUNTIME_DIR"]), "leads.sock");
    await using server = net.createServer().listen(pathName);
    await once(server, "listening");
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
    const receiver = passiveReceiver(t);
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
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
      assert.match(
        text(f.devices.calls()[0]),
        /-S none -o ControlMaster=no -o ServerAliveInterval=0 -o TCPKeepAlive=no far /u,
      );
    } finally {
      t.mock.timers.reset();
      socket.destroy();
      await sender.client.disconnect();
    }
  },
);

nodeTest(
  "passive device leads follow publication, changes, disconnect and broker loss without a turn",
  async (t) => {
    const f = publicationFixture(t);
    const { work, devices } = f;
    const { client } = await f.receiver();
    const sender = await f.sender();
    client.updatePresence(f.watch);
    await client.listSessions();
    const change = f.change.bind(undefined, client);
    const publish = { ...work, leadDevices: ["far"] };
    await change(() => sender.client.updatePresence(publish), ["main"]);
    await change(() => sender.client.updatePresence({ name: "renamed" }), ["renamed"]);
    await change(() => sender.client.updatePresence({ leadPaths: null }), []);
    await change(() => sender.client.updatePresence(publish), ["renamed"]);
    await change(() => sender.client.disconnect(), []);
    assert.equal(
      devices.calls().filter((line) => line.includes(" mobile ")).length,
      0,
      "clean withdrawals must not trigger follow-up SSH lookups",
    );
    const replacement = await f.sender("fresh");
    await change(() => replacement.client.updatePresence(publish), ["main"]);
    await change(() => {
      replacement.child.kill("SIGKILL");
    }, []);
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

nodeTest(
  "passive device leads include asymmetric mains and withdraw parked publishers",
  async (t) => {
    const f = publicationFixture(t);
    const { client } = await f.receiver();
    const sender = await f.sender("local", ["far"]);
    client.updatePresence(f.watch);
    await client.listSessions();
    await f.change(client, () => sender.client.updatePresence(f.work), ["main"]);
    const id = text(sender.client.sessionId);
    assert.equal(await sender.client.park(), true);
    await f.change(client, () => sender.client.disconnect(), []);
    await f.change(client, () => sender.client.connect(sender.registration, id), ["main"]);
    assert.equal(sender.client.sessionId, id);
  },
);

nodeTest(
  "passive device leads bootstrap once after a late start and reattach after handoff",
  async (t) => {
    const f = publicationFixture(t);
    const sender = await f.sender();
    sender.client.updatePresence({ ...f.work, leadDevices: ["far"] });
    await waitFor(
      () => existsSync(path.join(f.devices.fixture, "ended.log")),
      "initial publication to an idle receiver",
    );
    const first = await f.receiver();
    first.client.updatePresence(f.watch);
    await waitFor(
      async () =>
        (await first.client.projectLeads(true))?.some((row) => row.name === "main") === true,
      "one bootstrap pulled the waiting main",
    );
    await waitFor(
      () => f.devices.boots().includes(f.devices.farRuntime),
      "bootstrap attached a live publisher",
    );
    await f.change(first.client, () => sender.client.updatePresence({ name: "after-bootstrap" }), [
      "after-bootstrap",
    ]);
    const exited = once(first.child, "exit");
    first.child.kill();
    await exited;
    const second = await f.receiver();
    second.client.updatePresence(f.watch);
    await second.client.listSessions();
    await f.change(second.client, () => undefined, ["after-bootstrap"]);
    assert.equal(f.devices.calls().filter((line) => line.includes(" mobile ")).length, 1);
  },
);

nodeTest(
  "passive device leads recover on an unchanged turn after the handoff retries run out",
  async (t) => {
    const f = publicationFixture(t);
    const first = await f.receiver();
    const sender = await f.sender();
    first.client.updatePresence(f.watch);
    await first.client.listSessions();
    await f.change(first.client, () => sender.client.updatePresence(f.work), ["main"]);
    first.child.kill();
    const ended = path.join(f.devices.fixture, "ended.log");
    await t.waitFor(() => assert.equal(readFileSync(ended, "utf8").trim().split("\n").length, 4), {
      timeout: 9000,
    });
    const second = await f.receiver();
    second.client.updatePresence(f.watch);
    await second.client.listSessions();
    await f.change(
      second.client,
      async () => {
        await t.waitFor(
          async () => {
            assert.deepEqual(await sender.client.projectLeads(true), []);
            assert.equal(f.devices.calls().length, 5);
          },
          { interval: 100, timeout: 4000 },
        );
      },
      ["main"],
    );
  },
);

nodeTest(
  "passive device leads stop a live outgoing publisher when publishLeads is disabled",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { leads, file } = await localDevice(t, f, {
      device: "Mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    mkdirSync(f.devices.farRuntime, { recursive: true });
    await using server = net.createServer().listen(path.join(f.devices.farRuntime, "broker.sock"));
    await once(server, "listening");
    const connected = once(server, "connection", { signal: AbortSignal.timeout(5000) });
    const children = observeDeviceProcesses(t);
    leads.changed();
    const socket: unknown = (await connected)[0];
    assert.ok(socket instanceof net.Socket);
    const committed: PromiseWithResolvers<string> = Promise.withResolvers();
    try {
      socket.on(
        "data",
        createMessageReader((value) => {
          const frame = record(value);
          if (frame["pong"] === true) {
            committed.resolve(text(frame["origin"]));
          } else if (frame["row"] === undefined) {
            writeMessage(socket, { type: "published" });
            // Stop only after the publisher has consumed the ACK.
            writeMessage(socket, { type: "ping" });
          }
        }, committed.reject),
      );
      assert.equal(await committed.promise, "Mobile");
      const publishCall = f.devices.calls().find((line) => line.includes(" far "));
      assert.match(
        text(publishCall),
        /-S none -o ControlMaster=no -o ServerAliveInterval=0 -o TCPKeepAlive=no far /u,
        "live publication preserves PRIVATE_SSH_OPTIONS and canonical alias",
      );

      // Disabling publishLeads stops the live outgoing publisher stream immediately.
      const closed = once(socket, "close", { signal: AbortSignal.timeout(5000) });
      writeFileSync(
        file,
        JSON.stringify({ device: "Mobile", otherDevices: ["far"], publishLeads: false }),
      );
      leads.changed();
      await closed;
      assert.equal(children.length, 1);
      await children[0];
    } finally {
      socket.destroy();
    }
  },
);
