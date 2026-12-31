import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { LAST_MESSAGE_PAGE_LIMIT } from "../../src/pi-intercom/types.ts";
import { waitFor } from "../support/native-readiness.ts";
import { record, records, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import {
  executeExternalIntercomTool,
  type ExternalToolPeer,
} from "../../src/pi-intercom/harness/peer-tools.ts";
import type { IntercomToolParams } from "../../src/pi-intercom/runtime-types.ts";
import {
  createNativeIntercomReplay,
  repo,
  at,
  executeIntercom,
  failureOf,
  inboundId,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fixtureClient, makeSession } = fixture;
const { standInDevices } = createReplayDevices(fixture);

for (const scalar of [false, true]) {
  nodeTest(
    `confirmed ${scalar ? "scalar" : "mixed"} send never follows a replaced alias`,
    async (t) => {
      const devices = standInDevices(t);
      const original = new IntercomClient();
      const replacement = new IntercomClient();
      const other = new IntercomClient();
      const local = new IntercomClient();
      const alias = `mutable-${scalar ? "scalar" : "batch"}`;
      const id = `original-${alias}`;
      const peer = (name: string) => ({ name, cwd: root, model: "fixture" });
      for (const client of [original, replacement, other, local]) {
        t.after(() => client.disconnect());
      }
      await original.connect(peer(alias), id);
      await other.connect(peer("other"), "other-id");
      await local.connect(peer("local"), "LOCAL-ID");
      const redirected: unknown[] = [];
      replacement.on("message", (_from, message: unknown) => redirected.push(message));
      const message = "Send only to the sessions selected for confirmation.";
      const caller = await makeSession(t, `recipient-race-${scalar ? "scalar" : "batch"}`, {
        config: { device: "Home", otherDevices: ["peer", "second"], confirmSend: true },
        hasUI: true,
        confirm: async () => {
          await caller.send("before-outbound-confirmation");
          await waitFor(
            () =>
              caller.visible("before-outbound-confirmation").length === 1 && caller.session.isIdle,
            "inbound publication while confirmation is open",
          );
          await original.disconnect();
          await waitFor(
            async () => !(await fixtureClient.listSessions()).some((row) => row.id === id),
            "original recipient to leave",
          );
          await replacement.connect(peer(alias), `replacement-${alias}`);
          return true;
        },
      });
      caller.faux.setResponses([fauxAssistantMessage("Earlier inbound.")]);
      const to = scalar ? `${alias}@PEER` : ["other-id@SECOND", `${alias}@PEER`, "local@HOME"];
      const result = await executeIntercom(caller, { action: "send", to, message });
      await replacement.listSessions();
      assert.deepEqual(redirected, [], "a confirmed alias cannot be routed to a replacement");
      const peerRequests = devices.requests("peer").map((request) => record(JSON.parse(request)));
      assert.equal(peerRequests[0]?.["command"], "list");
      const dispatch = scalar ? peerRequests[1] : records(at(peerRequests[1], "requests"))[0];
      assert.deepEqual([at(dispatch, "command"), at(dispatch, "to")], ["send-exact", id]);
      if (scalar) {
        assert.equal(result.isError, true);
        assert.equal(at(result, "details", "deliveryUnknown"), false);
      } else {
        const outcomes = records(at(result, "details", "results"));
        assert.deepEqual(
          outcomes.map(({ to: literal, isError }) => [literal, isError]),
          [
            ["other-id@SECOND", false],
            [`${alias}@PEER`, true],
            ["local@HOME", false],
          ],
        );
        assert.equal(at(outcomes[1], "details", "deliveryUnknown"), false);
      }

      const { sessionManager } = caller.session;
      const entries = fixture.parseSessionEntries(
        readFileSync(text(sessionManager.getSessionFile()), "utf8"),
      );
      const starts = entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
      );
      assert.equal(starts.length, 1);
      const startIndex = entries.findIndex((entry) => entry === starts[0]);
      const inbound = entries.findIndex(
        (entry) => inboundId(entry) === "before-outbound-confirmation",
      );
      assert.ok(
        inbound >= 0 && startIndex > inbound,
        "dispatch starts after inbound during confirmation",
      );
      const requestId = text(at(entries[startIndex], "data", "requestId"));
      assert.match(requestId, /^[a-f0-9-]{36}$/u);
      assert.deepEqual(at(entries[startIndex], "data"), {
        requestId,
        sessionId: sessionManager.getSessionId(),
        device: "Home",
      });
      const journal = entries
        .slice(startIndex + 1)
        .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
      assert.equal(journal.length, scalar ? 0 : 2);
      assert.deepEqual(
        new Map(journal.map((entry) => [at(entry, "data", "to"), at(entry, "data", "recipient")])),
        new Map(
          scalar
            ? []
            : [
                ["local@HOME", "LOCAL-ID"],
                ["other-id@SECOND", "other-id@second"],
              ],
        ),
      );
      assert.ok(journal.every((entry) => at(entry, "data", "requestId") === requestId));
    },
  );
}

nodeTest(
  "mixed batches resolve remote aliases before confirmation and journal only accepted recipients",
  async (t) => {
    const devices = standInDevices(t);
    const prompts: string[] = [];
    const caller = await makeSession(t, "mesh-batch", {
      config: { device: "home", otherDevices: ["peer", "old"], confirmSend: true },
      hasUI: true,
      confirm: async (_title, message) => {
        prompts.push(message);
        return true;
      },
    });
    const recipients = ["batch-local", "batch-remote", "batch-other"];
    const received = new Map<string, Record<string, unknown>>();
    for (const name of recipients) {
      const client = new IntercomClient();
      t.after(() => client.disconnect());
      client.on("message", (_from, message) => received.set(name, record(message)));
      client.on("last_request", ({ query, requestId }: ReturnType<typeof lastRequest>) => {
        assert.equal(at(query, "offset"), 0);
        assert.equal(at(query, "limit"), 4);
        client.respondLast(requestId, {
          session: { id: text(client.sessionId), name, cwd: root, model: "fixture" },
          entryId: `entry-${name}`,
          text: name.slice(0, 4),
          offset: 0,
          totalLength: name.length,
          nextOffset: 4,
        });
      });
      await client.connect({ name, cwd: root, model: "fixture" }, `${name}-id`);
    }
    for (const id of ["batch-ambiguous-a", "batch-ambiguous-b"]) {
      const client = new IntercomClient();
      t.after(() => client.disconnect());
      await client.connect({ name: "batch-ambiguous", cwd: root, model: "fixture" }, id);
    }
    const targets = [
      "batch-local",
      "BATCH-LOCAL",
      "batch-local@HOME",
      " batch-remote@peer ",
      "batch-remote@PEER",
      "batch-remote-id@peer",
      "missing@peer",
      "batch-ambiguous@peer",
      "batch-other@peer",
    ];
    const attachments = [{ type: "context", name: "batch-note", content: "context" }];
    const sent = await executeIntercom(caller, {
      action: "send",
      to: targets,
      message: "batch payload",
      attachments,
    });
    const results = records(at(sent, "details", "results"));
    assert.match(
      text(prompts[0]),
      /^Send to "batch-local", "batch-remote@peer", "batch-other@peer":/u,
    );
    assert.deepEqual(
      results.map(({ to, isError }) => [to, isError]),
      [
        ["batch-local", false],
        ["batch-remote@peer", false],
        ["missing@peer", true],
        ["batch-ambiguous@peer", true],
        ["batch-other@peer", false],
      ],
    );
    assert.equal(at(results[3], "details", "reasonCode"), "ambiguous_target");
    await waitFor(() => received.size === 3, "each intended recipient gets the batch");
    assert.deepEqual(
      results.map((row) => at(row, "details", "recipient")),
      ["batch-local-id", "batch-remote-id@peer", undefined, undefined, "batch-other-id@peer"],
    );
    assert.match(text(sent.content[0]?.text), /Recipient: batch-remote-id@peer/u);
    const entries = caller.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
    assert.equal(entries.length, 3);
    for (const entry of entries) {
      const to = text(at(entry, "data", "to"));
      const id = at(entry, "data", "messageId");
      assert.equal(id, at(received.get(to.split("@")[0] ?? ""), "id"));
      assert.equal(
        id,
        at(
          results.find((row) => row["to"] === to),
          "details",
          "messageId",
        ),
      );
      assert.deepEqual(at(entry, "data", "message"), { text: "batch payload", attachments });
      assert.equal(typeof at(entry, "data", "timestamp"), "number");
    }
    assert.equal(new Set(entries.map((entry) => at(entry, "data", "messageId"))).size, 3);
    const read = await executeIntercom(caller, {
      action: "last",
      to: targets,
      offset: 0,
      limit: 4,
    });
    assert.deepEqual(
      records(at(read, "details", "results")).map((row) => at(row, "details", "text")),
      ["batc", "batc", undefined, undefined, "batc"],
    );
    const notRun = await failureOf(
      executeIntercom(caller, {
        action: "send",
        to: ["first@old", "second@old"],
        message: "Remote CLI unavailable",
      }),
    );
    assert.deepEqual(
      records(at(notRun, "details", "results")).map((row) => at(row, "details", "deliveryUnknown")),
      [false, false],
    );
    assert.match(notRun.message, /Update pi-subagents on that device before retrying/u);
    assert.equal(devices.calls().length, 5);
    assert.deepEqual(
      devices.requests("peer").map((request) => at(JSON.parse(request), "command")),
      ["list", "batch", "list", "batch"],
    );

    const headless = await makeSession(t, "headless-batch", {
      config: { device: "home", otherDevices: ["drop"], confirmSend: true },
    });
    const lost = await failureOf(
      executeIntercom(headless, { action: "send", to: ["first@drop"], message: "handed over" }),
    );
    assert.deepEqual(
      records(at(lost, "details", "results")).map((row) => at(row, "details", "deliveryUnknown")),
      [true],
    );
    assert.equal(
      devices.requests("drop").length,
      1,
      "no confirmation means no singleton preflight",
    );
    assert.deepEqual(
      headless.session.sessionManager
        .getEntries()
        .flatMap((entry) =>
          entry.type === "custom" && entry.customType.startsWith("intercom_send")
            ? [entry.customType]
            : [],
        ),
      ["intercom_send_start"],
    );
  },
);

nodeTest("native and external batches dispatch all distinct targets in one SSH call", async (t) => {
  const devices = standInDevices(t);
  const config = { device: "home", otherDevices: ["peer"] };
  const remote = new RemoteDevices(config, false);
  const native = await makeSession(t, "native-batch-owner", { config });
  const external: ExternalToolPeer = {
    devices: remote,
    ensureConnected: async () => fixtureClient,
    wakeStatusNote: () => "",
    queuedInboundCount: () => 0,
    setWorkingOn: () => undefined,
    markActivity: () => undefined,
    syncPresence: () => undefined,
    senderInfo: () => ({
      id: text(fixtureClient.sessionId),
      name: "external-batch-owner",
      cwd: root,
    }),
  };
  const names = Array.from({ length: 17 }, (_, index) => `batch-recipient-${index}`);
  const ids = names.map((_, index) => `batch-id-${index}`);
  // JSON escapes these characters, so the aggregate reply exceeds 1 MiB.
  const pages = names.map((name) => name.padEnd(LAST_MESSAGE_PAGE_LIMIT, "\u001b"));
  const sendCounts = new Map<string, number>();
  const readCounts = new Map<string, number>();
  for (const [index, name] of names.entries()) {
    const client = new IntercomClient();
    const id = text(ids[index]);
    const page = text(pages[index]);
    t.after(() => client.disconnect());
    client.on("message", () => sendCounts.set(id, (sendCounts.get(id) ?? 0) + 1));
    client.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
      readCounts.set(id, (readCounts.get(id) ?? 0) + 1);
      client.respondLast(requestId, {
        session: { id, name, cwd: root, model: "fixture" },
        entryId: `entry-${id}`,
        text: page,
        offset: 0,
        totalLength: page.length,
      });
    });
    await client.connect({ name, cwd: root, model: "fixture" }, id);
  }

  const remoteTargets = names.map((name) => ({
    kind: "remote" as const,
    origin: "home",
    device: "peer",
    name,
  }));
  const cancelled = await remote.sendBatch(fixtureClient, remoteTargets, {
    options: { text: "Do not start SSH" },
    signal: AbortSignal.abort(),
  });
  const cancelledIds = cancelled.map((item) => {
    assert.ok(!item.ok && item.error instanceof SendError);
    assert.equal(item.error.outcome.kind, "not-sent");
    return item.error.outcome.messageId;
  });
  assert.equal(new Set(cancelledIds).size, names.length);
  assert.deepEqual(devices.calls(), []);

  const targets = names.map((name) => `${name}@peer`);
  const duplicate = `${text(ids[0])}@PEER`;
  const to = [...targets, duplicate];
  for (const execute of [
    (params: IntercomToolParams) => executeIntercom(native, { ...params }),
    (params: IntercomToolParams) => executeExternalIntercomTool(external, params, undefined),
  ]) {
    const sent = await execute({ action: "send", to, message: "Batched" });
    const read = await execute({ action: "last", to });
    for (const result of [sent, read]) {
      assert.deepEqual(
        records(at(result, "details", "results")).map(({ to: target, isError }) => [
          target,
          isError,
        ]),
        targets.map((target) => [target, false]),
      );
    }
    assert.deepEqual(
      records(at(read, "details", "results")).map((row) => at(row, "details", "text")),
      pages,
    );
  }
  assert.deepEqual(
    ids.map((id) => sendCounts.get(id)),
    ids.map(() => 2),
  );
  assert.deepEqual(
    ids.map((id) => readCounts.get(id)),
    ids.map(() => 2),
  );
  const journal = native.session.sessionManager
    .getEntries()
    .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
  assert.deepEqual(new Set(journal.map((entry) => at(entry, "data", "to"))), new Set(targets));
  assert.equal(journal.length, targets.length);
  const requests = devices.requests("peer").map((request) => record(JSON.parse(request)));
  assert.deepEqual(
    requests.map(({ command }) => command),
    Array.from({ length: 4 }, () => ["list", "batch"]).flat(),
  );
  for (const offset of [0, 2, 4, 6]) {
    const items = records(at(requests[offset + 1], "requests"));
    assert.deepEqual(
      items.map(({ to: id }) => id),
      ids,
    );
    if (offset % 4 === 0) {
      assert.ok(items.every(({ command }) => command === "send-exact"));
    } else {
      assert.ok(items.every(({ command, exact }) => command === "last" && exact === true));
    }
  }

  const upperPeer = new IntercomClient();
  t.after(() => upperPeer.disconnect());
  const lower = text(ids[0]);
  const upper = lower.toUpperCase();
  await upperPeer.connect({ cwd: root, model: "fixture" }, upper);
  let upperSends = 0;
  upperPeer.on("message", () => {
    upperSends += 1;
  });
  const exact = await executeExternalIntercomTool(
    external,
    {
      action: "send",
      to: [`${lower}@peer`, `${upper}@PEER`, `${lower}@PEER`],
      message: "Case-distinct exact addresses",
      exact: true,
    },
    undefined,
  );
  assert.deepEqual(
    records(at(exact, "details", "results")).map(({ to: target, isError }) => [target, isError]),
    [
      [`${lower}@peer`, false],
      [`${upper}@PEER`, false],
    ],
  );
  await upperPeer.listSessions();
  assert.equal(sendCounts.get(lower), 3);
  assert.equal(upperSends, 1);
});

nodeTest("remote batch envelopes keep malformed items from aborting their neighbors", () => {
  const run = (requests: readonly unknown[]) =>
    spawnSync(process.execPath, [path.join(repo, "src/pi-intercom/remote-cli.ts")], {
      encoding: "utf8",
      input: JSON.stringify({ version: 1, command: "batch", origin: "home", requests }),
    });
  const batch = run([
    {
      command: "send",
      to: "invalid",
      device: "home",
      from: { id: "sender", name: "sender", cwd: root },
      message: null,
    },
    { command: "last", to: "not-present", query: {} },
    { command: "batch", requests: [] },
  ]);
  assert.equal(batch.status, 0, batch.stderr);
  const reply = record(JSON.parse(batch.stdout));
  assert.equal(reply["version"], 1);
  assert.deepEqual(
    records(reply["results"]).map(({ error }) => error),
    [
      "Invalid message format",
      "Session not found",
      "Expected a send, send-exact, or last batch item.",
    ],
  );
  const invalid = run([]);
  assert.equal(invalid.status, 1);
  assert.match(
    text(at(JSON.parse(invalid.stdout), "error")),
    /Expected a non-empty array of batch request items/u,
  );
});

nodeTest("remote CLI deduplicates resolved IDs even without a sender-side preflight", async (t) => {
  const devices = standInDevices(t);
  const remote = new RemoteDevices({ device: "home", otherDevices: ["peer"] }, false);
  const recipient = new IntercomClient();
  t.after(() => recipient.disconnect());
  const name = "raw-batch-target";
  const id = "raw-batch-session-id";
  let sends = 0;
  let reads = 0;
  recipient.on("message", () => {
    sends += 1;
  });
  recipient.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
    reads += 1;
    recipient.respondLast(requestId, {
      session: { id, name, cwd: root, model: "fixture" },
      entryId: "answer",
      text: "reply",
      offset: 0,
      totalLength: 5,
    });
  });
  await recipient.connect({ name, cwd: root, model: "fixture" }, id);
  const targets = [
    { kind: "remote" as const, origin: "home", device: "peer", name },
    { kind: "remote" as const, origin: "home", device: "peer", name: id, exact: true as const },
  ];
  const sent = await remote.sendBatch(fixtureClient, targets, { options: { text: "Once" } });
  const read = await remote.lastBatch(targets, {});
  assert.ok(sent[0]?.ok === true && sent[0].value.delivered);
  assert.ok(read[0]?.ok === true && !("error" in read[0].value) && read[0].value.text === "reply");
  for (const duplicate of [sent[1], read[1]]) {
    assert.ok(duplicate?.ok === false && duplicate.error instanceof Error);
    assert.match(duplicate.error.message, /Duplicate batch target/u);
  }
  await recipient.listSessions(); // Socket barrier for any delivery before the batch replies.
  assert.deepEqual([sends, reads], [1, 1]);
  assert.deepEqual(
    devices.requests("peer").map((request) => at(JSON.parse(request), "command")),
    ["batch", "batch"],
  );
});
