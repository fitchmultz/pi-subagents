import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { listDeviceLeads } from "../../src/pi-intercom/devices.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { waitFor } from "../support/native-readiness.ts";
import { readJson, record, records, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import {
  createPassiveReplayFixtures,
  listenLeadSocket,
  observeDeviceProcesses,
} from "../support/native-intercom-replay-passive-fixtures.ts";

const fixture = await createNativeIntercomReplay();
const publicationFixture = createPassiveReplayFixtures(fixture);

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
  "passive device leads discard an in-flight lookup when its alias is removed",
  async (t) => {
    const f = publicationFixture(t);
    const config = { device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] };
    const { leads, file } = await f.localDevice(config);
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
    const { client, profileFile, registration, connect } = await f.receiver(
      pushed ? ["mobile"] : [],
    );
    const unrelated = new IntercomClient();
    t.after(() => unrelated.disconnect());
    await connect(unrelated, { ...registration, incarnation: randomUUID() });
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
    const { leads, reader, peer } = await f.localDevice({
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
    await f.change(client, () => sender.connect(sender.client, sender.registration, id), ["main"]);
    assert.equal(sender.client.sessionId, id);
  },
);

nodeTest(
  "passive device leads stop a live outgoing publisher when publishLeads is disabled",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { leads, file } = await f.localDevice({
      device: "Mobile",
      otherDevices: ["far"],
      publishLeads: true,
    });
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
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
