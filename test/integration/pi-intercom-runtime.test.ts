import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { IncomingMessage } from "node:http";
import { Socket } from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { MAX_FRAME_SIZE_BYTES, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { operationFor, routeFor } from "../../src/pi-intercom/bridge-routes.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import { readLocalRoster } from "../../src/pi-intercom/inspection.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { formatSessionListSections } from "../../src/pi-intercom/ui/session-format.ts";
import { array, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  connectRawPeer,
  encodedFrames,
  runRemoteCli,
  startMockBroker,
} from "../support/pi-intercom-broker-harness.ts";

// Broker-process runtime contracts without a Pi SDK session.
function runtimeClient(
  t: TestContext,
  name: string,
  presence: Partial<Omit<SessionInfo, "id" | "name">> = {},
) {
  return connectPeer(t, { name, cwd: path.resolve("."), model: "fixture", ...presence });
}

nodeTest("only explicit roster discovery can consume streamed partial lists", async (t) => {
  isolatedAgent(t);
  const healthy = {
    id: "peer-confirmed-full-id",
    name: "Healthy",
    cwd: "/workspace",
    model: "fixture",
  };
  const recovery = { until: Date.now() + 10_000, reconnecting: 2 };
  let phase: "partial" | "unknown" | "legacy" | "invalid" = "partial";
  const deliveries: unknown[] = [];
  const frames: Record<string, unknown>[] = [];
  await startMockBroker(t, (socket, frame, index) => {
    const { type, requestId, resolveTarget } = frame;
    if (type === "register") {
      writeMessage(socket, {
        type: "registered",
        sessionId: frame["requestedId"] ?? `reader-${index}`,
      });
    } else if (type === "list") {
      frames.push(frame);
      const reply = { type: "sessions", requestId };
      if (resolveTarget === healthy.id) {
        writeMessage(socket, { ...reply, sessions: [healthy] });
      } else if (phase === "legacy") {
        writeMessage(socket, { ...reply, sessions: [healthy] });
      } else if (frame["recovery"] === 1) {
        socket.write(
          encodedFrames(
            {
              ...reply,
              more: true,
              sessions: [
                { ...healthy, id: `reader-${index}`, name: "Caller", model: "remote-cli" },
              ],
              ...(phase === "invalid" ? { recovery } : {}),
            },
            { ...reply, more: true, sessions: [healthy] },
            {
              ...reply,
              more: false,
              sessions: [],
              recovery: phase === "unknown" ? { until: recovery.until } : recovery,
            },
          ),
        );
      } else {
        writeMessage(socket, { ...reply, sessions: [], error: "Roster is reconnecting" });
      }
    } else if (type === "send") {
      deliveries.push(frame["toId"]);
      writeMessage(socket, { type: "delivered", messageId: record(frame["message"])["id"] });
    }
  });
  const client = await runtimeClient(t, "discoverer");
  const local = await readLocalRoster(client, {}, undefined);
  assert.deepEqual(local.details, { sessionCount: 2, recovery });
  assert.match(local.text, /2 peers are reconnecting/u);
  assert.match(local.text, /\(peer-confirmed-full-id\)/u);
  const filtered = await readLocalRoster(client, { query: "no match" }, undefined);
  assert.deepEqual(filtered.details.recovery, { until: recovery.until });
  assert.match(filtered.text, /Roster incomplete while Intercom reconnects/u);
  assert.doesNotMatch(filtered.text, /2 peers are reconnecting|• Healthy/u);
  await assert.rejects(client.listSessions("Healthy"), /Roster is reconnecting/u);
  assert.deepEqual(
    (await client.listSessions(healthy.id)).map(({ id }) => id),
    [healthy.id],
  );

  const ssh = { version: 1, origin: "desk", command: "list" };
  const sshList = await runRemoteCli({ ...ssh, recovery: 1 });
  assert.deepEqual(sshList["recovery"], recovery);
  assert.deepEqual(
    records(sshList["sessions"]).map(({ id }) => id),
    [healthy.id],
  );
  const unoptedSsh = await runRemoteCli(ssh, { allowExitOne: true });
  assert.equal(unoptedSsh["error"], "Roster is reconnecting");
  assert.equal(Object.hasOwn(unoptedSsh, "sessions"), false);

  const bridge = new Session(
    { allowed: () => true, losses: () => 0, lost: () => {}, retired: () => {} },
    { name: "https-discoverer", fingerprint256: "f".repeat(64), cwd: process.cwd() },
    Date.now() + 5_000,
  );
  deferCleanup(t, async () => {
    bridge.close(new Fault(503, "shutdown", "Fixture closed"));
    await bridge.settled();
  });
  const context = {
    signal: AbortSignal.timeout(4_000),
    requestId: "roster-fixture",
    onPeer: () => {},
    onEmptyInboxTimeout: () => {},
  };
  const req = new IncomingMessage(new Socket());
  req.method = "GET";
  req.url = "/v1/list?recovery=1";
  const opted = await operationFor(req, routeFor(req), context.signal);
  const https = await bridge.execute(opted, context);
  assert.deepEqual(https["recovery"], recovery);
  assert.equal(
    records(https["sessions"]).find(({ id }) => id === healthy.id)?.["target"],
    healthy.id,
  );
  req.url = "/v1/list?recovery=1&recovery=1";
  await assert.rejects(operationFor(req, routeFor(req), context.signal), /repeated query/u);
  const unavailable = { code: "broker_unavailable" };
  await assert.rejects(bridge.execute({ route: "GET /v1/list" }, context), unavailable);
  await assert.rejects(
    bridge.execute({ route: "POST /v1/send", to: "Healthy", message: "alias" }, context),
    unavailable,
  );
  const sent = await bridge.execute(
    { route: "POST /v1/send", to: healthy.id, exact: true, message: "confirmed" },
    context,
  );
  assert.equal(sent["recipient"], healthy.id);
  assert.deepEqual(deliveries, [healthy.id]);
  assert.ok(frames.some((frame) => frame["recovery"] === 1 && frame["stream"] === true));
  assert.ok(
    frames.every(
      (frame) => frame["recovery"] === undefined || frame["resolveTarget"] === undefined,
    ),
  );

  phase = "invalid";
  await assert.rejects(client.discoverSessions(), /Invalid roster recovery frame/u);
  phase = "unknown";
  assert.deepEqual((await client.discoverSessions()).recovery, { until: recovery.until });
  phase = "legacy";
  const oldBroker = await client.discoverSessions();
  assert.deepEqual(
    oldBroker.sessions.map(({ id }) => id),
    [healthy.id],
  );
  assert.equal(Object.hasOwn(oldBroker, "recovery"), false);
});

nodeTest(
  "malformed sends are rejected before dispatch and legacy wire failures retain their ID",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const sender = await runtimeClient(t, "author");
    const peer = await runtimeClient(t, "recipient");
    const frames: unknown[] = [];
    peer.on("message", (_from, message: unknown) => frames.push(message));
    const raw = await connectRawPeer(t, {
      register: { session: { cwd: "/sender", model: "legacy" } },
    });
    for (const [key, value] of [
      ["content", "\u001b[31mred"],
      ["language", ""],
      ["name", ""],
    ] as const) {
      const attachments = [
        { type: "snippet" as const, name: "example", content: "text", [key]: value },
      ];
      raw.write({
        type: "send",
        to: "recipient",
        message: { id: key, timestamp: 1, content: { text: "test", attachments } },
      });
      const rejection = await raw.nextFrame();
      assert.equal(rejection["type"], "delivery_failed");
      assert.equal(rejection["messageId"], key);
      await assert.rejects(
        sender.send("recipient", { text: "test", messageId: key, attachments }),
        (error: unknown) => {
          assert.deepEqual(record(error)["outcome"], { kind: "not-sent", messageId: key });
          assert.match(String(error), new RegExp(`attachments\\[0\\]\\.${key}`));
          return true;
        },
      );
    }
    await peer.listSessions();
    assert.deepEqual(frames, []);
  },
);

nodeTest(
  "broker returns a clean delivery failure when forwarding would exceed the frame cap",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const sender = await runtimeClient(t, "large-sender", {
      cwd: "c".repeat(300_000),
      model: "m".repeat(100_000),
    });
    const receiver = await runtimeClient(t, "large-receiver", { status: "idle" });
    const result = await sender.send("large-receiver", {
      text: "x".repeat(MAX_FRAME_SIZE_BYTES - 350_000),
    });
    assert.equal(result.accepted, false);
    assert.equal(result.delivered, false);
    assert.ok(result.queued === undefined, "oversized sends never report queueing");
    assert.match(result.reason ?? "", /message too large/i);
    const healthy = once(receiver, "message");
    assert.equal(
      (await sender.send("large-receiver", { text: "healthy after rejection" })).accepted,
      true,
    );
    const delivered = record(array(await healthy)[1]);
    assert.equal(record(delivered["content"])["text"], "healthy after rejection");
  },
);

nodeTest(
  "streamed session lists batch rows across UTF-8 frame boundaries",
  { timeout: 10_000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const reader = await connectRawPeer(t, {
      register: { session: { name: "reader", cwd: "/reader", model: "fixture" } },
    });
    const cwd = "😀".repeat(100_000);
    await runtimeClient(t, "first", { cwd });
    await runtimeClient(t, "second", { cwd });
    await runtimeClient(t, "third", { cwd });
    const requestId = "utf8-batches";
    reader.write({ type: "list", requestId, stream: true });
    const batches = [];
    let frame = await reader.nextFrame();
    while (frame["more"] === true) {
      assert.equal(frame["type"], "sessions");
      assert.equal(frame["requestId"], requestId);
      batches.push(records(frame["sessions"]));
      frame = await reader.nextFrame();
    }
    assert.deepEqual(frame, { type: "sessions", requestId, more: false, sessions: [] });
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [3, 1],
    );
    const rows = batches.flat();
    assert.deepEqual(
      rows.map((peer) => peer["name"]),
      ["reader", "first", "second", "third"],
    );
    assert.ok(rows.slice(1).every((peer) => peer["cwd"] === cwd));
  },
);

nodeTest("invalid presence updates cannot poison peer session lists", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const bad = await runtimeClient(t, "bad-presence-peer");
  const healthy = await runtimeClient(t, "healthy-presence-peer", {
    startedAt: 1_700_000_000_000,
  });
  const peerFromBad = async () => {
    await healthy.listSessions();
    const peer = (await bad.listSessions()).find((entry) => entry.name === "healthy-presence-peer");
    assert.ok(peer, "clearing presence fields must not remove the peer");
    return peer;
  };
  assert.equal((await peerFromBad()).startedAt, 1_700_000_000_000);
  healthy.updatePresence({ startedAt: 1_700_000_005_000 });
  assert.equal((await peerFromBad()).startedAt, 1_700_000_005_000);
  healthy.updatePresence({ lastTurnError: "401 Unauthorized" });
  assert.equal((await peerFromBad()).lastTurnError, "401 Unauthorized");
  healthy.updatePresence({ lastTurnError: null });
  assert.equal((await peerFromBad()).lastTurnError, undefined);
  healthy.updatePresence({
    cwd: "/tmp/pi-subagents-switched",
    projectId: "a".repeat(64),
    gitRepo: "pi-subagents",
    gitBranch: "feat/psa-203",
    workingOn: "PSA-203 session visibility",
  });
  const updated = await peerFromBad();
  assert.equal(updated.cwd, "/tmp/pi-subagents-switched");
  assert.equal(updated.projectId, "a".repeat(64));
  assert.equal(updated.gitRepo, "pi-subagents");
  assert.equal(updated.gitBranch, "feat/psa-203");
  assert.equal(updated.workingOn, "PSA-203 session visibility");
  healthy.updatePresence({ projectId: null, gitRepo: null, gitBranch: null, workingOn: null });
  const cleared = await peerFromBad();
  assert.equal(cleared.projectId, undefined);
  assert.equal(cleared.gitRepo, undefined);
  assert.equal(cleared.gitBranch, undefined);
  assert.equal(cleared.workingOn, undefined);
  const disconnected = once(bad, "disconnected");
  bad.updatePresence({ name: "bad\u0001name", startedAt: Number.NaN });
  await disconnected;
  assert.equal(bad.isConnected(), false);
  assert.deepEqual(
    (await healthy.listSessions()).map((peer) => peer.name),
    ["healthy-presence-peer"],
  );
});

nodeTest("broker project lists and local leads distinguish execution machines", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const cwd = "/workspace/api";
  const projectId = "1".repeat(64);
  const repoKey = "2".repeat(64);
  const machineA = "a".repeat(64);
  const machineB = "b".repeat(64);
  const caller = await runtimeClient(t, "machine-a", {
    cwd,
    projectId,
    repoKey,
    machineKey: machineA,
    gitRepo: "api",
    incarnation: "inc-a",
  });
  const collision = await runtimeClient(t, "machine-b", {
    cwd,
    projectId,
    repoKey: "3".repeat(64),
    machineKey: machineB,
    gitRepo: "api",
    incarnation: "inc-b",
  });
  await runtimeClient(t, "same-cwd", { cwd, machineKey: machineA, gitRepo: "api" });
  await runtimeClient(t, "same-group", { cwd, projectId, machineKey: machineA, gitRepo: "api" });
  await runtimeClient(t, "same-project", { cwd: "/worktree", projectId, machineKey: machineA });
  await runtimeClient(t, "same-origin", { cwd: "/elsewhere", repoKey, machineKey: machineB });
  const local = await runtimeClient(t, "default-local", { cwd, projectId });
  const rows = await caller.listSessions();
  const callerId = caller.sessionId ?? "";
  const scoped = formatSessionListSections(rows, callerId, { scope: "project" });
  assert.doesNotMatch(scoped, /machine-b|default-local/);
  assert.match(scoped, /same-cwd/);
  assert.match(scoped, /same-project/);
  assert.match(scoped, /same-origin/);
  assert.equal(rows.find(({ name }) => name === "machine-b")?.machineKey, machineB);
  const all = formatSessionListSections(rows, callerId);
  assert.match(all, /^• machine-b .* — \/workspace\/api \(fixture\) · git: api$/mu);
  assert.ok(!all.includes(machineA) && !all.includes(machineB));

  caller.updatePresence({ leadPaths: ["src/a.ts"] });
  collision.updatePresence({ leadPaths: ["src/b.ts"] });
  await collision.listSessions();
  assert.deepEqual(await caller.projectLeads(true), []);
  collision.updatePresence({ machineKey: machineA, leadPaths: ["src/b.ts"] });
  await collision.listSessions();
  const matchingLeads = await caller.projectLeads(true);
  assert.equal(matchingLeads?.[0]?.id, collision.sessionId);
  assert.deepEqual(record(matchingLeads[0])["leadPaths"], ["src/b.ts"]);
  collision.updatePresence({ name: "moved-peer" });
  const retained = (await collision.listSessions()).find(({ name }) => name === "moved-peer");
  assert.equal(retained?.machineKey, machineA);

  collision.updatePresence({ machineKey: null });
  const clearedRows = await collision.listSessions();
  const cleared = clearedRows.find(({ name }) => name === "moved-peer");
  assert.ok(cleared);
  assert.equal(Object.hasOwn(cleared, "machineKey"), false);
  const localScoped = formatSessionListSections(clearedRows, local.sessionId ?? "", {
    scope: "project",
  });
  assert.match(localScoped, /moved-peer/);
  assert.doesNotMatch(localScoped, /machine-a|same-cwd|same-group|same-project/);
  assert.deepEqual(await caller.projectLeads(true), []);
  collision.updatePresence({ machineKey: machineA });
  await collision.listSessions();
  assert.deepEqual(await caller.projectLeads(true), [], "moving invalidates old lead paths");

  const disconnected = once(collision, "disconnected");
  collision.updatePresence({ machineKey: machineB.toUpperCase() });
  await disconnected;
  assert.equal(collision.isConnected(), false);
});

nodeTest("execution machine identity stays out of SSH and HTTPS replies", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const cwd = "/workspace/api";
  const projectId = "1".repeat(64);
  const repoKey = "2".repeat(64);
  const machineKey = "a".repeat(64);
  const peer = await runtimeClient(t, "scoped-peer", { cwd, projectId, repoKey, machineKey });
  const local = (await peer.listSessions()).find(({ name }) => name === "scoped-peer");
  assert.ok(local);
  assert.equal(local.machineKey, machineKey);
  peer.on("last_request", (request: { readonly requestId: string }) => {
    peer.respondLast(request.requestId, {
      session: local,
      entryId: null,
      text: "",
      offset: 0,
      totalLength: 0,
    });
  });
  peer.updatePresence({ lastReader: true });
  await peer.listSessions();
  const assertPublicPeer = (value: unknown) => {
    const session = record(value);
    assert.equal(session["id"], local.id);
    assert.equal(session["cwd"], cwd);
    assert.equal(session["projectId"], projectId);
    assert.equal(session["repoKey"], repoKey);
    assert.equal(Object.hasOwn(session, "machineKey"), false);
  };

  const ssh = { version: 1, origin: "desk" };
  const sshList = await runRemoteCli({ ...ssh, command: "list" });
  assertPublicPeer(records(sshList["sessions"]).find((row) => row["id"] === local.id));
  const sshLast = await runRemoteCli({
    ...ssh,
    command: "last",
    to: local.id,
    exact: true,
    query: {},
  });
  assertPublicPeer(record(sshLast["result"])["session"]);

  // Use the bridge's real HTTPS response handler without external services or credentials.
  const bridge = new Session(
    { allowed: () => true, losses: () => 0, lost: () => {}, retired: () => {} },
    {
      name: "https-peer",
      fingerprint256: "c".repeat(64),
      cwd: text(process.env["PI_INTERCOM_RUNTIME_DIR"]),
    },
    Date.now() + 5_000,
  );
  deferCleanup(t, async () => {
    bridge.close(new Fault(503, "shutdown", "Fixture closed"));
    await bridge.settled();
  });
  const context = {
    signal: AbortSignal.timeout(5_000),
    requestId: "fixture-request",
    onPeer: () => {},
    onEmptyInboxTimeout: () => {},
  };
  const httpsList = await bridge.execute({ route: "GET /v1/list" }, context);
  assertPublicPeer(records(httpsList["sessions"]).find((row) => row["id"] === local.id));
  const httpsLast = await bridge.execute(
    { route: "POST /v1/last", to: local.id, exact: true, query: {} },
    context,
  );
  assertPublicPeer(httpsLast["session"]);
  const bridgedId = text(httpsList["sessionId"]);
  assert.equal(
    (await peer.send({ to: bridgedId, exact: true }, { text: "fixture" })).accepted,
    true,
  );
  const inbox = await bridge.execute(
    { route: "GET /v1/inbox", after: 0, limit: 1, waitMs: 500 },
    context,
  );
  assertPublicPeer(records(inbox["messages"])[0]?.["from"]);
});

nodeTest(
  "broker presence updates and clears fleet counts while keeping rootSessionId immutable and remote-cli omits unset counts",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const reader = await runtimeClient(t, "fleet-reader");
    const peer = await runtimeClient(t, "fleet-peer", { rootSessionId: "root-session-1" });
    const leadPeer = await runtimeClient(t, "lead-peer", {
      rootSessionId: "root-lead-1",
      incarnation: "inc-lead-1",
    });
    const listRemote = async () =>
      records((await runRemoteCli({ version: 1, command: "list", origin: "laptop" }))["sessions"]);

    // Initial remote listing includes rootSessionId and omits unset live counts (never null).
    const initialRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(initialRemote !== undefined);
    assert.equal(initialRemote["rootSessionId"], "root-session-1");
    assert.equal(Object.hasOwn(initialRemote, "activeSubagents"), false);
    assert.equal(Object.hasOwn(initialRemote, "activeBackgroundJobs"), false);

    // Presence updates activeSubagents and activeBackgroundJobs cleanly.
    peer.updatePresence({ activeSubagents: 2, activeBackgroundJobs: 3 });
    await peer.listSessions();
    const activeRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(activeRemote !== undefined);
    assert.equal(activeRemote["rootSessionId"], "root-session-1");
    assert.equal(activeRemote["activeSubagents"], 2);
    assert.equal(activeRemote["activeBackgroundJobs"], 3);

    // Client rejects non-finite, negative, and fractional counts before JSON serialization so
    // NaN/Infinity can never encode as null and silently clear live counts on the broker.
    for (const invalid of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -1,
      1.5,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      assert.throws(
        () => peer.updatePresence({ activeSubagents: invalid }),
        /Invalid activeSubagents/u,
      );
      assert.throws(
        () => peer.updatePresence({ activeBackgroundJobs: invalid }),
        /Invalid activeBackgroundJobs/u,
      );
    }
    const stillValid = (await reader.listSessions()).find((entry) => entry.name === "fleet-peer");
    assert.equal(peer.isConnected(), true);
    assert.ok(stillValid !== undefined);
    assert.equal(stillValid.activeSubagents, 2);
    assert.equal(stillValid.activeBackgroundJobs, 3);

    // Zero is a valid explicit count on the wire and in remote-cli.
    peer.updatePresence({ activeSubagents: 0, activeBackgroundJobs: 0 });
    await peer.listSessions();
    const zeroRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(zeroRemote !== undefined);
    assert.equal(zeroRemote["activeSubagents"], 0);
    assert.equal(zeroRemote["activeBackgroundJobs"], 0);

    // Clearing via null removes the keys completely from broker snapshots and remote-cli output.
    peer.updatePresence({ activeSubagents: null, activeBackgroundJobs: null });
    await peer.listSessions();
    const clearedLocal = (await reader.listSessions()).find((entry) => entry.name === "fleet-peer");
    assert.ok(clearedLocal !== undefined);
    assert.equal(Object.hasOwn(clearedLocal, "activeSubagents"), false);
    assert.equal(Object.hasOwn(clearedLocal, "activeBackgroundJobs"), false);
    const clearedRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(clearedRemote !== undefined);
    assert.equal(Object.hasOwn(clearedRemote, "activeSubagents"), false);
    assert.equal(Object.hasOwn(clearedRemote, "activeBackgroundJobs"), false);
    assert.equal(clearedRemote["rootSessionId"], "root-session-1");

    // Raw presence frames cannot mutate rootSessionId.
    const raw = await connectRawPeer(t, {
      register: {
        session: {
          name: "immutable-root-peer",
          cwd: "/tmp/immutable-root",
          model: "fixture",
          rootSessionId: "original-root-id",
        },
      },
    });
    raw.write({
      type: "presence",
      rootSessionId: "forged-root-id",
      activeSubagents: 4,
      activeBackgroundJobs: 1,
    });
    raw.write({ type: "list", requestId: "after-forged-presence" });
    await raw.nextFrame();
    const immutableRow = (await reader.listSessions()).find(
      (entry) => entry.name === "immutable-root-peer",
    );
    assert.ok(immutableRow !== undefined);
    assert.equal(immutableRow.rootSessionId, "original-root-id");
    assert.equal(immutableRow.activeSubagents, 4);
    assert.equal(immutableRow.activeBackgroundJobs, 1);

    // Broker also rejects malformed raw count frames and disconnects only the bad peer.
    for (const [name, badPresence] of [
      ["raw-negative-count", { type: "presence", activeSubagents: -1 }],
      ["raw-float-count", { type: "presence", activeBackgroundJobs: 1.5 }],
    ] as const) {
      const badRaw = await connectRawPeer(t, {
        register: { session: { name, cwd: `/tmp/${name}`, model: "fixture" } },
      });
      const closed = once(badRaw.socket, "close");
      badRaw.write(badPresence);
      await closed;
    }

    // Leads branch publishes real lead rows while keeping its privacy boundary (no rootSessionId or counts).
    leadPeer.updatePresence({
      activeSubagents: 2,
      activeBackgroundJobs: 1,
      leadPaths: ["src/index.ts"],
      leadSignals: { repo: "a".repeat(64), refs: ["b".repeat(64)], dependencies: [] },
    });
    await leadPeer.listSessions();
    const leadsReply = await runRemoteCli({ version: 1, command: "leads", origin: "laptop" });
    const leadRows = records(leadsReply["sessions"]);
    assert.ok(leadRows.length >= 1, "expected at least one exported lead row");
    assert.ok(
      leadRows.find((row) => row["name"] === "lead-peer") !== undefined,
      "expected lead-peer in exported leads",
    );
    for (const row of leadRows) {
      assert.equal(Object.hasOwn(row, "rootSessionId"), false);
      assert.equal(Object.hasOwn(row, "activeSubagents"), false);
      assert.equal(Object.hasOwn(row, "activeBackgroundJobs"), false);
    }

    // Initial counts passed to connectIntercom / IntercomClient.connect publish via post-register
    // presence and clear cleanly on null without sticking on older brokers.
    const sdkClient = await connectIntercom({
      spawn: false,
      session: {
        name: "sdk-fleet-peer",
        cwd: path.resolve("."),
        model: "fixture",
        rootSessionId: "root-sdk-fleet",
        activeSubagents: 2,
        activeBackgroundJobs: 1,
      },
    });
    deferCleanup(t, () => sdkClient.disconnect());
    const sdkRow = (await sdkClient.listSessions()).find((row) => row.id === sdkClient.sessionId);
    assert.ok(sdkRow !== undefined);
    assert.equal(sdkRow.rootSessionId, "root-sdk-fleet");
    assert.equal(sdkRow.activeSubagents, 2);
    assert.equal(sdkRow.activeBackgroundJobs, 1);

    const directInitial = await runtimeClient(t, "direct-initial-counts", {
      rootSessionId: "root-direct-initial",
      activeSubagents: 2,
      activeBackgroundJobs: 1,
    });
    const directRow = (await directInitial.listSessions()).find(
      (row) => row.id === directInitial.sessionId,
    );
    assert.ok(directRow !== undefined);
    assert.equal(directRow.activeSubagents, 2);
    assert.equal(directRow.activeBackgroundJobs, 1);
    directInitial.updatePresence({ activeSubagents: null, activeBackgroundJobs: null });
    await directInitial.listSessions();
    const clearedDirect = (await reader.listSessions()).find(
      (entry) => entry.id === directInitial.sessionId,
    );
    assert.ok(clearedDirect !== undefined);
    assert.equal(Object.hasOwn(clearedDirect, "activeSubagents"), false);
    assert.equal(Object.hasOwn(clearedDirect, "activeBackgroundJobs"), false);

    await assert.rejects(
      runtimeClient(t, "invalid-initial-nan", { activeSubagents: Number.NaN }),
      /Invalid activeSubagents/u,
    );
    await assert.rejects(
      runtimeClient(t, "invalid-initial-neg", { activeBackgroundJobs: -1 }),
      /Invalid activeBackgroundJobs/u,
    );
  },
);

nodeTest(
  "IntercomClient.connect omits activeSubagents and activeBackgroundJobs from the register wire frame and sends them via presence",
  async (t) => {
    isolatedAgent(t);
    const receivedFrames: Record<string, unknown>[] = [];
    const bothReceived = Promise.withResolvers<undefined>();
    await startMockBroker(t, (socket, parsed) => {
      receivedFrames.push(parsed);
      if (parsed["type"] === "register") {
        writeMessage(socket, {
          type: "registered",
          brokerVersion: "0.0.0-old",
          sessionId: "peer-1",
        });
      }
      if (receivedFrames.length === 2) {
        bothReceived.resolve(undefined);
      }
    });

    const sdk = await connectIntercom({
      spawn: false,
      session: {
        name: "wire-check",
        cwd: path.resolve("."),
        model: "fixture",
        rootSessionId: "root-wire",
        activeSubagents: 2,
        activeBackgroundJobs: 1,
      },
    });
    deferCleanup(t, () => sdk.disconnect());

    await bothReceived.promise;
    const [registerFrame, presenceFrame] = receivedFrames;
    assert.ok(registerFrame !== undefined && presenceFrame !== undefined);
    assert.equal(registerFrame["type"], "register");
    const registeredSession = record(registerFrame["session"]);
    assert.equal(registeredSession["rootSessionId"], "root-wire");
    assert.equal(Object.hasOwn(registeredSession, "activeSubagents"), false);
    assert.equal(Object.hasOwn(registeredSession, "activeBackgroundJobs"), false);
    assert.deepEqual(presenceFrame, {
      type: "presence",
      activeSubagents: 2,
      activeBackgroundJobs: 1,
    });
  },
);
