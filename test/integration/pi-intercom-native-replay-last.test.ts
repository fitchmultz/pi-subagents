import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import { assertDefined, numberValue, record, records, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import {
  at,
  createNativeIntercomReplay,
  executeIntercom,
  failureOf,
  gate,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";
import {
  attachLastResponse,
  connectPeer,
  holdBrokerWrite,
} from "../support/native-intercom-replay-tools.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, makeSession } = fixture;
const { standInDevices } = createReplayDevices(fixture);

nodeTest("generated last pages never follow the original peer's ID as a name", async (t) => {
  const devices = standInDevices(t);
  const reader = await makeSession(t, "page-reader", {
    config: { device: "home", otherDevices: ["peer"] },
  });
  const original = await makeSession(t, "page-writer");
  original.faux.setResponses([fauxAssistantMessage("A😀B")]);
  await original.session.prompt("Create history that survives a fork");
  const writer = await registeredSession(
    reader.sender,
    original.session.sessionManager.getSessionId(),
  );
  const client = await connectIntercom({
    spawn: false,
    session: { name: "page-client", cwd: root, model: "fixture" },
  });
  deferCleanup(t, () => client.disconnect());
  const exactWriter = { to: writer.id, exact: true } as const;
  const nextPages: Record<string, unknown>[] = [];
  for (const suffix of ["", "@peer"]) {
    const first = await executeIntercom(reader, {
      action: "last",
      to: `page-writer${suffix}`,
      offset: 2,
      limit: 1,
    });
    const details = record(first.details);
    assert.equal(first.content[0]?.text, "😀");
    assert.equal(details["offset"], 1);
    assert.equal(details["nextOffset"], 3);
    assert.equal(details["totalLength"], 4);
    const command = /Next page: intercom\((.+)\)/u.exec(text(first.content[1]?.text));
    const next = record(JSON.parse(text(command?.[1])));
    assert.equal(next["to"], `${writer.id}${suffix}`);
    assert.equal(next["exact"], true);
    const page = await executeIntercom(reader, next);
    assert.equal(at(page, "details", "session", "id"), writer.id);
    assert.equal(page.content[0]?.text, "B");
    const address = `${writer.id}${suffix}`;
    const batch = await executeIntercom(reader, { ...next, to: [` ${address} `, address] });
    assert.deepEqual(batch.details, {
      results: [{ to: address, isError: false, details: page.details }],
    });
    nextPages.push(next);
  }

  const entryId = text(original.session.sessionManager.getLeafId());
  const query = { entryId, offset: 3, limit: 1 };
  const clientPage = await client.last(exactWriter, query);
  assert.equal(at(clientPage, "session", "id"), writer.id);
  assert.equal(at(clientPage, "text"), "B");
  assert.equal((await original.runtime.fork(entryId, { position: "at" })).cancelled, false);
  const fork = original.runtime.session;
  fork.setSessionName(writer.id);
  assert.ok(fork.sessionManager.getBranch().some((entry) => entry.id === entryId));
  const replacement = await registeredSession(reader.sender, fork.sessionManager.getSessionId());
  assert.notEqual(replacement.id, writer.id);
  await waitFor(async () => {
    const roster = await reader.sender.listSessions();
    return (
      !roster.some((row) => row.id === writer.id) &&
      roster.some((row) => row.id === replacement.id && row.name === writer.id)
    );
  }, "the original left and its fork now uses the old ID as a name");

  assert.deepEqual(await client.last(exactWriter, query), { error: "Session not found" });
  const byName = await client.last(writer.id, query);
  assert.equal(at(byName, "session", "id"), replacement.id);
  assert.equal(at(byName, "text"), "B");
  for (const next of nextPages) {
    const manual = await executeIntercom(reader, {
      action: "last",
      to: next["to"],
      entryId,
      offset: 3,
      limit: 1,
    });
    assert.equal(at(manual, "details", "session", "id"), replacement.id);
    assert.equal(manual.content[0]?.text, "B");
  }
  const departed = [];
  for (const next of nextPages) {
    const result = await executeIntercom(reader, next);
    departed.push(
      result.isError === true ? result.content[0]?.text : at(result, "details", "session", "id"),
    );
  }
  assert.deepEqual(departed, [
    "Session not found",
    `Failed to read last response: ${writer.id}@peer: Session not found`,
  ]);
  const beforeBatch = devices.requests("peer").length;
  const wrongCase = replacement.id.toUpperCase();
  assert.notEqual(wrongCase, replacement.id);
  const targets = [
    writer.id,
    `${writer.id}@peer`,
    replacement.id,
    `${replacement.id}@peer`,
    `${replacement.id}@PEER`,
    `${wrongCase}@peer`,
  ];
  const batch = await executeIntercom(reader, {
    action: "last",
    to: targets,
    exact: true,
    limit: 1,
  });
  const results = records(at(batch, "details", "results"));
  assert.notEqual(batch.isError, true);
  assert.deepEqual(
    results.map(({ to, isError }) => [to, isError]),
    [
      [writer.id, true],
      [`${writer.id}@peer`, true],
      [replacement.id, false],
      [`${replacement.id}@peer`, false],
      [`${wrongCase}@peer`, true],
    ],
  );
  for (const result of results.slice(2, 4)) {
    assert.equal(at(result, "details", "session", "id"), replacement.id);
  }
  const requests = devices
    .requests("peer")
    .slice(beforeBatch)
    .map((request) => record(JSON.parse(request)));
  assert.deepEqual(
    requests.map(({ command }) => command),
    ["batch"],
  );
  assert.deepEqual(
    at(requests[0], "requests"),
    [writer.id, replacement.id, wrongCase].map((to) => ({
      command: "last",
      device: "peer",
      to,
      exact: true,
      query: { limit: 1 },
    })),
  );

  const remoteTargets = targets.filter((target) => target.endsWith("@peer"));
  const beforeRefusals = devices.calls().length;
  for (const [to, pagination, error] of [
    [remoteTargets, { entryId }, /entryId.*belongs to one session/u],
    [[`${replacement.id}@peer`, "bad\nid@peer"], {}, /without control characters/u],
  ] as const) {
    const refused = await executeIntercom(reader, {
      action: "last",
      to: [...to],
      exact: true,
      ...pagination,
    });
    assert.equal(refused.isError, true);
    assert.match(text(refused.content[0]?.text), error);
  }
  const rootSessionId = reader.session.sessionManager.getSessionId();
  const child = await makeSession(t, "page-child", {
    config: { device: "home", otherDevices: ["peer"] },
    lineage: { rootSessionId, parentSessionId: rootSessionId },
  });
  const denied = await failureOf(
    executeIntercom(child, { action: "last", to: remoteTargets, exact: true }),
  );
  assert.match(denied.message, /Only a main session reaches other devices/u);
  assert.equal(devices.calls().length, beforeRefusals);
});

for (const stopReason of ["stop", "length"] as const) {
  nodeTest(
    `native last reads the latest ${stopReason} response in full pages without waking a busy peer`,
    async (t) => {
      const release = gate(t);
      const reader = await makeSession(t, `last-reader-${stopReason}`);
      const targetName = `last-target-${stopReason}`;
      const target = await makeSession(t, targetName);
      const empty = record(
        (await executeIntercom(reader, { action: "last", to: targetName })).details,
      );
      assert.equal(empty["entryId"], null);
      assert.equal(empty["text"], "");
      assert.equal(target.faux.state.callCount, 0);
      const body = "Original assistant response 日本語 😀\n".repeat(2200);
      target.faux.setResponses([
        fauxAssistantMessage("Older completed response"),
        fauxAssistantMessage(body, { stopReason }),
        async () => {
          await release.promise;
          return fauxAssistantMessage("Newer response");
        },
      ]);
      await target.session.prompt("Publish an older response");
      const olderEntryId = target.session.sessionManager.getLeafId();
      assertDefined(olderEntryId);
      await target.session.prompt("Publish the latest response");
      const completedEntryId = target.session.sessionManager.getLeafId();
      const held = target.session.prompt("Hold another provider request");
      await waitFor(() => target.faux.state.callCount === 3, "busy target provider");
      let offset = 0,
        entryId: string | undefined;
      const pages: string[] = [];
      do {
        // Pages are independently fetched over the real broker and pinned to one native entry.
        const result = await executeIntercom(reader, {
          action: "last",
          to: targetName,
          offset,
          entryId,
          limit: 8192,
        });
        assert.notEqual(result.isError, true);
        const page = record(result.details);
        entryId ??= text(page["entryId"]);
        assert.equal(page["entryId"], completedEntryId);
        assert.equal(page["entryId"], entryId);
        assert.equal(page["offset"], offset);
        assert.equal(page["totalLength"], body.length);
        const expectedStatus = pages.length === 0 ? "thinking" : "idle";
        assert.equal(text(record(page["session"])["status"]), expectedStatus);
        assert.equal(text(record(page["session"])["name"]), targetName);
        pages.push(text(page["text"]));
        const [replyPage, detailPage] = result.content;
        assert.ok(replyPage !== undefined && detailPage !== undefined, "expected reply pages");
        assert.equal(text(replyPage.text), page["text"]);
        assert.match(text(detailPage.text), /Session: last-target/);
        assert.ok(text(detailPage.text).includes(`Status: ${expectedStatus}`));
        if (page["nextOffset"] !== undefined) {
          assert.match(text(detailPage.text), /Next page: intercom\(/);
        }
        if (pages.length === 1) {
          release.resolve();
          // The newer native final must publish before the next pinned read.
          await held;
        }
        if (page["nextOffset"] === undefined) {
          break;
        }
        offset = numberValue(page["nextOffset"]);
      } while (offset < body.length);
      assert.equal(pages.join(""), body);
      assert.ok(pages.length > 1);
      assert.equal(target.faux.state.callCount, 3);
      assert.equal(target.session.isStreaming, false);
      assert.equal(reader.faux.state.callCount, 0);
      assert.equal(
        target.session.sessionManager
          .getEntries()
          .filter((entry) => entry.type === "custom_message").length,
        0,
      );
      const invalid = await reader.sender.last(targetName, { entryId: "foreign-entry" });
      assert.ok("error" in invalid);
      assertDefined(entryId);
      await target.session.navigateTree(olderEntryId, { summarize: false });
      const offBranch = await reader.sender.last(targetName, { entryId, offset: 8192 });
      assert.ok("error" in offBranch);
      assert.match(offBranch.error, /active session branch/);
      assert.equal(target.faux.state.callCount, 3);
      assert.deepEqual([...reader.errors, ...target.errors], []);
    },
  );
}

nodeTest("list distinguishes peers with and without a last reader", async (t) => {
  const reader = await makeSession(t, "reader-check");
  const sessions = await reader.sender.listSessions();
  const supports = (name: string) =>
    at(
      sessions.find((row) => row.name === name),
      "lastReader",
    );
  assert.equal(supports("reader-check"), true);
  assert.equal(supports("sender-reader-check"), false);
  const result = await executeIntercom(reader, { action: "list" });
  assert.match(text(result.content[0]?.text), /• sender-reader-check .*no last reader/);
  assert.doesNotMatch(text(result.content[0]?.text), /• reader-check .*no last reader/);
  const lateReader = () => assert.fail("discovery must not issue history requests");
  reader.sender.on("last_request", lateReader);
  const advertised = async () =>
    (await reader.sender.listSessions()).find((row) => row.id === reader.sender.sessionId)
      ?.lastReader;
  assert.equal(await advertised(), true);
  reader.sender.off("last_request", lateReader);
  assert.equal(await advertised(), false);
});

nodeTest("last stays local for qualified self targets and reports range past EOF", async (t) => {
  const devices = standInDevices(t);
  const reader = await makeSession(t, "last-local-eof", {
    config: { device: "home", otherDevices: ["far"] },
  });
  const peer = await makeSession(t, "self-qualified");
  const local = await executeIntercom(reader, { action: "last", to: "self-qualified@HOME" });
  assert.equal(at(local, "details", "entryId"), null);
  assert.equal(peer.faux.state.callCount, 0);
  assert.deepEqual(devices.calls(), []);

  for (const length of [0, 5]) {
    if (length !== 0) {
      peer.faux.setResponses([fauxAssistantMessage("A😀BC")]);
      await peer.session.prompt("Create history");
    }
    const result = await executeIntercom(reader, {
      action: "last",
      to: "self-qualified",
      offset: 42,
    });
    assert.notEqual(result.isError, true);
    assert.equal(at(result, "details", "offset"), length);
    assert.equal(at(result, "details", "totalLength"), length);
    assert.equal(at(result, "details", "nextOffset"), undefined);
    assert.match(JSON.stringify(result.content), new RegExp(`42.*end.*0–${length}`, "i"));
  }
  assert.equal(peer.faux.state.callCount, 1);
  assert.deepEqual(devices.calls(), []);
});

for (const batch of [false, true]) {
  nodeTest(
    `native ${batch ? "batch" : "scalar"} last cannot follow a departed ID as a name`,
    async (t) => {
      const reader = await makeSession(t, `last-${batch ? "batch" : "scalar"}-race`);
      const id = "last-original-peer";
      const alias = "last-original-name";
      const otherId = "last-replacement-peer";
      const original = await connectPeer(t, root, { name: alias }, id);
      const replacement = await connectPeer(t, root, { name: id }, otherId);
      const reads = attachLastResponse(replacement, {
        id: otherId,
        name: id,
        cwd: root,
        entryId: "replacement",
        text: "Someone else's history",
      });
      const held = holdBrokerWrite(
        t,
        (json) => json.includes('"type":"last_request"') && json.includes(`:"${id}"`),
      );
      const pending = executeIntercom(reader, { action: "last", to: batch ? [alias] : alias });
      try {
        await held.waitForHeld("last read at the broker socket");
        await original.disconnect();
        await waitFor(
          async () => !(await replacement.listSessions()).some((row) => row.id === id),
          "last target departed after the lookup",
        );
      } finally {
        held.release();
      }
      const result = await pending;
      assert.deepEqual(reads, []);
      assert.equal(result.isError, true);
      assert.match(text(result.content[0]?.text), /Session not found/);
    },
  );
}

nodeTest("native last cannot read a peer that took the name after lookup", async (t) => {
  const reader = await makeSession(t, "last-late-reader");
  const name = "last-late-peer";
  const late = new IntercomClient();
  deferCleanup(t, () => late.disconnect());
  const page = "A real page from the late peer.";
  const reads = attachLastResponse(late, {
    id: "last-late-id",
    name,
    cwd: root,
    entryId: "late-page",
    text: page,
  });
  // Hold the real roster reply before the SDK uses it to choose a target.
  const held = Promise.withResolvers<() => void>();
  const write: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.ok(typeof write === "function");
  const lookup = t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString().includes(`"resolveTarget":"${name}"`)
      ) {
        const requestId = text(at(JSON.parse(chunk.subarray(4).toString()), "requestId"));
        const emit = this.emit.bind(this);
        const chunks: Buffer[] = [];
        const inspect = createMessageReader((frame) => {
          if (at(frame, "requestId") === requestId && at(frame, "more") !== true) {
            assert.deepEqual(at(frame, "sessions"), []);
            held.resolve(() => {
              capture.mock.restore();
              for (const data of chunks) {
                emit("data", data);
              }
            });
          }
        }, held.reject);
        const capture = t.mock.method(
          this,
          "emit",
          (event: string | symbol, ...values: unknown[]) => {
            const data = values[0];
            if (event === "data" && Buffer.isBuffer(data)) {
              chunks.push(data);
              inspect(data);
              return true;
            }
            return emit(event, ...values);
          },
        );
      }
      return Reflect.apply(write, this, args) === true;
    },
  );
  const pending = executeIntercom(reader, { action: "last", to: name });
  const release = await Promise.race([
    held.promise,
    pending.then(() => assert.fail("last returned before the empty roster was observed")),
  ]);
  lookup.mock.restore();
  try {
    await late.connect({ name, cwd: root, model: "fixture" }, "last-late-id");
    assert.ok((await reader.sender.listSessions(name)).some((row) => row.id === "last-late-id"));
  } finally {
    release();
  }
  const missed = await pending;
  assert.equal(missed.isError, true, JSON.stringify(missed.content));
  assert.equal(missed.content[0]?.text, "Session not found");
  assert.deepEqual(reads, []);
  const read = await executeIntercom(reader, { action: "last", to: name });
  assert.equal(at(read, "details", "text"), page, JSON.stringify(read));
  assert.equal(reads.length, 1);
});
