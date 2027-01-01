import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { pathToFileURL } from "node:url";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import { MAX_FRAME_SIZE_BYTES, writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { readDeviceBatchCommand } from "../../src/pi-intercom/device-ssh.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { shellQuote } from "../../src/pi-intercom/shell-quote.ts";
import { assertDefined, text } from "../support/assertions.ts";
import { deferCleanup, setTestEnv } from "../support/cleanup.ts";
import { waitFor } from "../support/native-readiness.ts";
import { isolatedAgent, startBroker } from "../support/pi-intercom-broker.ts";
import {
  connectPeer,
  encodedFrames,
  startMockBroker,
} from "../support/pi-intercom-broker-harness.ts";

const remote = new RemoteDevices({ device: "home", otherDevices: ["peer"] }, false);
const target = (name: string) => ({ device: "peer", exact: true, name }) as const;
const pinned = { entryId: "pinned", offset: 1, limit: 1 };
const request = {
  version: 1,
  origin: "home",
  command: "batch",
  requests: [{ command: "last", device: "peer", to: "Slow", exact: true, query: pinned }],
};
const source = (...paths: readonly string[]) => join(process.cwd(), "src/pi-intercom", ...paths);

function installs(t: TestContext): string {
  const home = text(process.env["HOME"]);
  const bin = join(home, "bin");
  const installed = join(home, ".pi/agent/git/github.com/fitchmultz/pi-subagents/dist/pi-intercom");
  mkdirSync(bin, { recursive: true });
  mkdirSync(installed, { recursive: true });
  writeFileSync(join(installed, "package.json"), '{"type":"module"}');
  writeFileSync(
    join(installed, "remote-cli.js"),
    `import ${JSON.stringify(pathToFileURL(source("remote-cli.ts")).href)};\n`,
  );
  writeFileSync(
    join(bin, "ssh"),
    `#!/bin/sh
printf '%s\\n' "$*" >> "$HOME/ssh.log"
for command do :; done
exec /bin/sh -c "$command"
`,
    { mode: 0o700 },
  );
  setTestEnv(t, { PATH: `${bin}:${text(process.env["PATH"])}` });
  return join(installed, "read-batch.js");
}

await test(
  "the remote shell announces framed readiness once and preserves legacy and missing-Node routing",
  { skip: process.platform === "win32" },
  (t) => {
    const reader = installs(t);
    const bin = join(text(process.env["HOME"]), "path-only");
    const cli = join(reader, "..", "remote-cli.js");
    mkdirSync(bin);
    symlinkSync("/bin/sh", join(bin, "sh"));
    writeFileSync(reader, "");
    const run = () =>
      spawnSync("/bin/sh", ["-c", readDeviceBatchCommand([shellQuote(cli)])], {
        env: { PATH: bin },
        encoding: "utf8",
      });
    const missing = run();
    assert.equal(missing.status, 127);
    assert.equal(missing.stdout, "");

    writeFileSync(join(bin, "node"), `#!/bin/sh\nprintf '%s\\n' "$1"\n`, { mode: 0o700 });
    const framed = run();
    assert.equal(framed.status, 0);
    assert.equal(framed.stdout, `intercom-read-v1\n${reader}\n`);
    unlinkSync(reader);
    const legacy = run();
    assert.equal(legacy.status, 0);
    assert.equal(legacy.stdout, `\n${cli}\n`);
  },
);

await test(
  "remote history publishes a healthy pinned page before a stalled peer on one broker connection",
  { skip: process.platform === "win32" },
  async (t) => {
    isolatedAgent(t);
    await startBroker(t);
    writeFileSync(
      installs(t),
      `import ${JSON.stringify(pathToFileURL(source("read-batch.ts")).href)};\n`,
    );
    const ids = ["SlowPeer", "FastPeer"];
    const requests = new Map<string, ReturnType<typeof lastRequest>>();
    const peers = new Map<string, Awaited<ReturnType<typeof connectPeer>>>();
    for (const id of ids) {
      peers.set(
        id,
        await connectPeer(
          t,
          { cwd: "/fixture", model: "fixture" },
          {
            requestedId: id,
            beforeConnect: (client) => {
              client.on("last_request", (read: ReturnType<typeof lastRequest>) =>
                requests.set(id, read),
              );
            },
          },
        ),
      );
    }
    const progress: number[] = [];
    const caller = new AbortController();
    const reading = remote.lastBatch(ids.map(target), pinned, caller.signal, (index) =>
      progress.push(index),
    );
    deferCleanup(t, async () => {
      caller.abort();
      await reading;
    });
    await waitFor(() => requests.size === 2, "the broker forwarded both reads");
    const send = (id: string) => {
      const read = requests.get(id);
      const peer = peers.get(id);
      assertDefined(read);
      assertDefined(peer);
      assert.deepEqual(read.query, pinned);
      peer.respondLast(read.requestId, {
        session: { id, cwd: "/fixture", model: "fixture" },
        entryId: "pinned",
        offset: 0,
        text: "🙂",
        totalLength: 4,
        nextOffset: 2,
        latestTurnError: { entryId: "later", error: "later turn failed" },
      });
    };
    send("FastPeer");
    await waitFor(() => progress.length === 1, "the first page was delivered");
    assert.deepEqual(progress, [1]);
    assert.equal(requests.get("SlowPeer")?.from.id, requests.get("FastPeer")?.from.id);
    send("SlowPeer");
    const results = await reading;
    assert.deepEqual(progress, [1, 0]);
    assert.deepEqual(
      results.map((row) => {
        assert.ok(row.ok && !("error" in row.value));
        return [row.value.session.id, row.value.text, row.value.latestTurnError?.error];
      }),
      [
        ["SlowPeer", "🙂", "later turn failed"],
        ["FastPeer", "🙂", "later turn failed"],
      ],
    );
    requests.clear();
    const early = new AbortController();
    const earlyProgress: number[] = [];
    const cancelled = remote.lastBatch(ids.map(target), pinned, early.signal, (index) => {
      earlyProgress.push(index);
      if (index === 1) {
        early.abort();
      }
    });
    deferCleanup(t, async () => {
      early.abort();
      await cancelled;
    });
    await waitFor(() => requests.size === 2, "the broker forwarded both reads of the second call");
    send("FastPeer");
    const [unfinished, kept] = await cancelled;
    assert.ok(kept?.ok === true && !("error" in kept.value));
    assert.match(
      String(unfinished?.ok === false && unfinished.error),
      /The operation was aborted/u,
    );
    send("SlowPeer");
    await peers.get("SlowPeer")?.listSessions();
    assert.deepEqual(earlyProgress, [1]);

    const ssh = readFileSync(join(text(process.env["HOME"]), "ssh.log"), "utf8")
      .trim()
      .split("\n");
    assert.equal(ssh.length, 2);
    assert.ok(ssh.every((command) => / -T peer /u.test(command)));
  },
);

await test(
  "framed history preserves valid slots on corrupt EOF and validates ID, pin and page",
  { skip: process.platform === "win32" },
  async (t) => {
    const wirePage = (index: number, id: string, entryId = "pinned", offset = 1) => ({
      version: 1,
      index,
      reply: {
        version: 1,
        result: {
          session: { id, cwd: "/fixture", model: "fixture" },
          entryId,
          offset,
          text: "a",
          totalLength: offset + 1,
        },
      },
    });
    const replies = encodedFrames(
      wirePage(3, "four"),
      wirePage(3, "other"),
      wirePage(0, "ONE"),
      wirePage(1, "two", "wrong-pin"),
      wirePage(2, "three", "pinned", 2),
    );
    const truncated = encodedFrames(wirePage(4, "five")).subarray(0, 8);
    writeFileSync(
      installs(t),
      `
    import assert from "node:assert/strict";
    let request = Buffer.alloc(0);
    process.stdin.on("data", (chunk) => {
      request = Buffer.concat([request, chunk]);
      if (request.length < 4 || request.length < request.readUInt32BE(0) + 4) return;
      const batch = JSON.parse(request.subarray(4));
      assert.equal(batch.command, "batch");
      assert.deepEqual(batch.requests.map(item => item.to), ["one", "two", "three", "four", "five"]);
      assert.ok(batch.requests.every(item => item.exact && item.query.entryId === "pinned"));
      const replies = Buffer.from(${JSON.stringify(Buffer.concat([replies, truncated]).toString("base64"))}, "base64");
      process.stdout.write(replies.subarray(0, 2), () => {
        process.stdout.write(replies.subarray(2), () => process.stdin.destroy());
      });
    });
  `,
    );
    const progress: number[] = [];
    const result = await remote.lastBatch(
      ["one", "two", "three", "four", "five"].map(target),
      pinned,
      AbortSignal.timeout(3000),
      (index) => progress.push(index),
    );
    assert.deepEqual(progress, [3, 0, 1, 2, 4]);
    assert.ok(result[3]?.ok === true && !("error" in result[3].value));
    assert.equal(result[3].value.session.id, "four");
    assert.match(String(result[0]?.ok === false && result[0].error), /different session/u);
    assert.match(String(result[1]?.ok === false && result[1].error), /different page/u);
    assert.match(String(result[2]?.ok === false && result[2].error), /different page/u);
    assert.match(String(result[4]?.ok === false && result[4].error), /Truncated intercom frame/u);
  },
);

await test(
  "a complete framed history returns before SSH exit and still closes the request stream",
  { skip: process.platform === "win32" },
  async (t) => {
    const home = text(process.env["HOME"]);
    const eof = join(home, "framed-eof");
    const release = join(home, "release-ssh");
    const exited = join(home, "exited-ssh");
    const reply = encodedFrames({
      version: 1,
      index: 0,
      reply: {
        version: 1,
        result: {
          session: { id: "Slow", cwd: "/fixture", model: "fixture" },
          entryId: "pinned",
          offset: 1,
          text: "a",
          totalLength: 2,
        },
      },
    });
    writeFileSync(
      installs(t),
      `
      import { existsSync, writeFileSync } from "node:fs";
      process.stdin.on("end", () => {
        writeFileSync(${JSON.stringify(eof)}, "");
        const gate = setInterval(() => {
          if (existsSync(${JSON.stringify(release)})) {
            clearInterval(gate);
            writeFileSync(${JSON.stringify(exited)}, "");
          }
        }, 5);
      });
      let input = Buffer.alloc(0);
      process.stdin.on("data", (chunk) => {
        input = Buffer.concat([input, chunk]);
        if (input.length >= 4 && input.length === input.readUInt32BE(0) + 4) {
          process.stdout.write(Buffer.from(${JSON.stringify(reply.toString("base64"))}, "base64"));
        }
      });
      `,
    );
    const deadline = AbortSignal.timeout(3000);
    try {
      const [result] = await remote.lastBatch([target("Slow")], pinned, deadline);
      assert.ok(result?.ok === true && !("error" in result.value));
      assert.equal(result.value.text, "a");
      assert.equal(
        deadline.aborted,
        false,
        "the caller waited for SSH instead of the indexed reply",
      );
      await waitFor(() => existsSync(eof), "helper observed request EOF");
      assert.equal(existsSync(exited), false);
    } finally {
      writeFileSync(release, "");
    }
    await waitFor(() => existsSync(exited), "helper exited after release");
  },
);

function helper(t: TestContext) {
  const child = spawn(process.execPath, [source("read-batch.ts")], { stdio: "pipe" });
  const closed = once(child, "close");
  deferCleanup(t, async () => {
    child.kill("SIGKILL");
    await closed;
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  child.stdin.on("error", () => undefined);
  return { child, closed, stdout: () => stdout, stderr: () => stderr };
}

await test("helper EOF cancels only its outstanding broker request", async (t) => {
  isolatedAgent(t);
  const reads = new Map<number, unknown>();
  const cancels = new Map<number, unknown>();
  const mock = await startMockBroker(t, (socket, message, client) => {
    if (message["type"] === "register") {
      writeMessage(socket, {
        type: "registered",
        sessionId: `fixture-${client}`,
        lastMessages: true,
        lastCancel: 1,
      });
    } else if (message["type"] === "last_request") {
      assert.equal(message["toId"], "Slow");
      reads.set(client, message["requestId"]);
    } else if (message["type"] === "last_cancel") {
      cancels.set(client, message["requestId"]);
    }
  });
  const first = helper(t);
  const frame = encodedFrames(request);
  first.child.stdin.write(frame.subarray(0, 2));
  first.child.stdin.write(frame.subarray(2));
  await waitFor(() => reads.has(1), "first helper broker read");
  const second = helper(t);
  second.child.stdin.write(frame);
  await waitFor(() => reads.has(2), "second helper broker read");
  first.child.stdin.end();
  assert.deepEqual(await first.closed, [0, null], first.stderr());
  await waitFor(() => mock.sockets.size === 1, "only the second helper remains connected");
  assert.deepEqual([...cancels], [[1, reads.get(1)]]);
  const socket = mock.currentSocket();
  assertDefined(socket);
  writeMessage(socket, {
    type: "last_response",
    requestId: reads.get(2),
    result: { error: "Session not found" },
  });
  await waitFor(
    () => second.stdout().includes("Session not found"),
    "second helper received its reply",
  );
  second.child.stdin.end();
  assert.deepEqual(await second.closed, [0, null], second.stderr());
  assert.deepEqual([...cancels], [[1, reads.get(1)]]);
});

await test("helper rejects oversized input and a second frame without opening any broker connection", async (t) => {
  isolatedAgent(t);
  const mock = await startMockBroker(t, (socket) => socket.destroy());
  const size = Buffer.alloc(4);
  size.writeUInt32BE(MAX_FRAME_SIZE_BYTES + 1);
  for (const [frame, message] of [
    [size, /frame too large/u],
    [encodedFrames(request, request), /only one request/u],
  ] as const) {
    const run = helper(t);
    run.child.stdin.write(frame);
    assert.deepEqual(await run.closed, [1, null], run.stderr());
    assert.match(run.stderr(), message);
  }
  assert.equal(mock.connections(), 0);
});
