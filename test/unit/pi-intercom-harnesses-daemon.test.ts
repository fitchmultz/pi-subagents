import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs, { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  ensureHarnessDaemonRunning,
  isSocketLive,
  parseHubToolResult,
  readLineFromSocket,
  writeJsonLineAndEndAsync,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatusWithIdentity,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import { json, readJson, record, text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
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

async function claudeHub(t: TestContext, sessionId: string) {
  isolatedAgent(t);
  await startBroker(t);
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
  deferCleanup(t, () => hub.close());
  const socket = await hub.start();
  assert.ok(socket !== null);
  const sender = new IntercomClient();
  deferCleanup(t, () => sender.disconnect());
  const cwd = text(process.env["HOME"]);
  const peerId = externalPeerId("claude", sessionId);
  const request = async (body: Readonly<Record<string, unknown>>) => {
    const reply = await readLineFromSocket(socket, JSON.stringify(body), 5000);
    return json(reply.line ?? "null");
  };
  const hook = async (event: string, extra: Readonly<Record<string, unknown>> = {}) =>
    record(
      await request({
        type: "hook",
        harness: "claude",
        payload: { hook_event_name: event, session_id: sessionId, cwd, ...extra },
      }),
    );
  const statusText = async () =>
    text(
      parseHubToolResult(
        await request({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args: { action: "status" },
          context: { sessionId },
        }),
      ).content[0]?.text,
    );
  const waitForStatus = (match: string) =>
    waitFor(async () => ((await statusText()).includes(match) ? true : undefined));
  const send = async (body: string) => {
    assert.equal((await sender.send(peerId, { text: body })).accepted, true);
    await waitForStatus("Queued inbound messages: 1");
  };
  const armWaiter = async () => {
    const waiter = net.connect(socket);
    deferCleanup(t, () => {
      waiter.destroy();
    });
    waiter.setEncoding("utf8");
    const wake = Promise.withResolvers<Record<string, unknown>>();
    let buffer = "";
    waiter.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline !== -1) {
        wake.resolve(record(json(buffer.slice(0, newline))));
      }
    });
    waiter.on("close", () => wake.resolve({ wake: false, closed: true }));
    await once(waiter, "connect");
    waiter.write(`${JSON.stringify({ type: "wait_inbound", harness: "claude", sessionId })}\n`);
    await waitForStatus("Idle wake: Ready (asyncRewake hook)");
    return wake;
  };

  await hook("SessionStart");
  await sender.connect({ cwd, model: "fixture", status: "idle" }, "claude-fixture-sender");
  await send("Block first stop");
  assert.equal((await hook("Stop"))["decision"], "block");
  return { cwd, peerId, sender, hook, send, armWaiter };
}

nodeTest("Claude waiter survives Stop suppression and sets working on wake", async (t) => {
  const { armWaiter, hook, peerId, sender } = await claudeHub(t, "claude-race-11112222");
  const wake = await armWaiter();
  assert.deepEqual(await hook("Stop"), {});
  assert.equal((await sender.send(peerId, { text: "Wake after clean stop" })).accepted, true);
  const reply = await wake.promise;
  assert.equal(reply["wake"], true);
  assert.match(text(reply["text"]), /Wake after clean stop/u);
  await waitFor(async () =>
    (await sender.listSessions()).find((row) => row.id === peerId && row.status === "working"),
  );
});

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
    const create = t.mock.method(net, "createServer");
    const setStatusCalls = t.mock.method(ExternalPeer.prototype, "setStatus");
    const { armWaiter, cwd, hook, send } = await claudeHub(t, "claude-suppress-keep-1234");
    await hook("Notification");
    await hook("CwdChanged", { new_cwd: cwd });
    await hook("PostModelSwitch", { to_model: "claude-opus" });

    // Isolate Stop suppression from the ordinary busy-state guard.
    const capturedPeer = setStatusCalls.mock.calls.at(-1)?.this;
    assert.ok(capturedPeer instanceof ExternalPeer);
    capturedPeer.setStatus("idle");

    const wake = await armWaiter();
    await send("Second during suppression");
    // Closing the server flushes any wake written before the queued message was observed.
    // Post-listen server error closes hub cleanly without crashing.
    const server = create.mock.calls[0]?.result;
    assert.ok(server !== undefined);
    server.emit("error", new Error("synthetic daemon server error"));
    await waitFor(() => (server.listening ? undefined : true), 2000);
    assert.equal((await wake.promise)["wake"], false);
  },
);
