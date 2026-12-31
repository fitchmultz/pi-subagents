import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  ensureHarnessDaemonRunning,
  isSocketLive,
  parseHubToolResult,
  readLineFromSocket,
  writeJsonLineAndEndAsync,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { InboundQueue } from "../../src/pi-intercom/harness/inbound-queue.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatusWithIdentity,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import { json, readJson, record, text, textAt } from "../support/assertions.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import { waitFor } from "../support/pi-intercom-harnesses.ts";

nodeTest("a failed end callback precedes the socket error and is not a delivery", async () => {
  const socket = new net.Socket();
  const failure = once(socket, "error");
  assert.equal(await writeJsonLineAndEndAsync(socket, { reason: "undelivered" }), false);
  assert.equal(record((await failure)[0])["code"], "ERR_SOCKET_CLOSED");
});

nodeTest("close during owner directory creation leaves no live attachment", async (t) => {
  const create = () =>
    new ExternalAgentOwner({
      owner: "claude-attach-race",
      cwd: () => text(process.env["HOME"]),
      deliverNotice: async () => assert.fail("unexpected delivery"),
    });
  const owner = create();
  mkdirSync(owner.base, { recursive: true });
  const attachment = path.join(owner.base, "attachment.json");
  const paused = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const mkdir = fs.promises.mkdir;
  const held = t.mock.method(fs.promises, "mkdir", async (...args: Parameters<typeof mkdir>) => {
    if (args[0] === owner.base) {
      paused.resolve(undefined);
      await release.promise;
    }
    return await mkdir(...args);
  });
  owner.resumeIfPresent();
  await paused.promise;
  const closing = owner.close();
  release.resolve(undefined);
  await closing;
  held.mock.restore();
  assert.equal(existsSync(attachment), false);
  const replacement = create();
  t.after(() => replacement.close());
  await replacement.runs({ action: "list" });
  assert.equal(record(readJson(attachment))["attached"], true);
  await replacement.close();
  assert.equal(record(readJson(attachment))["attached"], false);
});

nodeTest(
  "isSocketLive and readLineFromSocket use native AbortSignal timeouts and abort propagation",
  async (t) => {
    const dir = mkdtempSync("/tmp/xh-sock-");
    const livePath = path.join(dir, "live.sock");
    const hungPath = path.join(dir, "hung.sock");
    const liveServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end('{"ok":true}\n');
      });
    });
    const hungServer = net.createServer(() => {
      // Intentionally silent to exercise AbortSignal timeout/cancellation.
    });
    t.after(() => {
      liveServer.close();
      hungServer.close();
      rmSync(dir, { recursive: true, force: true });
    });
    liveServer.listen(livePath);
    hungServer.listen(hungPath);
    await Promise.all([once(liveServer, "listening"), once(hungServer, "listening")]);

    assert.equal(await isSocketLive(livePath, 500), true);
    assert.equal(await isSocketLive(path.join(dir, "missing.sock"), 500), false);

    const ok = await readLineFromSocket(livePath, '{"type":"ping"}', 500);
    assert.deepEqual(ok, { connected: true, line: '{"ok":true}' });

    const timedOut = await readLineFromSocket(hungPath, '{"type":"ping"}', 60);
    assert.deepEqual(timedOut, { connected: true });

    const controller = new AbortController();
    controller.abort();
    const aborted = await readLineFromSocket(livePath, '{"type":"ping"}', 500, controller.signal);
    assert.deepEqual(aborted, { connected: false });
  },
);

nodeTest("failed tool-triggered reconnect keeps the scheduled reconnect timer", async (t) => {
  const dir = mkdtempSync(path.join(text(process.env["HOME"]), "reconnect-"));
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
    existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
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
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: dir },
  );
  // A broker started by an earlier test would bypass this fixture's failing executable.
  const previousRuntime = process.env["PI_INTERCOM_RUNTIME_DIR"];
  process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(dir, "ic");
  t.after(async () => {
    try {
      await peer.close();
    } finally {
      if (previousRuntime === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previousRuntime;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  peer.start();
  await waitFor(
    () => (attempts() >= 1 && Reflect.get(peer, "reconnectTimer") !== null ? true : undefined),
    3000,
  );
  await assert.rejects(peer.ensureConnected());
  assert.ok(attempts() >= 2);
  await waitFor(() => (attempts() >= 3 ? true : undefined), 2500);
});

nodeTest("Claude waiter survives Stop suppression and sets working on wake", async (t) => {
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
  const socket = await hub.start();
  assert.ok(socket !== null);
  t.after(() => hub.close());
  const sender = new IntercomClient();
  t.after(() => sender.disconnect());
  const cwd = text(process.env["HOME"]);
  const sessionId = "claude-race-11112222";
  const peerId = externalPeerId("claude", sessionId);
  const hubRequest = async (body: Readonly<Record<string, unknown>>) => {
    const reply = await readLineFromSocket(socket, JSON.stringify(body), 5000);
    return record(json(reply.line ?? "null"));
  };
  const hook = (event: string, extra: Readonly<Record<string, unknown>> = {}) =>
    hubRequest({
      type: "hook",
      harness: "claude",
      payload: { hook_event_name: event, session_id: sessionId, cwd, ...extra },
    });
  const tool = async (args: Readonly<Record<string, unknown>>) =>
    parseHubToolResult(
      await hubRequest({
        type: "tool",
        harness: "claude",
        tool: "intercom",
        args,
        context: { sessionId },
      }),
    );
  const statusText = async () => text((await tool({ action: "status" })).content[0]?.text);

  await hook("SessionStart");
  await sender.connect({ cwd, model: "fixture", status: "idle" }, "claude-race-sender");
  assert.equal((await sender.send(peerId, { text: "Block first stop" })).accepted, true);
  await waitFor(async () =>
    (await statusText()).includes("Queued inbound messages: 1") ? true : undefined,
  );
  const blocked = await hook("Stop");
  assert.equal(blocked["decision"], "block");

  const waiter = net.connect(socket);
  waiter.setEncoding("utf8");
  await once(waiter, "connect");
  t.after(() => waiter.destroy());
  const waiterWake = Promise.withResolvers<Record<string, unknown>>();
  let waiterBuffer = "";
  waiter.on("data", (chunk: string) => {
    waiterBuffer += chunk;
    const newline = waiterBuffer.indexOf("\n");
    if (newline !== -1) {
      waiterWake.resolve(json(waiterBuffer.slice(0, newline)));
      waiterBuffer = waiterBuffer.slice(newline + 1);
    }
  });
  waiter.on("close", () => waiterWake.resolve({ wake: false, closed: true }));
  waiter.write(`${JSON.stringify({ type: "wait_inbound", harness: "claude", sessionId })}\n`);
  await waitFor(async () =>
    (await statusText()).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined,
  );

  assert.deepEqual(await hook("Stop"), {});
  assert.equal((await sender.send(peerId, { text: "Wake after clean stop" })).accepted, true);
  const wake = await waiterWake.promise;
  assert.equal(wake["wake"], true);
  assert.match(text(wake["text"]), /Wake after clean stop/);
  await waitFor(async () =>
    (await sender.listSessions()).find((row) => row.id === peerId && row.status === "working"),
  );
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

nodeTest("readHarnessSubagentsStatusWithIdentity binds fd identity against TOCTOU unlink", (t) => {
  const sessionId = "toctou-status-1234";
  const statusPath = harnessSubagentsStatusPath("claude", sessionId);
  t.after(() => rmSync(statusPath, { force: true }));
  writeHarnessSubagentsStatus("claude", sessionId, {
    version: 1,
    harness: "claude",
    conversationId: sessionId,
    owner: externalPeerId("claude", sessionId),
    mcpPid: 99999999,
    updatedAt: 1000,
    activeCount: 0,
    active: [],
  });
  const readOld = readHarnessSubagentsStatusWithIdentity("claude", sessionId);
  assert.ok(readOld !== undefined);
  // Replace path with a new inode before attempting removal using the old fd identity.
  writeHarnessSubagentsStatus("claude", sessionId, {
    version: 1,
    harness: "claude",
    conversationId: sessionId,
    owner: externalPeerId("claude", sessionId),
    mcpPid: process.pid,
    updatedAt: 2000,
    activeCount: 0,
    active: [],
  });
  removeOwnedEndpoint(readOld.endpoint);
  assert.equal(existsSync(statusPath), true, "replacement inode must survive stale unlink");

  // On POSIX, a FIFO at the status path must be rejected non-blockingly without hanging.
  if (process.platform !== "win32") {
    const fifoId = "fifo-status-1234";
    const fifoPath = harnessSubagentsStatusPath("claude", fifoId);
    rmSync(fifoPath, { force: true });
    execFileSync("mkfifo", [fifoPath]);
    t.after(() => rmSync(fifoPath, { force: true }));
    assert.equal(readHarnessSubagentsStatusWithIdentity("claude", fifoId), undefined);
  }
});

nodeTest(
  "ensureHarnessDaemonRunning aborts early on daemon spawn failure without polling 5s",
  async (t) => {
    const prevRuntime = process.env["PI_INTERCOM_RUNTIME_DIR"];
    const isolatedDir = mkdtempSync(path.join(text(process.env["HOME"]), "spawn-fail-"));
    process.env["PI_INTERCOM_RUNTIME_DIR"] = isolatedDir;
    const origExecPath = process.execPath;
    Object.defineProperty(process, "execPath", {
      value: path.join(isolatedDir, "missing-node"),
      configurable: true,
    });
    t.after(() => {
      Object.defineProperty(process, "execPath", { value: origExecPath, configurable: true });
      if (prevRuntime === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = prevRuntime;
      }
      rmSync(isolatedDir, { recursive: true, force: true });
    });
    const started = performance.now();
    await assert.rejects(ensureHarnessDaemonRunning(), /Failed to spawn/);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `Expected early bailout on spawn error, got ${elapsed}ms`);
  },
);

nodeTest(
  "ExternalHarnessHub keeps Stop suppression across Notification/CwdChanged/PostModelSwitch and handles server errors",
  async (t) => {
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const create = t.mock.method(net, "createServer");
    const setStatusCalls = t.mock.method(ExternalPeer.prototype, "setStatus");
    const socket = await hub.start();
    assert.ok(socket !== null);
    t.after(() => hub.close());
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    const cwd = text(process.env["HOME"]);
    const sessionId = "claude-suppress-keep-1234";
    const peerId = externalPeerId("claude", sessionId);
    const hubRequest = async (body: Readonly<Record<string, unknown>>) => {
      const reply = await readLineFromSocket(socket, JSON.stringify(body), 5000);
      return record(json(reply.line ?? "null"));
    };
    const hook = (event: string, extra: Readonly<Record<string, unknown>> = {}) =>
      hubRequest({
        type: "hook",
        harness: "claude",
        payload: { hook_event_name: event, session_id: sessionId, cwd, ...extra },
      });

    await hook("SessionStart");
    await sender.connect({ cwd, model: "fixture", status: "idle" }, "suppress-sender");
    assert.equal((await sender.send(peerId, { text: "First blocked stop" })).accepted, true);
    await waitFor(async () => {
      const status = parseHubToolResult(
        await hubRequest({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args: { action: "status" },
          context: { sessionId },
        }),
      );
      return text(status.content[0]?.text).includes("Queued inbound messages: 1")
        ? true
        : undefined;
    });
    assert.equal((await hook("Stop"))["decision"], "block");

    // Unrelated hooks must not clear suppressWaitUntil.
    await hook("Notification");
    await hook("CwdChanged", { new_cwd: cwd });
    await hook("PostModelSwitch", { to_model: "claude-opus" });

    // Force peer idle without going through a clearing hook so suppressWaitUntil is the sole guard.
    const capturedPeer = setStatusCalls.mock.calls.at(-1)?.this;
    assert.ok(capturedPeer instanceof ExternalPeer);
    capturedPeer.setStatus("idle");

    // Arm waiter and send a second message while still suppressed; waiter must not wake.
    const statusText = async () =>
      text(
        parseHubToolResult(
          await hubRequest({
            type: "tool",
            harness: "claude",
            tool: "intercom",
            args: { action: "status" },
            context: { sessionId },
          }),
        ).content[0]?.text,
      );
    const waiter = net.connect(socket);
    waiter.setEncoding("utf8");
    await once(waiter, "connect");
    t.after(() => waiter.destroy());
    let wokeEarly = false;
    waiter.on("data", (chunk: string) => {
      if (chunk.includes('"wake":true')) {
        wokeEarly = true;
      }
    });
    waiter.write(`${JSON.stringify({ type: "wait_inbound", harness: "claude", sessionId })}\n`);
    await waitFor(async () =>
      (await statusText()).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined,
    );
    assert.equal((await sender.send(peerId, { text: "Second during suppression" })).accepted, true);
    await waitFor(async () =>
      (await statusText()).includes("Queued inbound messages: 1") ? true : undefined,
    );
    assert.equal(wokeEarly, false, "unrelated hooks must not clear blocked Stop suppression");

    // Post-listen server error closes hub cleanly without crashing.
    const server = create.mock.calls[0]?.result;
    assert.ok(server !== undefined);
    server.emit("error", new Error("synthetic daemon server error"));
    await waitFor(() => (server.listening ? undefined : true), 2000);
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
  "ExternalPeer tracks active operations in canRetireWhenIdle, forgets notice IDs on deliverWake throw, and memoizes close()",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const agentDir = path.join(cwd, ".pi", "agent");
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
    t.after(async () => {
      await peer.close();
      rmSync(ownerBase, { recursive: true, force: true });
    });
    await peer.ensureConnected();
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    await sender.connect({ cwd, model: "fixture", status: "idle" }, "ops-sender");

    assert.equal(peer.canRetireWhenIdle, true);
    const lastCall = sender.last(peer.peerId, {});
    await waitFor(() => (peer.canRetireWhenIdle ? undefined : true), 2000);
    assert.equal(peer.canRetireWhenIdle, false, "in-flight last request must block retirement");
    gate.resolve(undefined);
    await lastCall;
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);

    // Seed a completed child run so deliverAgentNotice fires; rejection must forget key & release hold so retry succeeds.
    const runId = "run-forget-retry-1";
    const runDir = path.join(ownerBase, runId);
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(runDir, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: runId,
      rootId: runId,
      owner: peer.peerId,
      cwd,
      agentDir,
      sdk: cwd,
      entry: path.join(cwd, "entry.js"),
      sessionFile,
      sessionId: "sess-forget-retry-1",
      prompt: "retry notice",
      context: "fresh",
      provider: "test",
      model: "test",
      thinking: "off",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner: peer.peerId,
      status: "completed",
      endedAt: 1001,
    });
    await peer.executeAgentRuns({ action: "list" });
    await waitFor(() => (noticeAttempts >= 1 ? true : undefined), 3000);
    // Re-trigger a scan via runs({ action: "list" }) or waiting for retry poll; once noticeAttempts === 2 the notice is queued.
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
  async (t) => {
    if (process.getuid?.() === 0) {
      return;
    }
    const cwd = text(process.env["HOME"]);
    const agentDir = path.join(cwd, ".pi", "agent");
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
        readLastMessage: (_id, _path, session) => ({
          session,
          entryId: null,
          text: "",
          offset: 0,
          totalLength: 0,
        }),
      },
      { cwd },
    );
    const ownerBase = ownerDirectory(agentDir, peer.peerId);
    t.after(async () => {
      if (existsSync(ownerBase)) {
        chmodSync(ownerBase, 0o700);
      }
      await peer.close();
      rmSync(ownerBase, { recursive: true, force: true });
    });

    mkdirSync(ownerBase, { recursive: true, mode: 0o700 });
    await peer.executeAgentRuns({ action: "list" });

    const runId = "run-delivered-unrecorded-1";
    const runDir = path.join(ownerBase, runId);
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(runDir, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: runId,
      rootId: runId,
      owner: peer.peerId,
      cwd,
      agentDir,
      sdk: cwd,
      entry: path.join(cwd, "entry.js"),
      sessionFile,
      sessionId: "sess-delivered-unrecorded-1",
      prompt: "durable receipt retry",
      context: "fresh",
      provider: "test",
      model: "test",
      thinking: "off",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner: peer.peerId,
      status: "completed",
      endedAt: 1001,
    });

    const receiptsFile = path.join(ownerBase, "claude-receipts.json");
    chmodSync(ownerBase, 0o500);
    try {
      await peer.executeAgentRuns({ action: "list" });
      await waitFor(() => (wakeCalls === 1 ? true : undefined), 3000);
      await delay(50);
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
    const saved = record(json(fs.readFileSync(receiptsFile, "utf8")));
    assert.deepEqual(saved["completions"], [runId]);
    assert.equal(wakeCalls, 1, "receipt retry must not re-deliver the wake");
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);
  },
);
