import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { on, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { connectIntercom } from "../../src/intercom-client.ts";
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { Fault } from "../../src/pi-intercom/bridge-protocol.ts";
import { Session } from "../../src/pi-intercom/bridge-session.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { formatSessionListSections } from "../../src/pi-intercom/ui/session-format.ts";
import { array, record, records, text } from "../support/assertions.ts";

// Native SDK delivery/lifecycle contracts live in pi-intercom-native-replay.test.ts.
// These remaining contracts belong to the broker process, without an SDK session.
async function brokerFixture(t: TestContext) {
  const directory = mkdtempSync("/tmp/intercom-retirement-");
  const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
  process.env["PI_INTERCOM_RUNTIME_DIR"] = directory;
  const clients: IntercomClient[] = [];
  const broker = spawn(process.execPath, ["src/pi-intercom/broker/broker.ts"], {
    env: { ...process.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(broker, "exit");
  t.after(async () => {
    await Promise.all(clients.map((client) => client.disconnect()));
    if (broker.exitCode === null && broker.signalCode === null) {
      broker.kill("SIGTERM");
    }
    await exited;
    if (previous === undefined) {
      delete process.env["PI_INTERCOM_RUNTIME_DIR"];
    } else {
      process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
    }
    rmSync(directory, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    broker.once("error", reject);
    broker.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("Intercom broker started")) {
        resolve();
      }
    });
    broker.once("exit", () => reject(new Error("Broker exited before readiness")));
  });
  return {
    directory,
    async client(name: string, presence: Partial<Omit<SessionInfo, "id" | "name">> = {}) {
      const client = new IntercomClient();
      clients.push(client);
      await client.connect({ name, cwd: path.resolve("."), model: "fixture", ...presence });
      return client;
    },
  };
}

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 5000;
  // Every observation finishes before the next readiness poll.
  while (!(await check())) {
    assert.ok(Date.now() < deadline, "broker did not publish the expected state");
    // Back off after the actual observation, not instead of it.
    await sleep(5);
  }
}

nodeTest(
  "malformed sends are rejected before dispatch and legacy wire failures retain their ID",
  async (t) => {
    const fixture = await brokerFixture(t);
    const sender = await fixture.client("author");
    const peer = await fixture.client("recipient");
    const frames: unknown[] = [];
    peer.on("message", (_from, message: unknown) => frames.push(message));
    const raw = net.connect(prepareBrokerSocketPath());
    t.after(() => {
      raw.destroy();
    });
    await once(raw, "connect");
    raw.on(
      "data",
      createMessageReader(
        (value) => raw.emit("frame", value),
        (error) => raw.destroy(error),
      ),
    );
    const registered = once(raw, "frame");
    writeMessage(raw, { type: "register", session: { cwd: "/sender", model: "legacy" } });
    await registered;
    for (const [key, value] of [
      ["content", "\u001b[31mred"],
      ["language", ""],
      ["name", ""],
    ] as const) {
      const attachments = [
        { type: "snippet" as const, name: "example", content: "text", [key]: value },
      ];
      const failed = once(raw, "frame");
      writeMessage(raw, {
        type: "send",
        to: "recipient",
        message: { id: key, timestamp: 1, content: { text: "test", attachments } },
      });
      const rejection = record(array(await failed)[0]);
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
    const fixture = await brokerFixture(t);
    const sender = await fixture.client("large-sender", {
      cwd: "c".repeat(300_000),
      model: "m".repeat(100_000),
    });
    const receiver = await fixture.client("large-receiver", { status: "idle" });
    const result = await sender.send("large-receiver", {
      text: "x".repeat(MAX_FRAME_SIZE_BYTES - 350_000),
    });
    assert.equal(result.accepted, false);
    assert.equal(result.delivered, false);
    assert.ok(result.queued === undefined, "oversized sends never report queueing");
    assert.match(result.reason ?? "", /message too large/i);
    receiver.updatePresence({ status: "busy" });
    await waitFor(
      async () =>
        (await sender.listSessions()).find((peer) => peer.id === receiver.sessionId)?.status ===
        "busy",
    );
    const rejected = await sender.send("large-receiver", {
      text: "x".repeat(MAX_FRAME_SIZE_BYTES - 350_000),
    });
    assert.equal(rejected.accepted, false);
    assert.match(rejected.reason ?? "", /message too large/i);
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
    const fixture = await brokerFixture(t);
    const reader = net.connect(prepareBrokerSocketPath());
    t.after(() => {
      reader.destroy();
    });
    await once(reader, "connect");
    // Several frames can arrive in one socket read. Queue them before sending.
    const frames = on(reader, "frame", { close: ["close"] });
    const nextFrame = async () => record(array((await frames.next()).value)[0]);
    reader.on(
      "data",
      createMessageReader(
        (value) => reader.emit("frame", value),
        (error) => reader.destroy(error),
      ),
    );
    writeMessage(reader, {
      type: "register",
      session: { name: "reader", cwd: "/reader", model: "fixture" },
    });
    assert.equal((await nextFrame())["type"], "registered");
    const cwd = "😀".repeat(100_000);
    await fixture.client("first", { cwd });
    await fixture.client("second", { cwd });
    await fixture.client("third", { cwd });
    const requestId = "utf8-batches";
    writeMessage(reader, { type: "list", requestId, stream: true });
    const batches = [];
    let frame = await nextFrame();
    while (frame["more"] === true) {
      assert.equal(frame["type"], "sessions");
      assert.equal(frame["requestId"], requestId);
      batches.push(records(frame["sessions"]));
      frame = await nextFrame();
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
  const fixture = await brokerFixture(t);
  const bad = await fixture.client("bad-presence-peer");
  const healthy = await fixture.client("healthy-presence-peer", { startedAt: 1_700_000_000_000 });
  assert.equal(
    (await bad.listSessions()).find((peer) => peer.name === "healthy-presence-peer")?.startedAt,
    1_700_000_000_000,
  );
  healthy.updatePresence({ startedAt: 1_700_000_005_000 });
  await waitFor(
    async () =>
      (await bad.listSessions()).find((peer) => peer.name === "healthy-presence-peer")
        ?.startedAt === 1_700_000_005_000,
  );
  healthy.updatePresence({ lastTurnError: "401 Unauthorized" });
  await waitFor(
    async () =>
      (await bad.listSessions()).find((peer) => peer.name === "healthy-presence-peer")
        ?.lastTurnError === "401 Unauthorized",
  );
  healthy.updatePresence({ lastTurnError: null });
  await waitFor(
    async () =>
      (await bad.listSessions()).find((peer) => peer.name === "healthy-presence-peer")
        ?.lastTurnError === undefined,
  );
  healthy.updatePresence({
    cwd: "/tmp/pi-subagents-switched",
    projectId: "a".repeat(64),
    gitRepo: "pi-subagents",
    gitBranch: "feat/psa-203",
    workingOn: "PSA-203 session visibility",
  });
  await waitFor(async () => {
    const peer = (await bad.listSessions()).find((entry) => entry.name === "healthy-presence-peer");
    return (
      peer?.cwd === "/tmp/pi-subagents-switched" &&
      peer.projectId === "a".repeat(64) &&
      peer.gitRepo === "pi-subagents" &&
      peer.gitBranch === "feat/psa-203" &&
      peer.workingOn === "PSA-203 session visibility"
    );
  });
  healthy.updatePresence({ projectId: null, gitRepo: null, gitBranch: null, workingOn: null });
  await waitFor(async () => {
    const peer = (await bad.listSessions()).find((entry) => entry.name === "healthy-presence-peer");
    return (
      peer?.projectId === undefined &&
      peer?.gitRepo === undefined &&
      peer?.gitBranch === undefined &&
      peer?.workingOn === undefined
    );
  });
  const disconnected = once(bad, "disconnected");
  bad.updatePresence({ name: "bad\u0001name", startedAt: Number.NaN });
  await disconnected;
  assert.equal(bad.isConnected(), false);
  assert.deepEqual(
    (await healthy.listSessions()).map((peer) => peer.name),
    ["healthy-presence-peer"],
  );
});

async function runRemoteCli(
  runtimeDir: string,
  request: Readonly<Record<string, unknown>>,
): Promise<Record<string, unknown>> {
  const child = spawn(process.execPath, ["src/pi-intercom/remote-cli.ts"], {
    env: { ...process.env, PI_INTERCOM_RUNTIME_DIR: runtimeDir },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    stderr += chunk;
  });
  child.stdin.end(JSON.stringify(request));
  const code: unknown = (await once(child, "close"))[0];
  assert.equal(code, 0, `remote-cli failed: ${stderr}`);
  return record(JSON.parse(stdout));
}

nodeTest("broker project lists and local leads distinguish execution machines", async (t) => {
  const fixture = await brokerFixture(t);
  const cwd = "/workspace/api";
  const projectId = "1".repeat(64);
  const repoKey = "2".repeat(64);
  const machineA = "a".repeat(64);
  const machineB = "b".repeat(64);
  const caller = await fixture.client("machine-a", {
    cwd,
    projectId,
    repoKey,
    machineKey: machineA,
    gitRepo: "api",
    incarnation: "inc-a",
  });
  const collision = await fixture.client("machine-b", {
    cwd,
    projectId,
    repoKey: "3".repeat(64),
    machineKey: machineB,
    gitRepo: "api",
    incarnation: "inc-b",
  });
  await fixture.client("same-cwd", { cwd, machineKey: machineA, gitRepo: "api" });
  await fixture.client("same-group", { cwd, projectId, machineKey: machineA, gitRepo: "api" });
  await fixture.client("same-project", { cwd: "/worktree", projectId, machineKey: machineA });
  await fixture.client("same-origin", { cwd: "/elsewhere", repoKey, machineKey: machineB });
  const local = await fixture.client("default-local", { cwd, projectId });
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
  const fixture = await brokerFixture(t);
  const cwd = "/workspace/api";
  const projectId = "1".repeat(64);
  const repoKey = "2".repeat(64);
  const machineKey = "a".repeat(64);
  const peer = await fixture.client("scoped-peer", { cwd, projectId, repoKey, machineKey });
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
  const sshList = await runRemoteCli(fixture.directory, { ...ssh, command: "list" });
  assertPublicPeer(records(sshList["sessions"]).find((row) => row["id"] === local.id));
  const sshLast = await runRemoteCli(fixture.directory, {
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
    { name: "https-peer", fingerprint256: "c".repeat(64), cwd: fixture.directory },
    Date.now() + 5_000,
  );
  t.after(async () => {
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
    const fixture = await brokerFixture(t);
    const reader = await fixture.client("fleet-reader");
    const peer = await fixture.client("fleet-peer", { rootSessionId: "root-session-1" });
    const leadPeer = await fixture.client("lead-peer", {
      rootSessionId: "root-lead-1",
      incarnation: "inc-lead-1",
    });

    const listRemote = async () =>
      records(
        (await runRemoteCli(fixture.directory, { version: 1, command: "list", origin: "laptop" }))[
          "sessions"
        ],
      );

    // Initial remote listing includes rootSessionId and omits unset live counts (never null).
    const initialRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(initialRemote !== undefined);
    assert.equal(initialRemote["rootSessionId"], "root-session-1");
    assert.equal(Object.hasOwn(initialRemote, "activeSubagents"), false);
    assert.equal(Object.hasOwn(initialRemote, "activeBackgroundJobs"), false);

    // Presence updates activeSubagents and activeBackgroundJobs cleanly.
    peer.updatePresence({ activeSubagents: 2, activeBackgroundJobs: 3 });
    await waitFor(async () => {
      const row = (await reader.listSessions()).find((entry) => entry.name === "fleet-peer");
      return row?.activeSubagents === 2 && row.activeBackgroundJobs === 3;
    });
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
    await waitFor(async () => {
      const row = (await reader.listSessions()).find((entry) => entry.name === "fleet-peer");
      return row?.activeSubagents === 0 && row.activeBackgroundJobs === 0;
    });
    const zeroRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(zeroRemote !== undefined);
    assert.equal(zeroRemote["activeSubagents"], 0);
    assert.equal(zeroRemote["activeBackgroundJobs"], 0);

    // Clearing via null removes the keys completely from broker snapshots and remote-cli output.
    peer.updatePresence({ activeSubagents: null, activeBackgroundJobs: null });
    await waitFor(async () => {
      const row = (await reader.listSessions()).find((entry) => entry.name === "fleet-peer");
      return (
        row !== undefined &&
        !Object.hasOwn(row, "activeSubagents") &&
        !Object.hasOwn(row, "activeBackgroundJobs")
      );
    });
    const clearedRemote = (await listRemote()).find((row) => row["name"] === "fleet-peer");
    assert.ok(clearedRemote !== undefined);
    assert.equal(Object.hasOwn(clearedRemote, "activeSubagents"), false);
    assert.equal(Object.hasOwn(clearedRemote, "activeBackgroundJobs"), false);
    assert.equal(clearedRemote["rootSessionId"], "root-session-1");

    // Raw presence frames cannot mutate rootSessionId.
    const raw = net.connect(prepareBrokerSocketPath());
    t.after(() => raw.destroy());
    const frames: unknown[] = [];
    raw.on(
      "data",
      createMessageReader(
        (frame) => frames.push(frame),
        () => raw.destroy(),
      ),
    );
    await once(raw, "connect");
    writeMessage(raw, {
      type: "register",
      session: {
        name: "immutable-root-peer",
        cwd: "/tmp/immutable-root",
        model: "fixture",
        rootSessionId: "original-root-id",
      },
    });
    await waitFor(() => frames.length > 0);
    writeMessage(raw, {
      type: "presence",
      rootSessionId: "forged-root-id",
      activeSubagents: 4,
      activeBackgroundJobs: 1,
    });
    await waitFor(async () => {
      const row = (await reader.listSessions()).find(
        (entry) => entry.name === "immutable-root-peer",
      );
      return row?.activeSubagents === 4 && row.activeBackgroundJobs === 1;
    });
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
      const badRaw = net.connect(prepareBrokerSocketPath());
      t.after(() => badRaw.destroy());
      const badFrames: unknown[] = [];
      badRaw.on(
        "data",
        createMessageReader(
          (frame) => badFrames.push(frame),
          () => badRaw.destroy(),
        ),
      );
      await once(badRaw, "connect");
      writeMessage(badRaw, {
        type: "register",
        session: { name, cwd: `/tmp/${name}`, model: "fixture" },
      });
      await waitFor(() => badFrames.length > 0);
      const closed = once(badRaw, "close");
      writeMessage(badRaw, badPresence);
      await closed;
    }

    // Leads branch publishes real lead rows while keeping its privacy boundary (no rootSessionId or counts).
    leadPeer.updatePresence({
      activeSubagents: 2,
      activeBackgroundJobs: 1,
      leadPaths: ["src/index.ts"],
      leadSignals: {
        repo: "a".repeat(64),
        refs: ["b".repeat(64)],
        dependencies: [],
      },
    });
    await waitFor(async () => {
      const row = (await reader.listSessions()).find((entry) => entry.name === "lead-peer");
      return row?.activeSubagents === 2 && row.activeBackgroundJobs === 1;
    });
    const leadsReply = await runRemoteCli(fixture.directory, {
      version: 1,
      command: "leads",
      origin: "laptop",
    });
    const leadRows = records(leadsReply["sessions"]);
    assert.ok(leadRows.length >= 1, "expected at least one exported lead row");
    const exportedLead = leadRows.find((row) => row["name"] === "lead-peer");
    assert.ok(exportedLead !== undefined, "expected lead-peer in exported leads");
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
    t.after(() => sdkClient.disconnect());
    const sdkRow = (await sdkClient.listSessions()).find((row) => row.id === sdkClient.sessionId);
    assert.ok(sdkRow !== undefined);
    assert.equal(sdkRow.rootSessionId, "root-sdk-fleet");
    assert.equal(sdkRow.activeSubagents, 2);
    assert.equal(sdkRow.activeBackgroundJobs, 1);

    const directInitial = await fixture.client("direct-initial-counts", {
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
    await waitFor(async () => {
      const row = (await reader.listSessions()).find(
        (entry) => entry.id === directInitial.sessionId,
      );
      return (
        row !== undefined &&
        !Object.hasOwn(row, "activeSubagents") &&
        !Object.hasOwn(row, "activeBackgroundJobs")
      );
    });

    await assert.rejects(
      fixture.client("invalid-initial-nan", { activeSubagents: Number.NaN }),
      /Invalid activeSubagents/u,
    );
    await assert.rejects(
      fixture.client("invalid-initial-neg", { activeBackgroundJobs: -1 }),
      /Invalid activeBackgroundJobs/u,
    );
  },
);

nodeTest(
  "IntercomClient.connect omits activeSubagents and activeBackgroundJobs from the register wire frame and sends them via presence",
  async (t) => {
    const directory = mkdtempSync("/tmp/intercom-wire-register-");
    const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
    process.env["PI_INTERCOM_RUNTIME_DIR"] = directory;
    const socketPath = prepareBrokerSocketPath();
    const receivedFrames: Record<string, unknown>[] = [];
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on(
        "data",
        createMessageReader(
          (frame) => {
            const parsed = record(frame);
            receivedFrames.push(parsed);
            if (parsed["type"] === "register") {
              writeMessage(socket, {
                type: "registered",
                brokerVersion: "0.0.0-old",
                sessionId: "peer-1",
              });
            }
          },
          () => socket.destroy(),
        ),
      );
    });
    server.listen(socketPath);
    await once(server, "listening");
    const clients: Awaited<ReturnType<typeof connectIntercom>>[] = [];
    t.after(async () => {
      await Promise.all(clients.map((entry) => entry.disconnect()));
      for (const socket of sockets) {
        socket.destroy();
      }
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
      }
      rmSync(directory, { recursive: true, force: true });
    });

    clients.push(
      await connectIntercom({
        spawn: false,
        session: {
          name: "wire-check",
          cwd: path.resolve("."),
          model: "fixture",
          rootSessionId: "root-wire",
          activeSubagents: 2,
          activeBackgroundJobs: 1,
        },
      }),
    );

    await waitFor(() => receivedFrames.length >= 2);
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
