import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import type net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as nodeTest, type TestContext } from "node:test";
import { json, record, records, text, textAt } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { isolatedAgent, preloadFlags, startBroker } from "../support/pi-intercom-broker.ts";
import {
  harnessControlServer,
  harnessScript,
  harnessTempDir,
  spawnHarnessProcess,
} from "../support/intercom-harness-fixtures.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { harnessControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { intercomConfigPath } from "../../src/pi-intercom/config.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { parseExternalToolCall } from "../../src/pi-intercom/harness/mcp-server.ts";
import { isPidDead } from "../../src/pi-intercom/harness/paths.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";

const cwd = text(process.env["HOME"]);
const harnesses = ["claude", "codex"];

function prepareHub(t: TestContext, settings: object): string {
  t.mock.property(process, "env", { ...process.env });
  isolatedAgent(t);
  const configFile = intercomConfigPath();
  const directory = path.dirname(configFile);
  fs.mkdirSync(directory);
  fs.writeFileSync(configFile, JSON.stringify(settings));
  process.env["PI_INTERCOM_CODEX_EXE"] = path.join(directory, "no-codex");
  return directory;
}

async function startHub(t: TestContext, brokerFlags?: string[]): Promise<void> {
  await startBroker(t, undefined, brokerFlags);
  const hub = new ExternalHarnessHub();
  deferCleanup(t, () => hub.close());
  assert.notEqual(await hub.start(), null);
}

function clockedMcp(t: TestContext, directory: string, harness: string) {
  const clock = path.join(directory, `${harness}-clock`);
  const ticked = `${clock}-ticked`;
  const admitted = `${clock}-admitted`;
  fs.writeFileSync(clock, "0");
  const proc = spawnHarnessProcess(t, [
    ...preloadFlags(`
import { readFileSync, watchFile, writeFileSync } from "node:fs";
delete process.env.PI_CODING_AGENT_DIR;
const clock = ${JSON.stringify(clock)};
const parse = JSON.parse;
JSON.parse = (input, ...args) => {
  const result = parse(input, ...args);
  if (typeof result?.toolTimeoutMs === "number") {
    setImmediate(() => writeFileSync(${JSON.stringify(admitted)}, ""));
  }
  return result;
};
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
    harnessScript(harness, "mcp-server"),
  ]);
  return {
    ...proc,
    waitForBudget: async () => {
      await waitForValue(() => (fs.existsSync(admitted) ? true : undefined));
      fs.rmSync(admitted);
    },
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

function rpc(method: string, id: number, params?: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", method, id, params }) + "\n";
}

function intercomCall(id: number, args: unknown, session?: string): string {
  return rpc("tools/call", id, {
    name: "intercom",
    arguments: args,
    _meta:
      session === undefined
        ? undefined
        : { "claudecode/sessionId": `${session}-claude`, threadId: `${session}-codex` },
  });
}

nodeTest(
  "stdio MCP rejects invalid envelopes, skips notifications, and recovers after an oversized line",
  { timeout: 7000 },
  async (t) => {
    const { proc, closed } = spawnHarnessProcess(t, [harnessScript("claude", "mcp-server")]);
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
    const listTimeoutMs = 150_000;
    const directory = prepareHub(t, {
      device: "home",
      otherDevices: ["fast", "slow"],
      listTimeoutMs,
    });
    const fast = path.join(directory, "fast");
    const slow = path.join(directory, "slow");
    const until = Date.now() + 10_000;
    fs.writeFileSync(
      path.join(directory, "ssh"),
      `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const device = process.argv.at(-2);
console.log("");
const request = JSON.parse(readFileSync(0, "utf8"));
if (request.command !== "list" || request.recovery !== 1) process.exit(1);
writeFileSync(device === "fast" ? ${JSON.stringify(fast)} : ${JSON.stringify(slow)}, String(process.pid));
if (device === "fast") {
  const check = setInterval(() => {
    if (!existsSync(${JSON.stringify(slow)})) return;
    clearInterval(check);
    console.log(JSON.stringify({ version: 1, now: Date.now(), sessions: [
      { id: "healthy-fixture", name: "Healthy", cwd: "/fixture", model: "fixture" },
    ], recovery: { until: ${until}, reconnecting: 2 } }));
  }, 15);
}
if (device === "slow") setInterval(() => {}, 1000);
`,
      { mode: 0o700 },
    );
    process.env["PATH"] = `${directory}${path.delimiter}${process.env["PATH"] ?? ""}`;
    await startHub(t);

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

    for (const harness of harnesses) {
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
        const list = (id: number, firstMatch?: boolean, to?: string) =>
          proc.stdin.write(
            intercomCall(id, { action: "list", device: "all", firstMatch, to }, "roster"),
          );
        const result = async (id: number) =>
          textAt(record((await waitForValue(() => responses.get(id)))["result"])["content"]);

        list(1, true);
        const early = record((await waitForValue(() => responses.get(1)))["result"]);
        assert.match(
          textAt(early["content"]),
          /\(healthy-fixture@fast\)[\s\S]*Skipped devices.*slow/u,
        );
        const earlyDetails = record(early["structuredContent"]);
        assert.deepEqual(earlyDetails["skippedDevices"], ["slow"]);
        assert.deepEqual(earlyDetails["recoveringDevices"], { fast: { until, reconnecting: 2 } });
        assert.ok(isPidDead(await observedPid(slow)));
        fs.rmSync(fast);
        fs.rmSync(slow);

        list(2);
        await observedPid(slow);
        const fastPid = await observedPid(fast);
        await waitForValue(() => (isPidDead(fastPid) ? true : undefined));
        await tick(120_000);
        peerDeadline.abort(new DOMException("Elapsed", "TimeoutError"));
        const roster = await result(2);
        assert.match(roster, /Healthy@fast/u);
        assert.match(roster, /slow:\*\* not listed: timed out after 150000 ms/u);
        assert.ok(isPidDead(await observedPid(slow)));

        fs.rmSync(fast);
        fs.rmSync(slow);
        peerDeadline = new AbortController();
        list(4, true, "not-present");
        await observedPid(slow);
        const unmatchedPid = await observedPid(fast);
        await waitForValue(() => (isPidDead(unmatchedPid) ? true : undefined));
        await tick(0);
        peerDeadline.abort(new DOMException("Elapsed", "TimeoutError"));
        const unmatched = record((await waitForValue(() => responses.get(4)))["result"]);
        const unmatchedDetails = record(unmatched["structuredContent"]);
        assert.deepEqual(unmatchedDetails["recoveringDevices"], { fast: { until } });
        assert.equal(Object.hasOwn(unmatchedDetails, "skippedDevices"), false);
        assert.match(textAt(unmatched["content"]), /Roster incomplete while Intercom reconnects/u);
        assert.match(textAt(unmatched["content"]), /slow:\*\* not listed: timed out/u);
        assert.doesNotMatch(
          textAt(unmatched["content"]),
          /2 peers are reconnecting|Healthy|no Pi session/u,
        );

        fs.rmSync(slow);
        peerDeadline = new AbortController();
        list(3);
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
      { announcement: 185_000, elapsed: 172_000 },
    ];
    for (const harness of harnesses) {
      for (const { announcement, elapsed } of cases) {
        await t.test(`${harness}: ${announcement ?? "retained hub"}`, async (test) => {
          isolatedAgent(test);
          const ready = Promise.withResolvers<net.Socket>();
          const requests: unknown[] = [];
          await harnessControlServer(test, harnessControlSocketPath(), (socket, request) => {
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
          const { proc, closed, tick, waitForBudget } = clockedMcp(
            test,
            harnessTempDir(test),
            harness,
          );
          const lines = createInterface({ input: proc.stdout });
          const response = once(lines, "line");
          proc.stdin.write(intercomCall(1, { action: "list", device: "all" }));

          const socket = await ready.promise;
          // Both the budget frame and the old deadline must be processed before the reply.
          if (announcement !== undefined) {
            await waitForBudget();
          }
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
    const directory = prepareHub(t, { listTimeoutMs: 150_000, sendTimeoutMs: 155_000 });
    const release = path.join(directory, "release-send");
    await startHub(
      t,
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

    for (const harness of harnesses) {
      await t.test(harness, async (test) => {
        const { proc, closed, tick, waitForBudget } = clockedMcp(test, directory, harness);
        const lines = createInterface({ input: proc.stdout });
        const call = async (id: number, args: unknown) => {
          const response = once(lines, "line");
          proc.stdin.write(intercomCall(id, args, "receipt"));
          const message = json(text((await response)[0]));
          assert.equal(message["id"], id);
          return record(message["result"]);
        };
        const roster = await call(1, { action: "list" });
        await waitForBudget();
        assert.match(textAt(roster["content"]), /Worker 0/u);
        assert.equal(roster["structuredContent"], undefined);

        fs.rmSync(release, { force: true });
        const inbox = recipients.map((recipient) => once(recipient, "message"));
        const sending = call(2, { action: "send", to: targets, message: "Receipt fixture" });
        const delivered = await Promise.all(inbox);
        // The hub can reach the peers before the MCP client reads its new deadline.
        await waitForBudget();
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
        await waitForBudget();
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
    isolatedAgent(t);
    const content = [{ type: "text", text: "Message sent to Peer (receipt-)" }];
    let attempts = 0;
    await harnessControlServer(t, harnessControlSocketPath(), (socket, request) => {
      if (request["type"] !== "tool") {
        socket.end("{}\n");
        return;
      }
      attempts += 1;
      socket.end(
        `${JSON.stringify({ result: { content, details: { messageId: "receipt-fixture" } } })}\n`,
      );
    });
    const { proc, closed } = spawnHarnessProcess(t, [harnessScript("claude", "mcp-server")]);
    const lines = createInterface({ input: proc.stdout });
    const initialized = once(lines, "line");
    proc.stdin.write(rpc("initialize", 1, { protocolVersion: "2025-03-26" }));
    assert.equal(
      record(json(text((await initialized)[0]))["result"])["protocolVersion"],
      "2025-03-26",
    );
    const response = once(lines, "line");
    proc.stdin.write(intercomCall(2, { action: "send", to: "Peer", message: "Fixture" }));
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
    isolatedAgent(t);
    const body = "final ".repeat(180_000);
    const detach = Promise.withResolvers<net.Socket>();
    let detachCalls = 0;
    await harnessControlServer(t, harnessControlSocketPath(), (socket, request) => {
      if (request["type"] === "mcp_detach") {
        detachCalls += 1;
        detach.resolve(socket);
      } else {
        socket.end(JSON.stringify({ result: { content: [{ type: "text", text: body }] } }) + "\n");
      }
    });
    const { proc, closed } = spawnHarnessProcess(t, [harnessScript("claude", "mcp-server")]);
    const readable = once(proc.stdout, "readable");
    proc.stdin.write(intercomCall(1, { action: "list" }));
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
    isolatedAgent(t);
    let detached = false;
    await harnessControlServer(t, harnessControlSocketPath(), (socket, request) => {
      detached ||= request["type"] === "mcp_detach";
      socket.end("{}\n");
    });
    const { proc, closed } = spawnHarnessProcess(t, [harnessScript("codex", "mcp-server")]);
    proc.stdout.destroy();
    proc.stdin.write(rpc("ping", 1));
    assert.deepEqual(await closed, [0, null]);
    assert.equal(detached, true);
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

nodeTest(
  "stdio MCP forwards firstReply to the hub and surfaces skipped rows in structuredContent",
  { timeout: 10_000 },
  async (t) => {
    for (const harness of harnesses) {
      await t.test(harness, async (test) => {
        isolatedAgent(test);
        const receivedArgs: unknown[] = [];
        await harnessControlServer(test, harnessControlSocketPath(), (socket, request) => {
          if (request["type"] !== "tool") {
            socket.end("{}\n");
            return;
          }
          receivedArgs.push(request["args"]);
          socket.end(
            `${JSON.stringify({
              result: {
                content: [
                  {
                    type: "text",
                    text: "**fast**\nAnswer\n\n**slow**\nSkipped after first reply.",
                  },
                ],
                isError: false,
                details: {
                  results: [
                    {
                      to: "fast",
                      isError: false,
                      details: {
                        session: { id: "pi-fast", name: "fast", status: "idle", cwd },
                        recipient: "pi-fast",
                        entryId: "e-fast",
                        text: "Answer",
                        offset: 0,
                        totalLength: 6,
                      },
                    },
                    { to: "slow", isError: false, details: { skipped: true } },
                  ],
                },
              },
            })}\n`,
          );
        });
        const { proc, closed } = spawnHarnessProcess(test, [harnessScript(harness, "mcp-server")]);
        const lines = createInterface({ input: proc.stdout });
        const call = async (id: number, args: unknown) => {
          const response = once(lines, "line");
          proc.stdin.write(intercomCall(id, args, "first-reply"));
          return record(json(text((await response)[0]))["result"]);
        };

        const invalid = await call(1, { action: "last", to: "fast", firstReply: false });
        assert.equal(invalid["isError"], true);
        assert.match(textAt(invalid["content"]), /firstReply/u);
        assert.equal(receivedArgs.length, 0);

        const early = await call(2, {
          action: "last",
          to: ["fast", "slow"],
          firstReply: true,
        });
        assert.equal(early["isError"], undefined);
        assert.deepEqual(records(record(early["structuredContent"])["results"])[1], {
          to: "slow",
          isError: false,
          details: { skipped: true },
        });
        assert.match(
          text(record(early["structuredContent"])["summary"]),
          /Skipped after first reply/u,
        );
        assert.deepEqual(receivedArgs, [
          { action: "last", to: ["fast", "slow"], firstReply: true },
        ]);

        proc.stdin.end();
        assert.deepEqual(await closed, [0, null]);
      });
    }
  },
);
