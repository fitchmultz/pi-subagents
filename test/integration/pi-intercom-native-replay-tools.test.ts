import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { waitFor } from "../support/native-readiness.ts";
import { assertDefined, array, record, records, text } from "../support/assertions.ts";
import {
  createNativeIntercomReplay,
  at,
  executeIntercom,
  failureOf,
} from "../support/native-intercom-replay.ts";

const { root, fauxAssistantMessage, fauxToolCall, makeSession } =
  await createNativeIntercomReplay();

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

nodeTest(
  "native public tool rejects invalid arguments, suggests valid calls, and omits wire delivery",
  async (t) => {
    const owner = await makeSession(t, "invalid-options");
    const shortTarget = text(owner.sender.sessionId).slice(0, 3);
    const listPageHint =
      /limit\/offset apply only to action:"last"; use to or omit children:true to narrow list/;
    const firstMatchHint = /firstMatch.*list.*device.*all/u;
    const cases: readonly {
      readonly params: Readonly<Record<string, unknown>>;
      readonly match?: RegExp;
      readonly includes?: string;
      readonly reason?: "delivery_failed" | "ambiguous_target";
      readonly actions?: readonly string[];
    }[] = [
      { params: { action: "list", limit: 2 }, match: listPageHint },
      { params: { action: "list", offset: 1 }, match: listPageHint },
      {
        params: { action: "list", entryId: "abc" },
        includes: `intercom(${JSON.stringify({ action: "last", to: "<peer>", entryId: "abc" })})`,
      },
      {
        params: { action: "list", entryId: "abc", to: ["worker", "reviewer"] },
        includes: `intercom(${JSON.stringify({ action: "last", to: "<peer>", entryId: "abc" })})`,
      },
      {
        params: { action: "last", to: "worker", children: true },
        includes: `intercom(${JSON.stringify({ action: "list", to: "worker", children: true })})`,
      },
      {
        params: { action: "last", to: "worker", scope: "all" },
        includes: `intercom(${JSON.stringify({ action: "list", to: "worker", scope: "all" })})`,
      },
      {
        params: { action: "last", to: "worker", device: "far" },
        includes: `intercom(${JSON.stringify({ action: "list", to: "worker", device: "far" })})`,
      },
      {
        params: { action: "last", to: ["a", "b"], device: "far" },
        match: /intercom\(\{"action":"list","device":"far"\}\)/u,
      },
      { params: { action: "list", firstMatch: true }, match: firstMatchHint },
      { params: { action: "list", device: "peer", firstMatch: true }, match: firstMatchHint },
      { params: { action: "status", firstMatch: true }, match: firstMatchHint },
      {
        params: { action: "status", children: true },
        match: /'children' is only valid for action='list'/,
      },
      {
        params: { action: "status", device: "all" },
        match: /'device' is only valid for action='list', without 'children: true'/,
      },
      {
        params: { action: "list", device: "all", children: true },
        match: /'device' is only valid for action='list', without 'children: true'/,
      },
      {
        params: { action: "send", to: "not-connected", message: "Missing target" },
        match: /was not sent: connected session not found/,
        reason: "delivery_failed",
      },
      {
        params: { action: "send", to: shortTarget, message: "Ambiguous target" },
        reason: "ambiguous_target",
        actions: ["list", "send"],
      },
    ];
    for (const { params, match, includes, reason, actions } of cases) {
      const error = await failureOf(executeIntercom(owner, params));
      if (match !== undefined) {
        assert.match(error.message, match);
      }
      if (includes !== undefined) {
        assert.ok(error.message.includes(includes), error.message);
      }
      if (reason !== undefined) {
        assert.equal(error.details["reasonCode"], reason);
        const nextActions = records(error.details["nextActions"]);
        if (reason === "ambiguous_target") {
          assert.equal(error.details["accepted"], false);
          assert.equal(error.details["delivered"], false);
          assert.equal(error.details["deliveryUnknown"], false);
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
    const delivered = once(owner.sender, "message");
    const sent = await executeIntercom(owner, {
      action: "send",
      to: "sender-invalid-options",
      message: "Steer only",
    });
    assert.equal(Object.hasOwn(record(array(await delivered)[1]), "delivery"), false);
    assert.match(
      JSON.stringify(sent.content),
      /Message sent to sender-invalid-options \([0-9a-f-]{8}\)/,
    );
    assert.deepEqual(owner.errors, []);
  },
);
