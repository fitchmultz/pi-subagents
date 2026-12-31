import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { text as readStream } from "node:stream/consumers";
import { pathToFileURL } from "node:url";
import { test as nodeTest } from "node:test";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { registeredSession, waitFor } from "../support/native-readiness.ts";
import { assertDefined, readJson, record, records, text } from "../support/assertions.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import {
  createNativeIntercomReplay,
  repo,
  at,
  executeIntercom,
  failureOf,
} from "../support/native-intercom-replay.ts";
import { createReplayDevices } from "../support/native-intercom-replay-devices.ts";

const fixture = await createNativeIntercomReplay();
const { root, fauxAssistantMessage, makeSession } = fixture;
const { standInDevices, farDevice } = createReplayDevices(fixture);

for (const scenario of ["last", "last-missing", "batch", "send"]) {
  const action = scenario === "last-missing" ? "last" : scenario;
  const found = scenario === "last" || scenario === "batch";
  nodeTest(`remote CLI ${scenario} does not retarget after lookup`, async (t) => {
    const lookup = `race-${scenario}`;
    const originalId = `original-${lookup}`;
    const original = new IntercomClient();
    const replacement = new IntercomClient();
    for (const client of [original, replacement]) {
      t.after(() => client.disconnect());
    }
    if (found) {
      await original.connect({ name: lookup, cwd: root, model: "fixture" }, originalId);
    }
    const name = found ? originalId : lookup;
    const replacementId = `replacement-${lookup}`;
    const reads: string[] = [];
    const received: unknown[] = [];
    replacement.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
      reads.push(requestId);
      replacement.respondLast(requestId, {
        session: { id: replacementId, name, cwd: root, model: "fixture" },
        entryId: "other-history",
        text: "Replacement history",
        offset: 0,
        totalLength: "Replacement history".length,
      });
    });
    replacement.on("message", (_from, message: unknown) => received.push(message));

    // Pause the real CLI after its real list response, before it issues the read or send.
    const preload = path.join(root, `${lookup}.mjs`);
    const clientUrl = pathToFileURL(path.join(repo, "src/pi-intercom/broker/client.ts")).href;
    writeFileSync(
      preload,
      `
      import { IntercomClient } from ${JSON.stringify(clientUrl)};
      const list = IntercomClient.prototype.listSessions;
      IntercomClient.prototype.listSessions = async function (target) {
        const rows = await list.call(this, target);
        if (target === ${JSON.stringify(lookup)}) {
          await new Promise((release) => {
            process.once("message", release);
            process.send(rows.some((row) => row.name === target));
          });
          process.disconnect();
        }
        return rows;
      };
    `,
    );
    const child = fork(path.join(repo, "src/pi-intercom/remote-cli.ts"), {
      execArgv: ["--import", preload],
      stdio: ["pipe", "pipe", "inherit", "ipc"],
    });
    const closed = once(child, "close");
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGTERM");
        await closed;
      }
    });
    assertDefined(child.stdin);
    assertDefined(child.stdout);
    const replyText = readStream(child.stdout);
    const id = randomUUID();
    const read = { command: "last", to: lookup, device: "peer", query: {} };
    const item =
      action === "send"
        ? {
            command: "send",
            to: lookup,
            device: "peer",
            from: { id: "source", name: "Source", cwd: root },
            message: { text: "Do not send to a late registrant.", messageId: id },
          }
        : read;
    const request = action === "batch" ? { command: "batch", requests: [item] } : item;
    const listed = once(child, "message", { signal: AbortSignal.timeout(5000) });
    child.stdin.end(JSON.stringify({ version: 1, origin: "home", ...request }));
    const notices: readonly unknown[] = await listed;
    assert.equal(notices[0], found);
    if (found) {
      await original.disconnect();
    }
    await replacement.connect({ name, cwd: root, model: "fixture" }, replacementId);
    await waitFor(
      async () => !(await replacement.listSessions()).some((row) => row.id === originalId),
      "only the replacement registered before dispatch",
    );
    child.send("continue");
    await closed;
    const reply: unknown = JSON.parse(await replyText);
    await replacement.listSessions();
    assert.deepEqual(reads, []);
    assert.deepEqual(received, []);
    if (action === "send") {
      assert.deepEqual(at(reply, "receipt"), {
        id,
        accepted: false,
        delivered: false,
        reason: "Session not found",
      });
    } else {
      assert.equal(
        at(action === "batch" ? records(at(reply, "results"))[0] : reply, "error"),
        "Session not found",
      );
    }
  });
}

nodeTest(
  "qualified last uses SSH once, keeps paging pinned, and denies children before SSH",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    const reader = await makeSession(t, "mesh-last", { config });
    const target = await makeSession(t, "mesh-history");
    target.faux.setResponses([fauxAssistantMessage("completed reply")]);
    await target.session.prompt("make fixture history");
    const first = await executeIntercom(reader, {
      action: "last",
      to: "mesh-history@PEER",
      limit: 5,
    });
    assert.equal(first.content[0]?.text, "compl");
    const peerId = text(at(first, "details", "session", "id"));
    const entryId = text(at(first, "details", "entryId"));
    assert.match(text(first.content[1]?.text), /"to":"pi-[0-9a-f]+@peer"/u);
    const next = await executeIntercom(reader, {
      action: "last",
      to: `${peerId}@peer`,
      entryId,
      offset: 5,
      limit: 4,
    });
    assert.equal(next.content[0]?.text, "eted");
    assert.equal(target.faux.state.callCount, 1);
    assert.deepEqual(
      devices.requests("peer").map((request) => record(JSON.parse(request))),
      [
        {
          version: 1,
          command: "last",
          origin: "home",
          device: "peer",
          to: "mesh-history",
          query: { limit: 5 },
        },
        {
          version: 1,
          command: "last",
          origin: "home",
          device: "peer",
          to: peerId,
          query: { entryId, offset: 5, limit: 4 },
        },
      ],
    );
    const rootSessionId = reader.session.sessionManager.getSessionId();
    const child = await makeSession(t, "mesh-last-child", {
      config,
      lineage: { rootSessionId, parentSessionId: rootSessionId },
    });
    for (const to of ["mesh-history@peer", ["mesh-history@peer", "other@peer"]]) {
      const response = await failureOf(executeIntercom(child, { action: "last", to }));
      assert.match(response.message, /Only a main session reaches other devices/u);
    }
    assert.equal(devices.calls().length, 2);
    const duplicate = new IntercomClient();
    t.after(() => duplicate.disconnect());
    await duplicate.connect(
      { cwd: root, model: "fixture", name: "mesh-history" },
      "history-duplicate",
    );
    const ambiguous = await failureOf(
      executeIntercom(reader, {
        action: "last",
        to: "mesh-history@PEER",
      }),
    );
    assert.match(ambiguous.message, /Target "mesh-history@peer" matches multiple sessions/u);
    assert.deepEqual(ambiguous.message.match(/ → [\w-]+@peer/gu)?.length, 2);
  },
);

nodeTest("pinned last rejects a different session ID in a valid SSH reply", async (t) => {
  const devices = standInDevices(t);
  const name = "pinned-history";
  const far = await farDevice(t, devices, name);
  far.faux.setResponses([fauxAssistantMessage("Completed reply")]);
  await far.session.prompt("Create fixture history");
  const { id } = await registeredSession(far.sender, far.session.sessionManager.getSessionId());
  const neighbor = text(far.sender.sessionId);
  far.sender.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
    far.sender.respondLast(requestId, {
      session: { id: neighbor, cwd: root, model: "fixture" },
      entryId: null,
      text: "",
      offset: 0,
      totalLength: 0,
    });
  });

  // Let the real CLI and broker produce the page, then change only its ID on the SSH wire.
  mkdirSync(path.dirname(devices.legacyCli), { recursive: true });
  const cli = pathToFileURL(path.join(repo, "src/pi-intercom/remote-cli.ts")).href;
  writeFileSync(
    devices.legacyCli,
    `
    const write = process.stdout.write.bind(process.stdout);
    process.stdout.write = (chunk) => {
      const reply = JSON.parse(String(chunk));
      for (const { result } of reply.results ?? [reply]) {
        if (result?.session.id === ${JSON.stringify(id)}) {
          result.session.id = result.session.id.toUpperCase();
        }
      }
      return write(JSON.stringify(reply) + "\\n");
    };
    void import(${JSON.stringify(cli)});
  `,
  );
  const remote = new RemoteDevices({ device: "home", otherDevices: ["legacy"] }, false);
  const pinned = { device: "legacy", name: id, exact: true } as const;
  const alias = await remote.last({ device: "legacy", name }, {});
  assert.equal(at(alias, "session", "id"), id.toUpperCase());
  assert.equal(at(alias, "text"), "Completed reply");
  const [wrong, correct] = await remote.lastBatch([pinned, { ...pinned, name: neighbor }], {});
  assert.equal(correct?.ok, true);
  assert.equal(at(correct, "value", "session", "id"), neighbor);
  assert.ok(wrong?.ok === false && wrong.error instanceof Error);
  assert.match(wrong.error.message, /returned history for a different session/u);
  await assert.rejects(remote.last(pinned, {}), /returned history for a different session/u);
});

nodeTest(
  "departed harness and custom broker reply IDs never fall back to names or prefixes",
  async (t) => {
    const devices = standInDevices(t);
    const far = await farDevice(t, devices, "harness-replies");
    const home = new RemoteDevices({ device: "home", otherDevices: ["far"] }, false);
    const relay = new IntercomClient();
    const other = new IntercomClient();
    t.after(async () => {
      await Promise.all([relay.disconnect(), other.disconnect()]);
    });
    const redirected: unknown[] = [];
    other.on("message", (_from, message: unknown) => redirected.push(message));
    await other.connect(
      { name: "claude-workspace", cwd: root, model: "fixture" },
      "agy-session-longer",
    );
    for (const requested of [
      "agy-session",
      "claude-01JA93XYZ",
      "codex-thread_42",
      "owner_custom_id",
      undefined,
    ]) {
      await relay.connect({ name: "original", cwd: root, model: "fixture" }, requested);
      const id = text(relay.sessionId);
      far.faux.setResponses([fauxAssistantMessage("Handled")]);
      const receipt = await home.send(
        relay,
        { kind: "remote", origin: "home", device: "far", name: "harness-replies" },
        { options: { text: "Review this change." } },
      );
      assert.equal(receipt.delivered, true);
      await waitFor(
        () => far.visible(receipt.id).length === 1 && far.session.isIdle,
        "external sender's mail",
      );
      const target = text(at(far.visible(receipt.id)[0], "details", "from", "originPeer"));
      assert.equal(target, `${id}@home`);
      await relay.disconnect();
      // The first address becomes a prefix of the surviving peer. The others become names.
      if (requested !== "agy-session") {
        other.updatePresence({ name: id });
      }
      await waitFor(
        async () => !(await other.listSessions()).some((row) => row.id === id),
        "sender departed",
      );
      const literal = `${id} @HOME`;
      const result = await executeIntercom(far, {
        action: "send",
        to: literal,
        message: "Original sender only",
      });
      const batch = await executeIntercom(far, {
        action: "send",
        to: [literal, target],
        message: "Prefer the exact route only once.",
      });
      await other.listSessions();
      assert.deepEqual(redirected, [], target);
      assert.equal(result.isError, true);
      assert.equal(at(result, "details", "deliveryUnknown"), false);
      assert.match(text(result.content[0]?.text), /original peer.*no longer connected/);
      const outcomes = records(at(batch, "details", "results"));
      assert.deepEqual(
        outcomes.map(({ to, isError }) => [to, isError]),
        [[literal, true]],
      );
      assert.match(text(batch.content[0]?.text), /original peer.*no longer connected/);
    }
    other.updatePresence({ name: "claude-workspace" });
    await other.listSessions();
    for (const to of ["claude-workspace@home", "agy-sess@home"]) {
      const result = await executeIntercom(far, {
        action: "send",
        to,
        message: "A regular name or prefix",
      });
      assert.equal(at(result, "details", "delivered"), true);
    }
    await other.listSessions();
    assert.equal(redirected.length, 2);
  },
);

nodeTest(
  "native list and last surface failed peer turns across message_end, session_tree, session_start and remote devices",
  async (t) => {
    const devices = standInDevices(t);
    const config = { device: "home", otherDevices: ["peer"] };
    const reader = await makeSession(t, "failure-reader", { config });
    const peer = await makeSession(t, "failure-peer", { config });
    const listLocal = async () =>
      (await executeIntercom(reader, { action: "list", to: "failure-peer" })).content[0]?.text ??
      "";
    const listRemote = async () =>
      (await executeIntercom(reader, { action: "list", device: "peer", to: "failure-peer" }))
        .content[0]?.text ?? "";

    peer.faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "  2009\nUnauthorized  ",
      }),
      fauxAssistantMessage("Queued pi restart"),
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "401 Unauthorized",
      }),
    ]);

    // 1. Only turn failed (no completed assistant turn exists yet).
    await peer.session.prompt("Attempt without valid credentials");
    const firstErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:2009 Unauthorized]"),
      "initial turn error in local list",
    );
    const onlyFailed = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(onlyFailed.content[0]?.text, "");
    assert.match(
      text(onlyFailed.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${firstErrorId}\\): 2009 Unauthorized\\nNo completed assistant response\\.`,
      ),
    );
    assert.deepEqual(at(onlyFailed, "details", "latestTurnError"), {
      entryId: firstErrorId,
      error: "2009 Unauthorized",
    });

    // 2. Newer turn succeeds after an earlier error: clears presence and omits stale warning.
    await peer.session.prompt("Retry with valid credentials");
    const completedId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "cleared turn error after normal completion",
    );
    const recovered = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(recovered.content[0]?.text, "Queued pi restart");
    assert.doesNotMatch(text(recovered.content[1]?.text), /Latest turn failed/);
    assert.equal(at(recovered, "details", "latestTurnError"), undefined);

    // 3. Woken by intercom send and fails model call after an earlier completed turn.
    const sent = await executeIntercom(reader, {
      action: "send",
      to: "failure-peer",
      message: "Please handle follow-up work.",
    });
    const sentId = text(at(sent, "details", "messageId"));
    await waitFor(
      () => peer.visible(sentId).length === 1 && peer.session.isIdle,
      "woken peer turn settled",
    );
    const wakeErrorId = text(peer.session.sessionManager.getLeafId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "wake failure in local list",
    );
    assert.match(
      await listRemote(),
      /• failure-peer@peer \([^\n]+last_turn_error:401 Unauthorized\]/,
    );
    const remotePeer = records(
      record(readJson(path.join(devices.fixture, "reply-peer.json")))["sessions"],
    ).find((session) => session["name"] === "failure-peer");
    assertDefined(remotePeer);
    assert.equal(remotePeer["lastTurnError"], "401 Unauthorized");

    const staleWithFailure = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(staleWithFailure.content[0]?.text, "Queued pi restart");
    assert.match(
      text(staleWithFailure.content[1]?.text),
      new RegExp(
        `Latest turn failed \\(${wakeErrorId}\\): 401 Unauthorized\\nEntry: ${completedId}`,
      ),
    );
    assert.deepEqual(at(staleWithFailure, "details", "latestTurnError"), {
      entryId: wakeErrorId,
      error: "401 Unauthorized",
    });

    const pinned = await executeIntercom(reader, {
      action: "last",
      to: "failure-peer",
      entryId: completedId,
    });
    assert.equal(pinned.content[0]?.text, "Queued pi restart");
    assert.equal(at(pinned, "details", "latestTurnError"), undefined);

    // 4. session_tree branch switching updates lastTurnError presence in both directions.
    await peer.session.navigateTree(completedId, { summarize: false });
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "healthy branch clears last_turn_error",
    );
    await peer.session.navigateTree(wakeErrorId, { summarize: false });
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "failed branch restores last_turn_error",
    );

    // 5. session_start initializes lastTurnError from saved branch history on reopen.
    const sessionFile = text(peer.session.sessionManager.getSessionFile());
    await peer.runtime.switchSession(sessionFile);
    await registeredSession(peer.sender, peer.runtime.session.sessionManager.getSessionId());
    await waitFor(
      async () => (await listLocal()).includes("last_turn_error:401 Unauthorized]"),
      "reopened session advertises saved branch turn error on startup",
    );

    // 6. A non-error non-completed assistant turn (aborted) supersedes an older failed turn.
    peer.faux.setResponses([fauxAssistantMessage("Cancelled", { stopReason: "aborted" })]);
    await peer.runtime.session.prompt("Start then cancel");
    await waitFor(
      async () => !(await listLocal()).includes("last_turn_error:"),
      "non-error aborted turn clears stale last_turn_error",
    );
    const afterAborted = await executeIntercom(reader, { action: "last", to: "failure-peer" });
    assert.equal(afterAborted.content[0]?.text, "Queued pi restart");
    assert.equal(at(afterAborted, "details", "latestTurnError"), undefined);
    assert.deepEqual([...reader.errors, ...peer.errors], []);
  },
);
