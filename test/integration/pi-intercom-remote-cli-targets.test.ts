import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import type { UnknownRecord } from "../../src/shared/unknown.ts";
import { json, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, runNode, startBroker } from "../support/pi-intercom-broker.ts";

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

  await t.test("a scalar read cannot select its own temporary reader", async () => {
    const batch = await cli({ command: "batch", requests: [last(helperName), last(reviewerName)] });
    const [batchMiss, batchRead] = records(batch["results"]);
    assert.deepEqual(batchMiss, missing);
    assert.equal(record(record(batchRead)["result"])["text"], reviewerName);
    assert.deepEqual(await cli(last(helperName)), batchMiss);
  });

  await t.test("a live reader with the helper's name remains reachable", async () => {
    const readerId = "history-main";
    await peer(t, readerId, helperName);
    for (const request of [last(helperName), { ...last(readerId), exact: true }]) {
      const result = record((await cli(request))["result"]);
      assert.equal(record(result["session"])["id"], readerId);
      assert.equal(result["entryId"], "fixture-entry");
    }
  });

  await t.test("the sender relay cannot shadow an ordinary send recipient", async () => {
    const batch = await cli({
      command: "batch",
      requests: [send("reviewer", "batch-message"), last(reviewerName)],
    });
    const [batchSend] = records(batch["results"]);
    assert.equal(record(batchSend)["recipient"], reviewerId);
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
