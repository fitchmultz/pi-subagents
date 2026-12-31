import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { SendError } from "../../src/pi-intercom/broker/client-send.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, readJson, record, records, text } from "../support/assertions.ts";
import { bridgeApi, exec, parseCredential, start, stop } from "../support/intercom-bridge.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  createNativeIntercomReplay,
  repo,
  at,
  executeIntercom,
  failureOf,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, fauxToolCall, fixtureClient, makeSession } = fixture;
const { standInDevices, farDevice } = createReplayDevices(fixture);

nodeTest(
  "SSH deadlines bound sends before and after handoff without losing delivery uncertainty",
  async (t) => {
    const devices = standInDevices(t);
    const remote = new RemoteDevices(
      { device: "home", otherDevices: ["deadline", "handed"] },
      false,
    );
    for (const [device, exact, cancel] of [
      ["deadline", false, false],
      ["handed", true, false],
      ["handed", false, true],
    ] as const) {
      const caller = new AbortController();
      const handed = device === "handed";
      const timer = new AbortController();
      const timeout = t.mock.method(AbortSignal, "timeout", () => timer.signal);
      const messageId = randomUUID();
      const outcome = assert.rejects(
        remote.send(
          fixtureClient,
          {
            kind: "remote",
            origin: "home",
            device,
            name: "peer",
            ...(exact ? { exact } : {}),
          },
          { signal: caller.signal, options: { text: "test", messageId } },
        ),
        (error: unknown) => {
          assert.ok(error instanceof SendError);
          assert.deepEqual(error.outcome, { kind: handed ? "unconfirmed" : "not-sent", messageId });
          if (cancel) {
            assert.match(error.message, /Cancelled/u);
          } else {
            assert.match(error.message, handed ? /Delivery unknown/u : /Not sent/u);
          }
          return true;
        },
      );
      await waitFor(
        () =>
          handed
            ? existsSync(path.join(devices.fixture, "handed")) &&
              readFileSync(path.join(devices.fixture, "handed"), "utf8").includes(messageId)
            : devices.calls().length === 1,
        "SSH reached the intended send phase",
      );
      (cancel ? caller : timer).abort();
      await outcome;
      assert.equal(timeout.mock.callCount(), 1);
      timeout.mock.restore();
    }
  },
);

nodeTest("forwarded PR feedback advertises only a verified bridge mailbox", async (t) => {
  const recipient = await makeSession(t, "review-recipient");
  const mailbox = "grok-bot-fitch-os";
  const keys = path.join(root, "review-keys");
  const { stdout } = await exec(process.execPath, [
    path.join(repo, "scripts/intercom-bridge-credentials.mjs"),
    "init",
    keys,
    mailbox,
    "--port",
    "0",
    "--cwd",
    root,
  ]);
  const credential = parseCredential(JSON.parse(stdout));
  const configPath = path.join(keys, "config.json");
  const config = record(readJson(configPath));
  config["stateDir"] = path.join(root, "review-mailboxes");
  mkdirSync(text(config["stateDir"]), { mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config));
  const launchBridge = () =>
    start("src/pi-intercom/bridge.ts", ["--config", configPath], process.env);
  const bridge = launchBridge();
  t.after(() => stop(bridge.child));
  const { api } = await bridgeApi(bridge, credential);
  assert.equal((await api("register", {})).status, 200);

  const dispatch = (
    messageId: string,
    returnAddress?: string,
    command: "send" | "ask" = "send",
  ) => {
    const result = spawnSync(process.execPath, [path.join(repo, "src/pi-intercom/remote-cli.ts")], {
      cwd: root,
      encoding: "utf8",
      input: JSON.stringify({
        version: 1,
        command,
        origin: "review-box",
        device: "desk",
        from: { id: "pr-review", name: "pr-review", cwd: root },
        to: "review-recipient",
        message: { text: "PR feedback", messageId, returnAddress },
      }),
    });
    assert.ifError(result.error);
    return { status: result.status, reply: record(JSON.parse(result.stdout)) };
  };
  assert.deepEqual(dispatch("invalid-ask", mailbox, "ask"), {
    status: 1,
    reply: { version: 1, error: 'Unsupported command "ask".' },
  });
  const unverified = dispatch("unverified-feedback", "review-recipient");
  assert.equal(unverified.status, 1);
  assert.match(
    text(unverified.reply["error"]),
    /does not resolve to a connected durable bridge mailbox/,
  );

  recipient.faux.setResponses([
    fauxAssistantMessage("Read the notification"),
    (context) => {
      const modelMessage = JSON.stringify(context.messages.at(-1));
      const target = /Reply via intercom send to `([^`]+)`/.exec(modelMessage)?.[1];
      assertDefined(target);
      return fauxAssistantMessage(
        fauxToolCall("intercom", {
          action: "send",
          to: target,
          message: "Rebuttal: the existing check covers the reported path.",
        }),
        { stopReason: "toolUse" },
      );
    },
    fauxAssistantMessage("Sent the rebuttal"),
  ]);
  const notice = dispatch("one-way-feedback");
  assert.equal(notice.status, 0);
  assert.equal(at(notice.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("one-way-feedback").length === 1 && recipient.session.isIdle,
    "the native one-way notification",
  );
  assert.equal(
    at(recipient.visible("one-way-feedback")[0], "content"),
    "**📨 Forwarded by pr-review@review-box** · no Intercom reply address\n\nPR feedback",
  );

  const forwarded = dispatch("replyable-feedback", mailbox);
  assert.equal(forwarded.status, 0);
  assert.equal(at(forwarded.reply, "receipt", "accepted"), true);
  await waitFor(
    () => recipient.visible("replyable-feedback").length === 1 && recipient.session.isIdle,
    "the native replyable notification",
  );
  const visible = recipient.visible("replyable-feedback")[0];
  const header = text(at(visible, "content"));
  assert.equal(
    header,
    "**📨 Forwarded by pr-review@review-box** · Reply via intercom send to `grok-bot-fitch-os` (if needed; no acknowledgements)\n\nPR feedback",
  );
  assert.equal(at(visible, "details", "message", "returnAddress"), mailbox);
  assert.equal(at(visible, "details", "message", "expectsReply"), undefined);
  assert.equal(at(visible, "details", "message", "replyTo"), undefined);

  const sent = recipient.session.sessionManager
    .getEntries()
    .findLast((entry) => entry.type === "custom" && entry.customType === "intercom_sent");
  assert.equal(at(sent, "data", "to"), mailbox);
  const inbox = await api("inbox?waitMs=5000");
  assert.equal(inbox.status, 200);
  assert.equal(records(inbox.body["messages"]).length, 1);
  const rebuttal = records(inbox.body["messages"])[0];
  assert.equal(at(rebuttal, "message", "id"), at(sent, "data", "messageId"));
  assert.equal(at(rebuttal, "from", "name"), "review-recipient");
  assert.equal(
    at(rebuttal, "message", "content", "text"),
    "Rebuttal: the existing check covers the reported path.",
  );
  await stop(bridge.child);
  const restarted = launchBridge();
  t.after(() => stop(restarted.child));
  const restored = await bridgeApi(restarted, credential);
  const persisted = await restored.api("inbox");
  assert.equal(persisted.status, 200);
  assert.deepEqual(persisted.body["messages"], inbox.body["messages"]);
  assert.deepEqual(recipient.errors, []);
});

nodeTest(
  "native send reaches a main of another device by its name@device target, in both directions",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-main");
    const main = await makeSession(t, "home-main", {
      config: { device: "home", otherDevices: ["far", "legacy"] },
    });
    const mainCwd = path.join(root, "home-main");
    const mainPeer = await registeredSession(
      main.sender,
      main.session.sessionManager.getSessionId(),
    );
    const duplicate = new IntercomClient();
    t.after(() => duplicate.disconnect());
    await duplicate.connect({ name: "home-main", cwd: root, model: "fixture" });
    const impostor: unknown[] = [];
    duplicate.on("message", (_from, message: unknown) => impostor.push(message));
    far.faux.setResponses([
      fauxAssistantMessage("Noted"),
      fauxAssistantMessage("Noted uppercase"),
      fauxAssistantMessage("Noted legacy"),
      fauxAssistantMessage("Noted exact"),
      fauxAssistantMessage("Noted conflicting receipt"),
    ]);

    const sent = await executeIntercom(main, {
      action: "send",
      to: "far-main@far",
      message: "Deploy finished on home.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    assert.deepEqual(
      [at(sent, "details", "accepted"), at(sent, "details", "delivered")],
      [true, true],
    );
    await waitFor(
      () => far.visible(sentId).length === 1 && far.session.isIdle,
      "the message on far",
    );
    // The recipient reads the sender as a target that it can answer.
    const received = far.visible(sentId)[0];
    const replyTarget = text(at(received, "details", "from", "originPeer"));
    assert.equal(replyTarget, `${mainPeer.id}@home`);
    assert.equal(
      at(received, "content"),
      `**📨 From home-main@home** (Native session cwd: ${mainCwd}) · Reply via intercom send to \`${replyTarget}\` (if needed; no acknowledgements)\n\nDeploy finished on home.`,
    );
    assert.equal(at(received, "details", "from", "model"), "remote-cli");
    assert.equal(at(received, "details", "from", "nativeSender"), true);
    // One ssh carried it: the constant command line, and the request on its stdin.
    assert.equal(devices.calls().length, 1);
    assert.match(text(devices.calls()[0]), / far echo; test -f \S+remote-cli\.js && exec node /);
    assert.deepEqual(
      devices.requests("far").map((line) => record(JSON.parse(line))),
      [
        {
          version: 1,
          command: "send",
          origin: "home",
          device: "far",
          from: { id: mainPeer.id, name: "home-main", cwd: mainCwd },
          nativeSender: true,
          to: "far-main",
          message: { text: "Deploy finished on home.", messageId: sentId },
        },
      ],
    );

    // The device part matches in any letter case.
    const upper = await executeIntercom(main, {
      action: "send",
      to: "far-main@FAR",
      message: "Case-insensitive device target.",
    });
    const upperId = text(at(upper, "details", "messageId"));
    await waitFor(
      () => far.visible(upperId).length === 1 && far.session.isIdle,
      "the uppercase device send on far",
    );

    // Run the real sender against the older reply shape, which has no recipient ID.
    devices.legacySendReceipt();
    const legacy = await executeIntercom(main, {
      action: "send",
      to: "far-main@LEGACY",
      message: "Deliver without a resolved ID on the wire.",
    });
    const legacyId = text(at(legacy, "details", "messageId"));
    await waitFor(
      () => far.visible(legacyId).length === 1 && far.session.isIdle,
      "the legacy message on far",
    );
    assert.equal(devices.requests("legacy").length, 1);
    const farId = (await registeredSession(far.sender, far.session.sessionManager.getSessionId()))
      .id;
    const journal = main.session.sessionManager
      .getEntries()
      .filter((entry) => entry.type === "custom" && entry.customType === "intercom_sent")
      .map((entry) => [at(entry, "data", "to"), at(entry, "data", "recipient")]);
    assert.deepEqual(journal, [
      ["far-main@far", `${farId}@far`],
      ["far-main@FAR", `${farId}@far`],
      ["far-main@LEGACY", undefined],
    ]);
    assert.equal(legacy.isError, false);
    assert.equal(at(legacy, "details", "accepted"), true);
    assert.equal(at(legacy, "details", "delivered"), true);
    assert.equal(at(legacy, "details", "recipient"), undefined);
    assert.doesNotMatch(text(legacy.content[0]?.text), /Recipient:/u);
    assert.equal(at(sent, "details", "recipient"), `${farId}@far`);
    assert.ok(text(sent.content[0]?.text).endsWith(`\nRecipient: ${farId}@far`));

    const remote = new RemoteDevices({ device: "home", otherDevices: ["legacy"] }, false);
    const target = remote.address(`${farId}@legacy`);
    assert.ok(target?.kind === "remote");
    for (const [reported, proven] of [
      [undefined, `${farId}@legacy`],
      ["different-peer", undefined],
    ]) {
      devices.legacySendReceipt(reported);
      const pinned = await remote.send(
        main.sender,
        { ...target, exact: true },
        {
          options: { text: "Pinned legacy send." },
        },
      );
      assert.ok(pinned.accepted && pinned.delivered);
      assert.equal(pinned.recipient, proven);
      await waitFor(
        () => far.visible(pinned.id).length === 1 && far.session.isIdle,
        "the pinned legacy send arrives once",
      );
    }

    main.session.setSessionName("renamed-home");
    await waitFor(
      async () =>
        (await duplicate.listSessions()).some(
          (row) => row.id === mainPeer.id && row.name === "renamed-home",
        ),
      "rename before remote reply",
    );
    main.faux.setResponses([fauxAssistantMessage("Thanks")]);
    const backAddress = replyTarget.replace(/@home$/u, "@HOME");
    const back = await executeIntercom(far, {
      action: "send",
      to: backAddress,
      message: "Rollback is ready.",
    });
    const backId = text(at(back, "details", "messageId"));
    await waitFor(
      () => main.visible(backId).length === 1 && main.session.isIdle,
      "the message on home",
    );
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    assert.equal(at(back, "details", "recipient"), replyTarget);
    assert.equal(back.content[0]?.text, `Message sent to ${backAddress} (${backId.slice(0, 8)})`);
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    assert.equal(
      at(main.visible(backId)[0], "content"),
      `**📨 From far-main@far** (Native session cwd: ${path.join(root, "far-main")}) · Reply via intercom send to \`${farPeer.id}@far\` (if needed; no acknowledgements)\n\nRollback is ready.`,
    );
    // A departed ID must not fall back to a different session using that ID as a display name.
    await main.dispose();
    duplicate.updatePresence({ name: mainPeer.id });
    await waitFor(async () => {
      const rows = await duplicate.listSessions();
      return (
        !rows.some((row) => row.id === mainPeer.id) && rows.some((row) => row.name === mainPeer.id)
      );
    }, "departed ID with a conflicting display name");
    const departed = await executeIntercom(far, {
      action: "send",
      to: replyTarget,
      message: "Do not redirect.",
    });
    await duplicate.listSessions();
    assert.deepEqual(impostor, []);
    assert.equal(departed.isError, true);
    assert.equal(at(departed, "details", "deliveryUnknown"), false);
    assert.deepEqual([...main.errors, ...far.errors], []);
  },
);

nodeTest(
  "native send to another device says whether the message was sent, not sent or unknown",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "far-quiet");
    const config = {
      device: "home",
      otherDevices: ["far", "down", "old", "quiet", "drop"],
    };
    const main = await makeSession(t, "home-sender", { config });
    const rootSessionId = main.session.sessionManager.getSessionId();
    const child = await makeSession(t, "home-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    far.faux.setResponses(Array.from({ length: 4 }, () => fauxAssistantMessage("Read")));
    const message = "Are you there?";

    // Refused here, before any ssh.
    const expectedGuidance = (details: Record<string, unknown>): string =>
      records(details["nextActions"])
        .map((entry) =>
          typeof entry["guidance"] === "string"
            ? entry["guidance"]
            : `Run \`intercom\` with \`action: "${text(entry["action"])}"\`.`,
        )
        .join(" ");
    const fromChild = await failureOf(
      executeIntercom(child, { action: "send", to: "far-quiet@far", message }),
    );
    assert.equal(
      fromChild.message,
      `Failed to send: Only a main session reaches other devices. Ask your main to do it.\n${expectedGuidance(fromChild.details)}`,
    );
    const missing = await failureOf(
      executeIntercom(main, { action: "send", to: "pr-review@HOME", message }),
    );
    assert.equal(
      missing.message.split("\n")[0],
      'Message to "pr-review@HOME" was not sent: connected session not found.',
    );
    assert.doesNotMatch(missing.message, /Use the target/);
    assert.equal(missing.details["reasonCode"], "delivery_failed");
    assert.deepEqual(devices.calls(), []);

    // The device was reached or not, and the message was not sent.
    for (const [to, reason] of [
      [
        "x@down",
        "Not sent to down: unreachable (connect to host down port 22: Operation timed out)",
      ],
      [
        "x@old",
        "Not sent to old: its pi-subagents has no cross-device command; update pi-subagents there",
      ],
      ["x@quiet", "Not sent to quiet: no Pi session is connected there"],
    ] as const) {
      const result = await failureOf(executeIntercom(main, { action: "send", to, message }));
      assert.equal(
        result.message,
        `Failed to send: ${reason}\n${expectedGuidance(result.details)}`,
      );
      assert.deepEqual(
        [
          result.details["accepted"],
          result.details["delivered"],
          result.details["deliveryUnknown"],
        ],
        [false, false, false],
        `send ${to}`,
      );
    }
    assert.equal(existsSync(devices.quietRuntime), false, "the command starts no broker");
    // far's broker refuses a recipient that it does not have, and names it as the sender did.
    const nobody = await failureOf(
      executeIntercom(main, { action: "send", to: "nobody@far", message }),
    );
    assert.match(nobody.message, /^Message to "nobody@far" was not delivered: /);
    assert.equal(nobody.details["reasonCode"], "delivery_failed");
    // far's refusal spells its targets as this device does, and keeps its recovery code.
    const farPeer = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
    const short = await failureOf(
      executeIntercom(main, { action: "send", to: "pi-@far", message }),
    );
    const [firstLine, guidanceLine, ...extraLines] = short.message.split("\n");
    assert.deepEqual(extraLines, [], short.message);
    const shown =
      /^Failed to send: Target "pi-@far" is too short\. Use the displayed target from intercom list, such as far-quiet → (pi-[0-9a-f]{5,})@far\.$/.exec(
        firstLine ?? "",
      );
    assert.ok(shown !== null, short.message);
    assert.ok(farPeer.id.startsWith(text(shown[1])), short.message);
    assert.equal(guidanceLine, expectedGuidance(short.details));
    assert.equal(short.details["reasonCode"], "ambiguous_target");
    assert.equal(far.faux.state.callCount, 0, "nothing reached far");

    // The connection is lost after far has the request: the answer is unknown, never "not sent".
    const unknown =
      "Delivery unknown: drop gave no answer after the request was handed over (Connection to drop closed by remote host.). Check the recipient before retrying; it may still arrive.";
    const lostSend = await failureOf(
      executeIntercom(main, { action: "send", to: "far-quiet@drop", message }),
    );
    assert.equal(
      lostSend.message,
      `Failed to send: ${unknown}\n${expectedGuidance(lostSend.details)}`,
    );
    assert.equal(lostSend.details["deliveryUnknown"], true);
    const lostId = text(lostSend.details["messageId"]);
    await waitFor(() => far.visible(lostId).length === 1, "the unconfirmed message on far");
    assert.deepEqual([...main.errors, ...child.errors, ...far.errors], []);
  },
);
