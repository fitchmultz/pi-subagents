import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { array, record } from "../support/assertions.ts";
import {
  connectPeer,
  connectRawPeer,
  type RawBrokerPeer,
  startMockBroker,
} from "../support/pi-intercom-broker-harness.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";

let requestNumber = 0;

function query(peer: RawBrokerPeer, scope: Readonly<Record<string, unknown>>) {
  return async (rosterRevision?: unknown, accelerate = true) => {
    const requestId = `list-${++requestNumber}`;
    peer.write({
      type: "list",
      requestId,
      stream: true,
      ...scope,
      ...(accelerate ? { roster: 1, rosterRevision } : {}),
    });
    const end = await peer.waitForFrame(
      (frame) => frame["requestId"] === requestId && frame["more"] === false,
    );
    assert.equal(end["error"], undefined);
    const rows = peer.frames
      .filter((frame) => frame["requestId"] === requestId)
      .flatMap((frame) => array(frame["sessions"]));
    return { end, rows };
  };
}

const own = "reader-id";
const early = "early-id";
const late = "later-id";
const session = { cwd: ".", model: "fixture" };
const lineage = { rootSessionId: "leader-id", parentSessionId: "leader-id" };
const local = { projectId: "a".repeat(64), machineKey: "b".repeat(64), gitRepo: "fixture" };

function register(t: TestContext, id: string, fields: Readonly<Record<string, unknown>>) {
  return connectRawPeer(t, {
    register: {
      requestedId: id,
      siblingChanges: 1,
      session: { ...session, ...fields },
    },
    onError: "fail",
  });
}

nodeTest(
  "active sibling rereads send only changed rows and recover an expired cursor",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const viewer = await register(t, own, lineage);
    const first = await register(t, early, { ...lineage, status: "thinking" });
    const second = await register(t, late, { ...lineage, status: "working" });
    const read = query(viewer, { siblings: true, siblingChanges: 1 });
    const firstBarrier = query(first, {});
    const secondBarrier = query(second, {});

    const initial = await read();
    assert.deepEqual(initial.rows, [
      [2, { id: early, ...session }],
      [3, { id: late, ...session }],
    ]);
    const from = record(initial.end["roster"]);
    assert.equal(from["delta"], false);
    first.write({ type: "presence", status: "idle" });
    await firstBarrier(undefined, false);
    second.write({ type: "presence", workingOn: "updated" });
    await secondBarrier(undefined, false);
    const result = await read(from["revision"]);
    assert.equal(record(result.end["roster"])["delta"], true);
    assert.deepEqual(result.rows, [early, [3, { id: late, ...session, workingOn: "updated" }]]);
    assert.equal(viewer.frames.filter((frame) => frame["type"] === "siblings_changed").length, 1);

    // More changes than active rows must not pin a growing log for the idle watcher.
    for (const name of ["one", "two", "three"]) {
      second.write({ type: "presence", name });
    }
    await secondBarrier(undefined, false);
    const rebuilt = await read(record(result.end["roster"])["revision"]);
    assert.equal(record(rebuilt.end["roster"])["delta"], false);
    assert.deepEqual(rebuilt.rows, [
      [3, { id: late, ...session, name: "three", workingOn: "updated" }],
    ]);
    assert.deepEqual((await read(undefined, false)).rows, [
      { id: late, ...session, name: "three", workingOn: "updated" },
    ]);
    const lost = await read(record(rebuilt.end["roster"])["revision"]);
    assert.equal(record(lost.end["roster"])["delta"], false, "the prior read lacked a cursor");
  },
);

nodeTest(
  "project rereads coalesce a burst and preserve local ordering and visibility",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const viewer = await register(t, own, { ...local, incarnation: own });
    const first = await register(t, early, { ...local, incarnation: early });
    const second = await register(t, late, { ...local, incarnation: late });
    const outside = await register(t, "outside-id", {
      ...local,
      projectId: "c".repeat(64),
      incarnation: "outside",
    });
    const ownBarrier = query(viewer, {});
    const firstBarrier = query(first, {});
    const secondBarrier = query(second, {});
    const outsideBarrier = query(outside, {});
    for (const peer of [viewer, first, second, outside]) {
      peer.write({ type: "presence", leadPaths: ["src/review.ts"] });
    }
    await ownBarrier(undefined, false);
    await firstBarrier(undefined, false);
    await secondBarrier(undefined, false);
    await outsideBarrier(undefined, false);

    const read = query(viewer, { projectLeads: true });
    const initial = record((await read()).end["roster"]);
    const events = viewer.frames.filter((frame) => frame["type"] === "project_changed").length;
    outside.write({ type: "presence", leadPaths: null });
    await outsideBarrier(undefined, false);
    first.write({ type: "presence", name: "old" });
    first.write({ type: "presence", name: "renamed" });
    await firstBarrier(undefined, false);
    const changed = await read(initial["revision"]);
    assert.equal(record(changed.end["roster"])["delta"], true);
    assert.deepEqual(changed.rows, [
      [2, { ...session, id: early, name: "renamed", leadPaths: ["src/review.ts"] }],
    ]);
    assert.equal(
      viewer.frames.filter((frame) => frame["type"] === "project_changed").length - events,
      1,
    );

    first.write({ type: "presence", leadPaths: null });
    await firstBarrier(undefined, false);
    const removed = await read(record(changed.end["roster"])["revision"]);
    assert.deepEqual(removed.rows, [early]);
    first.write({ type: "presence", leadPaths: [] });
    await firstBarrier(undefined, false);
    const added = await read(record(removed.end["roster"])["revision"]);
    assert.deepEqual(added.rows, [[2, { ...session, id: early, name: "renamed", leadPaths: [] }]]);
    assert.deepEqual((await read(undefined, false)).rows, [
      { ...session, id: early, name: "renamed", leadPaths: [] },
      { ...session, id: late, leadPaths: ["src/review.ts"] },
    ]);
    const sameScope = await read();
    viewer.write({ type: "presence", machineKey: "d".repeat(64), leadPaths: [] });
    await ownBarrier(undefined, false);
    const switched = await read(record(sameScope.end["roster"])["revision"]);
    assert.deepEqual(switched.rows, []);
    assert.equal(record(switched.end["roster"])["delta"], false);
    viewer.write({ type: "presence", machineKey: local.machineKey, leadPaths: [] });
    await ownBarrier(undefined, false);

    const watcher = await connectPeer(t, { ...session, ...local, incarnation: "native" });
    watcher.updatePresence({ leadPaths: [] });
    assert.deepEqual(
      (await watcher.projectLeads(true))?.map((row) => row.id),
      [own, early, late],
    );
    const dirty = watcher.waitForProjectChange(AbortSignal.timeout(3_000));
    first.write({ type: "presence", leadPaths: null });
    await dirty;
    assert.deepEqual(
      (await watcher.projectLeads(false))?.map((row) => row.id),
      [own, late],
    );
    first.write({ type: "presence", leadPaths: [] });
    await firstBarrier(undefined, false);
    assert.deepEqual(
      (await watcher.projectLeads(true))?.map((row) => row.id),
      [own, early, late],
    );
    await watcher.disconnect();
    await watcher.connect({ ...session, ...local, incarnation: "native" });
    watcher.updatePresence({ leadPaths: [] });
    assert.deepEqual(
      (await watcher.projectLeads(true))?.map((row) => row.id),
      [own, early, late],
    );
  },
);

nodeTest("a delta cannot become the first active sibling snapshot", async (t) => {
  isolatedAgent(t);
  const error = Promise.withResolvers<Readonly<Error>>();
  await startMockBroker(t, (socket, msg) => {
    if (msg["type"] === "register") {
      writeMessage(socket, { type: "registered", siblingChanges: 1, sessionId: own });
    } else if (msg["type"] === "list") {
      writeMessage(socket, {
        type: "sessions",
        requestId: msg["requestId"],
        more: false,
        sessions: [early],
        roster: { revision: 1, delta: true },
      });
    }
  });
  const client = await connectPeer(t, { ...session, ...lineage }, { onError: error.resolve });
  await assert.rejects(client.activeSiblings());
  assert.match((await error.promise).message, /Invalid roster version/u);
  assert.equal(await client.activeSiblings(), undefined);
});
