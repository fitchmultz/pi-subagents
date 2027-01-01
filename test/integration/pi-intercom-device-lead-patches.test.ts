import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { renameSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createMessageReader,
  intercomMessageSizeBytes,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { publishDeviceLeads } from "../../src/pi-intercom/devices.ts";
import { record } from "../support/assertions.ts";
import { waitFor } from "../support/native-readiness.ts";
import { createNativeIntercomReplay } from "../support/native-intercom-replay.ts";
import {
  createPassiveReplayFixtures,
  listenLeadSocket,
} from "../support/native-intercom-replay-passive-fixtures.ts";

const publicationFixture = createPassiveReplayFixtures(await createNativeIntercomReplay());
const received = async (event: Promise<unknown>): Promise<net.Socket> => {
  const args = await event;
  assert.ok(Array.isArray(args));
  const socket: unknown = args[0];
  assert.ok(socket instanceof net.Socket);
  return socket;
};

function connection(server: net.Server) {
  return received(once(server, "connection", { signal: AbortSignal.timeout(5000) }));
}

function isCommit(frame: Record<string, unknown>): boolean {
  return ["row", "patch", "remove", "ping", "pong"].every((field) => frame[field] === undefined);
}

nodeTest(
  "one SSH lead stream sends only edited rows after startup",
  { timeout: 15_000 },
  async (t) => {
    const f = publicationFixture(t);
    const receiver = f.passiveReceiver();
    await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
    const sender = await f.sender("local", [], []);
    const count = 24;
    const clients = [sender.client];
    try {
      for (let i = 1; i < count; i++) {
        const client = new IntercomClient();
        clients.push(client);
        await sender.connect(client, {
          ...sender.registration,
          name: `main-${i}`,
          incarnation: randomUUID(),
        });
      }
      for (const client of clients) {
        client.updatePresence(f.work);
        // The broker has processed the preceding publication on this socket.
        await client.listSessions();
      }
      const nextProfile = `${sender.profileFile}.next`;
      writeFileSync(
        nextProfile,
        JSON.stringify({
          device: "mobile",
          otherDevices: ["far"],
          publishLeads: true,
        }),
      );
      renameSync(nextProfile, sender.profileFile);
      const accepted = connection(server);
      sender.client.updatePresence({ name: "main-0" });
      const wire = { frames: 0, rows: 0, bytes: 0 };
      function capture(socket: net.Socket, firstCommit: () => void) {
        socket.on(
          "data",
          createMessageReader(
            (msg) => {
              const frame = record(msg);
              wire.frames++;
              wire.rows += Number(frame["row"] !== undefined);
              wire.bytes += 4 + intercomMessageSizeBytes(frame);
              if (frame["row"] !== undefined) {
                assert.deepEqual(
                  Object.keys(record(frame["row"])).sort((a, b) => a.localeCompare(b)),
                  ["cwd", "id", "leadSignals", "model", "name"],
                );
                assert.equal(record(frame["row"])["cwd"], ".");
              }
              receiver.receive(socket, frame);
              if (isCommit(frame)) {
                firstCommit();
              }
            },
            () => assert.fail("invalid publication frame"),
          ),
        );
      }
      const socket = await accepted;
      try {
        const ready = Promise.withResolvers<undefined>();
        capture(socket, () => ready.resolve(undefined));
        const names = () => receiver.matches(f.reader).map((peer) => peer.name);
        await ready.promise;
        assert.equal(names().length, count);
        assert.ok(names().includes("main-0"));
        assert.equal(wire.rows, count);
        const startup = { ...wire };
        for (const [i, client] of clients.entries()) {
          const name = `edited-${i}`;
          client.updatePresence({ name });
          await waitFor(() => names().includes(name), `committed edit ${i}`);
          assert.equal(names().length, count);
        }
        const edits = {
          frames: wire.frames - startup.frames,
          rows: wire.rows - startup.rows,
          bytes: wire.bytes - startup.bytes,
        };
        t.diagnostic(JSON.stringify({ count, startup, edits }));
        assert.equal(edits.rows, count);
        const publications = () =>
          f.devices.calls().filter((call) => call.includes("/publish-leads.js"));
        assert.equal(publications().length, 1, "all edits use the same SSH publication");
        const removedId = clients[1]?.sessionId;
        assert.equal(typeof removedId, "string");
        const removed = Promise.withResolvers<string>();
        socket.on(
          "data",
          createMessageReader((msg) => {
            const id = record(msg)["remove"];
            if (typeof id === "string") {
              removed.resolve(id);
            }
          }, removed.reject),
        );
        await clients[1]?.disconnect();
        await waitFor(() => names().length === count - 1, "committed removal");
        assert.equal(await removed.promise, removedId);
        assert.equal(names().includes("edited-1"), false);
        const reconnect = connection(server);
        const beforeReconnect = wire.rows;
        socket.destroy();
        await using successor = await reconnect;
        const committed = Promise.withResolvers<undefined>();
        capture(successor, () => committed.resolve(undefined));
        successor.on(
          "data",
          createMessageReader((msg) => {
            const frame = record(msg);
            assert.equal(frame["patch"], undefined, "a new connection must start with a snapshot");
          }, committed.reject),
        );
        await committed.promise;
        assert.equal(wire.rows - beforeReconnect, count - 1);
        assert.deepEqual(
          new Set(names()),
          new Set(clients.map((_, i) => `edited-${i}`).filter((name) => name !== "edited-1")),
        );
      } finally {
        socket.destroy();
      }
    } finally {
      await Promise.all(clients.map((client) => client.disconnect()));
    }
  },
);

nodeTest(
  "device lead commits invalidate only changed visible matches",
  { timeout: 10_000 },
  async (t) => {
    const f = publicationFixture(t);
    const { client: reader } = await f.receiver();
    reader.updatePresence(f.watch);
    await reader.listSessions();
    let notifications = 0;
    reader.on("project_changed", () => notifications++);

    const header = { type: "publish-leads", version: 1, origin: "mobile" };
    const commit = { ...header, leadPatch: 1 };
    const row = (id: string, refs: readonly string[]) => ({
      ...header,
      row: { id, name: id, cwd: ".", model: "pi", leadSignals: { refs, dependencies: [] } },
    });
    const endpoint = path.join(f.devices.farRuntime, "broker.sock");
    await using client = net.connect(endpoint);
    let waitForAck: PromiseWithResolvers<unknown> | undefined;
    client.on(
      "data",
      createMessageReader(
        (msg) => waitForAck?.resolve(msg),
        (error) => waitForAck?.reject(error),
      ),
    );
    const acknowledge = async (...frames: object[]) => {
      const ack = Promise.withResolvers<unknown>();
      waitForAck = ack;
      for (const frame of frames) {
        writeMessage(client, frame);
      }
      assert.deepEqual(await ack.promise, { type: "published", leadHandoff: 1, leadPatch: 1 });
      // A subsequent response on the reader socket is ordered after any notification.
      await reader.listSessions();
    };
    const refs = f.work.leadSignals.refs;
    const unrelated = "a".repeat(64);
    await acknowledge(row("related", refs), row("unrelated", [unrelated]), commit);
    assert.equal(notifications, 1, "the initial matching lead notified the reader");
    const list = async () => (await reader.projectLeads(true))?.map((item) => item.id);
    assert.deepEqual(await list(), ["related@mobile"]);

    await acknowledge(row("related", refs), row("unrelated", ["b".repeat(64)]), commit);
    assert.equal(notifications, 1, "an unrelated row changing in a full snapshot");
    await acknowledge({ ...header, patch: true }, row("related", [...refs, unrelated]), commit);
    assert.equal(notifications, 1, "the matching reason and name did not change");

    const newcomer = net.connect(endpoint);
    try {
      const rejectedPatch = once(newcomer, "close");
      writeMessage(newcomer, { ...header, patch: true });
      await rejectedPatch;
    } finally {
      newcomer.destroy();
    }
    assert.deepEqual(
      await list(),
      ["related@mobile"],
      "a patch cannot replace another socket's base",
    );

    await acknowledge(
      { ...header, patch: true },
      { ...header, remove: "related" },
      {
        ...header,
        ping: true,
      },
    );
    assert.deepEqual(await list(), ["related@mobile"], "an uncommitted removal isn't visible");
    assert.equal(notifications, 1);
    await acknowledge(commit);
    assert.deepEqual(await list(), []);
    assert.equal(notifications, 2, "the matching disappearance notified the reader");
  },
);

for (const legacy of [false, true]) {
  nodeTest(
    `a blocked ${legacy ? "legacy" : "incremental"} SSH publication coalesces pending edits`,
    {
      timeout: 10_000,
    },
    async (t) => {
      const f = publicationFixture(t);
      const receiver = f.passiveReceiver();
      await using server = await listenLeadSocket(path.join(f.devices.farRuntime, "broker.sock"));
      let ssh: ChildProcess | undefined;
      const spawns = channel("child_process");
      const capture = (msg: unknown) => {
        const child = record(msg)["process"];
        assert.ok(child instanceof ChildProcess);
        ssh = child;
      };
      const accepted = connection(server);
      spawns.subscribe(capture);
      let stream: ReturnType<typeof publishDeviceLeads>;
      try {
        stream = publishDeviceLeads("far", "mobile", () => undefined);
      } finally {
        spawns.unsubscribe(capture);
      }
      try {
        const header = { type: "publish-leads", version: 1, origin: "mobile" };
        const { leadSignals } = f.work;
        const ref = leadSignals.refs[0];
        assert.ok(ref !== undefined);
        const refs = Array.from({ length: 8000 }, () => ref);
        const frame = (id: string, name = id) =>
          JSON.stringify({
            ...header,
            row: {
              id,
              name,
              cwd: ".",
              model: "pi",
              leadSignals: {
                ...leadSignals,
                refs,
              },
            },
          });
        const initial = new Map(["a", "b", "c"].map((id) => [id, frame(id)]));
        stream.update(initial);
        assert.ok(
          ssh?.stdin?.writableNeedDrain === true,
          "one real SSH pipe write exerted backpressure",
        );
        assert.ok(
          ssh.stdin.writableLength <= 4 + Buffer.byteLength(frame("a")),
          "only one large frame is buffered",
        );
        const superseded = new Map(initial);
        superseded.set("b", frame("b", "superseded"));
        stream.update(superseded);
        const latest = new Map(initial);
        latest.set("b", frame("b", "latest"));
        latest.delete("c");
        stream.update(latest);
        await using socket = await accepted;
        const seen: unknown[] = [];
        const settled = Promise.withResolvers<undefined>();
        let commits = 0;
        socket.on(
          "data",
          createMessageReader((msg) => {
            const { leadPatch, ...withoutOffer } = record(msg);
            const parsed = legacy ? withoutOffer : { ...withoutOffer, leadPatch };
            if (legacy) {
              assert.equal(parsed["patch"], undefined, "the old peer never opted in");
            }
            if (parsed["row"] !== undefined) {
              seen.push(record(parsed["row"])["name"]);
            }
            receiver.receive(socket, parsed);
            if (isCommit(parsed) && ++commits === 2) {
              settled.resolve(undefined);
            }
          }, settled.reject),
        );
        await settled.promise;
        assert.deepEqual(
          receiver.matches(f.reader).map((row) => row.name),
          ["a", "latest"],
        );
        assert.deepEqual(seen, legacy ? ["a", "b", "c", "a", "latest"] : ["a", "b", "c", "latest"]);
      } finally {
        stream.stop();
        await stream.closed;
      }
    },
  );
}
