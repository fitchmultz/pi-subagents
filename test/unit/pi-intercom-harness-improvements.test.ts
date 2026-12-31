import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, readJson, record, records, text, textAt } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { isolatedAgent, preloadFlags, startBroker } from "../support/pi-intercom-broker.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { readPaneConversationId, runAgyObserveCli } from "../../src/pi-intercom/agy/observe-cli.ts";
import {
  agyConversationIndexPath,
  agyWakeFilePath,
  pruneStaleAgyFiles,
  readConversationIndex,
  readWakeCredentials,
} from "../../src/pi-intercom/agy/paths.ts";
import { AgyPeer } from "../../src/pi-intercom/agy/peer.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import {
  agyControlSocketPath,
  harnessControlSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { CodexAppServerPool, withCodexAppServer } from "../../src/pi-intercom/codex/app-server.ts";
import { installCodexHooks } from "../../src/pi-intercom/codex/install-hooks.ts";
import { sendViaCodexQueue } from "../../src/pi-intercom/codex/wake.ts";
import { intercomConfigPath, loadConfig } from "../../src/pi-intercom/config.ts";
import {
  ExternalAgentOwner,
  type ExternalNoticeDeliverer,
} from "../../src/pi-intercom/harness/agent-runs.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  ensureHarnessDaemonRunning,
  parseHubToolResult,
  readLineFromSocket,
  sendHubRequest,
  waitHubInbound,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { scanLinesFromTail, scanRangeFromTail } from "../../src/pi-intercom/harness/delivery.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import {
  harnessSubagentsStatusPath,
  isPidDead,
  listHarnessSubagentsStatuses,
  preparePrivateDir,
  readHarnessSubagentsStatus,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer, type ExternalPeerAdapter } from "../../src/pi-intercom/harness/peer.ts";
import type { WakeDeliveryResult } from "../../src/pi-intercom/harness/types.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";

const cwd = text(process.env["HOME"]);
const config = loadConfig(() => undefined);
const sourceRoot = new URL("../../src/pi-intercom/", import.meta.url);

function script(harness: string, filename: string): string {
  return fileURLToPath(new URL(`${harness}/${filename}.ts`, sourceRoot));
}

function fixture(t: TestContext): string {
  const dir = fs.mkdtempSync(path.join(cwd, "b6-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function executable(t: TestContext, code: string): string {
  const exe = path.join(fixture(t), "fake-codex");
  fs.writeFileSync(exe, `#!${process.execPath}\n${code}\n`, { mode: 0o700 });
  return exe;
}

function child(t: TestContext, args: string[]) {
  const proc = spawn(process.execPath, args, { stdio: ["pipe", "pipe", "pipe"] });
  proc.stdin.on("error", () => {
    // Test input may outlive a deliberately closed child.
  });
  proc.stderr.resume();
  const closed = once(proc, "close");
  t.after(async () => {
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.kill("SIGKILL");
    }
    await closed;
  });
  return { proc, closed };
}

function clockedMcp(t: TestContext, directory: string, harness: string) {
  const clock = path.join(directory, `${harness}-clock`);
  const ticked = `${clock}-ticked`;
  fs.writeFileSync(clock, "0");
  const proc = child(t, [
    ...preloadFlags(`
import { readFileSync, watchFile, writeFileSync } from "node:fs";
delete process.env.PI_CODING_AGENT_DIR;
const clock = ${JSON.stringify(clock)};
const deadlines = new Map();
const timeout = AbortSignal.timeout.bind(AbortSignal);
AbortSignal.timeout = (ms) => {
  if (ms < 120_000) return timeout(ms);
  const controller = new AbortController();
  deadlines.set(controller, ms);
  return controller.signal;
};
watchFile(clock, { interval: 5, persistent: false }, () => {
  const elapsed = Number(readFileSync(clock));
  for (const [controller, ms] of deadlines) {
    if (elapsed >= ms) controller.abort(new DOMException("Elapsed", "TimeoutError"));
  }
  setImmediate(() => writeFileSync(${JSON.stringify(ticked)}, String(elapsed)));
});
`),
    script(harness, "mcp-server"),
  ]);
  return {
    ...proc,
    tick: async (elapsed: number) => {
      fs.writeFileSync(`${clock}.next`, String(elapsed));
      fs.renameSync(`${clock}.next`, clock);
      await waitForValue(() =>
        fs.existsSync(ticked) && fs.readFileSync(ticked, "utf8") === String(elapsed)
          ? true
          : undefined,
      );
    },
  };
}

async function controlServer(
  t: TestContext,
  socketPath: string,
  handle: (socket: net.Socket, input: Readonly<Record<string, unknown>>) => void,
): Promise<void> {
  const active = new Set<net.Socket>();
  fs.mkdirSync(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  const server = net.createServer((socket) => {
    active.add(socket);
    socket.on("error", () => {
      // The reader closes when it reaches its input cap.
    });
    socket.on("close", () => active.delete(socket));
    const rl = createInterface({ input: socket });
    rl.once("line", (line) => {
      rl.close();
      handle(socket, json(line));
    });
  });
  t.after(async () => {
    for (const socket of active) {
      socket.destroy();
    }
    await server[Symbol.asyncDispose]();
  });
  server.listen(socketPath);
  await once(server, "listening");
}

function rpc(method: string, id: number, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
}

function makePeer(
  t: TestContext,
  id: string,
  deliverWake: ExternalPeerAdapter["deliverWake"],
  initialCwd = cwd,
) {
  const peer = new ExternalPeer(
    id,
    config,
    {
      harness: "claude",
      wakeStatusNote: () => "fixture",
      deliverWake,
      readLastMessage: () => assert.fail("unexpected history request"),
    },
    { cwd: initialCwd },
  );
  t.after(() => peer.close());
  return peer;
}

async function sender(t: TestContext, id: string): Promise<IntercomClient> {
  const client = new IntercomClient();
  t.after(() => client.disconnect());
  await client.connect({ cwd, model: "fixture" }, id);
  return client;
}

nodeTest(
  "stdio MCP rejects invalid envelopes, skips notifications, and recovers after an oversized line",
  { timeout: 7000 },
  async (t) => {
    const { proc, closed } = child(t, [script("claude", "mcp-server")]);
    const responses: Record<string, unknown>[] = [];
    const lines = createInterface({ input: proc.stdout });
    lines.on("line", (line) => responses.push(json(line)));
    proc.stdin.write(
      [
        "[]",
        '{"jsonrpc":"1.0","id":2,"method":"ping"}',
        '{"jsonrpc":"2.0","id":[],"method":"ping"}',
        '{"jsonrpc":"2.0","id":"bad-params","method":"ping","params":[]}',
        '{"jsonrpc":"2.0","id":4,"method":42}',
        '{"jsonrpc":"2.0","method":"ping"}',
      ].join("\n") + "\n",
    );
    proc.stdin.write("x".repeat(17 * 1024 * 1024) + "\n");
    proc.stdin.end(rpc("ping", 7));
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(
      responses.map((response) => response["id"]),
      [null, 2, null, "bad-params", 4, null, 7],
    );
    assert.deepEqual(
      responses.slice(0, 6).map((response) => record(response["error"])["code"]),
      Array(6).fill(-32600),
    );
    assert.deepEqual(responses.at(-1)?.["result"], {});
  },
);

nodeTest(
  "Claude and Codex MCP stop on a match and keep exhaustive list deadlines",
  { timeout: 18_000 },
  async (t) => {
    isolatedAgent(t);
    const configPath = intercomConfigPath();
    const directory = path.dirname(configPath);
    const listTimeoutMs = 150_000;
    fs.mkdirSync(directory);
    fs.writeFileSync(
      configPath,
      JSON.stringify({ device: "home", otherDevices: ["fast", "slow"], listTimeoutMs }),
    );
    const previousPath = process.env["PATH"];
    const previousCodex = process.env["PI_INTERCOM_CODEX_EXE"];
    const fast = path.join(directory, "fast");
    const slow = path.join(directory, "slow");
    fs.writeFileSync(
      path.join(directory, "ssh"),
      `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const device = process.argv.at(-2);
console.log("");
if (JSON.parse(readFileSync(0, "utf8")).command !== "list") process.exit(1);
writeFileSync(device === "fast" ? ${JSON.stringify(fast)} : ${JSON.stringify(slow)}, String(process.pid));
if (device === "fast") {
  const check = setInterval(() => {
    if (!existsSync(${JSON.stringify(slow)})) return;
    clearInterval(check);
    console.log(JSON.stringify({ version: 1, now: Date.now(), sessions: [
      { id: "healthy-fixture", name: "Healthy", cwd: "/fixture", model: "fixture" },
    ] }));
  }, 15);
}
if (device === "slow") setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    process.env["PATH"] = `${directory}${path.delimiter}${previousPath ?? ""}`;
    process.env["PI_INTERCOM_CODEX_EXE"] = path.join(directory, "no-codex");
    deferCleanup(t, () => {
      if (previousPath === undefined) {
        delete process.env["PATH"];
      } else {
        process.env["PATH"] = previousPath;
      }
      if (previousCodex === undefined) {
        delete process.env["PI_INTERCOM_CODEX_EXE"];
      } else {
        process.env["PI_INTERCOM_CODEX_EXE"] = previousCodex;
      }
    });
    await startBroker(t);
    const hub = new ExternalHarnessHub();
    deferCleanup(t, () => hub.close());
    assert.notEqual(await hub.start(), null);

    let peerDeadline = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    t.mock.method(AbortSignal, "timeout", (ms: number) =>
      ms === listTimeoutMs ? peerDeadline.signal : timeout(ms),
    );
    const observedPid = (file: string) =>
      waitForValue(() => {
        const pid = fs.existsSync(file) ? Number(fs.readFileSync(file)) : 0;
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
      });

    for (const harness of ["claude", "codex"]) {
      await t.test(harness, async (test) => {
        peerDeadline = new AbortController();
        fs.rmSync(fast, { force: true });
        fs.rmSync(slow, { force: true });
        const { proc, closed, tick } = clockedMcp(test, directory, harness);
        const lines = createInterface({ input: proc.stdout });
        const responses = new Map<unknown, Record<string, unknown>>();
        lines.on("line", (line) => {
          const response = json(line);
          responses.set(response["id"], response);
        });
        const list = (id: number, device: string, firstMatch?: boolean) =>
          proc.stdin.write(
            rpc("tools/call", id, {
              name: "intercom",
              arguments: { action: "list", device, firstMatch },
              _meta: { "claudecode/sessionId": "roster-claude", threadId: "roster-codex" },
            }),
          );
        const result = async (id: number) =>
          textAt(record((await waitForValue(() => responses.get(id)))["result"])["content"]);

        list(1, "all", true);
        const early = record((await waitForValue(() => responses.get(1)))["result"]);
        assert.match(
          textAt(early["content"]),
          /\(healthy-fixture@fast\)[\s\S]*Skipped devices.*slow/u,
        );
        assert.deepEqual(record(early["structuredContent"])["skippedDevices"], ["slow"]);
        assert.ok(isPidDead(await observedPid(slow)));
        fs.rmSync(fast);
        fs.rmSync(slow);

        list(2, "all");
        await observedPid(slow);
        const fastPid = await observedPid(fast);
        await waitForValue(() => (isPidDead(fastPid) ? true : undefined));
        await tick(120_000);
        peerDeadline.abort(new DOMException("Elapsed", "TimeoutError"));
        const roster = await result(2);
        assert.match(roster, /Healthy@fast/u);
        assert.match(roster, /slow:\*\* not listed: timed out after 150000 ms/u);
        assert.ok(isPidDead(await observedPid(slow)));

        fs.rmSync(slow);
        peerDeadline = new AbortController();
        list(3, "all");
        const pid = await observedPid(slow);
        proc.stdin.write(
          `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 3 } })}\n`,
        );
        await waitForValue(() => (isPidDead(pid) ? true : undefined));
        proc.stdin.end();
        assert.deepEqual(await closed, [0, null]);
        assert.equal(responses.has(3), false);
        fs.rmSync(slow);
      });
    }
  },
);

nodeTest(
  "stdio MCP keeps the all-device list budget across a hub update",
  { timeout: 12_000 },
  async (t) => {
    const cases = [
      { announcement: undefined, elapsed: 162_000 },
      { announcement: 160_000, elapsed: 162_000 },
      { announcement: 165_000, elapsed: 162_000 },
      { announcement: 185_000, elapsed: 172_000 },
    ];
    for (const harness of ["claude", "codex"]) {
      for (const { announcement, elapsed } of cases) {
        await t.test(`${harness}: ${announcement ?? "retained hub"}`, async (test) => {
          isolatedAgent(test);
          const ready = Promise.withResolvers<net.Socket>();
          const requests: unknown[] = [];
          await controlServer(test, harnessControlSocketPath(), (socket, request) => {
            requests.push(request["type"]);
            if (request["type"] === "ping") {
              socket.end('{"ok":true,"listTimeoutMs":150000}\n');
            } else if (request["type"] === "tool") {
              if (announcement !== undefined) {
                socket.write(`${JSON.stringify({ toolTimeoutMs: announcement })}\n`);
              }
              ready.resolve(socket);
            } else {
              socket.end("{}\n");
            }
          });
          const { proc, closed, tick } = clockedMcp(test, fixture(test), harness);
          const lines = createInterface({ input: proc.stdout });
          const response = once(lines, "line");
          proc.stdin.write(
            rpc("tools/call", 1, {
              name: "intercom",
              arguments: { action: "list", device: "all" },
            }),
          );

          const socket = await ready.promise;
          // Past the timer that would apply if the adapter used the wrong budget.
          await tick(elapsed);
          const content = [{ type: "text", text: "Available peer: Fixture@remote" }];
          socket.end(`${JSON.stringify({ result: { content } })}\n`);
          assert.deepEqual(json(text((await response)[0]))["result"], { content });
          proc.stdin.end();
          assert.deepEqual(await closed, [0, null]);
          assert.deepEqual(requests, ["ping", "tool", "mcp_detach"]);
        });
      }
    }
  },
);

nodeTest(
  "Claude and Codex MCP retain local batch acknowledgements and pages beyond 120 seconds",
  { timeout: 18_000 },
  async (t) => {
    isolatedAgent(t);
    const configPath = intercomConfigPath();
    const directory = path.dirname(configPath);
    fs.mkdirSync(directory);
    fs.writeFileSync(
      configPath,
      JSON.stringify({ listTimeoutMs: 150_000, sendTimeoutMs: 155_000 }),
    );
    const previousCodex = process.env["PI_INTERCOM_CODEX_EXE"];
    process.env["PI_INTERCOM_CODEX_EXE"] = path.join(directory, "no-codex");
    deferCleanup(t, () => {
      if (previousCodex === undefined) {
        delete process.env["PI_INTERCOM_CODEX_EXE"];
      } else {
        process.env["PI_INTERCOM_CODEX_EXE"] = previousCodex;
      }
    });
    const release = path.join(directory, "release-send");
    await startBroker(
      t,
      undefined,
      preloadFlags(`
import { existsSync } from "node:fs";
import { Socket } from "node:net";
const write = Socket.prototype.write;
Socket.prototype.write = function (data, ...args) {
  if (Buffer.isBuffer(data) && data.subarray(4).toString().startsWith('{"type":"delivered"')) {
    const pending = setInterval(() => {
      if (!existsSync(${JSON.stringify(release)})) return;
      clearInterval(pending);
      write.call(this, data, ...args);
    }, 5);
    pending.unref();
    return true;
  }
  return write.call(this, data, ...args);
};
`),
    );
    const hub = new ExternalHarnessHub();
    deferCleanup(t, () => hub.close());
    assert.notEqual(await hub.start(), null);
    const peers = ["receipt-peer-first", "receipt-peer-second"];
    const recipients: IntercomClient[] = [];
    for (const [index, id] of peers.entries()) {
      const client = new IntercomClient();
      // Announce history availability at registration. Each read waits for the test to reply.
      client.on("last_request", () => {});
      deferCleanup(t, () => client.disconnect());
      await client.connect({ cwd, model: "fixture", name: `Worker ${index}` }, id);
      recipients.push(client);
    }
    const targets = ["Worker 0", "Worker 1", "missing-fixture"];

    for (const harness of ["claude", "codex"]) {
      await t.test(harness, async (test) => {
        const { proc, closed, tick } = clockedMcp(test, directory, harness);
        const lines = createInterface({ input: proc.stdout });
        const call = async (id: number, args: unknown) => {
          const response = once(lines, "line");
          proc.stdin.write(
            rpc("tools/call", id, {
              name: "intercom",
              arguments: args,
              _meta: { "claudecode/sessionId": "receipt-claude", threadId: "receipt-codex" },
            }),
          );
          const message = json(text((await response)[0]));
          assert.equal(message["id"], id);
          return record(message["result"]);
        };
        const roster = await call(1, { action: "list" });
        assert.match(textAt(roster["content"]), /Worker 0/u);
        assert.equal(roster["structuredContent"], undefined);

        fs.rmSync(release, { force: true });
        const inbox = recipients.map((recipient) => once(recipient, "message"));
        const sending = call(2, { action: "send", to: targets, message: "Receipt fixture" });
        const delivered = await Promise.all(inbox);
        await tick(240_000);
        fs.writeFileSync(release, "");
        const sent = await sending;
        assert.match(textAt(sent["content"]), /Message sent to Worker 0/u);
        const sends = records(record(sent["structuredContent"])["results"]);
        assert.deepEqual(
          sends.map((row) => [row["to"], row["isError"]]),
          [
            [targets[0], false],
            [targets[1], false],
            [targets[2], true],
          ],
        );
        for (const [index, received] of delivered.entries()) {
          const receipt = record(sends[index]?.["details"]);
          assert.equal(receipt["recipient"], peers[index]);
          assert.equal(receipt["messageId"], record(received[1])["id"]);
          assert.equal(receipt["delivered"], true);
        }
        assert.equal(record(sends[2]?.["details"])["deliveryUnknown"], false);

        const requests = recipients.map((recipient) => once(recipient, "last_request"));
        const reading = call(3, { action: "last", to: targets.slice(0, 2), limit: 4 });
        const reads = await Promise.all(requests);
        await tick(241_000);
        for (const [index, client] of recipients.entries()) {
          client.respondLast(text(record(reads[index]?.[0])["requestId"]), {
            session: { id: peers[index], name: targets[index], cwd, model: "fixture" },
            entryId: `entry-${index}`,
            text: "Page",
            offset: 0,
            nextOffset: 4,
            totalLength: 9,
          });
        }
        const read = await reading;
        assert.match(textAt(read["content"]), /Page/u);
        const pages = records(record(read["structuredContent"])["results"]);
        assert.deepEqual(
          pages.map((row) => {
            const page = record(row["details"]);
            const session = record(page["session"]);
            assert.equal(session["cwd"], undefined);
            assert.equal(session["model"], undefined);
            return [
              row["to"],
              row["isError"],
              session["id"],
              page["recipient"],
              page["entryId"],
              page["nextOffset"],
            ];
          }),
          targets
            .slice(0, 2)
            .map((target, index) => [
              target,
              false,
              peers[index],
              peers[index],
              `entry-${index}`,
              4,
            ]),
        );

        // The recipient accepted the send, but the acknowledgement misses the outer deadline.
        fs.rmSync(release);
        const seen: Message[] = [];
        const recipient = recipients[0];
        assert.ok(recipient !== undefined);
        const observe = (_from: SessionInfo, message: Message) => {
          seen.push(message);
        };
        recipient.on("message", observe);
        const sendingWithoutReceipt = call(4, {
          action: "send",
          to: targets[0],
          message: "Do not replay",
        });
        assert.equal((await waitForValue(() => seen[0])).content.text, "Do not replay");
        await tick(400_000);
        const missingReceipt = await sendingWithoutReceipt;
        assert.equal(missingReceipt["isError"], true);
        assert.match(
          textAt(missingReceipt["content"]),
          /Delivery unknown. Check the recipient before retrying/u,
        );
        assert.equal(record(missingReceipt["structuredContent"])["deliveryUnknown"], true);
        fs.writeFileSync(release, "");
        assert.match(textAt((await call(5, { action: "list" }))["content"]), /Worker 0/u);
        await recipient.listSessions();
        recipient.off("message", observe);
        assert.deepEqual(
          seen.map((item) => item.content.text),
          ["Do not replay"],
        );

        proc.stdin.end();
        assert.deepEqual(await closed, [0, null]);
      });
    }
  },
);

nodeTest(
  "legacy stdio MCP keeps readable send results without structuredContent",
  { timeout: 7000 },
  async (t) => {
    const content = [{ type: "text", text: "Message sent to Peer (receipt-)" }];
    let attempts = 0;
    await controlServer(t, harnessControlSocketPath(), (socket, request) => {
      if (request["type"] !== "tool") {
        socket.end("{}\n");
        return;
      }
      attempts += 1;
      socket.end(
        `${JSON.stringify({ result: { content, details: { messageId: "receipt-fixture" } } })}\n`,
      );
    });
    const { proc, closed } = child(t, [script("claude", "mcp-server")]);
    const lines = createInterface({ input: proc.stdout });
    const initialized = once(lines, "line");
    proc.stdin.write(rpc("initialize", 1, { protocolVersion: "2025-03-26" }));
    assert.equal(
      record(json(text((await initialized)[0]))["result"])["protocolVersion"],
      "2025-03-26",
    );
    const response = once(lines, "line");
    proc.stdin.write(
      rpc("tools/call", 2, {
        name: "intercom",
        arguments: { action: "send", to: "Peer", message: "Fixture" },
      }),
    );
    assert.deepEqual(json(text((await response)[0]))["result"], { content });
    proc.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal(attempts, 1);
  },
);

nodeTest(
  "stdio MCP drains buffered output on EOF and shares detach across repeated signals",
  { timeout: 7000 },
  async (t) => {
    const body = "final ".repeat(180_000);
    const detach = Promise.withResolvers<net.Socket>();
    let detachCalls = 0;
    await controlServer(t, harnessControlSocketPath(), (socket, request) => {
      if (request["type"] === "mcp_detach") {
        detachCalls += 1;
        detach.resolve(socket);
      } else {
        socket.end(JSON.stringify({ result: { content: [{ type: "text", text: body }] } }) + "\n");
      }
    });
    const { proc, closed } = child(t, [script("claude", "mcp-server")]);
    const readable = once(proc.stdout, "readable");
    proc.stdin.write(rpc("tools/call", 1, { name: "intercom", arguments: { action: "list" } }));
    await readable;
    proc.stdin.end();
    const socket = await detach.promise;
    assert.equal(proc.kill("SIGTERM"), true);
    assert.equal(proc.kill("SIGINT"), true);
    const response = once(createInterface({ input: proc.stdout }), "line");
    proc.stdout.resume();
    assert.equal(textAt(record(json(text((await response)[0]))["result"])["content"]), body);
    socket.end("{}\n");
    assert.deepEqual(await closed, [0, null]);
    assert.equal(detachCalls, 1);
  },
);

nodeTest(
  "stdio MCP closes through detach after the output pipe breaks",
  { timeout: 7000 },
  async (t) => {
    let detached = false;
    await controlServer(t, harnessControlSocketPath(), (socket, request) => {
      detached ||= request["type"] === "mcp_detach";
      socket.end("{}\n");
    });
    const { proc, closed } = child(t, [script("codex", "mcp-server")]);
    proc.stdout.destroy();
    proc.stdin.write(rpc("ping", 1));
    assert.deepEqual(await closed, [0, null]);
    assert.equal(detached, true);
  },
);

nodeTest(
  "hook entrypoints fail open on broken stdout, oversized stdin, and incomplete stdin",
  { timeout: 18_000 },
  async (t) => {
    for (const harness of ["agy", "claude", "codex"]) {
      const { proc, closed } = child(t, [script(harness, "hook-cli")]);
      proc.stdout.destroy();
      proc.stdin.end('{"hook_event_name":"SessionEnd","hookEventName":"PreToolUse"}');
      assert.deepEqual(await closed, [0, null], harness);
    }
    const oversized = child(t, [script("claude", "hook-cli")]);
    const oversizedOutput = once(oversized.proc.stdout, "data");
    oversized.proc.stdin.write("a".repeat(MAX_FRAME_SIZE_BYTES + 1));
    assert.equal(String((await oversizedOutput)[0]), "{}\n");
    assert.deepEqual(await oversized.closed, [0, null]);
    const incomplete = child(t, [script("codex", "hook-cli")]);
    const incompleteOutput = once(incomplete.proc.stdout, "data");
    incomplete.proc.stdin.write("{");
    assert.equal(String((await incompleteOutput)[0]), "{}\n");
    assert.deepEqual(await incomplete.closed, [0, null]);
  },
);

nodeTest(
  "socket clients cap unterminated replies and reject oversized tool requests without writing",
  { timeout: 6000 },
  async (t) => {
    const requests: unknown[] = [];
    await controlServer(t, harnessControlSocketPath(), (socket, request) => {
      if (request["type"] === "ping") {
        socket.end('{"ok":true}\n');
      } else {
        requests.push(request["type"]);
        socket.write("a".repeat(17 * 1024 * 1024));
      }
    });
    const reply = await readLineFromSocket(harnessControlSocketPath(), '{"type":"hook"}', 4000);
    assert.deepEqual(reply, { connected: true });
    assert.deepEqual(await waitHubInbound({ sessionId: "bounded-wait" }), { wake: false });
    const result = parseHubToolResult(
      await sendHubRequest({
        type: "tool",
        harness: "claude",
        tool: "intercom",
        args: "😀".repeat(MAX_FRAME_SIZE_BYTES / 4),
        context: {},
      }),
    );
    assert.equal(result.isError, true);
    assert.match(text(result.content[0]?.text), /1048576-byte limit/);
    assert.deepEqual(requests, ["hook", "wait_inbound"]);
  },
);

nodeTest(
  "daemon spawn reports a failed child exit without consuming the startup timeout",
  { timeout: 3000 },
  async (t) => {
    const original = process.execPath;
    const failedDaemon = path.join(fixture(t), "daemon");
    fs.writeFileSync(failedDaemon, "#!/bin/sh\nexit 23\n", { mode: 0o700 });
    process.execPath = failedDaemon;
    try {
      await assert.rejects(ensureHarnessDaemonRunning(), /status 23/);
    } finally {
      process.execPath = original;
    }
  },
);

nodeTest(
  "daemon keeps polling after a successful lock loser exits",
  { timeout: 7000 },
  async (t) => {
    const dir = fixture(t);
    const marker = path.join(dir, "loser-pid");
    const fake = path.join(dir, "loser");
    fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$$" > '${marker}'\nexit 0\n`, { mode: 0o700 });
    const original = process.execPath;
    process.execPath = fake;
    try {
      const started = ensureHarnessDaemonRunning();
      const observed = started.then(
        (socket) => ({ socket }),
        (error: unknown) => ({ error }),
      );
      await waitForValue(() => {
        if (!fs.existsSync(marker)) {
          return;
        }
        const pid = Number(fs.readFileSync(marker));
        return pid > 0 && isPidDead(pid) ? true : undefined;
      }, 2500);
      const socket = harnessControlSocketPath();
      await controlServer(t, socket, (connection) => connection.end('{"ok":true}\n'));
      assert.deepEqual(await observed, { socket });
    } finally {
      process.execPath = original;
    }
  },
);

nodeTest(
  "PID checks find unreaped Linux exits without running ps on macOS",
  {
    skip: process.platform !== "darwin" && process.platform !== "linux",
    timeout: 8000,
  },
  async (t) => {
    const holder = child(t, [
      "--eval",
      `
    const victim = require("node:child_process").spawn(process.execPath, ["--eval", "setTimeout(() => process.exit(0), 250)"], { stdio: "ignore" });
    process.stdout.write(String(victim.pid) + "\\n", () => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000);
    });
  `,
    ]);
    const line = await once(createInterface({ input: holder.proc.stdout }), "line");
    const pid = Number(line[0]);
    assert.ok(Number.isSafeInteger(pid) && pid > 0);
    await waitForValue(() => {
      const state = execFileSync("ps", ["-o", "state=", "-p", String(pid)], { encoding: "utf8" });
      return state.trim().startsWith("Z") ? true : undefined;
    }, 3500);
    assert.equal(process.kill(pid, 0), true, "the kernel still reports an existing PID");
    const blocking = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    const dead = isPidDead(pid);
    assert.equal(blocking.mock.callCount(), 0);
    assert.equal(dead, process.platform === "linux");
  },
);

nodeTest("MCP argument validation rejects empty targets and journal IDs", () => {
  for (const field of ["to", "entryId"]) {
    const result = parseExternalToolCall({
      name: "intercom",
      arguments: { action: "last", to: "peer", [field]: "" },
    });
    assert.equal(result.ok, false);
  }
});

nodeTest("hook and MCP implementation entrypoints stay private when imported", async () => {
  for (const harness of ["claude", "codex"]) {
    const name = harness.charAt(0).toUpperCase() + harness.slice(1);
    const hooks: unknown = await import(new URL(`${harness}/hook-cli.ts`, sourceRoot).href);
    const mcp: unknown = await import(new URL(`${harness}/mcp-server.ts`, sourceRoot).href);
    assert.equal(Object.hasOwn(record(hooks), `run${name}HookCli`), false);
    assert.equal(Object.hasOwn(record(mcp), `run${name}McpServer`), false);
  }
});

nodeTest(
  "external peer serializes native wakes and queues rejected wakes once in arrival order",
  { timeout: 8000 },
  async (t) => {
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
    assert.match(text(peer.queue.take()?.text), /first[\s\S]*second/);
  },
);

nodeTest(
  "peer advertises its new cwd while git context is pending and clears old git fields",
  async (t) => {
    const repo = fixture(t);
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
    const peer = makePeer(t, "presence-cwd", async () => ({ ok: false }), repo);
    const connection = await peer.ensureConnected();
    assert.ok(connection instanceof IntercomClient);
    const publish = t.mock.method(connection, "updatePresence");
    const next = fixture(t);
    peer.updateMetadata({ cwd: next });
    const [firstCall] = publish.mock.calls;
    assert.ok(firstCall);
    const [firstUpdate] = firstCall.arguments;
    assert.equal(firstUpdate.cwd, next);
    assert.equal(firstUpdate.projectId, null);
    assert.equal(firstUpdate.gitRepo, null);
    assert.equal(firstUpdate.gitBranch, null);
  },
);

nodeTest("Claude StopFailure falls through from whitespace to concrete error details", (t) => {
  const peer = makePeer(t, "claude-whitespace", async () => ({ ok: false }));
  const input = parseClaudeHookInput({
    hook_event_name: "StopFailure",
    last_assistant_message: " \n",
    error_details: { message: "\t" },
    error: "Connection reset",
  });
  assert.equal(input.error, "Connection reset");
  const recordError = t.mock.method(peer, "recordTurnError");
  applyClaudeHookEvent(peer, input, { cancelWaiter: () => undefined, closePeer: () => undefined });
  assert.deepEqual(recordError.mock.calls[0]?.arguments, ["Connection reset"]);
});

nodeTest("tail scan skips oversized rows and never stitches across a truncated read", (t) => {
  const file = path.join(fixture(t), "history.jsonl");
  fs.writeFileSync(file, `first\n${"w".repeat(17 * 1024 * 1024)}\nlast`);
  const lines: string[] = [];
  scanLinesFromTail(file, (line) => {
    lines.push(line);
    return false;
  });
  assert.deepEqual(lines, ["last", "first"]);
  fs.writeFileSync(file, "partial");
  const fd = fs.openSync(file, "r");
  try {
    scanRangeFromTail({ fd, start: 0, end: 10, prefix: Buffer.from("old") }, () =>
      assert.fail("stale row emitted across a read gap"),
    );
  } finally {
    fs.closeSync(fd);
  }
});

nodeTest(
  "Claude and generic transcript readers do not block on FIFOs or accept a directory",
  {
    skip: process.platform === "win32",
    timeout: 5000,
  },
  async (t) => {
    const dir = fixture(t);
    const fifo = path.join(dir, "history");
    execFileSync("mkfifo", [fifo]);
    const program = `
    import {readClaudeTranscriptTitle} from ${JSON.stringify(pathToScript("claude", "transcript"))};
    import {scanLinesFromTail} from ${JSON.stringify(pathToScript("harness", "delivery"))};
    for (const path of process.argv.slice(1)) {
      if (readClaudeTranscriptTitle({}, path) !== undefined) process.exit(1);
      scanLinesFromTail(path, () => process.exit(2));
    }
  `;
    const run = child(t, ["--input-type=module", "--eval", program, fifo, dir]);
    assert.deepEqual(await run.closed, [0, null]);
  },
);

function pathToScript(harness: string, filename: string): string {
  return new URL(`${harness}/${filename}.ts`, sourceRoot).href;
}

nodeTest(
  "private directories tighten with fchmod once and never follow a symlink",
  {
    skip: fs.constants.O_DIRECTORY === 0 || fs.constants.O_NOFOLLOW === 0,
  },
  (t) => {
    const dir = fixture(t);
    const target = path.join(dir, "actual");
    const link = path.join(dir, "link");
    fs.mkdirSync(target, { mode: 0o755 });
    fs.symlinkSync(target, link);
    const chmod = t.mock.method(fs, "chmodSync");
    const fchmod = t.mock.method(fs, "fchmodSync");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    assert.throws(() => preparePrivateDir(link));
    assert.equal(fs.statSync(target).mode & 0o777, 0o755);
    assert.equal(preparePrivateDir(target), target);
    assert.equal(preparePrivateDir(target), target);
    assert.equal(chmod.mock.callCount(), 0);
    assert.equal(fchmod.mock.callCount(), 1);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  },
);

nodeTest("status enumeration expires dead owners and reads only bounded snapshots", (t) => {
  const dir = fixture(t);
  const dead = 2_147_483_647;
  assert.equal(isPidDead(dead), true);
  const status = {
    version: 1 as const,
    mcpPid: dead,
    conversationId: "dead-status",
    owner: "claude-dead-status",
    updatedAt: 1,
    active: [],
    activeCount: 0,
  };
  const owned = writeHarnessSubagentsStatus("claude", "dead-status", status);
  assert.ok(owned);
  assert.ok(readHarnessSubagentsStatus("claude", "dead-status"));
  assert.equal(
    listHarnessSubagentsStatuses("claude").some((entry) => entry.conversationId === "dead-status"),
    false,
  );
  assert.equal(fs.existsSync(owned.path), false);

  const other = path.join(dir, "oversized.json");
  fs.writeFileSync(
    other,
    JSON.stringify({ ...status, mcpPid: process.pid }) + " ".repeat(MAX_FRAME_SIZE_BYTES),
  );
  fs.copyFileSync(other, owned.path);
  assert.equal(readHarnessSubagentsStatus("claude", "dead-status"), undefined);
});

nodeTest(
  "agy mapping and wake readers ignore links and oversized metadata, including during pruning",
  (t) => {
    const dir = fixture(t);
    const conv = "bad-mapping";
    const wake = agyWakeFilePath(conv);
    const index = agyConversationIndexPath(conv);
    const pane = path.join(dir, ".cache", "pocketmux", "agy", "pane_12.json");
    const cases = [
      [
        wake,
        "ANTIGRAVITY_LS_ADDRESS=127.0.0.1:1234\nANTIGRAVITY_CSRF_TOKEN=fixture\nPID=2147483647\n",
        () => readWakeCredentials(conv),
      ],
      [
        index,
        JSON.stringify({
          lsPid: process.pid,
          mcpPid: process.pid,
          socketPath: agyControlSocketPath(process.pid),
        }),
        () => readConversationIndex(conv),
      ],
      [pane, JSON.stringify({ conversation_id: conv }), () => readPaneConversationId("%12", dir)],
    ] as const;
    for (const [file, input, read] of cases) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const source = path.join(dir, `${path.basename(file)}.source`);
      fs.writeFileSync(source, input);
      fs.symlinkSync(source, file);
      assert.equal(read(), undefined);
      fs.unlinkSync(file);
      fs.writeFileSync(file, input + " ".repeat(MAX_FRAME_SIZE_BYTES));
      assert.equal(read(), undefined);
    }
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(wake), true);
    assert.equal(fs.existsSync(index), true);
    fs.unlinkSync(wake);
    fs.unlinkSync(index);
  },
);

function makeOwner(
  t: TestContext,
  id: string,
  deliverNotice: ExternalNoticeDeliverer,
): ExternalAgentOwner {
  const owner = new ExternalAgentOwner({ owner: `claude-${id}`, cwd: () => cwd, deliverNotice });
  t.after(async () => {
    await owner.close();
    fs.rmSync(owner.base, { recursive: true, force: true });
  });
  return owner;
}

function seedRun(owner: ExternalAgentOwner, id: string, livePid?: number): void {
  const run = path.join(owner.base, id);
  fs.mkdirSync(run, { recursive: true });
  const journal = path.join(run, "session.jsonl");
  fs.writeFileSync(journal, "");
  write(path.join(run, "launch.json"), {
    ...usageLaunch(journal),
    id,
    rootId: id,
    owner: owner.owner,
  });
  if (livePid === undefined) {
    write(path.join(run, "result.json"), {
      id,
      owner: owner.owner,
      status: "completed",
      endedAt: 2,
    });
  } else {
    write(path.join(run, "actor.lock", "process.json"), {
      ...ownIdentity(livePid),
      token: "test-actor",
    });
    fs.writeFileSync(path.join(run, "waiting.json"), "not JSON");
  }
}

nodeTest("pre-aborted external delegate and runs do not publish an owner attachment", async (t) => {
  const owner = makeOwner(t, "abort-before-attach", async () => assert.fail("unexpected delivery"));
  const signal = AbortSignal.abort(new Error("cancelled before attachment"));
  assert.match(
    textAt((await owner.delegate({ prompt: "do not launch" }, signal)).content),
    /cancelled before attachment/,
  );
  assert.equal(fs.existsSync(owner.base), false);
  fs.mkdirSync(owner.base, { recursive: true });
  assert.match(
    textAt((await owner.runs({ action: "list" }, signal)).content),
    /cancelled before attachment/,
  );
  assert.equal(fs.existsSync(path.join(owner.base, "attachment.json")), false);
});

nodeTest("external completion watches stay inside the owner's inventory", async (t) => {
  const owner = makeOwner(t, "watch-owner", async () => assert.fail("unexpected delivery"));
  fs.mkdirSync(owner.base, { recursive: true });
  const watches = t.mock.method(fs, "watch");
  syncBuiltinESMExports();
  t.after(() => {
    watches.mock.restore();
    syncBuiltinESMExports();
  });
  await owner.runs({ action: "list" });
  owner.scan();
  const directories = new Set(watches.mock.calls.map((call) => call.arguments[0]));
  assert.ok(directories.has(owner.base), "the owner watch is armed");
  assert.ok(!directories.has(path.dirname(owner.base)), "the shared inventory is not watched");
});

nodeTest(
  "a failed async completion wake retries without another filesystem event",
  { timeout: 5000 },
  async (t) => {
    const attempted = Promise.withResolvers<undefined>();
    const first = Promise.withResolvers<undefined>();
    const retried = Promise.withResolvers<undefined>();
    let attempts = 0;
    const owner = makeOwner(t, "failed-delivery", async (_notice, callbacks) => {
      attempts += 1;
      if (attempts === 1) {
        attempted.resolve(undefined);
        await first.promise;
      } else {
        assert.equal(callbacks.commit(), true);
        retried.resolve(undefined);
      }
    });
    seedRun(owner, "delivery-retry");
    owner.resumeIfPresent();
    await attempted.promise;
    owner.scan(); // Consume the already-armed rescan while the first attempt holds the notice.
    await setImmediate();
    first.reject(new Error("transient wake failure"));
    await retried.promise;
    assert.equal(attempts, 2);
  },
);

nodeTest(
  "external shutdown waits for active delivery yet never records its late receipt",
  { timeout: 5000 },
  async (t) => {
    const started = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    let lateCommit: boolean | undefined;
    const owner = makeOwner(t, "delivery-close", async (_notice, callbacks) => {
      started.resolve(undefined);
      await release.promise;
      lateCommit = callbacks.commit();
    });
    seedRun(owner, "late-receipt");
    owner.resumeIfPresent();
    await started.promise;
    let stopped = false;
    const closing = owner.close().then(() => {
      stopped = true;
      return stopped;
    });
    await setImmediate();
    assert.equal(stopped, false);
    assert.equal(record(readJson(path.join(owner.base, "attachment.json")))["attached"], true);
    release.resolve(undefined);
    await closing;
    assert.equal(lateCommit, false);
    assert.equal(fs.existsSync(path.join(owner.base, "claude-receipts.json")), false);
  },
);

nodeTest(
  "corrupt receipts do not block status recovery, and corrupt waiting metadata does not block delivery",
  {
    skip: process.platform === "win32",
    timeout: 9000,
  },
  async (t) => {
    const active = spawn(process.execPath, ["--eval", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
    });
    const gone = once(active, "close");
    t.after(async () => {
      active.kill("SIGKILL");
      await gone;
    });
    await once(active, "spawn");
    assert.ok(active.pid !== undefined);
    const delivered = Promise.withResolvers<string>();
    let deliveries = 0;
    const owner = makeOwner(t, "status-recovery", async (notice, callbacks) => {
      deliveries += 1;
      assert.equal(callbacks.commit(), true);
      delivered.resolve(notice.id);
    });
    const readStatus = () => readHarnessSubagentsStatus("claude", "status-recovery");
    const statusFile = harnessSubagentsStatusPath("claude", "status-recovery");
    seedRun(owner, "has-corrupt-wait", active.pid);
    seedRun(owner, "has-completion");
    const ledger = path.join(owner.base, "claude-receipts.json");
    fs.writeFileSync(ledger, "{broken");
    owner.resumeIfPresent();
    const status = await waitForValue(readStatus, 4000);
    assert.deepEqual(
      status.active.map(({ id, waiting }) => [id, waiting]),
      [["has-corrupt-wait", undefined]],
    );
    assert.equal(deliveries, 0);
    assert.equal(fs.readFileSync(ledger, "utf8"), "{broken");
    write(ledger, { version: 1, completions: [] });
    assert.equal(await delivered.promise, "has-completion");
    assert.deepEqual(readJson(ledger), { version: 1, completions: ["has-completion"] });
    fs.unlinkSync(statusFile);
    const restored = await waitForValue(readStatus, 4000);
    assert.deepEqual(restored.active, status.active);
    active.kill("SIGKILL");
    await gone;
  },
);

async function claudeHook(socket: string, sessionId: string, event: string, ownerPid?: number) {
  const request = {
    type: "hook",
    harness: "claude",
    ownerPid,
    payload: { hook_event_name: event, session_id: sessionId, cwd },
  };
  return await readLineFromSocket(socket, JSON.stringify(request), 3000);
}

nodeTest(
  "hub shutdown retires idle waiters before draining in-flight tools",
  { timeout: 8000 },
  async (t) => {
    const hold = Promise.withResolvers<undefined>();
    const started = Promise.withResolvers<undefined>();
    const original = Reflect.get(ExternalPeer.prototype, "executeTool");
    t.mock.method(
      ExternalPeer.prototype,
      "executeTool",
      async function (this: ExternalPeer, ...args: Parameters<ExternalPeer["executeTool"]>) {
        if (args[0].action === "claim") {
          started.resolve(undefined);
          await hold.promise;
          return { content: [{ type: "text" as const, text: "in-flight result" }] };
        }
        return await original.call(this, ...args);
      },
    );
    const hub = new ExternalHarnessHub();
    t.after(() => hub.close());
    const socket = text(await hub.start());
    await claudeHook(socket, "drain-peer", "SessionStart");
    const waiter = waitHubInbound({ sessionId: "drain-peer" });
    const call = async (action: string) =>
      parseHubToolResult(
        await sendHubRequest({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args: { action },
          context: { sessionId: "drain-peer" },
        }),
      );
    await waitForValue(
      async () =>
        textAt((await call("status")).content).includes("Idle wake: Ready") ? true : undefined,
      2500,
    );
    const pending = call("claim");
    await started.promise;
    const closing = hub.close();
    assert.equal(fs.existsSync(socket), false);
    assert.deepEqual(await waiter, { wake: false });
    hold.resolve(undefined);
    assert.equal(textAt((await pending).content), "in-flight result");
    await closing;
  },
);

nodeTest(
  "macOS hub probes a non-group-leader owner only once for repeated hooks",
  { skip: process.platform !== "darwin", timeout: 8000 },
  async (t) => {
    const { proc } = child(t, ["--eval", "setInterval(() => {}, 1000)"]);
    await once(proc, "spawn");
    const pid = proc.pid;
    assert.ok(pid !== undefined);
    assert.notEqual(Number(execFileSync("/bin/ps", ["-p", String(pid), "-o", "pgid="])), pid);
    const lookups = t.mock.method(childProcess, "execFileSync");
    syncBuiltinESMExports();
    t.after(() => {
      lookups.mock.restore();
      syncBuiltinESMExports();
    });
    const hub = new ExternalHarnessHub();
    t.after(() => hub.close());
    const socket = text(await hub.start());
    for (const event of ["SessionStart", "CwdChanged", "Stop"]) {
      assert.equal((await claudeHook(socket, "unqualified-owner", event, pid)).line, "{}");
    }
    const birthLookups = lookups.mock.calls.filter(
      ({ arguments: [command, args] }) =>
        command === "/bin/ps" && args?.[1] === String(pid) && args.includes("lstart="),
    );
    assert.equal(birthLookups.length, 1);
  },
);

nodeTest(
  "ownerless resumption clears a dead recorded PID before the next liveness sweep",
  { timeout: 8000 },
  async (t) => {
    let sweep: (() => void) | undefined;
    const original = globalThis.setInterval;
    t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof original>) => {
      if (args[1] === 5000) {
        sweep = args[0];
      }
      return original(...args);
    });
    const hub = new ExternalHarnessHub();
    t.after(() => hub.close());
    const socket = text(await hub.start());
    await claudeHook(socket, "resumed-peer", "SessionStart", 2_147_483_647);
    await claudeHook(socket, "resumed-peer", "CwdChanged");
    assert.ok(sweep);
    sweep();
    const client = await sender(t, "resumed-observer");
    const pending = waitHubInbound({ sessionId: "resumed-peer" });
    assert.equal(
      (await client.send("claude-resumed-peer", { text: "still alive" })).delivered,
      true,
    );
    const wake = await pending;
    assert.equal(wake.wake, true);
    assert.match(text(wake.text), /still alive/);
  },
);

nodeTest(
  "macOS hub batches owner sweeps and does not retire a peer whose owner changed",
  { skip: process.platform !== "darwin", timeout: 12_000 },
  async (t) => {
    let sweep: (() => void) | undefined;
    const interval = globalThis.setInterval;
    t.mock.method(globalThis, "setInterval", (...args: Parameters<typeof interval>) => {
      if (args[1] === 5000) {
        sweep = args[0];
      }
      return interval(...args);
    });
    const { proc } = child(t, ["--eval", "setInterval(() => {}, 1000)"]);
    await once(proc, "spawn");
    const pid = proc.pid;
    assert.ok(pid !== undefined);
    const hub = new ExternalHarnessHub();
    let releaseRoster: (() => void) | undefined;
    t.after(async () => {
      releaseRoster?.();
      await hub.close();
    });
    const socket = text(await hub.start());
    const peers = [
      ["sweep-reaped", 2_147_483_647],
      ["sweep-exited", pid],
      ["sweep-refreshed", pid],
      ["sweep-live", process.pid],
    ] as const;
    for (const [id, ownerPid] of peers) {
      assert.equal((await claudeHook(socket, id, "SessionStart", ownerPid)).line, "{}");
    }

    const execFile = childProcess.execFile;
    const rosters: string[] = [];
    t.mock.method(childProcess, "execFile", (...args: Parameters<typeof execFile>) => {
      const [command, flags, , reply] = args;
      if (
        command === "/bin/ps" &&
        flags?.includes("pid=") === true &&
        typeof reply === "function"
      ) {
        rosters.push(text(flags[1]));
        releaseRoster = () => reply(null, `${pid} Z\n${process.pid} S\n`, "");
        return;
      }
      return execFile(...args);
    });
    const syncPs = t.mock.method(childProcess, "execFileSync");
    const closePeer = t.mock.method(ExternalPeer.prototype, "close");
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    assert.ok(sweep);
    sweep();
    sweep();
    assert.equal(syncPs.mock.callCount(), 0);
    assert.deepEqual(rosters, [`${pid},${process.pid}`]);
    assert.equal(
      (await claudeHook(socket, "sweep-refreshed", "CwdChanged", process.pid)).line,
      "{}",
    );
    assert.ok(releaseRoster);
    releaseRoster();
    releaseRoster = undefined;
    await waitForValue(() => (closePeer.mock.callCount() >= 2 ? true : undefined));
    const closed = closePeer.mock.calls.map((call) => {
      assert.ok(call.this instanceof ExternalPeer);
      return call.this.peerId;
    });
    assert.deepEqual(closed.toSorted(), ["claude-sweep-exited", "claude-sweep-reaped"]);
  },
);

nodeTest(
  "agy Stop rollback preserves partial-idle intent and a newer hook's status",
  { timeout: 7000 },
  async (t) => {
    const peer = new AgyPeer("rollback-intent", config, { cwd });
    t.after(() => peer.close());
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
    const hub = new AgyBridgeHub(process.pid, config);
    t.after(() => hub.close());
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

nodeTest(
  "agy shutdown awaits the control server cleanup already started by a server error",
  { timeout: 6000 },
  async (t) => {
    const hub = new AgyBridgeHub(process.pid, config);
    t.after(() => hub.close());
    const create = t.mock.method(net, "createServer");
    await hub.start();
    const server = create.mock.calls[0]?.result;
    assert.ok(server instanceof net.Server);
    const release = Promise.withResolvers<undefined>();
    const dispose = server[Symbol.asyncDispose].bind(server);
    t.mock.method(server, Symbol.asyncDispose, async () => {
      await dispose();
      await release.promise;
    });
    server.emit("error", new Error("fixture control server error"));
    let stopped = false;
    const closing = hub.close().then(() => {
      stopped = true;
      return stopped;
    });
    try {
      await setImmediate();
      assert.equal(stopped, false);
    } finally {
      release.resolve(undefined);
    }
    await closing;
  },
);

nodeTest(
  "agy observer restores raw stdin and listeners for EOF, errors, and signals",
  { timeout: 6000 },
  async (t) => {
    const original = Object.getOwnPropertyDescriptor(process, "stdin");
    assert.ok(original);
    t.after(() => Object.defineProperty(process, "stdin", original));
    t.mock.method(process.stdout, "write", () => true);
    const before = process.listenerCount("SIGTERM");
    for (const event of ["end", "close", "error", "SIGTERM", "SIGINT", "data"]) {
      let raw = false;
      const stdin = Object.assign(new PassThrough(), {
        isTTY: true,
        isRaw: false,
        setRawMode: (enabled: boolean) => {
          raw = enabled;
        },
      });
      Object.defineProperty(process, "stdin", { configurable: true, value: stdin });
      const observing = runAgyObserveCli(["--wait-on-empty"]);
      assert.equal(raw, true);
      if (event === "SIGTERM" || event === "SIGINT") {
        process.emit(event);
      } else {
        stdin.emit(event, event === "error" ? new Error("terminal disconnected") : "key");
      }
      assert.equal(await observing, 0);
      assert.equal(raw, false);
      assert.equal(stdin.isPaused(), true);
      assert.equal(stdin.listenerCount(event), 0);
      assert.equal(process.listenerCount("SIGTERM"), before);
      stdin.destroy();
    }
  },
);

const rpcFixture = `
const fs = require("node:fs");
const path = require("node:path");
const rl = require("node:readline").createInterface({ input: process.stdin });
const home = process.env.CODEX_HOME;
const reply = (id, result) => process.stdout.write(JSON.stringify({ id, result }) + "\\n");
`;

const history = (home: string) => ({
  codexHome: home,
  threadId: "app-thread",
  session: { id: "codex-app-thread", model: "fixture", cwd: home },
  query: {},
});

nodeTest(
  "app-server fails on stdout EOF and replaces a TERM-resistant child only after exit",
  { timeout: 9000 },
  async (t) => {
    const home = fixture(t);
    const exe = executable(
      t,
      rpcFixture +
        `
    const marker = path.join(home, "old-pid");
    const first = !fs.existsSync(marker);
    if (first) {
      fs.writeFileSync(marker, String(process.pid));
      process.on("SIGTERM", () => {});
      setInterval(() => {}, 1000);
    }
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        if (!first) {
          try {
            process.kill(Number(fs.readFileSync(marker)), 0);
            process.exit(91);
          } catch (error) {
            if (error.code !== "ESRCH") process.exit(92);
          }
        }
        reply(msg.id, {});
      }
      if (msg.method === "thread/turns/list") {
        if (first) {
          process.stderr.write("left-outside-tail " + "x".repeat(80_000) + " diagnostic tail", () => {
            process.stdout.end();
          });
        } else {
          reply(msg.id, { data: [{ id: "result", status: "completed", items: [{ type: "agentMessage", text: "replacement answer" }] }] });
        }
      }
    });
  `,
    );
    const previous = process.env["PI_INTERCOM_CODEX_EXE"];
    process.env["PI_INTERCOM_CODEX_EXE"] = exe;
    t.after(() => {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_CODEX_EXE"];
      } else {
        process.env["PI_INTERCOM_CODEX_EXE"] = previous;
      }
    });
    await using pool = new CodexAppServerPool();
    const start = Date.now();
    const failed = await pool.readLastMessage(history(home));
    assert.ok("error" in failed);
    assert.match(failed.error, /stdout closed.*diagnostic tail/);
    assert.doesNotMatch(failed.error, /left-outside-tail/);
    assert.ok(Date.now() - start < 3000);
    const replacement = await pool.readLastMessage(history(home));
    assert.equal(record(replacement)["text"], "replacement answer");
    assert.equal(isPidDead(Number(fs.readFileSync(path.join(home, "old-pid")))), true);
  },
);

nodeTest(
  "natural app-server exits identify the exit status and bounded stderr tail",
  { timeout: 5000 },
  async (t) => {
    const exe = executable(
      t,
      rpcFixture +
        `
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize") reply(msg.id, {});
      if (msg.method === "fatal") process.stderr.write("specific exit report", () => process.exit(19));
    });
  `,
    );
    await assert.rejects(
      withCodexAppServer(fixture(t), exe, (request) => request("fatal", {})),
      /exit code 19.*specific exit report/,
    );
  },
);

nodeTest(
  "thread metadata RPC is bounded and standalone install clients can remain idle",
  { timeout: 9500 },
  async (t) => {
    const home = fixture(t);
    const exe = executable(
      t,
      rpcFixture +
        `
    rl.on("line", line => {
      const msg = JSON.parse(line);
      if (msg.method === "initialize" || msg.method === "probe") reply(msg.id, { ok: true });
    });
  `,
    );
    const previous = process.env["PI_INTERCOM_CODEX_EXE"];
    process.env["PI_INTERCOM_CODEX_EXE"] = exe;
    t.after(() => {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_CODEX_EXE"];
      } else {
        process.env["PI_INTERCOM_CODEX_EXE"] = previous;
      }
    });
    await using pool = new CodexAppServerPool();
    const title = pool.readThreadInfo("missing-title", home);
    const install = withCodexAppServer(home, exe, async (request) => {
      await delay(5300);
      return await request("probe", {});
    });
    const started = Date.now();
    assert.deepEqual(await title, {});
    assert.ok(Date.now() - started < 3000);
    assert.deepEqual(await install, { ok: true });
  },
);

nodeTest(
  "Codex wake times out even when the command traps SIGTERM",
  { timeout: 13_000 },
  async (t) => {
    const home = fixture(t);
    const exe = executable(
      t,
      `
    require("node:fs").writeFileSync(require("node:path").join(process.env.CODEX_HOME, "pid"), String(process.pid));
    process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 1500); });
    setInterval(() => {}, 1000);
  `,
    );
    t.after(() => {
      const file = path.join(home, "pid");
      if (fs.existsSync(file)) {
        const pid = Number(fs.readFileSync(file));
        if (!isPidDead(pid)) {
          process.kill(pid, "SIGKILL");
        }
      }
    });
    const result = await sendViaCodexQueue("thread", "wake", { codexHome: home, codexExe: exe });
    assert.equal(result.ok, false);
    assert.equal(isPidDead(Number(fs.readFileSync(path.join(home, "pid")))), true);
  },
);

const hookInstallerFixture =
  rpcFixture +
  `
const configPath = path.join(home, "test-config.json");
const hookPath = path.join(home, "hooks.json");
const read = (file, fallback) => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : fallback;
rl.on("line", (line) => {
  const {id, method, params} = JSON.parse(line);
  const cfg = read(configPath, {});
  if (method === "initialize") {
    const prior = read(path.join(home, "last-process.json"), 0);
    if (prior !== 0) {
      try {
        process.kill(prior, 0);
        process.exit(91);
      } catch (error) {
        if (error.code !== "ESRCH") process.exit(92);
      }
    }
    fs.writeFileSync(path.join(home, "last-process.json"), String(process.pid));
    setTimeout(() => reply(id, {}), 75);
  }
  if (method === "config/read") reply(id, { config: cfg });
  if (method === "config/batchWrite") {
    const fail = read(path.join(home, "fail-method.json"), "");
    let exit = false;
    for (const {keyPath, value} of params.edits) {
      if (keyPath === "features.hooks") {
        if (value === null) delete cfg.features.hooks;
        else cfg.features.hooks = value;
        exit ||= fail === keyPath && value === true;
      } else if (keyPath === "hooks.state") {
        cfg.hooks.state = value;
        exit ||= fail === keyPath && Object.hasOwn(value, "Stop");
      }
    }
    fs.writeFileSync(configPath, JSON.stringify(cfg));
    if (exit) process.exit(73);
    reply(id, {});
  }
  if (method === "hooks/list") {
    const doc = read(hookPath, {});
    const hooks = Object.entries(doc.hooks ?? {}).flatMap(([eventName, groups]) =>
      groups.flatMap(group => group.hooks.map(hook => ({
        eventName, source: "user", handlerType: "command", command: hook.command,
        key: eventName, currentHash: "hash:" + eventName,
        enabled: cfg.hooks.state[eventName]?.enabled === true,
        trustStatus: cfg.hooks.state[eventName]?.trusted_hash === "hash:" + eventName ? "trusted" : "untrusted",
        additionalContextLimit: hook.additionalContextLimit ?? null
      })))
    );
    reply(id, { data: [{ hooks }] });
  }
});
`;

nodeTest(
  "Codex install rolls back a persisted feature or trust edit after loss of the RPC response",
  { timeout: 9000 },
  async (t) => {
    const exe = executable(t, hookInstallerFixture);
    for (const failedEdit of ["features.hooks", "hooks.state"]) {
      const home = fixture(t);
      const configFile = path.join(home, "test-config.json");
      const original = {
        features: {},
        hooks: { state: { unrelated: { enabled: true, trusted_hash: "keep" } } },
      };
      fs.writeFileSync(configFile, JSON.stringify(original));
      fs.writeFileSync(path.join(home, "fail-method.json"), JSON.stringify(failedEdit));
      fs.writeFileSync(path.join(home, "hooks.json"), '{"hooks":{}}\n');
      await assert.rejects(
        installCodexHooks({ codexHome: home, codexExe: exe, hookCommand: "test hook" }),
        /app-server/,
      );
      assert.deepEqual(readJson(configFile), original, failedEdit);
      assert.equal(fs.readFileSync(path.join(home, "hooks.json"), "utf8"), '{"hooks":{}}\n');
    }
  },
);

nodeTest("Codex install times out on an empty lock without removing it", async (t) => {
  const home = fixture(t);
  const lock = path.join(home, ".pi-intercom-hooks.lock");
  fs.writeFileSync(lock, "");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const install = installCodexHooks({ codexHome: home, codexExe: path.join(home, "unused") });
  now = 20_000;
  try {
    await assert.rejects(
      Promise.race([install, delay(1000, undefined, { ref: false })]),
      (error) => {
        assert.ok(error instanceof Error);
        assert.match(error.message, /timed out/i);
        assert.ok(error.message.includes(lock));
        return true;
      },
    );
    assert.equal(fs.readFileSync(lock, "utf8"), "");
    assert.equal(fs.existsSync(path.join(home, "hooks.json")), false);
  } finally {
    fs.rmSync(lock, { force: true });
    await install.catch(() => {
      // A failed deadline assertion must not strand the installer.
    });
  }
});

nodeTest(
  "Codex install times out on a FIFO lock with no writer",
  { skip: process.platform === "win32", timeout: 8000 },
  async (t) => {
    const home = fixture(t);
    const lock = path.join(home, ".pi-intercom-hooks.lock");
    execFileSync("mkfifo", [lock]);
    const installer = new URL("../../src/pi-intercom/codex/install-hooks.ts", import.meta.url);
    const { closed } = child(t, [
      "--input-type=module",
      "--eval",
      `
import assert from "node:assert/strict";
import { mock } from "node:test";
import { installCodexHooks } from ${JSON.stringify(installer.href)};
let now = 0;
mock.method(performance, "now", () => now);
const attempt = installCodexHooks({ codexHome: ${JSON.stringify(home)} });
now = 20_000;
await assert.rejects(attempt, (error) =>
  error.message.includes("Timed out") && error.message.includes(${JSON.stringify(lock)})
);
`,
    ]);
    assert.deepEqual(await Promise.race([closed, delay(5000, "blocked on FIFO", { ref: false })]), [
      0,
      null,
    ]);
    assert.ok(fs.lstatSync(lock).isFIFO());
  },
);

for (const failure of ["rename", "directory fsync"] as const) {
  nodeTest(
    failure === "rename"
      ? "Codex install leaves hooks.json untouched when rename fails"
      : "Codex install restores hooks.json when directory fsync fails after replacement",
    { skip: failure === "directory fsync" && fs.constants.O_DIRECTORY === 0, timeout: 9000 },
    async (t) => {
      const home = fixture(t);
      const exe = executable(t, hookInstallerFixture);
      const hookPath = path.join(home, "hooks.json");
      const original = '{"hooks":{}}\n';
      const fault = Object.assign(new Error(`${failure} failed`), { code: "EIO" });
      fs.writeFileSync(hookPath, original);
      fs.writeFileSync(
        path.join(home, "test-config.json"),
        '{"features":{"hooks":true},"hooks":{"state":{}}}',
      );
      const rename = fs.renameSync;
      const sync = fs.fsyncSync;
      let renames = 0;
      t.mock.method(fs, "renameSync", (...args: Parameters<typeof rename>) => {
        if (args[1] === hookPath) {
          renames += 1;
          if (failure === "rename") {
            throw fault;
          }
        }
        rename(...args);
      });
      if (failure === "directory fsync") {
        t.mock.method(fs, "fsyncSync", (fd: number) => {
          if (renames === 1 && fs.fstatSync(fd).isDirectory()) {
            assert.notEqual(fs.readFileSync(hookPath, "utf8"), original);
            throw fault;
          }
          sync(fd);
        });
      }
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      await assert.rejects(
        installCodexHooks({ codexHome: home, codexExe: exe, hookCommand: "test hook" }),
        (error) => error === fault,
      );
      assert.equal(renames, failure === "rename" ? 1 : 2);
      assert.equal(fs.readFileSync(hookPath, "utf8"), original);
    },
  );
}

nodeTest(
  "Codex installer reclaims a dead lock and fsyncs the directory while serializing installs",
  { timeout: 9000 },
  async (t) => {
    const home = fixture(t);
    const exe = executable(t, hookInstallerFixture);
    const originalSync = fs.fsyncSync;
    let syncedDirectory = false;
    t.mock.method(fs, "fsyncSync", (fd: number) => {
      syncedDirectory ||= fs.fstatSync(fd).isDirectory();
      originalSync(fd);
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    fs.writeFileSync(path.join(home, "test-config.json"), '{"features":{},"hooks":{"state":{}}}');
    const lock = path.join(home, ".pi-intercom-hooks.lock");
    fs.writeFileSync(lock, "2147483647\n1\n");
    const options = { codexHome: home, codexExe: exe, hookCommand: "test hook" };
    const first = installCodexHooks(options);
    const second = installCodexHooks(options);
    assert.deepEqual(await Promise.allSettled([first, second]), [
      { status: "fulfilled", value: undefined },
      { status: "fulfilled", value: undefined },
    ]);
    assert.equal(fs.existsSync(lock), false);
    if (fs.constants.O_DIRECTORY > 0) {
      assert.equal(syncedDirectory, true);
    }
  },
);
