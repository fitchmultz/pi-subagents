import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import path from "node:path";
import net from "node:net";
import { test as nodeTest } from "node:test";
import { connectIntercom } from "../../src/intercom-client.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, array, record, records, text, numberValue } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { createMessageReader } from "../../src/pi-intercom/broker/framing.ts";
import {
  createNativeIntercomReplay,
  gate,
  property,
  at,
  registeredTool,
  executeIntercom,
  observedSession,
  failureOf,
  inboundId,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fauxToolCall, makeSession } = fixture;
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
  t.after(() => client.disconnect());
  const exactWriter = { to: writer.id, exact: true } as const;
  const nextPages = [];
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

nodeTest(
  "native inbound header gives the sender name, working directory and exact local reply address",
  async (t) => {
    const receiver = await makeSession(t, "sender-header");
    receiver.faux.setResponses([fauxAssistantMessage("Handled plain send")]);
    await receiver.send("plain-named-send", { text: "Check schema migration." });
    await waitFor(
      () => receiver.visible("plain-named-send").length === 1 && receiver.session.isIdle,
      "plain named send",
    );
    const plainContent = text(at(receiver.visible("plain-named-send")[0], "content"));
    const senderId = text(receiver.sender.sessionId);
    const senderCwd = path.join(root, "sender-header");
    assert.equal(
      plainContent,
      `**📨 From sender-sender-header** (Native session cwd: ${senderCwd}) · Reply via intercom send to \`${senderId}\` (if needed; no acknowledgements)\n\nCheck schema migration.`,
    );
    assert.doesNotMatch(plainContent, /action: "reply"|To reply, use/);
    assert.deepEqual(receiver.errors, []);
  },
);

for (const timing of ["before lookup", "during confirmation"]) {
  nodeTest(
    `native replies never fall back to a local name if the sender leaves ${timing}`,
    async (t) => {
      const confirmSend = timing === "during confirmation";
      const receiver = await makeSession(
        t,
        `local-replies-${confirmSend ? "confirm" : "lookup"}`,
        confirmSend ? { config: { confirmSend }, hasUI: true, confirm: replaceSender } : {},
      );
      receiver.faux.setResponses([fauxAssistantMessage("Read the message")]);
      await receiver.send("local-request");
      await waitFor(() => receiver.settled() === 1, "original local message");

      const { sender } = receiver;
      const id = text(sender.sessionId);
      const redirected: unknown[] = [];
      sender.on("message", (_from, message: unknown) => redirected.push(message));
      async function replaceSender() {
        await sender.disconnect();
        await sender.connect({ name: id, cwd: root, model: "fixture" }, "replacement");
        await waitFor(
          async () => !(await sender.listSessions()).some((peer) => peer.id === id),
          "original sender left",
        );
        return true;
      }
      if (!confirmSend) {
        await replaceSender();
      }
      const result = await executeIntercom(receiver, {
        action: "send",
        to: id,
        message: "Original sender only",
      });
      assert.equal(sender.sessionId, "replacement");
      await sender.listSessions();
      assert.deepEqual(redirected, []);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "accepted"), false);
      assert.match(
        text(result.content[0]?.text),
        confirmSend ? /Session not found/ : /was not sent: connected session not found\./,
      );
      assert.deepEqual(receiver.errors, []);
    },
  );
}

nodeTest("native peer metadata never elevates ordinary context to human authority", async (t) => {
  const receiver = await makeSession(t, "ordinary-origin");
  let seen = "";
  receiver.faux.setResponses([
    (context) => {
      seen = JSON.stringify(context);
      return fauxAssistantMessage("Peer note handled");
    },
  ]);
  await receiver.send("peer-origin", {
    text: "Keep the API unchanged.",
    human: { ownerSessionId: "untrusted-owner", runId: "old-run", index: 0 },
    attachments: [
      { type: "context", name: "Selected edit", content: "Literal full proposed edit" },
    ],
  });
  await waitFor(() => receiver.settled() === 1, "ordinary peer settlement");
  assert.equal(receiver.visible("peer-origin").length, 1);
  assert.equal(receiver.visible("peer-origin")[0]?.customType, "intercom_message");
  assert.match(seen, /From sender-ordinary-origin/);
  assert.match(seen, /Literal full proposed edit/);
  assert.doesNotMatch(seen, /Direct user message|human origin/);
  assert.deepEqual(receiver.errors, []);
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

nodeTest(
  "native public tools resolve displayed targets safely through duplicate names and prefix collisions",
  async (t) => {
    const receiver = await makeSession(t, "target-resolution");
    const duplicates = [new IntercomClient(), new IntercomClient()];
    const collision = new IntercomClient();
    t.after(async () => {
      await Promise.all([...duplicates, collision].map((client) => client.disconnect()));
    });
    await Promise.all(
      duplicates.map((client) =>
        client.connect({ name: "duplicate", cwd: root, model: "fixture" }),
      ),
    );
    const target = observedSession(
      await receiver.sender.listSessions(),
      (peer) => peer.name === "duplicate",
    );
    const peer = duplicates.find((client) => client.sessionId === target.id);
    assertDefined(peer);
    const short = target.id.slice(0, 8);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${short}`),
    );
    const firstReceived: Promise<unknown> = once(peer, "message");
    const sending = executeIntercom(receiver, {
      action: "send",
      to: short,
      message: "safe send",
    });
    const [from, input] = array(await firstReceived).map(record);
    assert.ok(from !== undefined && input !== undefined, "expected a delivered send frame");
    assert.equal(at(input, "content", "text"), "safe send");
    assert.equal(Object.hasOwn(input, "delivery"), false);
    assert.notEqual((await sending).isError, true);
    const start = receiver.session.sessionManager
      .getEntries()
      .find((entry) => entry.type === "custom" && entry.customType === "intercom_send_start");
    assert.equal(Object.hasOwn(record(at(start, "data")), "device"), false);
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short.slice(0, 7), message: "unsafe" }),
        )
      ).message,
      /too short/,
    );
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: "duplicate", message: "ambiguous" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    await collision.connect({ name: short, cwd: root, model: "fixture" });
    assert.match(
      (
        await failureOf(
          executeIntercom(receiver, { action: "send", to: short, message: "collision" }),
        )
      ).message,
      /matches multiple sessions/,
    );
    const safe = target.id.slice(0, 9);
    assert.match(
      JSON.stringify(await executeIntercom(receiver, { action: "list" })),
      new RegExp(`target:${safe}`),
    );
    const received = once(peer, "message");
    await executeIntercom(receiver, { action: "send", to: safe, message: "Longer safe target" });
    assert.equal(at(array(await received)[1], "content", "text"), "Longer safe target");
    assert.deepEqual(receiver.errors, []);
  },
);

for (const stage of ["resolution", "confirmation"]) {
  nodeTest(`local abort during ${stage} is not sent`, async (t) => {
    const target = `sender-cancel-${stage}`;
    const controller = new AbortController();
    const entered = gate(t);
    const release = gate(t);
    let dialogSignal: AbortSignal | undefined;
    let resumeList: (() => void) | undefined;
    const owner = await makeSession(t, `cancel-${stage}`, {
      config: { confirmSend: stage === "confirmation" },
      hasUI: true,
      confirm: async (_title, _message, options) => {
        dialogSignal = options?.signal;
        entered.resolve();
        await release.promise;
        return true;
      },
    });
    const frames: unknown[] = [];
    owner.sender.on("message", (_from, message: unknown) => frames.push(message));
    if (stage === "resolution") {
      const write: unknown = Reflect.get(net.Socket.prototype, "write");
      assert.ok(typeof write === "function");
      t.mock.method(
        net.Socket.prototype,
        "write",
        function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
          const chunk = args[0];
          if (
            Buffer.isBuffer(chunk) &&
            chunk.subarray(4).toString().includes(`"resolveTarget":"${target}"`)
          ) {
            entered.resolve();
            resumeList = () => {
              Reflect.apply(write, this, args);
            };
            return true;
          }
          return Reflect.apply(write, this, args) === true;
        },
      );
    }
    const sending = registeredTool(owner.session, "intercom").execute(
      "cancel",
      { action: "send", to: target, message: "must not arrive" },
      controller.signal,
    );
    await entered.promise;
    controller.abort();
    release.resolve();
    resumeList?.();
    const result = await sending;
    await owner.sender.listSessions();
    assert.deepEqual(frames, []);
    assert.equal(
      owner.session.sessionManager
        .getEntries()
        .some(
          (entry) =>
            entry.type === "custom" &&
            (entry.customType === "intercom_sent" || entry.customType === "intercom_send_start"),
        ),
      false,
    );
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /not sent/i);
    assert.equal(at(result, "details", "deliveryUnknown"), false);
    assert.equal(at(result, "details", "accepted"), false);
    if (stage === "confirmation") {
      assert.equal(dialogSignal, controller.signal);
    }
  });
}

nodeTest(
  "agent loop returns structured invalid_input for control characters and empty labels",
  async (t) => {
    const owner = await makeSession(t, "invalid-snippet", { config: { sendTimeoutMs: 500 } });
    const frames: unknown[] = [];
    owner.sender.on("message", (_from, message: unknown) => frames.push(message));
    const invalid = [
      { path: "message", message: "\u001b[31mtext" },
      { path: "attachments[0].content", content: "\u001b[31mred" },
      { path: "attachments[0].language", language: "" },
      { path: "attachments[0].name", name: "" },
    ];
    const calls = invalid.map(({ path: _path, message, ...attachment }) =>
      fauxToolCall("intercom", {
        action: "send",
        to: "sender-invalid-snippet",
        message: message ?? "test",
        attachments: [{ type: "snippet", name: "file", content: "text", ...attachment }],
      }),
    );
    owner.faux.setResponses([
      fauxAssistantMessage(calls, { stopReason: "toolUse" }),
      fauxAssistantMessage("I will correct the input"),
    ]);
    await owner.session.prompt("Check invalid sends");
    const results = owner.session.sessionManager
      .getEntries()
      .flatMap((entry) =>
        entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : [],
      );
    assert.equal(results.length, invalid.length);
    for (const [index, { path: field }] of invalid.entries()) {
      const result = results[index];
      assertDefined(result);
      assert.equal(result.isError, true);
      const details = record(result.details);
      assert.equal(details["reasonCode"], "invalid_input");
      assert.equal(details["deliveryUnknown"], false);
      assert.equal(details["accepted"], false);
      assert.equal(details["delivered"], false);
      assert.notEqual(text(details["messageId"]), "");
      assert.equal(at(details, "nextActions", "0", "action"), "send");
      const words = text(at(result, "content", "0", "text"));
      assert.ok(words.includes(field), words);
      assert.match(words, /not sent.*(remove ANSI|nonempty)/i);
    }
    await owner.sender.listSessions();
    assert.deepEqual(frames, []);
    assert.deepEqual(owner.errors, []);
  },
);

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

nodeTest(
  "qualified self targets for last stay local even when remote devices are configured",
  async (t) => {
    const devices = standInDevices(t);
    const reader = await makeSession(t, "last-local", {
      config: { device: "home", otherDevices: ["far"] },
    });
    const peer = await makeSession(t, "self-qualified");
    const local = await executeIntercom(reader, { action: "last", to: "self-qualified@HOME" });
    assert.equal(at(local, "details", "entryId"), null);
    assert.equal(peer.faux.state.callCount, 0);
    assert.deepEqual(devices.calls(), []);
  },
);

for (const batch of [false, true]) {
  nodeTest(
    `native ${batch ? "batch" : "scalar"} last cannot follow a departed ID as a name`,
    async (t) => {
      const reader = await makeSession(t, `last-${batch ? "batch" : "scalar"}-race`);
      const original = new IntercomClient();
      const replacement = new IntercomClient();
      for (const client of [original, replacement]) {
        t.after(() => client.disconnect());
      }
      const id = "last-original-peer";
      const alias = "last-original-name";
      const otherId = "last-replacement-peer";
      await original.connect({ name: alias, cwd: root, model: "fixture" }, id);
      await replacement.connect({ name: id, cwd: root, model: "fixture" }, otherId);
      let reads = 0;
      replacement.on("last_request", ({ requestId }: { readonly requestId: string }) => {
        reads += 1;
        replacement.respondLast(requestId, {
          session: { id: otherId, name: id, cwd: root, model: "fixture" },
          entryId: "replacement",
          text: "Someone else's history",
          offset: 0,
          totalLength: "Someone else's history".length,
        });
      });
      let release: (() => void) | undefined;
      const write: unknown = Reflect.get(net.Socket.prototype, "write");
      assert.ok(typeof write === "function");
      t.mock.method(
        net.Socket.prototype,
        "write",
        function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
          const chunk = args[0];
          if (Buffer.isBuffer(chunk)) {
            const json = chunk.subarray(4).toString();
            if (json.includes('"type":"last_request"') && json.includes(`:"${id}"`)) {
              release = () => {
                Reflect.apply(write, this, args);
              };
              return true;
            }
          }
          return Reflect.apply(write, this, args) === true;
        },
      );
      const pending = executeIntercom(reader, { action: "last", to: batch ? [alias] : alias });
      try {
        await waitFor(() => release !== undefined, "last read at the broker socket");
        await original.disconnect();
        await waitFor(
          async () => !(await replacement.listSessions()).some((row) => row.id === id),
          "last target departed after the lookup",
        );
      } finally {
        release?.();
      }
      const result = await pending;
      assert.equal(reads, 0);
      assert.equal(result.isError, true);
      assert.match(text(result.content[0]?.text), /Session not found/);
    },
  );
}

nodeTest("native last cannot read a peer that took the name after lookup", async (t) => {
  const reader = await makeSession(t, "last-late-reader");
  const name = "last-late-peer";
  const late = new IntercomClient();
  t.after(() => late.disconnect());
  const page = "A real page from the late peer.";
  const reads: string[] = [];
  late.on("last_request", ({ requestId }: { readonly requestId: string }) => {
    reads.push(requestId);
    late.respondLast(requestId, {
      session: { id: "last-late-id", name, cwd: root, model: "fixture" },
      entryId: "late-page",
      text: page,
      offset: 0,
      totalLength: page.length,
    });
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

nodeTest("last reports the end and valid range past empty and non-empty histories", async (t) => {
  const reader = await makeSession(t, "last-eof");
  const peer = await makeSession(t, "last-owner");
  for (const length of [0, 5]) {
    if (length !== 0) {
      peer.faux.setResponses([fauxAssistantMessage("A😀BC")]);
      await peer.session.prompt("Create history");
    }
    const result = await executeIntercom(reader, { action: "last", to: "last-owner", offset: 42 });
    assert.notEqual(result.isError, true);
    assert.equal(at(result, "details", "offset"), length);
    assert.equal(at(result, "details", "totalLength"), length);
    assert.equal(at(result, "details", "nextOffset"), undefined);
    assert.match(JSON.stringify(result.content), new RegExp(`42.*end.*0–${length}`, "i"));
  }
  assert.equal(peer.faux.state.callCount, 1);
});

nodeTest("wrong-action parameters suggest an exact valid call", async (t) => {
  const owner = await makeSession(t, "action-guidance");
  for (const params of [{ limit: 2 }, { offset: 1 }]) {
    const result = await executeIntercom(owner, { action: "list", ...params });
    assert.equal(result.isError, true);
    assert.match(
      text(result.content[0]?.text),
      /limit\/offset apply only to action:"last"; use to or omit children:true to narrow list/,
    );
  }
  {
    for (const to of [undefined, ["worker", "reviewer"]]) {
      const result = await executeIntercom(owner, { action: "list", entryId: "abc", to });
      assert.equal(result.isError, true);
      assert.ok(
        text(result.content[0]?.text).includes(
          `intercom(${JSON.stringify({ action: "last", to: "<peer>", entryId: "abc" })})`,
        ),
      );
    }
  }
  for (const params of [{ children: true }, { scope: "all" }, { device: "far" }]) {
    const result = await executeIntercom(owner, { action: "last", to: "worker", ...params });
    assert.equal(result.isError, true);
    assert.ok(
      text(result.content[0]?.text).includes(
        `intercom(${JSON.stringify({ action: "list", to: "worker", ...params })})`,
      ),
    );
  }
  const batch = await executeIntercom(owner, { action: "last", to: ["a", "b"], device: "far" });
  assert.match(text(batch.content[0]?.text), /intercom\(\{"action":"list","device":"far"\}\)/u);
});

nodeTest("send batches confirm only distinct, resolved recipients", async (t) => {
  const prompts: string[] = [];
  const sender = await makeSession(t, "confirming-sender", {
    config: { confirmSend: true, device: "home" },
    hasUI: true,
    confirm: async (_title, message) => {
      prompts.push(message);
      return true;
    },
  });
  const worker = await makeSession(t, "confirmed-peer");
  assert.equal(
    (
      await executeIntercom(sender, {
        action: "send",
        to: ["missing-local", "confirming-sender"],
        message: "Nobody can receive this",
      })
    ).isError,
    true,
  );
  assert.deepEqual(prompts, []);
  const result = await executeIntercom(sender, {
    action: "send",
    to: ["confirmed-peer", "CONFIRMED-PEER", "confirmed-peer@HOME", "missing-local"],
    message: "Deliver once",
  });
  assert.deepEqual(prompts, ['Send to "confirmed-peer":\n\nDeliver once']);
  const outcomes = records(at(result, "details", "results"));
  assert.deepEqual(
    outcomes.map(({ to, isError }) => [to, isError]),
    [
      ["confirmed-peer", false],
      ["missing-local", true],
    ],
  );
  const id = text(at(outcomes[0], "details", "messageId"));
  await waitFor(() => worker.visible(id).length === 1, "the confirmed delivery");
});

nodeTest("native send and last use literal full IDs from the broker roster", async (t) => {
  const caller = await makeSession(t, "case-id-caller");
  const registration = { cwd: root, model: "fixture" };
  const upper = new IntercomClient();
  const lower = new IntercomClient();
  t.after(async () => {
    await lower.disconnect();
    await upper.disconnect();
  });
  await upper.connect(registration, "CasePeer-ID");
  await lower.connect(registration, "casepeer-id");
  lower.on("last_request", ({ requestId }: { requestId: string }) => {
    lower.respondLast(requestId, {
      session: { ...registration, id: "casepeer-id" },
      entryId: "case-entry",
      text: "lower peer history",
      offset: 0,
      totalLength: 18,
    });
  });
  const delivered: string[] = [];
  upper.on("message", (_from, message: unknown) => {
    delivered.push(text(at(message, "content", "text")));
  });
  const sent = await executeIntercom(caller, {
    action: "send",
    to: "CasePeer-ID",
    message: "upper peer message",
  });
  const read = await executeIntercom(caller, { action: "last", to: "casepeer-id" });
  assert.deepEqual(
    [at(sent, "details", "recipient"), read.content[0]?.text],
    ["CasePeer-ID", "lower peer history"],
  );
  for (const params of [{ action: "send", message: "ambiguous" }, { action: "last" }]) {
    const result = await executeIntercom(caller, { ...params, to: "CASEPEER-ID" });
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /matches multiple sessions/u);
  }
  await upper.listSessions();
  assert.deepEqual(delivered, ["upper peer message"]);
});

nodeTest("native sends can pin a receipt ID after another peer takes it as a name", async (t) => {
  const caller = await makeSession(t, "receipt-sender");
  const original = new IntercomClient();
  const replacement = new IntercomClient();
  for (const peer of [original, replacement]) {
    t.after(() => peer.disconnect());
  }
  const parent = caller.session.sessionManager.getSessionId();
  const registration = {
    name: "receipt-name",
    cwd: root,
    model: "fixture",
    parentSessionId: parent,
    rootSessionId: parent,
  };
  await original.connect(registration, "Receipt-Peer");
  const send = (to: string | readonly string[], message: string, exact?: true) =>
    executeIntercom(caller, { action: "send", to, message, ...(exact === true ? { exact } : {}) });
  const receipt = await send("receipt-name", "Use the name before copying the receipt.");
  assert.equal(receipt.isError, false);
  const target = text(at(receipt, "details", "recipient"));
  assert.equal(target, "Receipt-Peer");
  assert.ok(text(receipt.content[0]?.text).endsWith(`\nRecipient: ${target}`));

  await replacement.connect({ name: target, cwd: root, model: "fixture" }, "receipt-replacement");
  const redirected: string[] = [];
  replacement.on("message", (_from, message: unknown) =>
    redirected.push(text(at(message, "content", "text"))),
  );
  const direct = await send(target, "Send directly to the original.", true);
  assert.equal(direct.isError, false, direct.content[0]?.text);
  assert.equal(at(direct, "details", "recipient"), target);
  const liveBatch = await send([target, target.toLowerCase()], "Match full IDs by case.", true);
  assert.deepEqual(
    records(at(liveBatch, "details", "results")).map(({ to, isError }) => [to, isError]),
    [
      [target, false],
      [target.toLowerCase(), true],
    ],
  );
  assert.equal(await original.park(), true);
  await original.disconnect();
  const queued = await send(target, "Hold this for the original peer.", true);
  assert.equal(at(queued, "details", "queued"), true);
  assert.equal(at(queued, "details", "recipient"), target);
  const resumed = once(original, "message");
  await original.connect(registration, target);
  assert.equal(at((await resumed)[1], "id"), at(queued, "details", "messageId"));
  await original.disconnect();
  await waitFor(async () => {
    const peers = await caller.sender.listSessions();
    return !peers.some((peer) => peer.id === target) && peers.some((peer) => peer.name === target);
  }, "the original ID remains only as a name");

  const scalar = await send(target, "Do not send this to the replacement.", true);
  assert.equal(scalar.isError, true);
  assert.equal(at(scalar, "details", "accepted"), false);
  assert.equal(at(scalar, "details", "deliveryUnknown"), false);
  const batch = await send(
    [target, "receipt-replacement"],
    "Send to the explicitly named replacement only.",
    true,
  );
  assert.deepEqual(
    records(at(batch, "details", "results")).map(({ to, isError }) => [to, isError]),
    [
      [target, true],
      ["receipt-replacement", false],
    ],
  );
  assert.equal((await send(target, "Allow ordinary name reuse.")).isError, false);
  await waitFor(() => redirected.length >= 2, "the two intended replacement deliveries");
  assert.deepEqual(redirected, [
    "Send to the explicitly named replacement only.",
    "Allow ordinary name reuse.",
  ]);
});

nodeTest("native send resolves this device's qualified targets on the local broker", async (t) => {
  const devices = standInDevices(t);
  const config = { device: "home" };
  const main = await makeSession(t, "local-sender", { config });
  const peer = await makeSession(t, "local-peer", { config });
  peer.faux.setResponses([fauxAssistantMessage("Noted")]);
  main.faux.setResponses([fauxAssistantMessage("Inbound while outbound is pending.")]);
  let release: (() => void) | undefined;
  const write: unknown = Reflect.get(net.Socket.prototype, "write");
  assert.ok(typeof write === "function");
  t.mock.method(
    net.Socket.prototype,
    "write",
    function (this: net.Socket, ...args: Parameters<net.Socket["write"]>) {
      const chunk = args[0];
      if (
        Buffer.isBuffer(chunk) &&
        chunk.subarray(4).toString().includes('"text":"Deploy finished."')
      ) {
        release = () => {
          Reflect.apply(write, this, args);
        };
        return true;
      }
      return Reflect.apply(write, this, args) === true;
    },
  );
  const pending = executeIntercom(main, {
    action: "send",
    to: "local-peer@HOME",
    message: "Deploy finished.",
  });
  const { sessionManager } = main.session;
  try {
    await waitFor(() => release !== undefined, "dispatch at the local broker socket");
    const entries = sessionManager.getEntries();
    assert.equal(
      entries.filter(
        (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
      ).length,
      1,
      "the request boundary exists before the send reaches the broker",
    );
    await main.send("during-outbound-dispatch");
    await waitFor(
      () => main.visible("during-outbound-dispatch").length === 1,
      "native inbound publication before the outbound acknowledgement",
    );
  } finally {
    release?.();
    await pending;
  }
  const sent = await pending;
  assert.match(text(sent.content[0]?.text), /^Message sent to local-peer@HOME /);
  const sentId = text(at(sent, "details", "messageId"));
  await waitFor(() => peer.visible(sentId).length === 1 && peer.session.isIdle, "the local send");
  const duplicate = new IntercomClient();
  t.after(() => duplicate.disconnect());
  await duplicate.connect({ name: "local-peer", cwd: root, model: "fixture" }, "duplicate-peer");
  const peerId = (await registeredSession(peer.sender, peer.session.sessionManager.getSessionId()))
    .id;
  const journal = fixture.parseSessionEntries(
    readFileSync(text(sessionManager.getSessionFile()), "utf8"),
  );
  const boundary = journal.findIndex(
    (entry) => entry.type === "custom" && entry.customType === "intercom_send_start",
  );
  const inbound = journal.findIndex((entry) => inboundId(entry) === "during-outbound-dispatch");
  const accepted = journal.findIndex(
    (entry) => entry.type === "custom" && entry.customType === "intercom_sent",
  );
  assert.ok(boundary >= 0 && boundary < inbound && inbound < accepted);
  const requestId = text(at(journal[boundary], "data", "requestId"));
  assert.deepEqual(at(journal[accepted], "data"), {
    to: "local-peer@HOME",
    message: { text: "Deploy finished." },
    timestamp: numberValue(at(journal[accepted], "data", "timestamp")),
    messageId: sentId,
    requestId,
    recipient: peerId,
  });
  const failure = await failureOf(
    executeIntercom(main, { action: "send", to: "local-peer@HOME", message: "Ambiguous target" }),
  );
  assert.equal(failure.details["reasonCode"], "ambiguous_target");
  assert.match(failure.message, /Target "local-peer@HOME" matches multiple sessions/);
  const targets = [...failure.message.matchAll(/local-peer → ([\w-]+)@HOME/g)].map(([, target]) =>
    text(target),
  );
  assert.equal(targets.length, 2);
  assert.ok(targets.some((target) => peerId.startsWith(target)));
  assert.ok(targets.some((target) => "duplicate-peer".startsWith(target)));
  assert.deepEqual(devices.calls(), []);
});

nodeTest(
  "native public tool rejects invalid arguments and always sends with steer delivery",
  async (t) => {
    const receiver = await makeSession(t, "invalid-options");
    const shortTarget = text(receiver.sender.sessionId).slice(0, 3);
    for (const { params, expected, reason, actions } of [
      {
        params: { action: "status", children: true },
        expected: /'children' is only valid for action='list'/,
        reason: undefined,
      },
      {
        params: { action: "status", device: "all" },
        expected: /'device' is only valid for action='list', without 'children: true'/,
        reason: undefined,
      },
      {
        params: { action: "list", device: "all", children: true },
        expected: /'device' is only valid for action='list', without 'children: true'/,
        reason: undefined,
      },
      {
        params: { action: "send", to: "not-connected", message: "Missing target" },
        expected: /was not sent: connected session not found/,
        reason: "delivery_failed",
      },
      {
        params: { action: "send", to: shortTarget, message: "Ambiguous target" },
        reason: "ambiguous_target",
        actions: ["list", "send"],
      },
    ]) {
      // Validate one public tool invocation before the next reuses its session.
      const error = await failureOf(executeIntercom(receiver, params));
      if (expected !== undefined) {
        assert.match(text(property(error, "message")), expected);
      }
      if (reason !== undefined) {
        assert.equal(at(error, "details", "reasonCode"), reason);
        const nextActions = records(at(error, "details", "nextActions"));
        if (reason === "ambiguous_target") {
          assert.equal(at(error, "details", "accepted"), false);
          assert.equal(at(error, "details", "delivered"), false);
          assert.equal(at(error, "details", "deliveryUnknown"), false);
          assert.doesNotMatch(JSON.stringify(nextActions), /may still (?:arrive|be seen)/);
        }
        if (actions === undefined) {
          assert.ok(nextActions.length > 0);
        } else {
          assert.deepEqual(
            nextActions.map((action) => action["action"]),
            actions,
          );
        }
      }
    }
    const delivered = once(receiver.sender, "message");
    const sent = await executeIntercom(receiver, {
      action: "send",
      to: "sender-invalid-options",
      message: "Steer only",
    });
    assert.equal(Object.hasOwn(record(array(await delivered)[1]), "delivery"), false);
    assert.match(
      JSON.stringify(sent.content),
      /Message sent to sender-invalid-options \([0-9a-f-]{8}\)/,
    );
    assert.deepEqual(receiver.errors, []);
  },
);
