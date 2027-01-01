import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { test as nodeTest, type TestContext } from "node:test";
import { loadSDK, packageRoot } from "../../src/agent/host.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import { readBrokerStatus } from "../../src/pi-intercom/broker/spawn.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { assertDefined, json, numberValue, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { entry, pidPath, runNode, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  connectRawPeer,
  encodedFrames,
  type RawBrokerPeer,
} from "../support/pi-intercom-broker-harness.ts";
import {
  currentVersion,
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";

function registration(id: string, version = 1) {
  return {
    session: { cwd: "/fixture", model: "fixture", rootSessionId: id, incarnation: "fixture-key" },
    requestedId: id,
    standby: version,
    hookWindow: 1,
    placementUncertainty: 1,
  };
}

async function waitForType(peer: RawBrokerPeer, type: string) {
  return await peer.waitForFrame((frame) => frame["type"] === type);
}

async function attach(t: TestContext, offer: Record<string, unknown>) {
  const ticket = text(offer["ticket"]);
  const generation = text(offer["generation"]);
  const id = text(offer["sessionId"]);
  const staged = await connectRawPeer(t, { socketPath: text(offer["socketPath"]) });
  staged.write({
    type: "standby_attach",
    ticket,
    generation,
    registration: { type: "register", ...registration(id) },
  });
  assert.deepEqual(await staged.nextFrame(), { type: "standby_ready", ticket, generation });
  return { staged, ticket, generation };
}

function sendFrame(toId: string, id: string) {
  return { type: "send", toId, message: { id, timestamp: 1, content: { text: id } } };
}

function send(peer: RawBrokerPeer, toId: string, id: string): void {
  peer.write(sendFrame(toId, id));
}

nodeTest("ready standby routes promote together after old ordered admission", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const oldExit = once(old, "exit");
  const a = await connectRawPeer(t, { register: registration("standby-main-a") });
  const b = await connectRawPeer(t, {
    register: { ...registration("standby-main-b"), hookWindow: 3 },
  });
  const legacy = await connectRawPeer(t, { register: registration("legacy-observer", 0) });
  const upgrading = runNode(process.execPath, [entry, "--upgrade"]);
  void upgrading.catch(() => undefined);
  const offerA = await waitForType(a, "standby_offer");
  const offerB = await waitForType(b, "standby_offer");
  assert.equal(offerA["timeoutMs"], 10_000);
  const queued = await connectRawPeer(t, { socketPath: text(offerA["socketPath"]) });
  queued.socket.write(
    encodedFrames(
      { type: "register", ...registration("queued-caller", 0) },
      sendFrame("standby-main-b", "queued-caller-send"),
    ),
  );
  const nextA = await attach(t, offerA);
  // A ready standby is not a second route. The incumbent still serves while B has not attached.
  send(b, "standby-main-a", "before-fence");
  assert.equal((await waitForType(b, "delivered"))["messageId"], "before-fence");
  assert.equal(record((await waitForType(a, "message"))["message"])["id"], "before-fence");
  const nextB = await attach(t, offerB);
  const [fenceA, fenceB] = await Promise.all([
    waitForType(a, "standby_fence"),
    waitForType(b, "standby_fence"),
  ]);
  assert.equal(fenceA["ticket"], nextA.ticket);
  assert.equal(fenceB["ticket"], nextB.ticket);
  b.write({ type: "presence", name: "fresh-name" });
  a.write({ type: "standby_fenced", ticket: nextA.ticket });
  b.write({ type: "standby_fenced", ticket: nextB.ticket });
  const [commitA, commitB] = await Promise.all([
    waitForType(a, "standby_commit"),
    waitForType(b, "standby_commit"),
  ]);
  assert.equal(commitA["ticket"], nextA.ticket);
  assert.equal(commitB["ticket"], nextB.ticket);
  assert.equal((await legacy.nextFrame())["type"], "reconnect");
  assert.deepEqual(await oldExit, [0, null]);
  const pid = Number(readFileSync(pidPath(), "utf8").split("\n")[0]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0 && pid !== old.pid);
  stopReplacement(t, pid);

  nextA.staged.write({ type: "standby_cutover", ticket: nextA.ticket });
  // First promoted sender targets B immediately, while B has not sent its cutoff yet.
  const sendAtPromotion = nextA.staged.nextFrame().then((registered) => {
    assert.equal(registered["type"], "registered");
    assert.equal(registered["sessionId"], "standby-main-a");
    assert.equal(registered["hookWindow"], 0);
    assert.deepEqual(registered["standby"], { ticket: nextA.ticket, generation: nextA.generation });
    send(nextA.staged, "standby-main-b", "after-cutover");
    return;
  });
  void sendAtPromotion.catch(() => undefined);
  const fresh = await connectRawPeer(t);
  fresh.socket.write(
    encodedFrames(
      { type: "register", session: { cwd: "/fixture", model: "remote-cli" } },
      sendFrame("standby-main-b", "fresh-caller-send"),
    ),
  );
  assert.equal((await readBrokerStatus()).pid, pid);
  assert.equal(nextA.staged.frames.length, 1);
  assert.deepEqual(queued.frames, []);
  assert.deepEqual(fresh.frames, []);

  nextB.staged.write({ type: "standby_cutover", ticket: nextB.ticket });
  const promotedB = await nextB.staged.nextFrame();
  assert.equal(promotedB["sessionId"], "standby-main-b");
  await sendAtPromotion;
  assert.equal((await nextA.staged.nextFrame())["type"], "delivered");
  for (const [caller, id] of [
    [queued, "queued-caller-send"],
    [fresh, "fresh-caller-send"],
  ] as const) {
    assert.equal((await caller.nextFrame())["type"], "registered");
    assert.deepEqual(await caller.nextFrame(), {
      type: "delivered",
      messageId: id,
      recipient: "standby-main-b",
    });
  }
  const received = new Set();
  for (let i = 0; i < 3; i++) {
    received.add(record((await nextB.staged.nextFrame())["message"])["id"]);
  }
  assert.deepEqual(received, new Set(["after-cutover", "queued-caller-send", "fresh-caller-send"]));
  const receipt = json((await upgrading).stdout);
  assert.equal(receipt["status"], "upgraded");
  assert.equal(numberValue(receipt["pid"]), pid);
  nextA.staged.write({ type: "list", requestId: "fresh-name", resolveTarget: "standby-main-b" });
  const listed = (await nextA.staged.nextFrame())["sessions"];
  assert.ok(Array.isArray(listed));
  assert.equal(record(listed[0])["name"], "fresh-name");
});

nodeTest(
  "a native peer with a near-limit SDK session name upgrades without reconnecting",
  async (t) => {
    isolateUpgrade(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const oldExit = once(old, "exit");
    const { SessionManager } = await loadSDK(packageRoot());
    const cwd = "/tmp/fixture";
    const journal = SessionManager.inMemory(cwd);
    // Leave room for an ordinary native register, but not another enclosing frame.
    const name = "x".repeat(MAX_FRAME_SIZE_BYTES - 560);
    journal.appendSessionInfo(name);
    assert.ok(journal.getSessionName() === name);
    const id = nativePeerId(journal.getSessionId());
    const incarnation = "01234567-0123-0123-0123-012345678901";
    const applicationGuard = "01234567-0123-0123-0123-012345678902";
    const peer = await connectPeer(
      t,
      {
        name: journal.getSessionName(),
        cwd,
        model: "fixture",
        rootSessionId: id,
        incarnation,
        applicationGuard,
        guardedDelivery: 1,
      },
      { requestedId: id, availableSlots: () => 20 },
    );
    assert.ok((await peer.listSessions(id)).at(0)?.name === name);
    const latest = `${name.slice(1)}y`;
    peer.updatePresence({ name: latest });
    assert.ok((await peer.listSessions(id)).at(0)?.name === latest);
    const reconnects: string[] = [];
    peer.on("reconnect", () => reconnects.push("reconnect"));
    peer.on("disconnected", () => reconnects.push("disconnected"));

    const receipt = json((await runNode(process.execPath, [entry, "--upgrade"])).stdout);
    assert.equal(receipt["status"], "upgraded");
    stopReplacement(t, numberValue(receipt["pid"]));
    assert.deepEqual(await oldExit, [0, null]);
    await waitFor(() => peer.brokerVersion === currentVersion, "original client on successor");
    const promoted = (await peer.listSessions(id)).at(0);
    assertDefined(promoted);
    assert.equal(promoted.id, id);
    assert.equal(promoted.rootSessionId, id);
    assert.equal(promoted.incarnation, incarnation);
    assert.equal(promoted.applicationGuard, applicationGuard);
    assert.ok(promoted.name === latest);
    assert.deepEqual(reconnects, []);
  },
);

nodeTest("an unready candidate leaves the incumbent admitting requests", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const a = await connectRawPeer(t, { register: registration("standby-main-a") });
  await connectRawPeer(t, { register: registration("legacy-main-b", 0) });
  const child = spawn(process.execPath, [entry, "--replace-pid", String(old.pid), "--upgrade"], {
    detached: true,
    stdio: "ignore",
  });
  const ended = once(child, "exit");
  deferCleanup(t, async () => {
    child.kill("SIGKILL");
    await ended;
  });
  const offer = await waitForType(a, "standby_offer");
  send(a, "legacy-main-b", "while-standby-unready");
  assert.equal((await waitForType(a, "delivered"))["messageId"], "while-standby-unready");
  const abort = await waitForType(a, "standby_abort");
  assert.equal(abort["ticket"], offer["ticket"]);
  assert.deepEqual(await ended, [1, null]);
  assert.equal(old.exitCode, null);
  send(a, "legacy-main-b", "after-abort");
  const receipt = await a.waitForFrame((frame) => frame["messageId"] === "after-abort");
  assert.equal(receipt["type"], "delivery_failed"); // Same old receiver exhausted its one slot.
  assert.match(text(receipt["reason"]), /queue is full/);
});
