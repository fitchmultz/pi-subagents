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
import {
  createMessageReader,
  MAX_FRAME_SIZE_BYTES,
  writeMessage,
} from "../../src/pi-intercom/broker/framing.ts";
import { prepareBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { array, record, records } from "../support/assertions.ts";

// Native SDK delivery/lifecycle contracts live in pi-intercom-native-replay.test.ts.
// These remaining contracts belong to the broker process, without an SDK session.
async function brokerFixture(t: TestContext) {
  const directory = mkdtempSync("/tmp/intercom-retirement-");
  const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PI_INTERCOM_RUNTIME_DIR = directory;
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
      delete process.env.PI_INTERCOM_RUNTIME_DIR;
    } else {
      process.env.PI_INTERCOM_RUNTIME_DIR = previous;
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
    exited,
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
      assert.equal(rejection.type, "delivery_failed");
      assert.equal(rejection.messageId, key);
      await assert.rejects(
        sender.send("recipient", { text: "test", messageId: key, attachments }),
        (error: unknown) => {
          assert.deepEqual(record(error).outcome, { kind: "not-sent", messageId: key });
          assert.match(String(error), new RegExp(`attachments\\[0\\]\\.${key}`));
          return true;
        },
      );
    }
    await peer.listSessions();
    assert.deepEqual(frames, []);
  },
);

nodeTest("broker exits when no session ever registers", { timeout: 10000 }, async (t) => {
  const fixture = await brokerFixture(t);
  const [code] = array(await fixture.exited);
  assert.equal(code, 0);
});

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
    assert.equal(record(delivered.content).text, "healthy after rejection");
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
    assert.equal((await nextFrame()).type, "registered");
    const cwd = "😀".repeat(100_000);
    await fixture.client("first", { cwd });
    await fixture.client("second", { cwd });
    await fixture.client("third", { cwd });
    const requestId = "utf8-batches";
    writeMessage(reader, { type: "list", requestId, stream: true });
    const batches = [];
    let frame = await nextFrame();
    while (frame.more === true) {
      assert.equal(frame.type, "sessions");
      assert.equal(frame.requestId, requestId);
      batches.push(records(frame.sessions));
      frame = await nextFrame();
    }
    assert.deepEqual(frame, { type: "sessions", requestId, more: false, sessions: [] });
    assert.deepEqual(
      batches.map((batch) => batch.length),
      [3, 1],
    );
    const rows = batches.flat();
    assert.deepEqual(
      rows.map((peer) => peer.name),
      ["reader", "first", "second", "third"],
    );
    assert.ok(rows.slice(1).every((peer) => peer.cwd === cwd));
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
