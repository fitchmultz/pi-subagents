import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { text, textAt } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import { harnessTempDir } from "../support/intercom-harness-fixtures.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { agyConversationIndexPath } from "../../src/pi-intercom/agy/paths.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalPeer, type ExternalPeerAdapter } from "../../src/pi-intercom/harness/peer.ts";
import type { WakeDeliveryResult } from "../../src/pi-intercom/harness/types.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";

const cwd = text(process.env["HOME"]);
function makePeer(
  t: TestContext,
  id: string,
  deliverWake: ExternalPeerAdapter["deliverWake"],
  initialCwd = cwd,
) {
  const peer = new ExternalPeer(
    id,
    loadConfig(() => undefined),
    {
      harness: "claude",
      wakeStatusNote: () => "fixture",
      deliverWake,
      readLastMessage: () => assert.fail("unexpected history request"),
    },
    { cwd: initialCwd },
  );
  deferCleanup(t, () => peer.close());
  return peer;
}

async function sender(t: TestContext, id: string): Promise<IntercomClient> {
  const client = new IntercomClient();
  deferCleanup(t, () => client.disconnect());
  await client.connect({ cwd, model: "fixture" }, id);
  return client;
}

nodeTest(
  "external peer serializes native wakes and queues rejected wakes once in arrival order",
  { timeout: 8000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const calls: string[] = [];
    const first = Promise.withResolvers<WakeDeliveryResult>();
    const firstStarted = Promise.withResolvers<undefined>();
    const secondArrived = Promise.withResolvers<undefined>();
    const peer = makePeer(t, "serial-wakes", (_id, _title, formatted) => {
      calls.push(formatted);
      if (calls.length === 1) {
        firstStarted.resolve(undefined);
        return first.promise;
      }
      return Promise.resolve({ ok: false });
    });
    deferCleanup(t, () => first.resolve({ ok: false }));
    const transport = await peer.ensureConnected();
    assert.ok(transport instanceof IntercomClient);
    transport.on("message", (_from: SessionInfo, msg: Message) => {
      if (msg.content.text === "second") {
        secondArrived.resolve(undefined);
      }
    });
    const client = await sender(t, "wake-origin");
    assert.equal((await client.send(peer.peerId, { text: "first" })).delivered, true);
    await firstStarted.promise;
    assert.equal((await client.send(peer.peerId, { text: "second" })).delivered, true);
    await secondArrived.promise;
    assert.equal(calls.length, 1);
    first.reject(new Error("wake transport lost"));
    await waitForValue(() => (peer.queue.length === 2 ? true : undefined), 2000);
    assert.equal(calls.length, 2);
    const batch = peer.queue.take();
    assert.ok(batch);
    assert.match(batch.text, /first[\s\S]*second/u);
    batch.commit();
    assert.equal(peer.queue.hasPending, false);
  },
);

nodeTest(
  "peer advertises its new cwd while git context is pending and clears old git fields",
  { timeout: 7000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const repo = harnessTempDir(t);
    execFileSync("git", ["init", "--initial-branch=old-branch"], { cwd: repo, stdio: "ignore" });
    execFileSync("git", ["remote", "add", "origin", "https://example.com/old/repo.git"], {
      cwd: repo,
    });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.com",
        "commit",
        "--allow-empty",
        "-m",
        "initial",
      ],
      { cwd: repo, stdio: "ignore" },
    );
    const next = harnessTempDir(t);
    // Outside a checkout the native metadata probe returns without launching Git.
    execFileSync("git", ["init", "--initial-branch=new-branch"], { cwd: next, stdio: "ignore" });
    const bin = harnessTempDir(t);
    const peer = makePeer(t, "presence-cwd", async () => ({ ok: false }), repo);
    await peer.ensureConnected();
    const observer = await sender(t, "presence-observer");
    const roster = async () => (await observer.listSessions()).find(({ id }) => id === peer.peerId);
    const original = await waitForValue(roster);
    assert.equal(original.cwd, repo);
    assert.equal(original.gitBranch, "old-branch");
    assert.ok((original.gitRepo?.length ?? 0) > 0);
    assert.ok((original.projectId?.length ?? 0) > 0);

    const started = path.join(bin, "started");
    const release = path.join(bin, "release");
    fs.writeFileSync(
      path.join(bin, "git"),
      `#!${process.execPath}
const { existsSync, writeFileSync } = require("node:fs");
writeFileSync(${JSON.stringify(started)}, "");
setInterval(() => {
  if (existsSync(${JSON.stringify(release)})) process.exit(128);
}, 10);
`,
      { mode: 0o700 },
    );
    setTestEnv(t, {
      PATH: `${bin}${path.delimiter}${process.env["PATH"] ?? ""}`,
    });
    try {
      peer.updateMetadata({ cwd: next });
      await waitForValue(() => (fs.existsSync(started) ? true : undefined));
      const updated = await waitForValue(async () => {
        const row = await roster();
        return row?.cwd === next ? row : undefined;
      });
      assert.equal(updated.projectId, undefined);
      assert.equal(updated.gitRepo, undefined);
      assert.equal(updated.gitBranch, undefined);
    } finally {
      fs.writeFileSync(release, "");
    }
    await peer.executeTool({ action: "status" }, undefined);
  },
);

nodeTest("Claude StopFailure publishes the raw error when rendered fields are blank", async (t) => {
  isolatedAgent(t);
  await startBroker(t);
  const peer = makePeer(t, "claude-whitespace", async () => ({ ok: false }));
  await peer.ensureConnected();
  const observer = await sender(t, "error-observer");
  const input = parseClaudeHookInput({
    hook_event_name: "StopFailure",
    last_assistant_message: " \n",
    error_details: { message: "\t" },
    error: "Connection reset",
  });
  applyClaudeHookEvent(peer, input, { cancelWaiter: () => undefined, closePeer: () => undefined });
  const published = await waitForValue(
    async () => (await observer.listSessions()).find(({ id }) => id === peer.peerId)?.lastTurnError,
  );
  assert.equal(published, "Connection reset");
});

nodeTest(
  "agy Stop rollback preserves partial-idle intent and a newer hook's status",
  { timeout: 7000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const peer = new AgyPeer(
      "rollback-intent",
      loadConfig(() => undefined),
      { cwd },
    );
    deferCleanup(t, () => peer.close());
    await peer.ensureConnected();
    const client = await sender(t, "agy-original-sender");
    assert.equal((await client.send(peer.peerId, { text: "please continue" })).delivered, true);
    const queued = () => peer.executeTool({ action: "status" }, undefined);
    await waitForValue(
      async () =>
        textAt((await queued()).content).includes("Queued inbound messages: 1") ? true : undefined,
      2500,
    );
    const partial = peer.onHookEvent({ hookEventName: "Stop", fullyIdle: false });
    assert.ok(partial.batch);
    partial.batch.rollback();
    partial.onRollback?.();
    assert.equal(peer.currentStatus, "working");
    await waitForValue(
      async () =>
        textAt((await queued()).content).includes("Queued inbound messages: 1") ? true : undefined,
      2500,
    );
    const later = peer.onHookEvent({ hookEventName: "Stop", fullyIdle: true });
    assert.ok(later.batch);
    peer.onHookEvent({ hookEventName: "PreToolUse", toolName: "Read" });
    later.batch.rollback();
    later.onRollback?.();
    assert.equal(peer.currentStatus, "tool: Read");
  },
);

nodeTest(
  "agy hook and MCP root evidence retire earlier main registrations",
  { timeout: 8000 },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const hub = new AgyBridgeHub(
      process.pid,
      loadConfig(() => undefined),
    );
    deferCleanup(t, () => hub.close());
    const socket = text(await hub.start());
    const control = (payload: object) =>
      readLineFromSocket(socket, JSON.stringify({ type: "hook", payload }), 3000);
    for (const source of ["tool", "hook"]) {
      const conversationId = `was-main-${source}`;
      await control({
        hookEventName: "SessionStart",
        conversationId,
        rootConversationId: conversationId,
        cwd,
      });
      const index = agyConversationIndexPath(conversationId);
      assert.equal(fs.existsSync(index), true);
      if (source === "tool") {
        const result = await hub.executeTool(
          { action: "list" },
          { conversationId, rootConversationId: "new-root" },
          undefined,
        );
        assert.equal(result.isError, true);
      } else {
        await control({
          hookEventName: "PreToolUse",
          conversationId,
          rootConversationId: "new-root",
        });
      }
      assert.equal(fs.existsSync(index), false, source);
    }
  },
);
