import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { InboundQueue } from "../../src/pi-intercom/harness/inbound-queue.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { json, record, text, textAt } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import { waitFor } from "../support/pi-intercom-harnesses.ts";

function seedCompletedRun(
  ownerBase: string,
  owner: string,
  cwd: string,
  agentDir: string,
  id: string,
): void {
  const runDir = path.join(ownerBase, id);
  mkdirSync(runDir, { recursive: true });
  const sessionFile = path.join(runDir, "child.jsonl");
  writeFileSync(sessionFile, "");
  const launch: Launch = {
    version: 1,
    id,
    rootId: id,
    owner,
    cwd,
    agentDir,
    sdk: cwd,
    entry: path.join(cwd, "entry.js"),
    sessionFile,
    sessionId: `session-${id}`,
    prompt: "retry notice",
    context: "fresh",
    provider: "test",
    model: "test",
    thinking: "off",
    trusted: true,
    createdAt: 1000,
  };
  write(path.join(runDir, "launch.json"), launch);
  write(path.join(runDir, "result.json"), { id, owner, status: "completed", endedAt: 1001 });
}

nodeTest("a failed connection attempt leaves automatic reconnect available", async (t) => {
  isolatedAgent(t);
  const dir = text(process.env["PI_CODING_AGENT_DIR"]);
  const log = path.join(dir, "attempts.log");
  const script = path.join(dir, "failing-broker.mjs");
  writeFileSync(
    script,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(log)}, "attempt\\n");`,
      "process.exit(1);",
    ].join("\n"),
    { mode: 0o755 },
  );
  const attempts = () =>
    existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
  const config = {
    ...loadConfig(() => undefined),
    brokerCommand: script,
    brokerArgs: [],
  };
  const peer = new ExternalPeer(
    "codex-reconnect-test",
    config,
    {
      harness: "codex",
      wakeStatusNote: () => "fixture",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: () => assert.fail("unexpected history request"),
    },
    { cwd: dir },
  );
  deferCleanup(t, () => peer.close());
  peer.start();
  // Join the startup attempt so it has rejected and scheduled retry before the next call.
  await assert.rejects(peer.ensureConnected());
  await assert.rejects(peer.ensureConnected());
  assert.ok(attempts() >= 2);
  await waitFor(() => (attempts() >= 3 ? true : undefined), 2500);
});

nodeTest(
  "InboundQueue clearEpoch prevents cleared rollback resurrection and releases seenIds",
  () => {
    const queue = new InboundQueue();
    const evicted: string[] = [];
    assert.equal(queue.remember("msg-1"), true);
    queue.enqueue("msg-1", "hello", { onEvict: () => evicted.push("msg-1") });
    const batch = queue.take();
    assert.ok(batch !== undefined);
    queue.clear();
    batch.rollback();
    assert.equal(queue.length, 0);
    assert.equal(queue.hasPending, false);
    assert.deepEqual(evicted, ["msg-1"]);
    assert.equal(
      queue.remember("msg-1"),
      true,
      "evicted ID can be re-accepted after clear+rollback",
    );
  },
);

nodeTest(
  "hook backpressure survives rollback and reconnect without losing accepted mail",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const cwd = text(process.env["HOME"]);
    const peer = (id: string) => {
      const entry = new ExternalPeer(
        id,
        loadConfig(() => undefined),
        {
          harness: "claude",
          wakeStatusNote: () => "fixture",
          deliverWake: async () => ({ ok: false }),
          readLastMessage: () => assert.fail("unexpected history request"),
        },
        { cwd },
      );
      t.after(() => entry.close());
      return entry;
    };
    const target = peer("hook-target");
    const source = peer("hook-source");
    const receiver = await target.ensureConnected();
    assert.ok(receiver instanceof IntercomClient);
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    await sender.connect({ cwd, model: "fixture" }, "regular-sender");
    const messages = Array.from({ length: 64 }, (_, i) => `mail-${i}!`);
    for (const body of messages) {
      assert.equal((await sender.send(target.peerId, { text: body })).accepted, true);
    }
    await waitFor(() => (target.queue.length === messages.length ? true : undefined), 3000);
    const first = target.queue.take();
    assert.ok(first);
    assert.deepEqual(first.text.match(/mail-\d+!/gu), messages);
    const retry = () =>
      source.executeTool(
        { action: "send", to: target.peerId, exact: true, message: "retry!" },
        undefined,
      );
    const refused = await retry();
    assert.equal(refused.isError, true);
    assert.equal(refused.details?.["accepted"], false);
    assert.equal(refused.details["deliveryUnknown"], false);
    assert.match(textAt(refused.content), /queue is full[\s\S]*Retry after/u);
    first.rollback();
    await receiver.disconnect();
    const reconnected = await target.ensureConnected();
    await reconnected.listSessions();
    assert.equal((await retry()).isError, true);
    const second = target.queue.take();
    assert.ok(second);
    assert.equal(second.text, first.text);
    second.commit();
    await reconnected.listSessions();
    assert.notEqual((await retry()).isError, true);
    await waitFor(() => (target.queue.length === 1 ? true : undefined), 3000);
    const last = target.queue.take();
    assert.ok(last);
    assert.deepEqual(last.text.match(/mail-\d+!|retry!/gu), ["retry!"]);
    last.commit();
  },
);

nodeTest(
  "an ExternalPeer waits for in-flight history and retries failed completion delivery",
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    const cwd = text(process.env["HOME"]);
    const agentDir = text(process.env["PI_CODING_AGENT_DIR"]);
    const gate = Promise.withResolvers<undefined>();
    let noticeAttempts = 0;
    const peer = new ExternalPeer(
      "peer-ops-1234",
      loadConfig(() => undefined),
      {
        harness: "claude",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, _text, context) => {
          if (context.isAgentNotice) {
            noticeAttempts += 1;
            if (noticeAttempts === 1) {
              return Promise.reject(new Error("transient notice wake failure"));
            }
          }
          return Promise.resolve({ ok: false, reason: "queued" });
        },
        readLastMessage: async (_id, _path, session) => {
          await gate.promise;
          return { session, entryId: "e1", text: "ok", offset: 0, totalLength: 2 };
        },
      },
      { cwd },
    );
    const ownerBase = ownerDirectory(agentDir, peer.peerId);
    deferCleanup(t, () => peer.close());
    await peer.ensureConnected();
    const sender = new IntercomClient();
    deferCleanup(t, () => sender.disconnect());
    await sender.connect({ cwd, model: "fixture", status: "idle" }, "ops-sender");

    assert.equal(peer.canRetireWhenIdle, true);
    const lastCall = sender.last(peer.peerId, {});
    await waitFor(() => (peer.canRetireWhenIdle ? undefined : true), 2000);
    assert.equal(peer.canRetireWhenIdle, false, "in-flight last request must block retirement");
    gate.resolve(undefined);
    await lastCall;
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);

    seedCompletedRun(ownerBase, peer.peerId, cwd, agentDir, "run-forget-retry-1");
    await peer.executeAgentRuns({ action: "list" });
    await waitFor(() => (peer.queue.length === 1 ? true : undefined), 5000);
    assert.ok(noticeAttempts >= 2);

    // Concurrent close() callers share the same shutdown promise.
    const close1 = peer.close();
    const close2 = peer.close();
    assert.equal(close1, close2);
    await Promise.all([close1, close2]);
  },
);

nodeTest(
  "ExternalPeer retries failed durable receipt writes without re-delivering an already-delivered wake",
  { skip: process.platform === "win32" || process.getuid?.() === 0 },
  async (t) => {
    isolatedAgent(t);
    const cwd = text(process.env["HOME"]);
    const agentDir = text(process.env["PI_CODING_AGENT_DIR"]);
    let wakeCalls = 0;
    const peer = new ExternalPeer(
      "peer-receipt-retry-1234",
      loadConfig(() => undefined),
      {
        harness: "claude",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, _text, context) => {
          if (context.isAgentNotice) {
            wakeCalls += 1;
            return Promise.resolve({ ok: true });
          }
          return Promise.resolve({ ok: false, reason: "queued" });
        },
        readLastMessage: () => assert.fail("unexpected history request"),
      },
      { cwd },
    );
    const ownerBase = ownerDirectory(agentDir, peer.peerId);
    deferCleanup(t, () => peer.close());

    mkdirSync(ownerBase, { recursive: true, mode: 0o700 });
    await peer.executeAgentRuns({ action: "list" });

    const runId = "run-delivered-unrecorded-1";
    seedCompletedRun(ownerBase, peer.peerId, cwd, agentDir, runId);
    const receiptsFile = path.join(ownerBase, "claude-receipts.json");
    chmodSync(ownerBase, 0o500);
    try {
      await peer.executeAgentRuns({ action: "list" });
      const diagnostics = path.join(agentDir, "intercom", "background-errors.log");
      await waitFor(() =>
        existsSync(diagnostics) &&
        readFileSync(diagnostics, "utf8").includes("completion receipt save failed")
          ? true
          : undefined,
      );
      assert.equal(wakeCalls, 1);
      assert.equal(existsSync(receiptsFile), false, "receipt write fails while dir is read-only");
      assert.equal(
        peer.canRetireWhenIdle,
        false,
        "peer must not retire while an unrecorded receipt is pending retry",
      );
    } finally {
      chmodSync(ownerBase, 0o700);
    }

    await waitFor(() => (existsSync(receiptsFile) ? true : undefined), 3000);
    const saved = record(json(readFileSync(receiptsFile, "utf8")));
    assert.deepEqual(saved["completions"], [runId]);
    assert.equal(wakeCalls, 1, "receipt retry must not re-deliver the wake");
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);
  },
);
