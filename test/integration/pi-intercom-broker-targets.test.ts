import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { BrokerTarget } from "../../src/pi-intercom/broker/targets.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, runNode, startBroker } from "../support/pi-intercom-broker.ts";

async function peer(t: TestContext, id: string, info: Partial<SessionInfo> = {}) {
  const client = new IntercomClient();
  deferCleanup(t, () => client.disconnect());
  const session = { cwd: "/fixture", model: "fixture", ...info, id };
  const messages: Message[] = [];
  client.on("message", (_from: SessionInfo, message: Message) => messages.push(message));
  client.on("last_request", ({ requestId }: { requestId: string }) => {
    client.respondLast(requestId, {
      session,
      entryId: "fixture-entry",
      text: id,
      offset: 0,
      totalLength: id.length,
    });
  });
  await client.connect(session, id);
  assert.equal(client.sessionId, id);
  return { client, messages };
}

async function routes(client: IntercomClient, to: string | BrokerTarget) {
  const send = await client.send(to, { text: "fixture message" });
  const last = await client.last(to);
  return {
    send: send.delivered ? "delivered" : send.reason,
    last: "error" in last ? last.error : last.session.id,
  };
}

nodeTest("broker send and last use the same visible prefix candidates as list", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const { client: sender } = await peer(t, "sender-main");
  const owner = await peer(t, "abcd1234-owner", { name: "Owner" });
  const hidden = await peer(t, "abcd1234-hidden", {
    name: "ABCD1234",
    rootSessionId: "other-root",
    parentSessionId: "other-root",
  });
  const prefix = "ABCD1234";
  const candidates = async () => (await sender.listSessions(prefix)).map(({ id }) => id);

  await t.test("unique eight-character ID prefix reaches the displayed peer", async () => {
    assert.deepEqual(await candidates(), ["abcd1234-owner"]);
    assert.deepEqual(await routes(sender, prefix), { send: "delivered", last: "abcd1234-owner" });
    await owner.client.listSessions();
    await hidden.client.listSessions();
    assert.deepEqual(
      owner.messages.map(({ content }) => content.text),
      ["fixture message"],
    );
    assert.deepEqual(hidden.messages, []);
  });

  await t.test(
    "a visible name colliding with the prefix does not receive either operation",
    async () => {
      const decoy = await peer(t, "decoy-peer", { name: prefix });
      assert.deepEqual(
        new Set(await candidates()),
        new Set(["sender-main", "abcd1234-owner", "decoy-peer"]),
      );
      const reason = `Multiple sessions named "${prefix}" are connected. Use the session ID instead.`;
      assert.deepEqual(await routes(sender, prefix), { send: reason, last: reason });
      await decoy.client.listSessions();
      assert.deepEqual(decoy.messages, []);
    },
  );
});

nodeTest("broker target resolution keeps literal IDs and relay restrictions", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const { client: sender } = await peer(t, "sender-main");
  await peer(t, "CasePeer-ID", { name: "Fixture owner" });
  await peer(t, "casepeer-id", { name: "CasePeer-ID" });
  const { client: relay } = await peer(t, "remote-peer", {
    model: "remote-cli",
    nativeSender: true,
  });
  const missing = { send: "Session not found", last: "Session not found" };

  // Both literal IDs are admitted. Discovery still returns the visible roster
  // for diagnostics on a case-folded collision; dispatch retains literal precedence.
  assert.deepEqual(
    new Set((await sender.listSessions("CasePeer-ID")).map(({ id }) => id)),
    new Set(["sender-main", "CasePeer-ID", "casepeer-id", "remote-peer"]),
  );
  assert.deepEqual(await routes(sender, "CasePeer-ID"), { send: "delivered", last: "CasePeer-ID" });
  assert.deepEqual(await routes(sender, "casepeer-id"), { send: "delivered", last: "casepeer-id" });
  assert.deepEqual(await routes(sender, "sender-main"), { send: "delivered", last: "sender-main" });
  assert.deepEqual(await routes(sender, { to: "CASEPEER-ID", exact: true }), missing);
  assert.deepEqual(await routes(sender, { to: "CasePeer", exact: true }), missing);
  assert.deepEqual(await routes(sender, "CasePee"), missing);
  assert.deepEqual(await routes(relay, "Fixture owner"), missing);
  assert.deepEqual(await routes(relay, "CasePeer"), missing);
  assert.deepEqual(await routes(relay, "CasePeer-ID"), { send: "delivered", last: "CasePeer-ID" });
});

nodeTest("SSH send and last prefer a literal full ID over a case-folded collision", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const upper = await peer(t, "CasePeer-ID");
  const lower = await peer(t, "casepeer-id");
  const request = async (command: string, to: string) => {
    const task = runNode(process.execPath, ["src/pi-intercom/remote-cli.ts"], { timeout: 5000 });
    task.child.stdin?.end(
      JSON.stringify({
        version: 1,
        command,
        to,
        origin: "desk",
        device: "laptop",
        from: { id: "ssh-caller", name: "Caller", cwd: "/fixture" },
        nativeSender: true,
        message: { messageId: to, text: "SSH message" },
        query: {},
      }),
    );
    const { stdout } = await task.catch((error: unknown) => {
      const failure = record(error);
      if (failure["code"] !== 1) {
        throw error;
      }
      return { stdout: text(failure["stdout"]) };
    });
    return json(stdout);
  };
  const send = await request("send", "CasePeer-ID");
  const last = await request("last", "casepeer-id");
  assert.deepEqual(
    [send["recipient"], record(last["result"] ?? {})["text"]],
    ["CasePeer-ID", "casepeer-id"],
    JSON.stringify({ send, last }),
  );
  assert.equal(record(send["receipt"])["delivered"], true);
  assert.equal((await request("send", "CASEPEER-ID"))["code"], "ambiguous_target");
  assert.equal((await request("last", "CASEPEER-ID"))["code"], "ambiguous_target");
  await upper.client.listSessions();
  await lower.client.listSessions();
  assert.deepEqual(
    upper.messages.map(({ id }) => id),
    ["CasePeer-ID"],
  );
  assert.deepEqual(lower.messages, []);
});
