import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { hash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { listDeviceLeads } from "../../src/pi-intercom/devices.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { LEAD_REFRESH_MS } from "../../src/pi-intercom/lead-signals.ts";
import { waitFor } from "../support/native-readiness.ts";
import { readJson, record, records, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { isolatedAgent, preloadFlags, startBroker } from "../support/pi-intercom-broker.ts";
import { connectPeer, connectRawPeer } from "../support/pi-intercom-broker-harness.ts";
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
  "passive device leads coalesce after an expired pull until each reader reads again",
  async (t) => {
    const f = publicationFixture(t);
    const alternateRef = hash("sha256", "MOB-422", "hex");
    const sender = await f.sender("local", [], []);
    sender.client.updatePresence({
      ...f.work,
      leadSignals: { refs: [...f.work.leadSignals.refs, alternateRef], dependencies: [] },
    });
    await sender.client.listSessions();

    isolatedAgent(t);
    const profile = path.join(text(process.env["PI_CODING_AGENT_DIR"]), "intercom");
    mkdirSync(profile);
    writeFileSync(
      path.join(profile, "config.json"),
      JSON.stringify({ device: "far", otherDevices: ["mobile"], passiveDevices: ["mobile"] }),
    );
    const expired = path.join(f.devices.fixture, "expire-pull");
    await startBroker(
      t,
      undefined,
      preloadFlags(
        `import { existsSync } from "node:fs";
         Date.now = () => ${Date.now()} + (existsSync(${JSON.stringify(expired)}) ? ${2 * LEAD_REFRESH_MS} : 0);`,
      ),
    );

    async function watch(refs: readonly string[]) {
      const client = await connectPeer(t, {
        cwd: fixture.root,
        model: "fixture",
        incarnation: randomUUID(),
      });
      client.updatePresence({ ...f.watch, leadSignals: { refs, dependencies: [] } });
      await client.listSessions();
      let count = 0;
      client.on("project_changed", () => count++);
      return {
        client,
        count: () => count,
        rows: async (force = false) =>
          (await client.projectLeads(force))?.map(({ id, name }) => [id, name]),
      };
    }
    // The readers both match the remote lead without matching one another.
    const unread = await watch(f.work.leadSignals.refs);
    const read = await watch([alternateRef]);
    const counts = () => [unread.count(), read.count()];
    assert.deepEqual(await read.rows(true), []);
    await waitFor(() => unread.count() > 0 && read.count() > 0, "initial pull invalidations");
    assert.deepEqual(counts(), [1, 1]);
    const [row] = records(
      record(readJson(path.join(f.devices.fixture, "reply-mobile.json")))["sessions"],
    );
    assert.ok(row);
    const id = `${text(row["id"])}@mobile`;
    assert.deepEqual(await read.rows(), [[id, "main"]]);

    writeFileSync(expired, "");
    const publisher = await connectRawPeer(t);
    const header = { type: "publish-leads", version: 1, origin: "mobile" };
    const acknowledge = async (frame: object) => {
      publisher.write(frame);
      assert.deepEqual(await publisher.nextFrame(), { type: "published", leadHandoff: 1 });
      // An ordinary list drains earlier frames on each reader without acknowledging a lead read.
      await unread.client.listSessions();
      await read.client.listSessions();
    };
    publisher.write({ ...header, row });
    await acknowledge({ ...header, ping: true });
    assert.deepEqual(await read.rows(true), [], "the expired pull and uncommitted row stay hidden");
    assert.deepEqual(counts(), [1, 1]);

    await acknowledge(header);
    assert.deepEqual(counts(), [1, 2], "only the reader that consumed the pull is notified again");
    assert.deepEqual(await read.rows(), [[id, "main"]]);

    const publish = async (name: string) => {
      publisher.write({ ...header, row: { ...row, name } });
      await acknowledge(header);
    };
    await publish("intermediate");
    await publish("latest");
    assert.deepEqual(counts(), [1, 3], "publisher ACKs do not rearm either reader");
    assert.deepEqual(await unread.rows(), [[id, "latest"]]);
    assert.deepEqual(await read.rows(), [[id, "latest"]]);

    await publish("next");
    assert.deepEqual(counts(), [2, 4], "both successful lead reads rearm their own reader");
    assert.deepEqual(await unread.rows(), [[id, "next"]]);
    assert.deepEqual(await read.rows(), [[id, "next"]]);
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
