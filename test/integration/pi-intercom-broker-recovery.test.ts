import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import net from "node:net";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { brokerTransitionActive } from "../../src/pi-intercom/broker/transition.ts";
import { brokerSpawnLockPath } from "../../src/pi-intercom/broker/upgrade.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, numberValue, record } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { entry, pidPath, runNode, startBroker } from "../support/pi-intercom-broker.ts";
import { connectRawPeer } from "../support/pi-intercom-broker-harness.ts";
import { readBrokerOwner } from "../../src/pi-intercom/broker/pid.ts";
import {
  currentVersion,
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";
import { waitFor } from "../support/native-readiness.ts";

const base = { cwd: "/fixture", model: "fixture" };
const recovering = /reconnecting after a broker upgrade/;
const root = "main-scope";
const childIdentity = {
  ...base,
  name: "same-name",
  rootSessionId: root,
  parentSessionId: root,
  incarnation: "test-incarnation",
  applicationGuard: "test-application",
};

function client(t: TestContext): IntercomClient {
  const peer = new IntercomClient();
  peer.on("error", () => undefined);
  deferCleanup(t, () => peer.disconnect());
  return peer;
}

async function discover(
  t: TestContext,
  session: Omit<SessionInfo, "id">,
): Promise<{ rows: Record<string, unknown>[]; end: Record<string, unknown> }> {
  const socket = net.connect(getBrokerSocketPath());
  deferCleanup(t, () => {
    socket.destroy();
  });
  const result = Promise.withResolvers<{
    rows: Record<string, unknown>[];
    end: Record<string, unknown>;
  }>();
  const rows: Record<string, unknown>[] = [];
  socket.on(
    "data",
    createMessageReader((input) => {
      const frame = record(input);
      if (frame["type"] === "registered") {
        writeMessage(socket, { type: "list", requestId: "discovery", stream: true, recovery: 1 });
      }
      if (frame["type"] === "sessions") {
        assert.equal(frame["requestId"], "discovery");
        assert.equal(frame["error"], undefined);
        const sessions = frame["sessions"];
        assert.ok(Array.isArray(sessions));
        rows.push(...sessions.map(record));
        if (frame["more"] === false) {
          result.resolve({ rows, end: frame });
          socket.end();
        } else {
          assert.equal(frame["recovery"], undefined);
        }
      }
    }, result.reject),
  );
  socket.once("error", result.reject);
  socket.once("close", () => result.reject(new Error("Discovery closed before final frame")));
  await once(socket, "connect");
  writeMessage(socket, { type: "register", session: { ...session, model: "remote-cli" } });
  return await result.promise;
}

async function upgrade(t: TestContext): Promise<number> {
  const receipt = json((await runNode(process.execPath, [entry, "--upgrade"])).stdout);
  assert.equal(receipt["status"], "upgraded");
  const pid = numberValue(receipt["pid"]);
  stopReplacement(t, pid);
  return pid;
}

nodeTest("warm upgrade keeps exact routes while scoped legacy peers reconnect", async (t) => {
  isolateUpgrade(t);
  const old = await startBroker(t, release(t, "0.52.80"));
  const exited = once(old, "exit");
  const sender = client(t);
  const fast = client(t);
  const wrongLineage = client(t);
  const main = {
    ...base,
    rootSessionId: root,
    incarnation: "main-incarnation",
    applicationGuard: "main-guard",
    guardedDelivery: 1 as const,
  };
  const scoped = { ...base, rootSessionId: root, parentSessionId: root };
  const other = { ...base, rootSessionId: "other-root", parentSessionId: "other-root" };
  const exact = { to: "Worker-Mixed", exact: true } as const;
  const exactLate = { to: "worker-mixed", exact: true } as const;
  const legacyRegistration = { session: childIdentity, requestedId: exactLate.to };
  await sender.connect(main, root);
  fast.on("last_request", (request: { requestId: string }) =>
    fast.respondLast(request.requestId, {
      text: "healthy",
      entryId: "healthy-page",
      session: { ...childIdentity, id: exact.to },
      offset: 0,
      totalLength: 7,
    }),
  );
  await fast.connect(childIdentity, exact.to);
  const late = await connectRawPeer(t, { register: legacyRegistration });
  const hidden = await connectRawPeer(t, {
    register: { session: { ...other, name: "same-name" }, requestedId: "hidden-worker" },
  });
  assert.equal(late.registered?.["sessionId"], exactLate.to);
  assert.equal(hidden.registered?.["sessionId"], "hidden-worker");
  const warmEvents: string[] = [];
  for (const peer of [sender, fast]) {
    peer.on("reconnect", () => warmEvents.push("reconnect"));
    peer.on("disconnected", () => warmEvents.push("disconnected"));
  }
  assert.match(
    (await sender.send("same-name", { text: "must not deliver" })).reason ?? "",
    /Multiple sessions/,
  );
  const before = await discover(t, scoped);
  await upgrade(t);
  assert.deepEqual(await exited, [0, null]);
  for (const peer of [late, hidden]) {
    const reconnect = await peer.waitForFrame((frame) => frame["type"] === "reconnect");
    assert.deepEqual(reconnect, { type: "reconnect" });
    assert.ok(peer.frames.every((frame) => frame["type"] !== "standby_offer"));
  }
  await waitFor(
    () =>
      [sender, fast].every((peer) => peer.isConnected() && peer.brokerVersion === currentVersion),
    "both capable peers promoted",
  );
  assert.equal(sender.sessionId, root);
  assert.equal(fast.sessionId, exact.to);
  await assert.rejects(
    wrongLineage.connect({ ...childIdentity, incarnation: "different-incarnation" }, exactLate.to),
    /closed before registration/i,
  );

  const partial = await discover(t, scoped);
  const hint = record(partial.end["recovery"]);
  assert.equal(hint["reconnecting"], 1);
  assert.ok(numberValue(hint["until"]) > Date.now());
  assert.notEqual(partial.end["generation"], before.end["generation"]);
  assert.ok(partial.rows.some(({ id }) => id === exact.to));
  assert.ok(!partial.rows.some(({ id }) => id === exactLate.to || id === "hidden-worker"));
  const outside = await discover(t, base);
  assert.equal(outside.end["recovery"], undefined);
  const outsidePending = await discover(t, other);
  assert.equal(record(outsidePending.end["recovery"])["reconnecting"], 1);
  assert.match(
    (await sender.send("same-name", { text: "must not deliver" })).reason ?? "",
    recovering,
  );
  assert.match(
    (await sender.send(exactLate, { text: "must not deliver" })).reason ?? "",
    recovering,
  );
  await assert.rejects(sender.listSessions("WORKER-MIXED"), recovering);
  await assert.rejects(sender.listSessions("same-name"), recovering);
  await assert.rejects(sender.listSessions("worker-m"), recovering);
  await assert.rejects(sender.listSessions(), recovering);
  assert.deepEqual(
    (await sender.listSessions(exact.to)).map(({ id }) => id),
    [exact.to],
  );
  assert.deepEqual(await sender.last("same-name"), {
    error: "Intercom roster is reconnecting after a broker upgrade; retry shortly.",
  });
  const lateRead = sender.last(exactLate);

  const delivered: unknown[] = [];
  fast.on("message", (_from: unknown, message: unknown) => delivered.push(record(message)["id"]));
  const guard = {
    rootSessionId: root,
    peerId: root,
    incarnation: main.incarnation,
    applicationGuard: main.applicationGuard,
  };
  assert.equal(
    (
      await fast.send(
        { to: root, exact: true },
        { text: "guarded main", guard, messageId: "guarded-main" },
      )
    ).accepted,
    true,
  );
  assert.equal(
    (await sender.send(exact, { text: "only exact", messageId: "safe-exact" })).accepted,
    true,
  );
  assert.ok("text" in (await sender.last(exact)));
  assert.deepEqual(delivered, ["safe-exact"]);
  const returned = await connectRawPeer(t, { register: legacyRegistration });
  assert.equal(returned.registered?.["sessionId"], exactLate.to);
  assert.deepEqual(await lateRead, {
    error: "Recipient does not support last-message reads; reload its extension.",
  });
  const restored = await discover(t, scoped);
  assert.equal(restored.end["recovery"], undefined);
  assert.equal(restored.end["generation"], partial.end["generation"]);
  assert.ok(numberValue(restored.end["revision"]) > numberValue(partial.end["revision"]));
  assert.match(
    (await sender.send("same-name", { text: "must not deliver" })).reason ?? "",
    /Multiple sessions/,
  );
  assert.equal(
    (await sender.send(exactLate, { text: "restored exact", messageId: "legacy-exact" })).delivered,
    true,
  );
  const mail = await returned.waitForFrame((frame) => frame["type"] === "message");
  assert.equal(record(mail["message"])["id"], "legacy-exact");
  assert.equal(record(mail["from"])["id"], root);
  assert.deepEqual(delivered, ["safe-exact"]);
  assert.deepEqual(warmEvents, []);
});

nodeTest(
  "a successor crash after claim release leaves bounded unknown recovery for a fresh owner",
  async (t) => {
    isolateUpgrade(t);
    const old = await startBroker(t, release(t, "0.52.80"));
    const exited = once(old, "exit");
    const peer = client(t);
    await peer.connect({ ...base, rootSessionId: root }, root);
    const successor = await upgrade(t);
    await exited;
    await waitFor(
      () =>
        !existsSync(brokerSpawnLockPath()) &&
        Number.parseInt(readFileSync(pidPath(), "utf8"), 10) === successor,
      "successor released the claim after publication",
    );
    process.kill(successor, "SIGKILL");
    await waitFor(
      () => readBrokerOwner(pidPath()).kind === "absent",
      "successor died after takeover",
    );
    assert.equal(brokerTransitionActive(), true);
    await startBroker(t);
    const { end } = await discover(t, base);
    assert.equal(record(end["recovery"])["reconnecting"], undefined);
    assert.ok(numberValue(record(end["recovery"])["until"]) > Date.now());
  },
);
