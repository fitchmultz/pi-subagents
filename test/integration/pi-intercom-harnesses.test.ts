import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import net from "node:net";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as nodeTest, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import * as sdk from "@earendil-works/pi-coding-agent";
import { localActorAlive } from "../../src/agent/actor-spawn.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { actor, ownIdentity } from "../../src/agent/process.ts";
import { packageRoot } from "../../src/agent/host.ts";
import { ParkedChildren } from "../../src/agent/parking.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import { agyPeerId, agyWakeFilePath } from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import type { lastRequest } from "../../src/pi-intercom/broker/client-last.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import {
  parseHubToolResult,
  parseJsonRecord,
  readLineFromSocket,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { nativePeerId } from "../../src/pi-intercom/session-targets.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { harnessSubagentsStatusPath } from "../../src/pi-intercom/harness/paths.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { json, readJson, record, records, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { shortCodexHome, startCodexDaemon } from "../support/codex-daemon.ts";
import { waitForValue } from "../support/native-readiness.ts";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
// Never inherit a live control socket, even when the caller exports CODEX_HOME.
process.env["CODEX_HOME"] = path.join(text(process.env["HOME"]), ".codex");

function isolatedAgent(t: TestContext): string {
  const previous = process.env["PI_CODING_AGENT_DIR"];
  const directory = mkdtempSync(path.join(text(process.env["HOME"]), "harness-agent-"));
  process.env["PI_CODING_AGENT_DIR"] = directory;
  deferCleanup(t, () => {
    if (previous === undefined) {
      delete process.env["PI_CODING_AGENT_DIR"];
    } else {
      process.env["PI_CODING_AGENT_DIR"] = previous;
    }
    removeTempDir(directory);
  });
  return directory;
}

const waitFor = <T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 10_000,
): Promise<T> => waitForValue(predicate, timeoutMs);

interface McpClient {
  readonly proc: ChildProcess;
  readonly call: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly close: () => Promise<void>;
}

async function startStdioMcp(
  t: TestContext,
  entry: string,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<McpClient> {
  const proc = spawn(process.execPath, [entry], {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, ...extraEnv },
  });
  const exited = once(proc, "exit");
  const pending = new Map<number, (msg: Readonly<Record<string, unknown>>) => void>();
  let nextId = 1;
  const rl = createInterface({ input: proc.stdout });
  rl.on("line", (line) => {
    if (line.trim() === "") {
      return;
    }
    const parsed = record(json(line));
    if (typeof parsed["id"] === "number") {
      const resolve = pending.get(parsed["id"]);
      if (resolve) {
        pending.delete(parsed["id"]);
        resolve(parsed);
      }
    }
  });

  const call = (
    method: string,
    params: Readonly<Record<string, unknown>> = {},
  ): Promise<Readonly<Record<string, unknown>>> => {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP request ${method} timed out`));
      }, 20_000);
      timer.unref();
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const close = async () => {
    rl.close();
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin.end();
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) {
          proc.kill("SIGKILL");
        }
      }, 5000);
      killTimer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  };
  deferCleanup(t, close);

  const initResp = await call("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test-harness", version: "1.0" },
  });
  assert.equal(record(initResp["result"])["protocolVersion"], "2025-11-25");
  return { proc, call, close };
}

function mcpText(response: Readonly<Record<string, unknown>>): string {
  const result = record(response["result"]);
  const content = result["content"];
  assert.ok(Array.isArray(content) && content.length > 0);
  return text(record(content[0])["text"]);
}

function assertExactReply(message: string, to: string): void {
  const args = /intercom\((\{.+\})\)/u.exec(message)?.[1];
  assert.ok(args !== undefined, message);
  assert.deepEqual(json(args), { action: "send", to, exact: true, message: "..." });
}

async function runHookScript(
  entry: string,
  payload: Readonly<Record<string, unknown>>,
  options: {
    readonly args?: readonly string[] | undefined;
    readonly env?: Readonly<Record<string, string>> | undefined;
  } = {},
): Promise<Readonly<Record<string, unknown>>> {
  const child = execFileAsync(process.execPath, [entry, ...(options.args ?? [])], {
    env: { ...process.env, ...options.env },
    maxBuffer: 1024 * 1024,
  });
  child.child.stdin?.end(JSON.stringify(payload));
  const { stdout } = await child;
  return stdout.trim() === "" ? {} : record(json(stdout));
}

function waitForExitCode(child: ChildProcess): Promise<number | null> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(child.exitCode);
      return;
    }
    child.once("exit", (code) => {
      resolve(code);
    });
  });
}

function readJsonLines(filePath: string): Readonly<Record<string, unknown>>[] {
  if (!existsSync(filePath)) {
    return [];
  }
  const raw = readFileSync(filePath, "utf8");
  const end = raw.lastIndexOf("\n");
  if (end < 0) {
    return [];
  }
  return raw
    .slice(0, end)
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => record(json(line)));
}

function installFakeCodexCli(
  t: TestContext,
  dir: string,
  options: {
    readonly threadTitle?: string | undefined;
    readonly turnText?: string | undefined;
    readonly createdAt?: number | undefined;
    readonly active?: boolean | undefined;
    readonly delayTitle?: boolean | undefined;
  } = {},
): { readonly exe: string; readonly log: string } {
  const log = path.join(dir, "codex-queue.jsonl");
  const exe = path.join(dir, "fake-codex.mjs");
  const threadTitle = options.threadTitle ?? "Codex Builder";
  const turnText = options.turnText ?? "Codex finalized schema patch.";
  writeFileSync(
    exe,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      'import { createInterface } from "node:readline";',
      'if (process.argv[2] === "app-server") {',
      "  const rl = createInterface({ input: process.stdin });",
      '  rl.on("line", (line) => {',
      "    const msg = JSON.parse(line);",
      "    if (msg.id === undefined) return;",
      '    if (msg.method === "initialize") {',
      '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake-codex" } }) + "\\n");',
      "      return;",
      "    }",
      '    if (msg.method === "hooks/list") {',
      '      const hooks = ["preToolUse", "postToolUse", "stop"].map(eventName => ({',
      '        eventName, source: "user", handlerType: "command", command: "node /dist/pi-intercom/codex/hook-cli.js",',
      '        enabled: true, trustStatus: "trusted",',
      "      }));",
      '      process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ hooks, warnings: [], errors: [] }] } }) + "\\n");',
      "      return;",
      "    }",
      '    if (msg.method === "thread/read") {',
      ...(options.delayTitle === true ? ["      setTimeout(() => {"] : []),
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: ${JSON.stringify(threadTitle)}, preview: ${JSON.stringify(threadTitle)}, createdAt: ${options.createdAt ?? 1} } } }) + "\\n");`,
      ...(options.delayTitle === true ? ["      }, 500);"] : []),
      "      return;",
      "    }",
      '    if (msg.method === "thread/turns/list") {',
      '      if (msg.params.itemsView === "summary" && msg.params.limit === 1 && msg.params.sortDirection === "desc") {',
      `        process.stdout.write(JSON.stringify({ id: msg.id, result: { data: [{ status: "${options.active === true ? "inProgress" : "completed"}" }] } }) + "\\n");`,
      "        return;",
      "      }",
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [{ id: "codex-turn-1", status: "completed", error: null, items: [{ type: "agentMessage", phase: "final_answer", text: ${JSON.stringify(turnText)} }] }], nextCursor: null } }) + "\\n");`,
      "    }",
      "  });",
      "} else {",
      `  appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), codexHome: process.env.CODEX_HOME }) + "\\n");`,
      '  process.stdout.write("Queued message ok\\n");',
      "}",
    ].join("\n"),
  );
  chmodSync(exe, 0o755);
  const previous = process.env["PI_INTERCOM_CODEX_EXE"];
  process.env["PI_INTERCOM_CODEX_EXE"] = exe;
  deferCleanup(t, () => {
    if (previous === undefined) {
      delete process.env["PI_INTERCOM_CODEX_EXE"];
    } else {
      process.env["PI_INTERCOM_CODEX_EXE"] = previous;
    }
  });
  return { exe, log };
}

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

// Hold the native push until the test has inspected the uncommitted receipt.
function holdIdlePush(dir: string, harness: "agy" | "codex", sessionId: string) {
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
    process.env["PI_INTERCOM_CODEX_EXE"] = exe;
  }
  return { log, release };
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
      const sessionId = "conv-rollback-" + harness;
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
      const receipts = path.join(base, harness + "-receipts.json");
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
          ? holdIdlePush(agentDir, harness, sessionId)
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
  deferCleanup(t, () => reader.disconnect());
  await reader.connect({ cwd, model: "fixture" }, "pin-reader");
  first.recordCompletedReply("old answer");
  const page = await reader.last(first.peerId, { limit: 3 });
  assert.ok(!("error" in page) && page.entryId !== null && page.nextOffset !== undefined);
  assert.equal(page.text, "old");
  const left = once(reader, "session_left");
  await first.close();
  await left;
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
  "external owner reconciles an admitted child after PID reuse without an exit receipt",
  { skip: process.platform !== "darwin" && process.platform !== "linux" },
  async (t) => {
    const agentDir = isolatedAgent(t);
    const notices: Completion[] = [];
    const owner = new ExternalAgentOwner({
      owner: "claude-recycled",
      cwd: () => agentDir,
      deliverNotice: (notice, callbacks) => {
        notices.push(notice);
        callbacks.commit();
        return Promise.resolve();
      },
    });
    const standIn = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    deferCleanup(t, () => {
      standIn.kill();
    });
    deferCleanup(t, () => owner.close());
    await once(standIn, "spawn");
    assert.ok(standIn.pid !== undefined);
    const live = ownIdentity(standIn.pid);
    const stale =
      process.platform === "linux"
        ? live.identity.replace(/\d+$/, (ticks) => String(BigInt(ticks) - 1n))
        : live.identity.replace(/\d{4} (\d+)$/, "2000 $1");
    assert.notEqual(stale, live.identity);
    const launch = { ...usageLaunch(path.join(agentDir, "child.jsonl")), owner: owner.owner };
    const dir = path.join(owner.base, launch.id);
    writeFileSync(launch.sessionFile, "");
    write(path.join(dir, "launch.json"), launch);
    write(path.join(dir, "admissions", launch.id + ".json"), {
      id: launch.id,
      action: "run",
      runId: launch.id,
      at: 1,
      state: "accepted",
    });
    const claimFile = path.join(dir, "actor.lock", "process.json");
    write(claimFile, { ...live, identity: stale, token: "previous" });
    utimesSync(claimFile, new Date(0), new Date(0));
    const claim = actor(owner.base, launch);
    assert.ok(claim);
    assert.equal(localActorAlive(claim), undefined);
    await owner.runs({ action: "list" });
    owner.scan();
    assert.equal(owner.hasActiveWork(), true);
    const notice = await waitFor(() => notices[0], 4000);
    assert.equal(record(notice.message.details)["status"], "interrupted");
    assert.equal(notice.id, launch.id);
    assert.equal(owner.hasActiveWork(), false);
    assert.equal(standIn.exitCode, null);
    assert.equal(standIn.signalCode, null);
    assert.equal(existsSync(path.join(dir, "result.json")), false);
    assert.equal(existsSync(path.join(dir, "exit-previous.json")), false);
    owner.scan();
    assert.equal(owner.hasActiveWork(), false);
    assert.equal(notices.length, 1);
    assert.deepEqual(
      record(readJson(path.join(owner.base, "claude-receipts.json")))["completions"],
      [launch.id],
    );
  },
);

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
    assert.deepEqual(
      lookups.mock.calls.map(({ arguments: args }) => args),
      [[undefined, { signal }]],
    );
    lookups.mock.resetCalls();

    const read = await peer.executeTool({ action: "last", to }, undefined);
    assert.deepEqual(
      records(read.details?.["results"]).map(({ details }) => record(details)["text"]),
      names,
    );
    assert.deepEqual(
      lookups.mock.calls.map(({ arguments: [target] }) => target),
      [undefined],
    );
    lookups.mock.resetCalls();

    const single = await peer.executeTool({ action: "last", to: [names[0]] }, undefined);
    assert.equal(single.isError, false);
    assert.deepEqual(
      lookups.mock.calls.map(({ arguments: [target] }) => target),
      [names[0]],
    );
  },
);

nodeTest(
  "Pi, Antigravity, Claude Code, and Codex interoperate end-to-end on discovery, status, claims, last, wake, and messaging",
  async (t) => {
    isolatedAgent(t);
    const workspace = mkdtempSync(path.join(text(process.env["HOME"]), "cross-harness-ws-"));
    const codexHome = path.join(workspace, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    deferCleanup(t, () => removeTempDir(workspace));

    const fakeCodex = installFakeCodexCli(t, workspace);

    // Start in-process ExternalHarnessHub for deterministic cleanup in this isolated runtime dir.
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const hubSocket = await hub.start();
    assert.ok(hubSocket !== null);
    deferCleanup(t, () => hub.close());

    // 1. Start Antigravity MCP + register an agy peer.
    const agyMcp = await startStdioMcp(t, "src/pi-intercom/agy/mcp-server.ts");
    await waitFor(() => (existsSync(agyControlSocketPath(process.pid)) ? true : undefined));
    const agyConvId = "conv-agy-4way-1111";
    const agyId = agyPeerId(agyConvId);
    const agyTranscript = path.join(workspace, "agy-transcript.jsonl");
    writeFileSync(
      agyTranscript,
      `${JSON.stringify({
        step_index: 2,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Agy finalized report.",
      })}\n`,
    );
    await runHookScript("src/pi-intercom/agy/hook-cli.ts", {
      hookEventName: "SessionStart",
      conversationId: agyConvId,
      cwd: workspace,
      transcriptPath: agyTranscript,
      modelName: "Gemini 4 Neon",
    });

    // 2. Register a Claude Code peer via hook-cli + cache Stop last_assistant_message + start Claude MCP server.
    const claudeSessionId = "11111111-aaaa-4bbb-8ccc-222222222222";
    const claudeId = externalPeerId("claude", claudeSessionId);
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionStart",
      session_id: claudeSessionId,
      cwd: workspace,
      model: "claude-sonnet-4-5",
      session_title: "Claude Reviewer",
      source: "startup",
    });
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "Stop",
      session_id: claudeSessionId,
      cwd: workspace,
      last_assistant_message: "Claude finalized security review.",
    });
    const claudeMcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
      CLAUDE_PROJECT_DIR: workspace,
    });

    // 3. Register a Codex peer via hook-cli + start Codex MCP server (titles & turns served via codex app-server).
    const codexThreadId = "01a276bb-c431-7c22-a1c2-404e43308592";
    const codexId = externalPeerId("codex", codexThreadId);

    await runHookScript(
      "src/pi-intercom/codex/hook-cli.ts",
      {
        hook_event_name: "SessionStart",
        session_id: codexThreadId,
        cwd: workspace,
        model: "gpt-6.3-astra",
        source: "startup",
      },
      { env: { CODEX_HOME: codexHome } },
    );
    const codexMcp = await startStdioMcp(t, "src/pi-intercom/codex/mcp-server.ts", {
      CODEX_HOME: codexHome,
    });

    // 4. Connect a Pi main peer and verify all 4 harnesses discover one another (including async app-server title).
    const piPeer = new IntercomClient();
    piPeer.on("error", () => {
      // Teardown closes client cleanly.
    });
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      { name: "pi-coordinator", cwd: workspace, model: "gemini-4-neon", status: "idle" },
      "pi-coord-4way-0001",
    );

    const visibleToPi = await waitFor(async () => {
      const list = await piPeer.listSessions();
      const claude = list.find((s) => s.id === claudeId);
      const codex = list.find((s) => s.id === codexId);
      const agy = list.find((s) => s.id === agyId);
      return agy && claude && codex?.name === "Codex Builder" ? list : undefined;
    });
    assert.equal(visibleToPi.find((s) => s.id === claudeId)?.name, "Claude Reviewer");
    assert.equal(visibleToPi.find((s) => s.id === codexId)?.name, "Codex Builder");

    // 5. Verify workingOn claims & live status transitions (working -> state:busy, tool -> state:busy, idle -> state:idle).
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "PreToolUse",
      session_id: claudeSessionId,
      cwd: workspace,
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_claim_1",
    });
    const claudeClaimResp = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "claim", message: "Auditing OAuth tokens" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    assert.match(mcpText(claudeClaimResp), /Updated workingOn claim: Auditing OAuth tokens/);

    const codexClaimResp = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "claim", message: "Implementing queue watcher" },
      _meta: {
        threadId: codexThreadId,
        sessionId: codexThreadId,
        "x-codex-turn-metadata": {
          thread_id: codexThreadId,
          session_id: codexThreadId,
          model: "gpt-6.3-astra",
        },
      },
    });
    assert.match(mcpText(codexClaimResp), /Updated workingOn claim: Implementing queue watcher/);

    // Claude list shows Pi, Agy, and Codex (including Codex working_on and Agy working).
    const claudeListResp = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    const claudeListText = mcpText(claudeListResp);
    assert.match(claudeListText, /pi-coordinator/);
    assert.match(claudeListText, /agy-.*\[working\]/);
    assert.match(claudeListText, /Codex Builder.*working_on:Implementing queue watcher/);

    // Codex list shows Pi, Agy, and Claude (including Claude working_on and tool status).
    const codexListResp = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    const codexListText = mcpText(codexListResp);
    assert.match(codexListText, /pi-coordinator/);
    assert.equal(record(codexListResp["result"])["structuredContent"], undefined);
    assert.match(
      codexListText,
      /Claude Reviewer.*tool: mcp__pi-intercom__intercom.*working_on:Auditing OAuth tokens/,
    );

    // 6. Zero-turn `last` across all 3 external harnesses:
    // - Claude serves cached Stop.last_assistant_message directly (zero transcript lag).
    // - Codex falls back to documented codex app-server thread/turns/list before Stop, then prefers cached Stop reply.
    // - Agy serves transcript.jsonl.
    const claudeLast = await piPeer.last(claudeId);
    assert.ok(!("error" in claudeLast));
    assert.match(text(claudeLast.entryId), /^stop-/);
    assert.equal(claudeLast.text, "Claude finalized security review.");

    const codexLastFromClaude = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "last", to: "Codex Builder" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    assert.match(mcpText(codexLastFromClaude), /Codex finalized schema patch\./);
    const claudePage = record(record(codexLastFromClaude["result"])["structuredContent"]);
    assert.equal(record(claudePage["session"])["id"], codexId);
    assert.equal(claudePage["text"], "Codex finalized schema patch.");

    const agyLastFromCodex = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "last", to: agyId },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    assert.match(mcpText(agyLastFromCodex), /Agy finalized report\./);
    assert.equal(
      record(record(record(agyLastFromCodex["result"])["structuredContent"])["session"])["id"],
      agyId,
    );
    const lastFromAgy = await agyMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "last", to: [claudeId, codexId], exact: true },
      _meta: { "antigravity.google/conversation_id": agyConvId },
    });
    const agyResults = records(
      record(record(lastFromAgy["result"])["structuredContent"])["results"],
    );
    assert.deepEqual(
      agyResults.map((row) => record(record(row["details"])["session"])["id"]),
      [claudeId, codexId],
    );

    // 7. Busy steering: Pi -> Claude (drained on PostToolBatch) & Claude -> Codex (busy drained on PostToolUse).
    assert.equal((await piPeer.send(claudeId, { text: "Check refresh rotation" })).accepted, true);
    const claudeBatchResp = await waitFor(async () => {
      const resp = await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
        hook_event_name: "PostToolBatch",
        session_id: claudeSessionId,
        cwd: workspace,
      });
      return resp["hookSpecificOutput"] !== undefined ? resp : undefined;
    });
    const claudeContext = text(record(claudeBatchResp["hookSpecificOutput"])["additionalContext"]);
    assert.match(claudeContext, /Check refresh rotation/);
    assert.ok(
      claudeContext.includes(`**Intercom message from pi-coordinator** (cwd: ${workspace})`),
      claudeContext,
    );
    assertExactReply(claudeContext, "pi-coord-4way-0001");

    // Mark Codex busy so Claude -> Codex steers at PostToolUse instead of codex queue.
    await runHookScript(
      "src/pi-intercom/codex/hook-cli.ts",
      { hook_event_name: "UserPromptSubmit", session_id: codexThreadId, cwd: workspace },
      { env: { CODEX_HOME: codexHome } },
    );
    const claudeToCodex = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "send", to: "Codex Builder", message: "Steer while busy" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    assert.match(mcpText(claudeToCodex), /Message sent to Codex Builder/);
    const codexPostResp = await waitFor(async () => {
      const resp = await runHookScript(
        "src/pi-intercom/codex/hook-cli.ts",
        { hook_event_name: "PostToolUse", session_id: codexThreadId, cwd: workspace },
        { env: { CODEX_HOME: codexHome } },
      );
      return resp["hookSpecificOutput"] !== undefined ? resp : undefined;
    });
    const codexContext = text(record(codexPostResp["hookSpecificOutput"])["additionalContext"]);
    assert.match(codexContext, /Steer while busy/);
    assertExactReply(codexContext, claudeId);

    // 8. Idle wake: Codex (idle) wakes via `codex queue`, Claude (idle) wakes via `hook-cli wait` (exit 2).
    await runHookScript(
      "src/pi-intercom/codex/hook-cli.ts",
      {
        hook_event_name: "Stop",
        session_id: codexThreadId,
        cwd: workspace,
        last_assistant_message: "Codex turn complete.",
      },
      { env: { CODEX_HOME: codexHome } },
    );
    // Verify cached Stop.last_assistant_message now wins over older app-server turns on Codex.
    const codexCachedLast = await piPeer.last(codexId);
    assert.ok(!("error" in codexCachedLast));
    assert.equal(codexCachedLast.text, "Codex turn complete.");

    assert.equal(
      (await piPeer.send(codexId, { text: "Wake idle Codex via queue" })).accepted,
      true,
    );
    const queuedCall = await waitFor(() => readJsonLines(fakeCodex.log)[0]);
    const queuedArgv = queuedCall["argv"];
    assert.ok(Array.isArray(queuedArgv));
    assert.equal(queuedArgv[0], "queue");
    assert.equal(queuedArgv[1], "--thread");
    assert.equal(queuedArgv[2], codexThreadId);
    assert.equal(queuedArgv[3], "--message");
    assert.match(text(queuedArgv[4]), /Wake idle Codex via queue/);
    assertExactReply(text(queuedArgv[4]), "pi-coord-4way-0001");
    assert.equal(queuedCall["codexHome"], codexHome);

    // An empty newer Stop invalidates only the unpinned fast path.
    await runHookScript(
      "src/pi-intercom/codex/hook-cli.ts",
      {
        hook_event_name: "Stop",
        session_id: codexThreadId,
        turn_id: "newer-turn",
        last_assistant_message: "  ",
      },
      { env: { CODEX_HOME: codexHome } },
    );
    const pinned = await piPeer.last(codexId, { entryId: text(codexCachedLast.entryId) });
    assert.equal(record(pinned)["text"], "Codex turn complete.");
    assert.equal(record(await piPeer.last(codexId))["text"], "Codex finalized schema patch.");

    // Put Claude idle and arm the real `claude/hook-cli.ts wait` asyncRewake process.
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "Stop",
      session_id: claudeSessionId,
      cwd: workspace,
      last_assistant_message: "Claude turn complete.",
    });
    const waiter = spawn(process.execPath, ["src/pi-intercom/claude/hook-cli.ts", "wait"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let waiterStderr = "";
    waiter.stderr.setEncoding("utf8");
    waiter.stderr.on("data", (chunk: string) => {
      waiterStderr += chunk;
    });
    waiter.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: claudeSessionId }));
    const waiterExitPromise = waitForExitCode(waiter);

    // Wait until Claude status reflects the armed asyncRewake waiter, then send from Codex.
    await waitFor(async () => {
      const resp = await claudeMcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "status" },
        _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
      });
      return mcpText(resp).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined;
    });

    const codexToClaude = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "send", to: "Claude Reviewer", message: "Wake idle Claude now" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    assert.match(mcpText(codexToClaude), /Message sent to Claude Reviewer/);

    const waiterCode = await waiterExitPromise;
    assert.equal(waiterCode, 2);
    assert.match(waiterStderr, /Wake idle Claude now/);
    assert.match(waiterStderr, /Codex Builder/);
    assertExactReply(waiterStderr, codexId);

    // 9. Bidirectional send back to Pi from Codex & Claude.
    const piInbox: Message[] = [];
    piPeer.on("message", (_from: SessionInfo, message: Message) => {
      piInbox.push(message);
    });
    const codexPiReceipt = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "send", to: "pi-coordinator", message: "Hello from Codex" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    const claudePiReceipt = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "send", to: "pi-coordinator", message: "Hello from Claude" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    await waitFor(() =>
      piInbox.some((m) => m.content.text === "Hello from Codex") &&
      piInbox.some((m) => m.content.text === "Hello from Claude")
        ? true
        : undefined,
    );
    for (const [receipt, from] of [
      [codexPiReceipt, "Codex"],
      [claudePiReceipt, "Claude"],
    ] as const) {
      const details = record(record(receipt["result"])["structuredContent"]);
      assert.equal(details["recipient"], "pi-coord-4way-0001");
      assert.equal(
        details["messageId"],
        piInbox.find((item) => item.content.text === `Hello from ${from}`)?.id,
      );
    }

    // 10. Claude /clear identity transition: PreToolUse with new session_id routes MCP call accurately
    // even when MCP server still holds the startup CLAUDE_CODE_SESSION_ID env var.
    const clearedSessionId = "33333333-aaaa-4bbb-8ccc-444444444444";
    const clearedPeerId = externalPeerId("claude", clearedSessionId);
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionStart",
      session_id: clearedSessionId,
      cwd: workspace,
      source: "clear",
    });
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "PreToolUse",
      session_id: clearedSessionId,
      cwd: workspace,
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_after_clear_1",
    });
    const clearedStatusResp = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "status" },
      _meta: { "claudecode/toolUseId": "toolu_claude_after_clear_1" },
    });
    assert.match(mcpText(clearedStatusResp), new RegExp(clearedPeerId));

    // Identity-less MCP calls fail closed instead of guessing another session when multiple peers exist.
    const identitylessCodex = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "status" },
      _meta: {},
    });
    assert.equal(record(identitylessCodex["result"])["isError"], true);
    assert.match(mcpText(identitylessCodex), /Could not determine Codex thread ID/);

    const identitylessClaudeReply = await readLineFromSocket(
      hubSocket,
      JSON.stringify({
        type: "tool",
        harness: "claude",
        tool: "intercom",
        args: { action: "status" },
        context: {},
      }),
      5000,
    );
    const identitylessClaude = parseHubToolResult(
      parseJsonRecord(identitylessClaudeReply.line ?? ""),
    );
    assert.equal(identitylessClaude.isError, true);
    assert.match(
      identitylessClaude.content[0]?.text ?? "",
      /Could not determine Claude Code session ID/,
    );

    // Fast Stop continuation: a blocking Stop followed immediately by a clean Stop must re-arm idle wake.
    assert.equal((await piPeer.send(clearedPeerId, { text: "Block first stop" })).accepted, true);
    const blockedStopResp = await waitFor(async () => {
      const resp = await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
        hook_event_name: "Stop",
        session_id: clearedSessionId,
        cwd: workspace,
      });
      return resp["decision"] === "block" ? resp : undefined;
    });
    assert.match(text(blockedStopResp["reason"]), /Block first stop/);
    const cleanSecondStop = await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "Stop",
      session_id: clearedSessionId,
      cwd: workspace,
    });
    assert.deepEqual(cleanSecondStop, {});
    const fastWaiter = spawn(process.execPath, ["src/pi-intercom/claude/hook-cli.ts", "wait"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let fastWaiterStderr = "";
    fastWaiter.stderr.setEncoding("utf8");
    fastWaiter.stderr.on("data", (chunk: string) => {
      fastWaiterStderr += chunk;
    });
    fastWaiter.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: clearedSessionId }));
    const fastWaiterExit = waitForExitCode(fastWaiter);
    await waitFor(async () => {
      const resp = await claudeMcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "status" },
        _meta: { "claudecode/toolUseId": "toolu_claude_after_clear_1" },
      });
      return mcpText(resp).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined;
    });
    assert.equal(
      (await piPeer.send(clearedPeerId, { text: "Fast continuation wake" })).accepted,
      true,
    );
    assert.equal(await fastWaiterExit, 2);
    assert.match(fastWaiterStderr, /Fast continuation wake/);

    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionEnd",
      session_id: clearedSessionId,
    });

    // 11. Internal subagent isolation for both Claude Code and Codex.
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "PreToolUse",
      session_id: claudeSessionId,
      agent_id: "subagent-abc",
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_subagent_1",
    });
    const claudeSubagentResp = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: { "claudecode/toolUseId": "toolu_claude_subagent_1" },
    });
    assert.equal(record(claudeSubagentResp["result"])["isError"], true);
    assert.match(mcpText(claudeSubagentResp), /only to main Claude Code sessions/);

    const codexSubagentResp = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: {
        threadId: "child-thread-9999",
        sessionId: codexThreadId,
        "x-codex-turn-metadata": {
          thread_id: "child-thread-9999",
          session_id: codexThreadId,
          parent_thread_id: codexThreadId,
        },
      },
    });
    assert.equal(record(codexSubagentResp["result"])["isError"], true);
    assert.match(mcpText(codexSubagentResp), /only to main Codex sessions/);

    // 11. SessionEnd hooks unregister both peers cleanly.
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionEnd",
      session_id: claudeSessionId,
    });
    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "SessionEnd",
      session_id: codexThreadId,
    });
    await waitFor(async () => {
      const ids = new Set((await piPeer.listSessions()).map((s) => s.id));
      return !ids.has(claudeId) && !ids.has(codexId) ? true : undefined;
    });
    await agyMcp.close();
    await claudeMcp.close();
    await codexMcp.close();
  },
);

function delegationFixture(t: TestContext) {
  const agentDir = isolatedAgent(t);
  const testRoot = mkdtempSync(path.join(text(process.env["HOME"]), "harness-delegate-"));
  const workspace = path.join(testRoot, "workspace");
  mkdirSync(workspace, { recursive: true });
  deferCleanup(t, () => removeTempDir(testRoot));

  writeFileSync(
    path.join(agentDir, "settings.json"),
    JSON.stringify({
      defaultProvider: "single-agent-fixture",
      defaultModel: "literal-model",
      defaultThinkingLevel: "medium",
      extensions: [path.join(repoRoot, "test/fixtures/single-agent-provider.mjs")],
      defaultProjectTrust: "always",
      retry: { enabled: false },
      compaction: { enabled: false },
    }),
  );

  const prevPkgDir = process.env["PI_PACKAGE_DIR"];
  const prevTestRoot = process.env["SINGLE_AGENT_TEST_ROOT"];
  const prevOffline = process.env["PI_OFFLINE"];
  process.env["PI_PACKAGE_DIR"] = packageRoot();
  process.env["SINGLE_AGENT_TEST_ROOT"] = testRoot;
  process.env["PI_OFFLINE"] = "1";
  deferCleanup(t, () => {
    if (prevPkgDir === undefined) {
      delete process.env["PI_PACKAGE_DIR"];
    } else {
      process.env["PI_PACKAGE_DIR"] = prevPkgDir;
    }
    if (prevTestRoot === undefined) {
      delete process.env["SINGLE_AGENT_TEST_ROOT"];
    } else {
      process.env["SINGLE_AGENT_TEST_ROOT"] = prevTestRoot;
    }
    if (prevOffline === undefined) {
      delete process.env["PI_OFFLINE"];
    } else {
      process.env["PI_OFFLINE"] = prevOffline;
    }
  });

  return { workspace, testRoot, agentDir };
}

nodeTest(
  "a coalesced registration and wake restores a parked child and delivers retained mail once",
  { skip: !("readWorkingSession" in sdk) && "official Pi children remain resident" },
  async (t) => {
    const { workspace, agentDir, testRoot } = delegationFixture(t);
    const previous = process.env["SINGLE_AGENT_PARK_CLOCK"];
    process.env["SINGLE_AGENT_PARK_CLOCK"] = "park";
    deferCleanup(t, () => {
      if (previous === undefined) {
        delete process.env["SINGLE_AGENT_PARK_CLOCK"];
      } else {
        process.env["SINGLE_AGENT_PARK_CLOCK"] = previous;
      }
    });
    const makePeer = () =>
      createManagedClaudePeer(
        loadConfig(() => undefined),
        "park-reconnect",
        { cwd: workspace },
      ).peer;
    const first = makePeer();
    deferCleanup(t, () => first.close());
    await first.ensureConnected();
    const sender = new IntercomClient();
    deferCleanup(t, () => sender.disconnect());
    await sender.connect(
      {
        cwd: workspace,
        model: "fixture",
        rootSessionId: first.peerId,
        parentSessionId: first.peerId,
      },
      "sibling",
    );
    const launched = await first.executeDelegate(
      { prompt: "PARK_FIRST", readOnly: true },
      undefined,
    );
    assert.notEqual(launched.isError, true, JSON.stringify(launched.content));
    const id = text(launched.details?.["id"]);
    const dir = path.join(ownerDirectory(agentDir, first.peerId), id);
    const childSession = text(record(readJson(path.join(dir, "launch.json")))["sessionId"]);
    const childId = nativePeerId(childSession);
    await waitFor(() => (existsSync(path.join(dir, "result.json")) ? true : undefined));
    writeFileSync(path.join(testRoot, "advance-clock"), "");
    const parked = path.join(dir, "parked.json");
    await waitFor(() => (existsSync(parked) ? true : undefined), 15_000);
    const left = once(sender, "session_left");
    await first.close();
    await left;
    assert.equal((await sender.send(childId, { text: "ONE_RETAINED_WAKE" })).queued, true);

    // Hold the real broker's bytes until both length-prefixed frames can enter one data event.
    const connect = net.connect;
    let combined = false;
    const hook = t.mock.method(net, "connect", (endpoint: string) => {
      const socket = connect(endpoint);
      const push = socket.push.bind(socket);
      let bytes: Buffer = Buffer.alloc(0);
      socket.push = (chunk: unknown) => {
        if (combined || !Buffer.isBuffer(chunk)) {
          return push(chunk);
        }
        bytes = Buffer.concat([bytes, chunk]);
        if (bytes.length < 4) {
          return true;
        }
        const second = 4 + bytes.readUInt32BE(0);
        if (bytes.length < second + 4 || bytes.length < second + 4 + bytes.readUInt32BE(second)) {
          return true;
        }
        assert.equal(record(json(bytes.subarray(4, second).toString()))["type"], "registered");
        assert.equal(
          record(
            json(bytes.subarray(second + 4, second + 4 + bytes.readUInt32BE(second)).toString()),
          )["type"],
          "wake",
        );
        combined = true;
        return push(bytes);
      };
      return socket;
    });
    const wakes = t.mock.method(ParkedChildren.prototype, "wake");
    const next = makePeer();
    deferCleanup(t, () => next.close());
    const active = await next.ensureConnected();
    hook.mock.restore();
    assert.equal(combined, true);
    assert.equal(active.sessionId, first.peerId);
    const requests = () =>
      readJsonLines(path.join(testRoot, "requests.jsonl")).filter((r) =>
        JSON.stringify(r["context"]).includes("ONE_RETAINED_WAKE"),
      );
    await waitFor(() => requests()[0], 15_000);
    await active.listSessions();
    assert.equal(existsSync(parked), false);
    assert.deepEqual(
      wakes.mock.calls.map((call) => call.arguments[0]),
      [childId],
    );
    assert.equal(requests().length, 1);
    assert.equal(
      readJsonLines(path.join(testRoot, "native-actor-starts.jsonl")).filter(
        (r) => r["sessionId"] === childSession,
      ).length,
      2,
    );
  },
);

nodeTest(
  "Claude Code and Codex delegate native Pi child runs and receive completion wakes with subagent status",
  async (t) => {
    const { workspace, testRoot, agentDir } = delegationFixture(t);
    const fakeCodex = installFakeCodexCli(t, testRoot);
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    await hub.start();
    deferCleanup(t, () => hub.close());

    const claudeSessionId = "22222222-bbbb-4ccc-8ddd-333333333333";
    const codexThreadId = "01a276bb-ffff-7c22-a1c2-404e43308599";

    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionStart",
      session_id: claudeSessionId,
      cwd: workspace,
    });
    const claudeMcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
      CLAUDE_PROJECT_DIR: workspace,
    });
    const codexMcp = await startStdioMcp(t, "src/pi-intercom/codex/mcp-server.ts");

    // Codex rejects context: "fork" explicitly.
    const forkResp = await codexMcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "MUST_NOT_FORK", context: "fork" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    assert.equal(record(forkResp["result"])["isError"], true);
    assert.match(
      mcpText(forkResp),
      /Codex sessions do not have a native Pi session journal to fork/,
    );

    // Claude delegates a held native Pi child run, observes subagent status file and Intercom child listing.
    const delegateResp = await claudeMcp.call("tools/call", {
      name: "delegate",
      arguments: {
        prompt: "HOLD:claude",
        name: "claude-pi-worker",
        readOnly: true,
        thinking: "low",
      },
      _meta: {},
    });
    assert.notEqual(record(delegateResp["result"])["isError"], true, mcpText(delegateResp));
    const launchReceipt = record(json(mcpText(delegateResp)));
    const runId = text(launchReceipt["id"]);

    const requestsPath = path.join(testRoot, "requests.jsonl");
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:claude"),
      15_000,
    );
    assert.equal(existsSync(harnessSubagentsStatusPath("claude", claudeSessionId)), true);

    const childrenList = await waitFor(async () => {
      const resp = await claudeMcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "list", children: true },
        _meta: {},
      });
      const body = mcpText(resp);
      return body.includes("claude-pi-worker") ? body : undefined;
    }, 10_000);
    assert.match(childrenList, /claude-pi-worker/);

    // Transition Claude to idle on Stop, arm asyncRewake waiter, release the Pi child,
    // and verify completion wakes Claude with exit 2.
    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "Stop",
      session_id: claudeSessionId,
      cwd: workspace,
    });
    const waiter = spawn(process.execPath, ["src/pi-intercom/claude/hook-cli.ts", "wait"], {
      stdio: ["pipe", "pipe", "pipe"],
      env: process.env,
    });
    let waiterStderr = "";
    waiter.stderr.setEncoding("utf8");
    waiter.stderr.on("data", (chunk: string) => {
      waiterStderr += chunk;
    });
    waiter.stdin.end(JSON.stringify({ hook_event_name: "Stop", session_id: claudeSessionId }));
    const waiterExit = waitForExitCode(waiter);

    await waitFor(async () => {
      const resp = await claudeMcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "status" },
        _meta: {},
      });
      return mcpText(resp).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined;
    });

    writeFileSync(path.join(testRoot, "release-claude"), "ok");
    const exitCode = await waiterExit;
    assert.equal(exitCode, 2);
    assert.match(waiterStderr, new RegExp(runId));
    assert.match(waiterStderr, /CHILD_LITERAL_RESULT:HOLD:claude/);

    const inspectResp = await claudeMcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "inspect", id: runId },
      _meta: {},
    });
    assert.match(mcpText(inspectResp), /CHILD_LITERAL_RESULT:HOLD:claude/);

    // A child finishes during inference. Failure hands the batch to the idle queue.
    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "SessionStart",
      session_id: codexThreadId,
      cwd: workspace,
    });
    const codexDelegateResp = await codexMcp.call("tools/call", {
      name: "delegate",
      arguments: {
        prompt: "HOLD:codex",
        name: "codex-pi-worker",
        readOnly: true,
        thinking: "low",
      },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    assert.notEqual(
      record(codexDelegateResp["result"])["isError"],
      true,
      mcpText(codexDelegateResp),
    );
    const codexRunId = text(record(json(mcpText(codexDelegateResp)))["id"]);
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry["prompt"] === "HOLD:codex"),
      15_000,
    );
    assert.equal(existsSync(harnessSubagentsStatusPath("codex", codexThreadId)), true);

    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "PreModelRequest",
      session_id: codexThreadId,
      cwd: workspace,
    });
    writeFileSync(path.join(testRoot, "release-codex"), "ok");
    await waitFor(async () => {
      const status = await codexMcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "status" },
        _meta: { threadId: codexThreadId, sessionId: codexThreadId },
      });
      return mcpText(status).includes("Queued inbound messages: 1") ? true : undefined;
    });
    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "PostModelRequest",
      status: "failed",
      error: "quota",
      session_id: codexThreadId,
      cwd: workspace,
    });
    const codexCompletion = await waitFor(() => readJsonLines(fakeCodex.log)[0], 10_000);
    const codexArgv = codexCompletion["argv"];
    assert.ok(Array.isArray(codexArgv));
    assert.equal(codexArgv[0], "queue");
    assert.equal(codexArgv[2], codexThreadId);
    assert.match(text(codexArgv[4]), new RegExp(codexRunId));
    assert.match(text(codexArgv[4]), /CHILD_LITERAL_RESULT:HOLD:codex/);
    const receipts = path.join(
      ownerDirectory(agentDir, externalPeerId("codex", codexThreadId)),
      "codex-receipts.json",
    );
    await waitFor(() => (existsSync(receipts) ? true : undefined));
    assert.deepEqual(record(readJson(receipts))["completions"], [codexRunId]);
    assert.deepEqual(
      await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
        hook_event_name: "UserPromptSubmit",
        session_id: codexThreadId,
        cwd: workspace,
      }),
      {},
    );
    assert.equal(readJsonLines(fakeCodex.log).length, 1);

    await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
      hook_event_name: "SessionEnd",
      session_id: claudeSessionId,
    });
    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "SessionEnd",
      session_id: codexThreadId,
    });
    await claudeMcp.close();
    await codexMcp.close();
  },
);
