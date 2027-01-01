import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import { MAX_PENDING_LAST_READS } from "../../src/pi-intercom/broker/last.ts";
import { json, numberValue, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import {
  connectPeer,
  connectRawPeer,
  encodedFrames,
} from "../support/pi-intercom-broker-harness.ts";
import {
  currentVersion,
  isolateUpgrade,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";
import { preloadFlags, runNode, startBroker } from "../support/pi-intercom-broker.ts";

await test("a delayed warm recovery across two full waves admits each history read just once per broker", async (t) => {
  const profile = isolateUpgrade(t);
  const old = await startBroker(t, release(t, currentVersion, "b".repeat(40)));
  // Keep a staged peer so the candidate can perform a real warm cutover.
  const anchor = { id: "warm-anchor", cwd: profile, model: "fixture" };
  await connectPeer(t, anchor, {
    requestedId: anchor.id,
    beforeConnect(client) {
      client.on("last_request", ({ requestId }: { readonly requestId: string }) => {
        client.respondLast(requestId, {
          session: anchor,
          entryId: anchor.id,
          text: "live",
          offset: 0,
          totalLength: 4,
        });
      });
    },
  });
  const size = 2 * MAX_PENDING_LAST_READS;
  const registrations = Array.from({ length: size }, (_, index) => ({
    requestedId: `history-${index}`,
    session: { cwd: profile, model: "fixture" },
    lastMessages: true,
  }));
  const originals = await Promise.all(
    registrations.map((register) => connectRawPeer(t, { register })),
  );
  const countFile = join(profile, "writes");
  const frames = preloadFlags(`
    import { Socket } from 'node:net';
    import { appendFileSync } from 'node:fs';
    const write = Socket.prototype.write;
    Socket.prototype.write = function (chunk, ...args) {
      if (Buffer.isBuffer(chunk) && chunk.subarray(4, 27).includes('"type":"last_request"')) {
        appendFileSync(${JSON.stringify(countFile)}, '1');
      }
      return Reflect.apply(write, this, [chunk, ...args]);
    };
  `);
  const proc = spawn(process.execPath, [...frames, "src/pi-intercom/read-batch.ts"]);
  deferCleanup(t, () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill();
    }
  });
  const outcomes: Record<string, unknown>[] = [];
  proc.stdout.on(
    "data",
    createMessageReader(
      (reply) => outcomes.push(record(reply)),
      (error) => assert.fail(error.message),
    ),
  );
  const done = once(proc, "close");
  proc.stdin.write(
    encodedFrames({
      version: 1,
      command: "batch",
      origin: "fixture",
      requests: registrations.map(({ requestedId: to }) => ({
        command: "last",
        exact: true,
        to,
        query: {},
      })),
    }),
  );
  await Promise.all(
    originals
      .slice(0, MAX_PENDING_LAST_READS)
      .map((peer) => peer.waitForFrame((frame) => frame["type"] === "last_request")),
  );

  const oldExit = once(old, "exit");
  const candidate = release(t, currentVersion, "a".repeat(40));
  const receipt = json((await runNode(process.execPath, [candidate, "--upgrade"])).stdout);
  assert.equal(receipt["status"], "upgraded");
  stopReplacement(t, numberValue(receipt["pid"]));
  assert.deepEqual(await oldExit, [0, null]);
  const writes = () => (existsSync(countFile) ? readFileSync(countFile).length : 0);
  await waitFor(() => writes() >= size, "all interrupted reads reached the replacement transport");
  const probe = await connectPeer(t, { cwd: profile, model: "fixture" });
  assert.equal(record(await probe.last({ to: anchor.id, exact: true }))["text"], "live");
  assert.deepEqual(await probe.last({ to: "never-registered", exact: true }), {
    error: "Session not found",
  });
  // Deliberately keep the recipient cohort offline long enough to expose periodic re-requests.
  await delay(650);
  const beforeJoin = writes();
  async function returnReaders(cohort: typeof registrations): Promise<void> {
    const returned = await Promise.all(cohort.map((register) => connectRawPeer(t, { register })));
    await Promise.all(
      returned.map(async (peer, index) => {
        const requested = await Promise.race([
          peer
            .waitForFrame((frame) => frame["type"] === "last_request", 1500)
            .catch(() => undefined),
          done.then(() => undefined),
        ]);
        if (requested === undefined) {
          return;
        }
        const id = text(cohort[index]?.requestedId);
        peer.write({
          type: "last_response",
          requestId: requested["requestId"],
          result: {
            session: { id, cwd: profile, model: "fixture" },
            entryId: id,
            text: id,
            offset: 0,
            totalLength: id.length,
          },
        });
      }),
    );
  }
  await returnReaders(registrations.slice(0, MAX_PENDING_LAST_READS));
  await waitFor(
    () => outcomes.length >= MAX_PENDING_LAST_READS,
    "first wave replies freed the workers",
  );
  await delay(150);
  await returnReaders(registrations.slice(MAX_PENDING_LAST_READS));
  await waitFor(() => outcomes.length === size, "one result per history target");
  const successful = outcomes.filter(
    (frame) => record(frame["reply"])["result"] !== undefined,
  ).length;
  t.diagnostic(
    `successes=${successful}/${size}, requests before registration=${beforeJoin}, total requests=${writes()}`,
  );
  assert.equal(successful, size);
  assert.equal(beforeJoin, size);
  assert.equal(writes(), size + MAX_PENDING_LAST_READS);
  proc.stdin.end();
  assert.deepEqual(await done, [0, null]);
});

await test("interrupted parked history waits for its original main and honors cancellation", async (t) => {
  const profile = isolateUpgrade(t);
  const old = await startBroker(t, release(t, currentVersion, "b".repeat(40)));
  const rootSessionId = "history-root";
  const base = { cwd: profile, model: "fixture", rootSessionId };
  const lineage = { ...base, parentSessionId: rootSessionId };
  const original = { ...base, incarnation: "history-owner-generation" };
  const requestedId = "legacy-main";
  const register = { session: original, requestedId, parking: true, lastMessages: true };
  const main = await connectRawPeer(t, { register });
  const parkedId = "parked-history";
  const sibling = await connectPeer(t, lineage, {
    requestedId: "history-sibling",
    onError: "fail",
  });
  const parked = await connectPeer(t, lineage, { requestedId: parkedId, onError: "fail" });
  assert.equal(parked.sessionId, parkedId);
  assert.equal(await parked.park(), true);
  await parked.disconnect();
  const result = sibling.last({ to: parkedId, exact: true });
  const held = await Promise.race([
    main.waitForFrame((frame) => frame["type"] === "last_request"),
    result.then((reply) =>
      assert.fail(`history settled before forwarding: ${JSON.stringify(reply)}`),
    ),
  ]);
  assert.equal(record(held["parked"])["id"], parkedId);

  const oldExit = once(old, "exit");
  const candidate = release(t, currentVersion, "a".repeat(40));
  const receipt = json((await runNode(process.execPath, [candidate, "--upgrade"])).stdout);
  assert.equal(receipt["status"], "upgraded");
  stopReplacement(t, numberValue(receipt["pid"]));
  assert.deepEqual(await oldExit, [0, null]);
  await assert.rejects(
    connectPeer(t, { ...original, incarnation: "wrong-owner" }, { requestedId, onError: "ignore" }),
  );
  const alternate = await connectRawPeer(t, {
    register: { ...register, requestedId: "alternate-main", parking: false },
  });
  assert.equal(alternate.registered?.["sessionId"], "alternate-main");
  const probe = await connectRawPeer(t, { register: { session: lineage } });
  for (const requestId of ["waiting", "cancelled"]) {
    probe.write({ type: "last_request", requestId, toId: parkedId, query: {} });
  }
  probe.write({ type: "last_cancel", requestId: "cancelled" });
  probe.write({ type: "list", requestId: "after-cancel", stream: true, recovery: 1 });
  await probe.waitForFrame(
    (frame) => frame["requestId"] === "after-cancel" && frame["more"] === false,
  );
  assert.deepEqual(
    probe.frames.filter((frame) => frame["type"] === "last_response"),
    [],
  );

  const returned = await connectRawPeer(t, { register });
  const page = {
    session: { ...lineage, id: parkedId },
    entryId: "saved-page",
    text: "saved",
    totalLength: 5,
    offset: 0,
  };
  const reads = new Set<unknown>();
  for (let i = 0; i < 2; i++) {
    const frame = await returned.waitForFrame(
      (next) => next["type"] === "last_request" && !reads.has(next["requestId"]),
    );
    assert.equal(record(frame["parked"])["id"], parkedId);
    reads.add(frame["requestId"]);
    returned.write({ type: "last_response", requestId: frame["requestId"], result: page });
  }
  assert.deepEqual(await result, page);
  assert.deepEqual(await probe.waitForFrame((frame) => frame["type"] === "last_response"), {
    type: "last_response",
    requestId: "waiting",
    result: page,
  });
  returned.write({ type: "list", requestId: "after-history", stream: true, recovery: 1 });
  await returned.waitForFrame(
    (frame) => frame["requestId"] === "after-history" && frame["more"] === false,
  );
  assert.equal(returned.frames.filter((frame) => frame["type"] === "last_request").length, 2);
});
