import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { existsSync, mkdirSync, utimesSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { agyWakeFilePath } from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, readJson, record, records, text } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import { shortCodexHome, startCodexDaemon } from "../support/codex-daemon.ts";
import {
  assertExactReply,
  installFakeCodexCli,
  isolateCodexHome,
  isolatedAgent,
  readJsonLines,
  waitFor,
} from "../support/external-harness-fixtures.ts";

isolateCodexHome();

function trustedCodexHome(home: string): void {
  const file = path.join(home, "hooks.json");
  writeFileSync(file, "{}");
  utimesSync(file, 1700000000, 1700000000);
}

async function assertCodexQueued(log: string, threadId: string, message: string): Promise<void> {
  const queued = await waitFor(() => readJsonLines(log)[0]);
  assert.ok(Array.isArray(queued["argv"]));
  assert.deepEqual(queued["argv"].slice(0, 4), ["queue", "--thread", threadId, "--message"]);
  assert.ok(text(queued["argv"][4]).includes(message));
}

// Hold the native push until the test has inspected the uncommitted receipt.
function holdIdlePush(t: TestContext, dir: string, harness: "agy" | "codex", sessionId: string) {
  const log = path.join(dir, "push.jsonl");
  const release = path.join(dir, "release-push");
  const exe = path.join(dir, "push.mjs");
  writeFileSync(
    exe,
    `#!${process.execPath}
import {appendFileSync,existsSync,readFileSync} from "node:fs";
const release=${JSON.stringify(release)};
// Wait for the release file itself, not a possibly coalesced rename notification.
const timer=setInterval(()=>{
  if (existsSync(release)) {
    clearInterval(timer);
    process.exitCode=Number(readFileSync(release,"utf8"));
  }
},20);
appendFileSync(${JSON.stringify(log)},JSON.stringify({argv:process.argv.slice(2)})+"\\n");
`,
    { mode: 0o755 },
  );
  if (harness === "agy") {
    writeFileSync(
      agyWakeFilePath(sessionId),
      [
        "ANTIGRAVITY_LS_ADDRESS=localhost:54321",
        "ANTIGRAVITY_CSRF_TOKEN=fixture",
        `ANTIGRAVITY_AGENTAPI_EXE=${exe}`,
      ].join("\n"),
      { mode: 0o600 },
    );
  } else {
    setTestEnv(t, { PI_INTERCOM_CODEX_EXE: exe });
  }
  return { log, release };
}

for (const mode of [
  "observed",
  "recent",
  "legacy",
  "daemon-idle",
  "daemon-busy",
  "daemon-stop",
] as const) {
  nodeTest(`Codex steering with an active turn: ${mode}`, async (t) => {
    const cwd = isolatedAgent(t);
    const home = shortCodexHome(t);
    const fake = installFakeCodexCli(t, home, {
      active: mode !== "daemon-stop",
      createdAt: mode === "recent" ? 1700000001 : 1600000000,
      delayTitle: mode === "recent",
    });
    if (mode === "legacy" || mode === "recent") {
      trustedCodexHome(home);
    }
    const daemonMode = mode === "daemon-stop" ? "stopping" : "active";
    const daemon = mode.startsWith("daemon-")
      ? await startCodexDaemon(t, home, daemonMode)
      : undefined;
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const socket = await hub.start();
    assert.ok(socket !== null);
    deferCleanup(t, () => hub.close());
    const sender = new IntercomClient();
    deferCleanup(t, () => sender.disconnect());
    const threadId = `thread-${mode}`;
    const target = externalPeerId("codex", threadId);
    const request = async (body: Record<string, unknown>) => {
      const reply = await readLineFromSocket(
        socket,
        JSON.stringify({ harness: "codex", ...body }),
        5000,
      );
      return json(text(reply.line));
    };
    const hook = (event: string) =>
      request({
        type: "hook",
        codexHome: home,
        payload: { hook_event_name: event, session_id: threadId, cwd },
      });
    const status = () =>
      request({
        type: "tool",
        tool: "intercom",
        args: { action: "status" },
        context: { threadId, cwd, codexHome: home },
      });
    if (mode === "observed" || daemon) {
      await hook("SessionStart");
    } else {
      assert.match(JSON.stringify(await status()), /install-hooks\.js/);
    }
    await sender.connect({ cwd, model: "fixture" }, `sender-${mode}`);
    const presence = (expected: string, waitForTitle = daemon === undefined) =>
      waitFor(async () =>
        (await sender.listSessions()).find(
          (row) =>
            row.id === target &&
            (!waitForTitle || row.name === "Codex Builder") &&
            row.status === expected,
        ),
      );
    const initial = await presence("idle", daemon === undefined && mode !== "recent");
    if (mode === "recent") {
      assert.notEqual(initial.name, "Codex Builder", "deliver before the background title arrives");
    }
    if (mode === "daemon-busy" || mode === "daemon-stop") {
      await hook("PreModelRequest");
      await presence("thinking");
    }
    const message = `Steering for ${mode}`;
    assert.equal((await sender.send(target, { text: message })).accepted, true);
    if (mode === "daemon-stop") {
      assert.ok(daemon);
      await waitFor(() => daemon.calls.find((rpc) => rpc["method"] === "thread/read"));
      assert.deepEqual(await hook("Stop"), {});
      await presence("idle");
      daemon.releaseRead();
      await daemon.closed;
      assert.deepEqual(daemon.pongs, ["hello"]);
      await assertCodexQueued(fake.log, threadId, message);
      assert.deepEqual(await hook("PreToolUse"), {});
      return;
    }
    if (mode === "legacy") {
      await assertCodexQueued(fake.log, threadId, message);
      return;
    }
    if (daemon) {
      const call = await waitFor(() => daemon.calls.find((rpc) => rpc["method"] === "turn/steer"));
      await daemon.closed;
      const params = record(call["params"]);
      assert.equal(params["threadId"], threadId);
      assert.equal(params["expectedTurnId"], "current");
      assert.match(JSON.stringify(params["input"]), /Steering for daemon/);
      assert.deepEqual(await hook("PostToolUse"), {});
    } else {
      await presence("working");
      const event = mode === "observed" ? "PreToolUse" : "PostToolUse";
      const context = record((await hook(event))["hookSpecificOutput"]);
      assert.equal(context["hookEventName"], event);
      assert.ok(text(context["additionalContext"]).includes(message));
      assert.deepEqual(await hook("Stop"), {});
      await presence("idle");
      assert.match(JSON.stringify(await status()), /steering hooks active/);
      await presence("working");
    }
    assert.deepEqual(readJsonLines(fake.log), []);
  });
}

for (const [harness, recovery] of [
  ["agy", "hook"],
  ["claude", "hook"],
  ["codex", "hook"],
  ["agy", "push"],
  ["codex", "push"],
] as const) {
  nodeTest(
    `${harness} recovers a failed Stop through ${recovery} and commits the child receipt once`,
    async (t) => {
      const agentDir = isolatedAgent(t);
      if (harness === "codex") {
        installFakeCodexCli(t, agentDir);
      }
      const sessionId = `conv-rollback-${harness}`;
      const owner = externalPeerId(harness, sessionId);
      const base = ownerDirectory(agentDir, owner);
      const launch = { ...usageLaunch(path.join(agentDir, "child.jsonl")), owner };
      const dir = path.join(base, launch.id);
      mkdirSync(dir, { recursive: true });
      writeFileSync(launch.sessionFile, "");
      write(path.join(dir, "launch.json"), launch);
      write(path.join(dir, "result.json"), {
        id: launch.id,
        owner,
        status: "completed",
        endedAt: 2,
      });
      writeFileSync(path.join(dir, "output.txt"), "RETRY_HOOK_BATCH");
      const receipts = path.join(base, `${harness}-receipts.json`);
      const hub = harness === "agy" ? new AgyBridgeHub(process.pid) : new ExternalHarnessHub();
      const socketPath = await hub.start();
      assert.ok(socketPath !== null);
      deferCleanup(t, () => hub.close());
      const request = async (value: unknown) => {
        const reply = await readLineFromSocket(socketPath, JSON.stringify(value), 5000);
        assert.equal(reply.connected, true);
        return reply.line === undefined ? undefined : record(json(reply.line));
      };
      const hook = (event: string) =>
        request({
          type: "hook",
          harness,
          payload:
            harness === "agy"
              ? { conversationId: sessionId, hookEventName: event, cwd: agentDir }
              : { session_id: sessionId, hook_event_name: event, cwd: agentDir },
        });
      await hook(harness === "codex" ? "PreModelRequest" : "SessionStart");
      const queued = async () => {
        const status =
          hub instanceof AgyBridgeHub
            ? await hub.executeTool({ action: "status" }, { conversationId: sessionId }, undefined)
            : (
                await request({
                  type: "tool",
                  harness,
                  tool: "intercom",
                  args: { action: "status" },
                  context: { sessionId },
                })
              )?.["result"];
        return JSON.stringify(status).includes("Queued inbound messages: 1") ? true : undefined;
      };
      await waitFor(queued);
      const observer = new IntercomClient();
      deferCleanup(t, () => observer.disconnect());
      await observer.connect({ cwd: agentDir, model: "fixture" }, "rollback-observer");
      const push =
        harness === "codex" || (harness === "agy" && recovery === "push")
          ? holdIdlePush(t, agentDir, harness, sessionId)
          : undefined;
      // Fail at the Writable boundary, after the real hub has serialized its admitted batch.
      const accepted = channel("net.server.socket");
      let failures = 0;
      const disconnect = (message: unknown) => {
        const { socket } = record(message);
        assert.ok(socket instanceof net.Socket);
        const writeChunk = socket._write.bind(socket);
        t.mock.method(
          socket,
          "_write",
          (chunk: Buffer, encoding: BufferEncoding, done: (error?: Error | null) => void) => {
            if (chunk.includes("RETRY_HOOK_BATCH")) {
              failures++;
              done(new Error("hook disconnected"));
              return;
            }
            writeChunk(chunk, encoding, done);
          },
        );
      };
      accepted.subscribe(disconnect);
      let failed;
      try {
        failed = await hook("Stop");
      } finally {
        accepted.unsubscribe(disconnect);
      }
      assert.equal(failures, 1);
      assert.equal(failed, undefined);
      await waitFor(async () =>
        (await observer.listSessions()).find((row) => row.id === owner && row.status === "idle"),
      );
      if (push) {
        const attempt = await waitFor(() => readJsonLines(push.log)[0], 3000);
        const argv = attempt["argv"];
        assert.ok(Array.isArray(argv));
        assert.equal(argv[0], harness === "agy" ? "agentapi" : "queue");
        assert.ok(argv.includes(sessionId));
        assert.equal(text(argv.at(-1)).split("RETRY_HOOK_BATCH").length, 2);
        assert.equal(existsSync(receipts), false);
        write(push.release, recovery === "push" ? 0 : 1);
      }
      if (recovery === "hook") {
        await waitFor(queued);
        assert.equal(existsSync(receipts), false);
        const next = await hook("Stop");
        assert.equal(next?.["decision"], harness === "agy" ? "continue" : "block");
        assert.equal(text(next["reason"]).split("RETRY_HOOK_BATCH").length, 2);
      }
      await waitFor(() => (existsSync(receipts) ? true : undefined));
      assert.deepEqual(record(readJson(receipts))["completions"], [launch.id]);
      if (push) {
        assert.equal(readJsonLines(push.log).length, 1);
      }
      assert.deepEqual(await hook("Stop"), {});
    },
  );
}

nodeTest("registered peers with historical journal IDs get exact MCP replies", async (t) => {
  const cwd = isolatedAgent(t);
  const config = loadConfig(() => undefined);
  const { peer } = createManagedClaudePeer(config, "reply-ids", { cwd });
  deferCleanup(t, () => peer.close());
  await peer.ensureConnected();
  const sender = new IntercomClient();
  deferCleanup(t, () => sender.disconnect());
  for (const id of ["subagent-control", "subagent-result"]) {
    await sender.connect({ name: "reviewer", cwd, model: "fixture" }, id);
    assert.equal((await sender.send(peer.peerId, { text: "Review this." })).delivered, true);
    const batch = await waitFor(() => peer.queue.take());
    assertExactReply(batch.text, id);
    batch.commit();
    await sender.disconnect();
  }
});

nodeTest("Claude pins cannot splice replies across a recreated peer", async (t) => {
  const cwd = isolatedAgent(t);
  const config = loadConfig(() => undefined);
  const makePeer = () => createManagedClaudePeer(config, "pin-generation", { cwd }).peer;
  const first = makePeer();
  deferCleanup(t, () => first.close());
  await first.ensureConnected();
  const reader = new IntercomClient();
  const left = once(reader, "session_left");
  deferCleanup(t, () => reader.disconnect());
  await reader.connect({ cwd, model: "fixture" }, "pin-reader");
  first.recordCompletedReply("old answer");
  const page = await reader.last(first.peerId, { limit: 3 });
  assert.ok(!("error" in page) && page.entryId !== null && page.nextOffset !== undefined);
  assert.equal(page.text, "old");
  await first.close();
  assert.deepEqual(await left, [first.peerId]);
  const second = makePeer();
  deferCleanup(t, () => second.close());
  second.recordCompletedReply("new response");
  assert.equal((await second.ensureConnected()).sessionId, first.peerId);
  const stale = await reader.last(second.peerId, {
    entryId: page.entryId,
    offset: page.nextOffset,
  });
  assert.ok("error" in stale, JSON.stringify(stale));
  assert.match(stale.error, /not cached/);
  assert.equal(record(await reader.last(second.peerId))["text"], "new response");
});

nodeTest(
  "external last recognizes a configured remote suffix even without a local device",
  async (t) => {
    const cwd = isolatedAgent(t);
    const config = { ...loadConfig(() => undefined), device: undefined, otherDevices: ["there"] };
    const { peer } = createManagedClaudePeer(config, "remote-only", { cwd });
    deferCleanup(t, () => peer.close());
    const active = await peer.ensureConnected();
    const reads = t.mock.method(active, "last");
    const result = await peer.executeTool({ action: "last", to: "worker@THERE" }, undefined);
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /No devices are configured\. Set "device"/u);
    assert.equal(reads.mock.callCount(), 0);
  },
);

nodeTest("external tools abort local sends during resolution", async (t) => {
  const cwd = isolatedAgent(t);
  const config = { ...loadConfig(() => undefined), device: "here", otherDevices: ["there"] };
  const { peer } = createManagedClaudePeer(config, "tool-abort", { cwd });
  deferCleanup(t, () => peer.close());
  const active = await peer.ensureConnected();
  const cancelled = await peer.executeTool(
    { action: "send", to: "someone", message: "cancelled" },
    AbortSignal.abort(),
  );
  assert.equal(cancelled.details?.["accepted"], false);
  const abort = new AbortController();
  const list = active.listSessions.bind(active);
  t.mock.method(active, "listSessions", async () => {
    const sessions = await list();
    abort.abort();
    return sessions;
  });
  const sends = t.mock.method(active, "send");
  const result = await peer.executeTool(
    { action: "send", to: "worker", message: "do not send" },
    abort.signal,
  );
  assert.equal(result.isError, true);
  assert.equal(result.details?.["accepted"], false);
  assert.equal(sends.mock.callCount(), 0);
});

for (const action of ["send", "last"] as const) {
  nodeTest(
    `an external scalar ${action} cannot follow a name that appeared after lookup`,
    async (t) => {
      const cwd = isolatedAgent(t);
      const { peer } = createManagedClaudePeer(
        { ...loadConfig(() => undefined), device: "here" },
        `late-local-${action}`,
        { cwd },
      );
      deferCleanup(t, () => peer.close());
      const active = await peer.ensureConnected();
      const target = new IntercomClient();
      deferCleanup(t, () => target.disconnect());
      const name = "late-local-peer";
      const id = "late-local-id";
      const received: string[] = [];
      target.on("message", (_from, message: unknown) =>
        received.push(text(record(record(message)["content"])["text"])),
      );
      const page = "A real page from the late peer.";
      const reads: string[] = [];
      target.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
        reads.push(requestId);
        target.respondLast(requestId, {
          session: { id, name, cwd, model: "fixture" },
          entryId: "late-page",
          text: page,
          offset: 0,
          totalLength: page.length,
        });
      });
      const list = active.listSessions.bind(active);
      const lookup = t.mock.method(active, "listSessions", async (filter?: string) => {
        assert.equal(filter, name);
        const snapshot = await list(filter);
        assert.deepEqual(snapshot, []);
        await target.connect({ name, cwd, model: "fixture" }, id);
        assert.ok((await list(filter)).some((row) => row.id === id));
        return snapshot;
      });
      const run = (message: string) =>
        peer.executeTool(
          { action, to: name, ...(action === "send" ? { message } : {}) },
          undefined,
        );
      const missed = await run("The recipient was absent from the lookup.");
      assert.equal(missed.isError, true, JSON.stringify(missed));
      assert.equal(lookup.mock.callCount(), 1);
      lookup.mock.restore();

      if (action === "last") {
        assert.equal(missed.content[0]?.text, "Session not found");
        assert.deepEqual(reads, []);
        const read = await run("The recipient is now known.");
        assert.equal(read.details?.["text"], page);
        assert.equal(reads.length, 1);
        return;
      }
      assert.equal(missed.details?.["accepted"], false);
      assert.equal(missed.details["deliveryUnknown"], false);
      const sent = await run("The recipient is now known.");
      assert.equal(sent.details?.["recipient"], id);
      await waitFor(() => (received.length > 0 ? received : undefined));
      assert.deepEqual(received, ["The recipient is now known."]);
    },
  );
}

nodeTest(
  "external local send and last batches resolve all recipients from one broker list",
  async (t) => {
    const cwd = isolatedAgent(t);
    const config = { ...loadConfig(() => undefined), device: "here" };
    const { peer } = createManagedClaudePeer(config, "local-batch", { cwd });
    deferCleanup(t, () => peer.close());
    const active = await peer.ensureConnected();
    const names = ["local-batch-first", "local-batch-second"] as const;
    const delivered = [];
    for (const name of names) {
      const client = new IntercomClient();
      deferCleanup(t, () => client.disconnect());
      client.on("last_request", ({ requestId }: ReturnType<typeof lastRequest>) => {
        client.respondLast(requestId, {
          session: { id: text(client.sessionId), name, cwd, model: "fixture" },
          entryId: `entry-${name}`,
          text: name,
          offset: 0,
          totalLength: name.length,
        });
      });
      await client.connect({ name, cwd, model: "fixture" }, `${name}-id`);
      delivered.push(once(client, "message"));
    }
    const snapshots = t.mock.method(active, "discoverSessions");
    const lookups = t.mock.method(active, "listSessions");
    const to = [...names, `${names[0]}-id@here`];
    const { signal } = new AbortController();
    const sent = await peer.executeTool({ action: "send", to, message: "One snapshot" }, signal);
    assert.deepEqual(
      records(sent.details?.["results"]).map(({ to: name, isError, details }) => [
        name,
        isError,
        record(details)["recipient"],
      ]),
      names.map((name) => [name, false, `${name}-id`]),
    );
    await Promise.all(delivered);
    assert.equal(snapshots.mock.callCount(), 1);
    assert.equal(snapshots.mock.calls[0]?.arguments[0]?.signal, signal);

    const read = await peer.executeTool({ action: "last", to }, undefined);
    assert.deepEqual(
      records(read.details?.["results"]).map(({ details }) => record(details)["text"]),
      names,
    );
    assert.equal(snapshots.mock.callCount(), 2);
    assert.equal(lookups.mock.callCount(), 0);

    const single = await peer.executeTool({ action: "last", to: [names[0]] }, undefined);
    assert.equal(single.isError, false);
    assert.equal(snapshots.mock.callCount(), 2);
    assert.deepEqual(
      lookups.mock.calls.map(({ arguments: [target] }) => target),
      [names[0]],
    );
  },
);
