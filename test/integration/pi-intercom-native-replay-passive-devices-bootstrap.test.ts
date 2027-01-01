import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { DeviceLeads } from "../../src/pi-intercom/broker/device-leads.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { LEAD_REFRESH_MS } from "../../src/pi-intercom/lead-signals.ts";
import { waitFor } from "../support/native-readiness.ts";
import { json, record, text } from "../support/assertions.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import {
  createPassiveReplayFixtures,
  listenLeadSocket,
  observeDeviceProcesses,
} from "../support/native-intercom-replay-passive-fixtures.ts";
import { startMockBroker } from "../support/pi-intercom-broker-harness.ts";

const fixture = await createNativeIntercomReplay();
const { agentDir } = fixture;
const publicationFixture = createPassiveReplayFixtures(fixture);

function timedPulls(t: TestContext) {
  const children = observeDeviceProcesses(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  return async (
    leads: DeviceLeads,
    reader: Parameters<DeviceLeads["matches"]>[0],
    elapsed: number,
    expectedPulls: number,
  ) => {
    now += elapsed;
    const names = leads.matches(reader).map((row) => row.name);
    await nextTurn();
    assert.equal(children.length, expectedPulls);
    await children.at(-1);
    await nextTurn();
    return names;
  };
}

nodeTest(
  "passive device leads back off failed bootstraps and park after bounded retries",
  async (t) => {
    const { devices, work } = publicationFixture(t);
    const config = { device: "desk", otherDevices: ["offline"], passiveDevices: ["offline"] };
    writeFileSync(path.join(agentDir, "intercom/config.json"), JSON.stringify(config));
    const discovery = new DeviceLeads(new Map());
    t.after(() => discovery.stop());
    const pull = timedPulls(t);
    const reader = {
      lead: { signals: work.leadSignals, devices: ["offline"], paths: work.leadPaths },
    };
    for (const [elapsed, calls] of [
      [0, 1],
      [59_999, 1],
      [1, 2],
      [299_999, 2],
      [1, 3],
      [3_600_000, 3],
    ] as const) {
      await pull(discovery, reader, elapsed, calls);
    }
    await pull(discovery, { ...reader }, 3_600_000, 3);

    // A device that answers empty on a retry also parks immediately.
    const recovering = new DeviceLeads(new Map());
    t.after(() => recovering.stop());
    await pull(recovering, reader, 0, 4);
    writeFileSync(path.join(devices.fixture, "online"), "");
    await pull(recovering, reader, 60_000, 5);
    await pull(recovering, reader, 3_600_000, 5);
    await pull(recovering, { ...reader }, 3_600_000, 5);
  },
);

nodeTest(
  "passive device leads stay visible over one-way SSH at 30s and park once empty",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    const sender = await f.sender();
    sender.client.updatePresence(f.work);
    const ended = path.join(f.devices.fixture, "ended.log");
    await waitFor(() => existsSync(ended), "reverse SSH can't reach the desktop");
    const pull = timedPulls(t);
    const turn = (elapsed: number, expected: number, reader = f.reader) =>
      pull(receiver, reader, elapsed, expected);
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
  "unavailable remote lead pulls retain only the last unexpired confirmed positives",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    const runtime = text(process.env["PI_INTERCOM_RUNTIME_DIR"]);
    const confirmed = {
      id: "fixture-lead",
      name: "main",
      cwd: "/remote",
      model: "fixture",
      leadSignals: f.work.leadSignals,
    };
    let response: "positive" | "recovering" | "empty" = "positive";
    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(runtime, "local");
    try {
      await startMockBroker(t, (socket, frame) => {
        if (frame["type"] === "register") {
          writeMessage(socket, { type: "registered", sessionId: "probe", projectLeads: 1 });
        } else if (frame["type"] === "list") {
          assert.equal(frame["projectLeads"], true);
          writeMessage(socket, {
            type: "sessions",
            requestId: frame["requestId"],
            sessions: response === "positive" ? [confirmed] : [],
            ...(response === "recovering"
              ? { error: "Intercom roster is reconnecting after a broker upgrade; retry shortly." }
              : {}),
          });
        } else if (frame["type"] === "unregister") {
          socket.end();
        }
      });
    } finally {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = runtime;
    }
    const observe = timedPulls(t);
    const pull = (elapsed: number, count: number) => observe(receiver, f.reader, elapsed, count);
    const cached = () => receiver.matches(f.reader).map(({ id }) => id);

    assert.deepEqual(await pull(0, 1), []);
    assert.deepEqual(cached(), ["fixture-lead@mobile"]);
    response = "recovering";
    assert.deepEqual(await pull(LEAD_REFRESH_MS, 2), ["main"]);
    const reply = json(readFileSync(path.join(f.devices.fixture, "reply-mobile.json"), "utf8"));
    assert.deepEqual(reply, { version: 1, error: "Could not read project leads" });
    assert.deepEqual(cached(), ["fixture-lead@mobile"], "an unavailable pull is not a withdrawal");
    assert.deepEqual(await pull(LEAD_REFRESH_MS - 1, 2), ["main"]);
    assert.deepEqual(await pull(1, 2), [], "a failed refresh cannot extend the confirmed TTL");

    response = "positive";
    assert.deepEqual(await pull(LEAD_REFRESH_MS, 3), []);
    assert.deepEqual(cached(), ["fixture-lead@mobile"]);
    response = "recovering";
    assert.deepEqual(await pull(LEAD_REFRESH_MS, 4), ["main"]);
    const file = path.join(agentDir, "intercom/config.json");
    const configured = readFileSync(file);
    writeFileSync(file, JSON.stringify({ device: "far", otherDevices: [] }));
    assert.deepEqual(cached(), [], "removing the device discards the retained positive");
    writeFileSync(file, configured);
    response = "positive";
    assert.deepEqual(await pull(0, 5), [], "a re-added device starts without a stale lead");
    assert.deepEqual(cached(), ["fixture-lead@mobile"]);
    response = "empty";
    assert.deepEqual(await pull(LEAD_REFRESH_MS, 6), ["main"]);
    assert.deepEqual(cached(), [], "a complete empty response withdraws the previous lead");
    assert.deepEqual(await pull(3_600_000, 6), []);
  },
);

nodeTest(
  "passive device leads park silently after an empty bootstrap across clock jumps and new mains",
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver("MOBILE");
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
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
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
