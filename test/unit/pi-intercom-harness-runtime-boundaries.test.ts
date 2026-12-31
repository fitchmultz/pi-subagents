import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";
import { text } from "../support/assertions.ts";
import { deferCleanup } from "../support/cleanup.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { isolatedAgent } from "../support/pi-intercom-broker.ts";
import {
  harnessControlServer,
  harnessScript,
  harnessTempDir,
  spawnHarnessProcess,
} from "../support/intercom-harness-fixtures.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { readPaneConversationId, runAgyObserveCli } from "../../src/pi-intercom/agy/observe-cli.ts";
import {
  agyConversationIndexPath,
  agyWakeFilePath,
  pruneStaleAgyFiles,
  readConversationIndex,
  readWakeCredentials,
} from "../../src/pi-intercom/agy/paths.ts";
import { MAX_FRAME_SIZE_BYTES } from "../../src/pi-intercom/broker/framing.ts";
import {
  agyControlSocketPath,
  harnessControlSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import {
  ensureHarnessDaemonRunning,
  parseHubToolResult,
  readLineFromSocket,
  sendHubRequest,
  waitHubInbound,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { scanLinesFromTail, scanRangeFromTail } from "../../src/pi-intercom/harness/delivery.ts";
import {
  isPidDead,
  listHarnessSubagentsStatuses,
  preparePrivateDir,
  readHarnessSubagentsStatus,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
nodeTest(
  "hook entrypoints fail open on broken stdout, oversized stdin, and incomplete stdin",
  { timeout: 18_000 },
  async (t) => {
    isolatedAgent(t);
    for (const harness of ["agy", "claude", "codex"]) {
      const { proc, closed } = spawnHarnessProcess(t, [harnessScript(harness, "hook-cli")]);
      proc.stdout.destroy();
      proc.stdin.end('{"hook_event_name":"SessionEnd","hookEventName":"PreToolUse"}');
      assert.deepEqual(await closed, [0, null], harness);
    }
    for (const [name, harness, input] of [
      ["oversized", "claude", "a".repeat(MAX_FRAME_SIZE_BYTES + 1)],
      ["incomplete", "codex", "{"],
    ] as const) {
      await t.test(name, async (test) => {
        isolatedAgent(test);
        await harnessControlServer(test, harnessControlSocketPath(), (socket) =>
          socket.end("{}\n"),
        );
        const { proc, closed } = spawnHarnessProcess(test, [harnessScript(harness, "hook-cli")]);
        const output = once(createInterface({ input: proc.stdout }), "line");
        // The reader must give up while the host still holds stdin open.
        proc.stdin.write(input);
        assert.deepEqual(await output, ["{}"]);
        assert.deepEqual(await closed, [0, null]);
      });
    }
  },
);

nodeTest(
  "socket clients cap unterminated replies and reject oversized tool requests without writing",
  { timeout: 6000 },
  async (t) => {
    isolatedAgent(t);
    const requests: unknown[] = [];
    await harnessControlServer(t, harnessControlSocketPath(), (socket, request) => {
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
    isolatedAgent(t);
    const failedDaemon = path.join(harnessTempDir(t), "daemon");
    fs.writeFileSync(failedDaemon, "#!/bin/sh\nexit 23\n", { mode: 0o700 });
    t.mock.property(process, "execPath", failedDaemon);
    await assert.rejects(ensureHarnessDaemonRunning(), /status 23/u);
  },
);

nodeTest(
  "daemon keeps polling after a successful lock loser exits",
  { timeout: 7000 },
  async (t) => {
    isolatedAgent(t);
    const dir = harnessTempDir(t);
    const marker = path.join(dir, "loser-pid");
    const fake = path.join(dir, "loser");
    fs.writeFileSync(fake, `#!/bin/sh\nprintf '%s' "$$" > '${marker}'\nexit 0\n`, { mode: 0o700 });
    t.mock.property(process, "execPath", fake);
    const started = ensureHarnessDaemonRunning().then(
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
    await harnessControlServer(t, socket, (connection) => connection.end('{"ok":true}\n'));
    assert.deepEqual(await started, { socket });
  },
);

nodeTest(
  "PID checks find unreaped Linux exits without running ps on macOS",
  {
    skip: process.platform !== "darwin" && process.platform !== "linux",
    timeout: 8000,
  },
  async (t) => {
    const holder = spawnHarnessProcess(t, [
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

nodeTest("tail scan skips oversized rows and never stitches across a truncated read", (t) => {
  const file = path.join(harnessTempDir(t), "history.jsonl");
  fs.writeFileSync(file, `first\n${"w".repeat(17 * 1024 * 1024)}\nlast`);
  const lines: string[] = [];
  scanLinesFromTail(file, (line) => {
    lines.push(line);
    return false;
  });
  assert.deepEqual(lines, ["last", "first"]);
  fs.writeFileSync(file, "partial row");
  const fd = fs.openSync(file, "r");
  try {
    const end = fs.fstatSync(fd).size;
    fs.truncateSync(file, 7);
    scanRangeFromTail({ fd, start: 0, end, prefix: Buffer.from("old") }, () =>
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
    const dir = harnessTempDir(t);
    const fifo = path.join(dir, "history");
    execFileSync("mkfifo", [fifo]);
    const program = `
    import {readClaudeTranscriptTitle} from ${JSON.stringify(harnessScript("claude", "transcript"))};
    import {scanLinesFromTail} from ${JSON.stringify(harnessScript("harness", "delivery"))};
    for (const path of process.argv.slice(1)) {
      if (readClaudeTranscriptTitle({}, path) !== undefined) process.exit(1);
      scanLinesFromTail(path, () => process.exit(2));
    }
  `;
    const run = spawnHarnessProcess(t, ["--input-type=module", "--eval", program, fifo, dir]);
    assert.deepEqual(await run.closed, [0, null]);
  },
);

nodeTest(
  "private directory setup tightens permissions without following a symlink",
  {
    skip: fs.constants.O_DIRECTORY === 0 || fs.constants.O_NOFOLLOW === 0,
  },
  (t) => {
    const dir = harnessTempDir(t);
    const target = path.join(dir, "actual");
    const link = path.join(dir, "link");
    fs.mkdirSync(target, { mode: 0o755 });
    fs.symlinkSync(target, link);
    assert.throws(() => preparePrivateDir(link));
    assert.equal(fs.statSync(target).mode & 0o777, 0o755);
    assert.equal(preparePrivateDir(target), target);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
  },
);

nodeTest("status enumeration expires dead owners and reads only bounded snapshots", (t) => {
  isolatedAgent(t);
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

  fs.writeFileSync(
    owned.path,
    JSON.stringify({ ...status, mcpPid: process.pid }) + " ".repeat(MAX_FRAME_SIZE_BYTES),
  );
  assert.equal(readHarnessSubagentsStatus("claude", "dead-status"), undefined);
});

nodeTest(
  "agy mapping and wake readers ignore links and oversized metadata, including during pruning",
  (t) => {
    isolatedAgent(t);
    const dir = harnessTempDir(t);
    const dead = 2_147_483_647;
    const conv = "bad-mapping";
    const wake = agyWakeFilePath(conv);
    const index = agyConversationIndexPath(conv);
    const pane = path.join(dir, ".cache", "pocketmux", "agy", "pane_12.json");
    const cases = [
      [
        wake,
        `ANTIGRAVITY_LS_ADDRESS=127.0.0.1:1234\nANTIGRAVITY_CSRF_TOKEN=fixture\nPID=${dead}\n`,
        () => readWakeCredentials(conv),
      ],
      [
        index,
        JSON.stringify({
          lsPid: dead,
          mcpPid: dead,
          socketPath: agyControlSocketPath(dead),
        }),
        () => readConversationIndex(conv),
      ],
      [pane, JSON.stringify({ conversation_id: conv }), () => readPaneConversationId("%12", dir)],
    ] as const;
    for (const [file, input, read] of cases) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const source = path.join(dir, `${path.basename(file)}.source`);
      fs.writeFileSync(file, input);
      assert.notEqual(read(), undefined, file);
      fs.renameSync(file, source);
      fs.symlinkSync(source, file);
      assert.equal(read(), undefined);
      fs.unlinkSync(file);
      fs.writeFileSync(file, input + " ".repeat(MAX_FRAME_SIZE_BYTES));
      assert.equal(read(), undefined);
    }
    pruneStaleAgyFiles();
    assert.equal(fs.existsSync(wake), true);
    assert.equal(fs.existsSync(index), true);
  },
);

nodeTest(
  "agy shutdown awaits the control server cleanup already started by a server error",
  { timeout: 6000 },
  async (t) => {
    isolatedAgent(t);
    const hub = new AgyBridgeHub(
      process.pid,
      loadConfig(() => undefined),
    );
    deferCleanup(t, () => hub.close());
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
