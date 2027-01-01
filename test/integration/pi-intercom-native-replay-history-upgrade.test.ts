import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { BROKER_RECOVERING } from "../../src/pi-intercom/roster.ts";
import { LAST_MESSAGE_PAGE_LIMIT } from "../../src/pi-intercom/types.ts";
import { json, numberValue, record, textAt } from "../support/assertions.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import { connectPeer } from "../support/native-intercom-replay-tools.ts";
import {
  createNativeIntercomReplay,
  executeIntercom,
  registeredTool,
} from "../support/native-intercom-replay.ts";
import { waitFor } from "../support/native-readiness.ts";
import { connectRawPeer } from "../support/pi-intercom-broker-harness.ts";
import {
  currentVersion,
  release,
  stopReplacement,
} from "../support/pi-intercom-broker-upgrade-fixture.ts";
import { runNode } from "../support/pi-intercom-broker.ts";

const replay = await createNativeIntercomReplay({ detachedBroker: true });
const { standInDevices } = createReplayDevices(replay);

await test("a warm takeover recovers forwarded local, scalar SSH, and streamed SSH history reads", async (t) => {
  const devices = standInDevices(t, { framedReads: true });
  const owner = await replay.makeSession(t, "history-owner", {
    config: { device: "home", otherDevices: ["peer"] },
  });
  const id = "history-reader";
  const reader = await connectPeer(t, replay.root, { name: "Shared history name" }, id);
  const commit = "e".repeat(40);
  const page = "Recovered page " + "x".repeat(LAST_MESSAGE_PAGE_LIMIT - 15);
  const query = { entryId: "history-entry", offset: 50, limit: LAST_MESSAGE_PAGE_LIMIT };
  const reads: string[] = [];
  reader.on("last_request", ({ requestId }: { readonly requestId: string }) => {
    reads.push(requestId);
    if (reader.brokerCommit === commit) {
      reader.respondLast(requestId, {
        session: { id, cwd: replay.root, model: "fixture" },
        entryId: query.entryId,
        text: page,
        offset: query.offset,
        totalLength: query.offset + page.length,
      });
    }
  });
  const lookalike = await connectPeer(t, replay.root, { name: "Shared history name" }, "lookalike");
  lookalike.on("last_request", () => assert.fail("the retry reached a lookalike"));
  const lateId = "legacy-history-reader";
  const register = {
    session: { cwd: replay.root, model: "fixture" },
    requestedId: lateId,
    lastMessages: true,
  };
  const legacy = await connectRawPeer(t, { register });
  const read = (to: string | string[]) =>
    executeIntercom(owner, { action: "last", to, exact: true, ...query });
  const cancel = new AbortController();
  const cancelled = registeredTool(owner.session, "intercom").execute(
    "cancel-history",
    { action: "last", to: id, exact: true, ...query },
    cancel.signal,
  );
  const outcomes = Promise.all([read(id), read(`${id}@peer`), read([`${id}@peer`])]);
  const lateOutcome = read(`${lateId}@peer`);
  await legacy.waitForFrame((frame) => frame["type"] === "last_request");
  await waitFor(() => reads.length === 4, "all original reads forwarded to the real recipient");
  cancel.abort();
  assert.equal((await cancelled).isError, true);
  const oldExit = once(replay.broker, "exit");
  const candidate = release(t, currentVersion, commit);
  const receipt = json((await runNode(process.execPath, [candidate, "--upgrade"])).stdout);
  assert.equal(receipt["status"], "upgraded");
  stopReplacement(t, numberValue(receipt["pid"]));
  assert.deepEqual(await oldExit, [0, null]);

  const probe = await connectRawPeer(t, { register: { session: register.session } });
  probe.write({ type: "last_request", requestId: "recovery-probe", toId: lateId, query });
  probe.write({ type: "list", requestId: "after-read", stream: true, recovery: 1 });
  await probe.waitForFrame(
    (frame) => frame["requestId"] === "after-read" && frame["more"] === false,
  );
  assert.ok(probe.frames.every((frame) => frame["requestId"] !== "recovery-probe"));
  probe.write({ type: "last_cancel", requestId: "recovery-probe" });
  probe.write({ type: "list", requestId: "after-cancel", stream: true, recovery: 1 });
  await probe.waitForFrame(
    (frame) => frame["requestId"] === "after-cancel" && frame["more"] === false,
  );
  const late = await connectRawPeer(t, { register });
  const retried = await late.waitForFrame((frame) => frame["type"] === "last_request");
  // A reader can use the same words, but cannot authorize another transport retry.
  late.write({
    type: "last_response",
    requestId: retried["requestId"],
    result: { error: BROKER_RECOVERING },
  });
  const legacyResult = await lateOutcome;
  assert.equal(legacyResult.isError, true);
  assert.equal(textAt(legacyResult.content).includes(BROKER_RECOVERING), true);
  assert.equal(late.frames.filter((frame) => frame["type"] === "last_request").length, 1);

  const results = (await outcomes).map(record);
  for (const result of results) {
    assert.notEqual(result["isError"], true, textAt(result["content"]));
    assert.match(textAt(result["content"]), /Recovered page /u);
  }
  assert.equal(reads.length, 7, "only the three uncancelled reads were forwarded on the successor");
  assert.equal(new Set(reads).size, 7, "late replies cannot settle a replacement request");
  assert.equal(devices.calls().length, 3, "read recovery does not restart SSH");
});
