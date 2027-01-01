import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname } from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import { getBrokerSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { brokerPidRecord, candidatePaths } from "../../src/pi-intercom/broker/pid.ts";
import { acquireSpawnClaim } from "../../src/pi-intercom/broker/spawn-claim.ts";
import {
  clearBrokerTransition,
  markBrokerTransition,
} from "../../src/pi-intercom/broker/transition.ts";
import { brokerPidPath, brokerSpawnLockPath } from "../../src/pi-intercom/broker/upgrade.ts";
import { brokerPackageBuild } from "../../src/pi-intercom/broker/version.ts";
import { intercomConfigPath } from "../../src/pi-intercom/config.ts";
import { joinBroker } from "../../src/pi-intercom/remote-client.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import type { UnknownRecord } from "../../src/shared/unknown.ts";
import { json, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { isolatedAgent, runNode, startBroker } from "../support/pi-intercom-broker.ts";
import { connectRawPeer, runRemoteCli } from "../support/pi-intercom-broker-harness.ts";

async function peer(t: TestContext, id: string, name: string) {
  const client = new IntercomClient();
  deferCleanup(t, () => client.disconnect());
  const inbox: { from: SessionInfo; message: Message }[] = [];
  const session = { id, name, cwd: "/fixture", model: "fixture" };
  client.on("message", (from: SessionInfo, message: Message) => inbox.push({ from, message }));
  client.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
    client.respondLast(requestId, {
      session,
      entryId: "fixture-entry",
      text: name,
      offset: 0,
      totalLength: name.length,
    });
  });
  await client.connect(session, id);
  return { client, inbox };
}

async function cli(input: UnknownRecord) {
  const task = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], { timeout: 10_000 });
  task.child.stdin?.end(JSON.stringify({ version: 1, origin: "laptop", ...input }));
  return json(
    await task.then(
      ({ stdout }) => stdout,
      (error: unknown) => text(record(error)["stdout"]),
    ),
  );
}

const last = (to: string) => ({ command: "last", to, device: "desktop", query: {} });
const exactLast = (to: string) => ({ ...last(to), exact: true });
const send = (name: string, messageId: string) => ({
  command: "send",
  to: `${name}@laptop`,
  device: "desktop",
  from: { id: "fixture-sender", name, cwd: "/source" },
  nativeSender: true,
  message: { text: messageId, messageId },
});

nodeTest("SSH helpers are not ordinary last or send targets", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const reviewerId = "reviewer-main";
  const reviewerName = "reviewer@laptop";
  const reviewer = await peer(t, reviewerId, reviewerName);
  const helperName = "intercom-last@laptop";
  const missing = { version: 1, error: "Session not found" };

  await t.test("reads exclude the temporary reader and the batch roster helper", async () => {
    assert.deepEqual(await cli(last(helperName)), missing);
    const batch = await cli({
      command: "batch",
      requests: [last("intercom-list@laptop"), last(reviewerName)],
    });
    const [batchMiss, batchRead] = records(batch["results"]);
    assert.deepEqual(batchMiss, missing);
    assert.equal(record(record(batchRead?.["result"])["session"])["id"], reviewerId);
  });

  await t.test("a live reader with the helper's name remains reachable", async () => {
    const readerId = "history-main";
    await peer(t, readerId, helperName);
    const result = record((await cli(last(helperName)))["result"]);
    assert.equal(record(result["session"])["id"], readerId);
  });

  await t.test("exact-only batches use full IDs and deduplicate reads", async () => {
    const batch = await cli({
      command: "batch",
      requests: [exactLast(reviewerId), exactLast(reviewerName), exactLast(reviewerId)],
    });
    const [read, miss, duplicateRead] = records(batch["results"]);
    assert.equal(record(record(read?.["result"])["session"])["id"], reviewerId);
    assert.deepEqual(miss, missing);
    assert.match(text(duplicateRead?.["error"]), /Duplicate batch target/u);
  });

  await t.test("the sender relay cannot shadow an ordinary send recipient", async () => {
    const batch = await cli({
      command: "batch",
      requests: [send("reviewer", "batch-message"), last(reviewerName), exactLast(reviewerId)],
    });
    const [batchSend, aliasRead, duplicateRead] = records(batch["results"]);
    assert.equal(batchSend?.["recipient"], reviewerId);
    assert.equal(record(record(aliasRead?.["result"])["session"])["id"], reviewerId);
    assert.match(text(duplicateRead?.["error"]), /Duplicate batch target/u);
    const sent = await cli(send("reviewer", "scalar-message"));
    assert.deepEqual(sent, {
      version: 1,
      recipient: reviewerId,
      receipt: { id: "scalar-message", accepted: true, delivered: true },
    });
    await reviewer.client.listSessions();
    assert.deepEqual(
      reviewer.inbox.map(({ from, message }) => [from.name, from.originPeer, message.id]),
      [
        [reviewerName, "fixture-sender@laptop", "batch-message"],
        [reviewerName, "fixture-sender@laptop", "scalar-message"],
      ],
    );
    assert.deepEqual(await cli(send("missing", "no-recipient")), {
      version: 1,
      receipt: {
        id: "no-recipient",
        accepted: false,
        delivered: false,
        reason: "Session not found",
      },
    });
  });
});

const unavailable = {
  version: 1,
  error: "Intercom broker is temporarily unavailable; retry shortly.",
};

nodeTest("a fresh SSH read times out while the incumbent is still prepared", async (t) => {
  isolatedAgent(t);
  const config = intercomConfigPath();
  mkdirSync(dirname(config));
  writeFileSync(config, '{"listTimeoutMs":360}');
  await startBroker(t);
  const id = "reviewer-main";
  const reviewer = await peer(t, id, "reviewer");
  const control = await connectRawPeer(t);
  const build = brokerPackageBuild();
  control.write({
    ...candidatePaths(brokerPidPath(), process.pid),
    type: "prepare_upgrade",
    version: build.version,
    commit: (build.commit?.startsWith("a") === true ? "b" : "a").repeat(40),
    upgrade: true,
    pid: process.pid,
  });
  assert.equal((await control.nextFrame())["type"], "upgrade_prepared");
  try {
    const response = await runRemoteCli(
      { version: 1, origin: "laptop", command: "list" },
      { allowExitOne: true, timeoutMs: 1_100 },
    );
    assert.deepEqual(response, unavailable);
  } finally {
    control.socket.destroy();
  }
  await waitFor(async () => {
    const rows = await reviewer.client.listSessions();
    return rows.length === 1 && rows[0]?.id === id;
  }, "incumbent to discard the timed-out registration after resuming");
});

nodeTest(
  "SSH discovery proves broker absence instead of treating a missing or refused socket as idle",
  async (t) => {
    isolatedAgent(t);
    const path = intercomConfigPath();
    mkdirSync(dirname(path));
    writeFileSync(path, '{"listTimeoutMs":100}');
    const list = () => cli({ command: "list" });
    assert.deepEqual((await list())["sessions"], []);

    const release = acquireSpawnClaim(brokerSpawnLockPath());
    assert.ok(release);
    try {
      assert.deepEqual(await list(), unavailable);
      const batch = await cli({ command: "batch", requests: [last("alias"), exactLast("exact")] });
      assert.deepEqual(batch["results"], [unavailable, unavailable]);
    } finally {
      release();
    }

    markBrokerTransition();
    try {
      assert.deepEqual(await cli({ command: "leads" }), unavailable);
    } finally {
      clearBrokerTransition(process.pid);
    }

    const socket = getBrokerSocketPath();
    {
      await using server = net.createServer().listen(`${socket}.old`);
      await once(server, "listening");
      renameSync(`${socket}.old`, socket);
    }
    assert.deepEqual(
      (await list())["sessions"],
      [],
      "an abandoned socket alone does not own routes",
    );
    writeFileSync(brokerPidPath(), "incomplete PID record");
    assert.deepEqual(await list(), unavailable);
    writeFileSync(brokerPidPath(), brokerPidRecord());
    assert.deepEqual(await cli(exactLast("unavailable-reader")), unavailable);
    rmSync(brokerPidPath());
    assert.deepEqual((await list())["sessions"], []);
  },
);

nodeTest(
  "a read can join again after the same live listener returns, independently of cancellation",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const id = "reader-main";
    await peer(t, id, "reviewer");
    const socket = getBrokerSocketPath();
    const hidden = `${socket}.hidden`;
    renameSync(socket, hidden);
    try {
      assert.deepEqual(await cli({ command: "list" }), unavailable);
      assert.deepEqual(await cli(send("reviewer", "not-dispatched")), {
        version: 1,
        error: "Not sent to desktop: no Pi session is connected there",
      });
      markBrokerTransition();
      const session = { name: "intercom-last@laptop", cwd: "/source" };
      const cancelled = new AbortController();
      const pending = joinBroker(session, AbortSignal.timeout(4000));
      const other = joinBroker(session, cancelled.signal);
      const reason = new Error("cancel only this read");
      cancelled.abort(reason);
      await assert.rejects(other, (error: unknown) => error === reason);
      renameSync(hidden, socket);
      const client = await pending;
      assert.ok(client);
      try {
        const result = await client.last({ to: id, exact: true }, {});
        assert.ok(!("error" in result));
        assert.equal(result.session.id, id);
        assert.equal(result.text, "reviewer");
      } finally {
        await client.disconnect();
      }
    } finally {
      clearBrokerTransition(process.pid);
      rmSync(hidden, { force: true });
    }
  },
);
