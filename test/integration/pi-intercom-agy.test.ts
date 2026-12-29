import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  type WatchListener,
  type WatchOptionsWithStringEncoding,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as nodeTest, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { packageRoot } from "../../src/agent/host.ts";
import { ownerDirectory, runDirectory, write } from "../../src/agent/storage.ts";
import { delegateSchema, runsSchema } from "../../src/agent/tool-schemas.ts";
import { AgyBridgeHub } from "../../src/pi-intercom/agy/hub.ts";
import {
  agyConversationIndexPath,
  agyPeerId,
  agyWakeDir,
  agyWakeFilePath,
  prepareAgyControlSocketPath,
} from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { intercomConfigPath } from "../../src/pi-intercom/config.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { intercomSchema } from "../../src/pi-intercom/tool-schemas.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, record, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import { waitForValue as waitFor } from "../support/native-readiness.ts";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function isolatedAgent(t: TestContext): string {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const directory = mkdtempSync(path.join(text(process.env.HOME), "agy-agent-"));
  process.env.PI_CODING_AGENT_DIR = directory;
  deferCleanup(t, () => {
    if (previous === undefined) {
      delete process.env.PI_CODING_AGENT_DIR;
    } else {
      process.env.PI_CODING_AGENT_DIR = previous;
    }
    removeTempDir(directory);
  });
  return directory;
}

interface McpHarness {
  readonly proc: ChildProcess;
  readonly call: (
    method: string,
    params?: Readonly<Record<string, unknown>>,
  ) => Promise<Readonly<Record<string, unknown>>>;
  readonly close: () => Promise<void>;
}

async function startMcpServer(
  t: TestContext,
  extraEnv?: Readonly<Record<string, string>>,
): Promise<McpHarness> {
  const proc = spawn(process.execPath, ["src/pi-intercom/agy/mcp-server.ts"], {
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
    const id = parsed.id;
    if (typeof id === "number") {
      const resolve = pending.get(id);
      if (resolve) {
        pending.delete(id);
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
      }, 5_000);
      killTimer.unref();
      try {
        await exited;
      } finally {
        clearTimeout(killTimer);
      }
    }
  };
  deferCleanup(t, close);

  // Wait until the control socket is published and MCP initialize negotiates protocol version.
  const initResp = await call("initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0" },
  });
  assert.equal(record(initResp.result).protocolVersion, "2025-11-25");
  await waitFor(() => (existsSync(agyControlSocketPath(process.pid)) ? true : undefined));
  return { proc, call, close };
}

async function runHook(
  payload: Readonly<Record<string, unknown>>,
  subcommand?: "title",
): Promise<Readonly<Record<string, unknown>>> {
  const args =
    subcommand !== undefined
      ? ["src/pi-intercom/agy/hook-cli.ts", subcommand]
      : ["src/pi-intercom/agy/hook-cli.ts"];
  const child = execFileAsync(process.execPath, args, {
    maxBuffer: 1024 * 1024,
  });
  child.child.stdin?.end(JSON.stringify(payload));
  const { stdout } = await child;
  return stdout.trim() === "" ? {} : record(json(stdout));
}

function mcpText(response: Readonly<Record<string, unknown>>): string {
  const result = record(response.result);
  const content = result.content;
  assert.ok(Array.isArray(content) && content.length > 0);
  return text(record(content[0]).text);
}

function replyArguments(message: string) {
  const args = /intercom\((\{.+\})\)/u.exec(message)?.[1];
  assert.ok(args !== undefined, message);
  return json(args);
}

async function checkReplyRoute(
  mcp: McpHarness,
  conversationId: string,
  sender: IntercomClient,
  delivered: string,
  expectedAddress: string,
) {
  const reply = replyArguments(delivered);
  const send = (args: Readonly<Record<string, unknown>>) =>
    mcp.call("tools/call", {
      name: "intercom",
      arguments: args,
      _meta: {
        "antigravity.google/conversation_id": conversationId,
        "antigravity.google/root_conversation_id": conversationId,
      },
    });
  const id = text(sender.sessionId);
  const replies: Message[] = [];
  sender.on("message", (_from: SessionInfo, message: Message) => {
    replies.push(message);
  });
  sender.updatePresence({ name: "renamed-coordinator" });
  await waitFor(async () =>
    (await sender.listSessions()).find(
      (peer) => peer.id === id && peer.name === "renamed-coordinator",
    ),
  );
  const sent = await send({ ...reply, message: "Token rotation looks good." });
  assert.ok(mcpText(sent).includes(`Message sent to ${expectedAddress}`), mcpText(sent));
  const received = await waitFor(() => replies[0]);
  assert.equal(received.content.text, "Token rotation looks good.");

  // The conversation retains the printed call even after agy retires its idle peer.
  const cwd = text(process.env.HOME);
  const peerId = agyPeerId(conversationId);
  await runHook({ hookEventName: "Stop", conversationId, terminationReason: "NO_TOOL_CALL" });
  await runHook({ hookEventName: "SessionStart", conversationId: "conv-other", cwd });
  await waitFor(async () =>
    (await sender.listSessions()).some((peer) => peer.id === peerId) ? undefined : true,
  );
  await runHook({ hookEventName: "SessionStart", conversationId, cwd });
  await waitFor(async () => (await sender.listSessions()).find((peer) => peer.id === peerId));

  // Once the sender leaves, even a session named exactly like its ID must not get the reply.
  await sender.disconnect();
  await sender.connect({ name: id, cwd, model: "fixture" }, "replacement");
  await waitFor(async () =>
    (await sender.listSessions()).some((peer) => peer.id === id) ? undefined : true,
  );
  const missing = await send({ ...reply, message: "Original sender only." });
  await sender.listSessions();
  assert.equal(replies.length, 1);
  assert.deepEqual(reply, { action: "send", to: expectedAddress, exact: true, message: "..." });
  assert.equal(record(missing.result).isError, true, mcpText(missing));
  assert.match(
    mcpText(missing),
    expectedAddress.includes("@")
      ? /original peer .* no longer connected/
      : /was not sent: connected session not found\./,
  );

  const ordinary = await send({ action: "send", to: expectedAddress, message: "By name." });
  assert.ok(mcpText(ordinary).includes(`Message sent to ${expectedAddress}`), mcpText(ordinary));
  assert.equal((await waitFor(() => replies[1])).content.text, "By name.");
}

function assertMcpToolsList(toolsList: Readonly<Record<string, unknown>>): void {
  const tools = record(toolsList.result).tools;
  assert.ok(Array.isArray(tools) && tools.length === 3);
  const byName = new Map(
    tools.map((entry) => {
      const parsed = record(entry);
      return [text(parsed.name), parsed] as const;
    }),
  );
  const intercomTool = record(byName.get("intercom"));
  const intercomWire = record(intercomTool.inputSchema);
  const intercomProps = record(intercomWire.properties);
  assert.deepEqual(
    Object.keys(intercomProps).sort(),
    [...Object.keys(intercomSchema.properties), "exact"].sort(),
  );
  assert.deepEqual(intercomWire.required, intercomSchema.required);
  assert.equal(intercomWire.additionalProperties, false);
  assert.equal(
    record(intercomProps.offset).minimum,
    record(intercomSchema.properties.offset).minimum,
  );
  assert.equal(
    record(intercomProps.limit).minimum,
    record(intercomSchema.properties.limit).minimum,
  );
  assert.equal(
    record(intercomProps.limit).maximum,
    record(intercomSchema.properties.limit).maximum,
  );

  const delegateTool = record(byName.get("delegate"));
  const delegateWire = record(delegateTool.inputSchema);
  // Only native Pi mains have a session journal to fork from a historical entry ID.
  assert.deepEqual(
    Object.keys(record(delegateWire.properties)).sort(),
    Object.keys(delegateSchema.properties)
      .filter((key) => key !== "forkEntryId")
      .sort(),
  );
  assert.deepEqual(delegateWire.required, delegateSchema.required);
  assert.equal(delegateWire.additionalProperties, false);

  const runsTool = record(byName.get("agent_runs"));
  const runsWire = record(runsTool.inputSchema);
  const runsProps = record(runsWire.properties);
  // Only native Pi mains have a journal for child report decisions.
  assert.deepEqual(
    Object.keys(runsProps).sort(),
    Object.keys(runsSchema.properties)
      .filter((key) => key !== "ids")
      .sort(),
  );
  assert.deepEqual(record(runsProps.action).enum, ["list", "inspect", "continue", "stop"]);
  const runIdHint = "Run UUID or unique 8+ hex prefix from list; never the display name.";
  assert.equal(record(runsSchema.properties.id).description, runIdHint);
  assert.equal(record(runsProps.id).description, runIdHint);
  assert.deepEqual(runsWire.required, runsSchema.required);
  assert.equal(runsWire.additionalProperties, false);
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

function installFakeAgentApiWake(
  workspace: string,
  convId: string,
): {
  readonly wakeLog: string;
  readonly wakePath: string;
} {
  const wakeLog = path.join(workspace, "agentapi-calls.jsonl");
  const fakeAgy = path.join(workspace, "fake-agy.mjs");
  writeFileSync(
    fakeAgy,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN }) + "\\n");`,
      'process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }) + "\\n");',
    ].join("\n"),
  );
  chmodSync(fakeAgy, 0o755);
  mkdirSync(agyWakeDir(), { recursive: true, mode: 0o700 });
  const wakePath = agyWakeFilePath(convId);
  writeFileSync(
    wakePath,
    [
      "ANTIGRAVITY_LS_ADDRESS=localhost:54321",
      "ANTIGRAVITY_CSRF_TOKEN=secret-csrf-token",
      `ANTIGRAVITY_AGENTAPI_EXE=${fakeAgy}`,
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  return { wakeLog, wakePath };
}

nodeTest("agy commands run through a symlinked package but stay inert on import", (t) => {
  const cwd = isolatedAgent(t);
  fs.symlinkSync(repoRoot, path.join(cwd, "pi-subagents"), "junction");
  const hook = "./pi-subagents/src/pi-intercom/agy/hook-cli.ts";
  const server = "./pi-subagents/src/pi-intercom/agy/mcp-server.ts";
  const run = (args: string[], input: string) =>
    execFileSync(process.execPath, args, { cwd, input, encoding: "utf8", timeout: 10_000 });

  const payload = JSON.stringify({ hookEventName: "PreToolUse" });
  assert.deepEqual(json(run([hook], payload)), { decision: "allow" });
  const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
  assert.deepEqual(json(run([server], `${ping}\n`)), { jsonrpc: "2.0", id: 1, result: {} });
  const imports = `import "${hook}"; import "${server}"; process.stdout.write("imported");`;
  assert.equal(run(["--input-type=module", "--eval", imports], payload), "imported");
});

nodeTest("agy replies to the exact native sender after a cross-device relay exits", async (t) => {
  const cwd = isolatedAgent(t);
  mkdirSync(path.dirname(intercomConfigPath()), { recursive: true });
  writeFileSync(intercomConfigPath(), JSON.stringify({ device: "laptop", otherDevices: ["desk"] }));
  // Loop SSH back to the real command on this fixture's private broker.
  writeFileSync(
    path.join(cwd, "ssh"),
    `#!/bin/sh\necho\nexec '${process.execPath}' src/pi-intercom/remote-cli.ts\n`,
    { mode: 0o755 },
  );
  const mcp = await startMcpServer(t, { PATH: `${cwd}${path.delimiter}${text(process.env.PATH)}` });
  const conversationId = "conv-cross-device";
  await runHook({ hookEventName: "SessionStart", conversationId, cwd });
  const sender = new IntercomClient();
  deferCleanup(t, () => sender.disconnect());
  await sender.connect({ name: "pi-coordinator", cwd, model: "fixture" }, "pi-coord-11112222");

  const child = execFileAsync(process.execPath, ["src/pi-intercom/remote-cli.ts"]);
  child.child.stdin?.end(
    JSON.stringify({
      version: 1,
      command: "send",
      origin: "desk",
      device: "laptop",
      from: { id: "pi-coord-11112222", name: "pi-coordinator", cwd },
      to: agyPeerId(conversationId),
      timeoutMs: 5000,
      nativeSender: true,
      message: { text: "Native cross-device send", messageId: "native-cross-device-send" },
    }),
  );
  const { stdout } = await child;
  assert.equal(record(record(json(stdout)).receipt).accepted, true);

  const delivered = await waitFor(async () => {
    const response = await runHook({
      hookEventName: "Stop",
      conversationId,
      terminationReason: "NO_TOOL_CALL",
    });
    return response.decision === "continue" ? text(response.reason) : undefined;
  });
  assert.match(delivered, /Native cross-device send/u);
  assert.ok(
    delivered.includes(`**Intercom message from pi-coordinator@desk** (cwd: ${cwd})`),
    delivered,
  );
  await checkReplyRoute(mcp, conversationId, sender, delivered, "pi-coord-11112222@desk");
});

nodeTest(
  "agy MCP bridge supports bidirectional Intercom messaging, wake via agentapi, last, title sync, and clean exit",
  async (t) => {
    isolatedAgent(t);
    const workspace = mkdtempSync(path.join(text(process.env.HOME), "agy-ws-"));
    deferCleanup(t, () => removeTempDir(workspace));

    // Start real broker via a Pi peer client after MCP server boots (or let MCP spawn it).
    const mcp = await startMcpServer(t);
    assertMcpToolsList(await mcp.call("tools/list"));

    const convId = "conv-main-11112222";
    const peerId = agyPeerId(convId);
    const transcriptPath = path.join(workspace, "transcript.jsonl");
    writeFileSync(
      transcriptPath,
      `${JSON.stringify({
        step_index: 3,
        source: "MODEL",
        type: "PLANNER_RESPONSE",
        status: "DONE",
        content: "Final agy analysis from transcript.",
      })}\n`,
    );

    // 1. SessionStart auto-registers agy on the broker (spawning broker if needed).
    const startResp = await runHook({
      hookEventName: "SessionStart",
      conversationId: convId,
      cwd: workspace,
      transcriptPath,
      modelName: "Gemini 4 Neon (Low)",
    });
    assert.deepEqual(startResp, {});

    // Connect a Pi peer and verify agy is discoverable.
    const piPeer = new IntercomClient();
    piPeer.on("error", () => {
      // Disconnects are handled in test teardown.
    });
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      {
        name: "pi-coordinator",
        cwd: workspace,
        model: "gpt-6.2",
        status: "idle",
      },
      "pi-coord-11112222",
    );

    const agySession = await waitFor(async () =>
      (await piPeer.listSessions()).find((session) => session.id === peerId),
    );
    assert.equal(agySession.model, "agy (Gemini 4 Neon (Low))");
    assert.equal(agySession.cwd, workspace);

    // 2. Title sync updates agy peer name, and claim updates workingOn.
    await runHook(
      { conversation_id: convId, conversation_title: "Auth Reviewer", cwd: workspace },
      "title",
    );
    await waitFor(async () => {
      const found = (await piPeer.listSessions()).find((s) => s.id === peerId);
      return found?.name === "Auth Reviewer" ? found : undefined;
    });

    const claimResp = await mcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "claim", message: "Reviewing OAuth flow" },
      _meta: {
        "antigravity.google/conversation_id": convId,
        "antigravity.google/root_conversation_id": convId,
      },
    });
    assert.match(mcpText(claimResp), /Updated workingOn claim: Reviewing OAuth flow/);

    const listResp = await mcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: {
        "antigravity.google/conversation_id": convId,
        "antigravity.google/root_conversation_id": convId,
      },
    });
    assert.match(mcpText(listResp), /pi-coordinator/);
    assert.match(mcpText(listResp), /working_on:Reviewing OAuth flow/);

    // 3. Zero-turn last reads agy's transcript.jsonl directly.
    const lastResp = await piPeer.last(peerId);
    assert.ok(!("error" in lastResp));
    assert.equal(lastResp.entryId, "step-3");
    assert.equal(lastResp.text, "Final agy analysis from transcript.");

    // 4. Fallback hook delivery while active (before wake env exists).
    const activeMsg = await piPeer.send(peerId, { text: "Queued while active" });
    assert.equal(activeMsg.accepted, true);
    const stopResp = await waitFor(async () => {
      const resp = await runHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      });
      return resp.decision === "continue" ? resp : undefined;
    });
    assert.match(text(stopResp.reason), /Queued while active/);

    const forwarder = new IntercomClient();
    deferCleanup(t, () => forwarder.disconnect());
    await forwarder.connect(
      { name: "pr-review@desk", cwd: workspace, model: "remote-cli" },
      "forward-command",
    );
    for (const [returnAddress, hint] of [
      [undefined, "no Intercom reply address"],
      [
        "grok-bot-fitch-os",
        "Reply via intercom send to `grok-bot-fitch-os` (if needed; no acknowledgements)",
      ],
    ] as const) {
      const notice = returnAddress === undefined ? "One-way review notice" : "Replyable review";
      assert.equal((await forwarder.send(peerId, { text: notice, returnAddress })).accepted, true);
      const forwarded = await waitFor(async () => {
        const response = await runHook({
          hookEventName: "Stop",
          conversationId: convId,
          terminationReason: "NO_TOOL_CALL",
        });
        return response.decision === "continue" ? text(response.reason) : undefined;
      });
      assert.ok(
        forwarded.includes(`**📨 Forwarded by pr-review@desk** · ${hint}\n\n${notice}`),
        forwarded,
      );
      assert.doesNotMatch(forwarded, /To reply, call|intercom\(|forward-command/);
    }

    // Now finish the turn cleanly so agy becomes idle.
    const idleStop = await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(idleStop, {});

    // 5. Idle send without wake credentials queues for the next hook turn without emitting an error reply.
    const queuedSend = await piPeer.send(peerId, {
      text: "Queued while idle without wake credentials",
    });
    assert.equal(queuedSend.accepted, true);
    const drainedOnResume = await waitFor(async () => {
      const response = await runHook({
        hookEventName: "PreInvocation",
        conversationId: convId,
      });
      const steps = response.injectSteps;
      if (!Array.isArray(steps) || steps.length === 0) {
        return;
      }
      const first = record(steps[0]);
      const sys = record(first.systemMessage);
      return text(sys.systemMessage);
    });
    assert.match(drainedOnResume, /Queued while idle without wake credentials/);
    assert.deepEqual(replyArguments(drainedOnResume), {
      action: "send",
      to: "pi-coord-11112222",
      exact: true,
      message: "...",
    });
    assert.doesNotMatch(drainedOnResume, /"action":"reply"/);

    await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });

    // 6. Install wake credentials with a fake agentapi executable and test idle wake + send back.
    const wakeLog = path.join(workspace, "agentapi-calls.jsonl");
    const fakeAgy = path.join(workspace, "fake-agy.mjs");
    writeFileSync(
      fakeAgy,
      [
        `#!${process.execPath}`,
        'import { appendFileSync } from "node:fs";',
        `appendFileSync(${JSON.stringify(wakeLog)}, JSON.stringify({ argv: process.argv.slice(2), ls: process.env.ANTIGRAVITY_LS_ADDRESS, csrf: process.env.ANTIGRAVITY_CSRF_TOKEN }) + "\\n");`,
        'process.stdout.write(JSON.stringify({ response: { sendMessage: { ok: true } } }) + "\\n");',
      ].join("\n"),
    );
    chmodSync(fakeAgy, 0o755);
    mkdirSync(agyWakeDir(), { recursive: true, mode: 0o700 });
    const wakePath = agyWakeFilePath(convId);
    writeFileSync(
      wakePath,
      [
        "ANTIGRAVITY_LS_ADDRESS=localhost:54321",
        "ANTIGRAVITY_CSRF_TOKEN=secret-csrf-token",
        `ANTIGRAVITY_AGENTAPI_EXE=${fakeAgy}`,
      ].join("\n") + "\n",
      { mode: 0o600 },
    );

    const wakeSend = await piPeer.send(peerId, {
      text: "Check token rotation?",
    });
    assert.equal(wakeSend.accepted, true);

    const wakeCall = await waitFor(() => readJsonLines(wakeLog)[0]);
    assert.equal(wakeCall.ls, "localhost:54321");
    assert.equal(wakeCall.csrf, "secret-csrf-token");
    const argv = wakeCall.argv;
    assert.ok(Array.isArray(argv));
    assert.equal(argv[0], "agentapi");
    assert.equal(argv[1], "send-message");
    assert.equal(argv[3], convId);
    assert.match(text(argv[4]), /Check token rotation\?/);
    assert.doesNotMatch(text(argv[4]), /"action":"reply"/);
    await checkReplyRoute(mcp, convId, piPeer, text(argv[4]), "pi-coord-11112222");

    // Removed actions are rejected by MCP input validation.
    for (const removed of [
      { action: "ask", to: "pi-coordinator", message: "retired" },
      { action: "reply", message: "retired" },
      { action: "pending" },
    ]) {
      const resp = await mcp.call("tools/call", {
        name: "intercom",
        arguments: removed,
        _meta: {
          "antigravity.google/conversation_id": convId,
          "antigravity.google/root_conversation_id": convId,
        },
      });
      assert.equal(record(resp.result).isError, true);
      assert.match(mcpText(resp), /Invalid intercom tool arguments/);
    }

    // 7. Malformed attachments fail validation instead of silently dropping entries, and subagents are rejected.
    const badAttachResp = await mcp.call("tools/call", {
      name: "intercom",
      arguments: {
        action: "send",
        to: "pi-coordinator",
        message: "hi",
        attachments: [{ type: "bogus", name: "a.txt", content: "x" }],
      },
      _meta: {
        "antigravity.google/conversation_id": convId,
        "antigravity.google/root_conversation_id": convId,
      },
    });
    assert.equal(record(badAttachResp.result).isError, true);
    assert.match(mcpText(badAttachResp), /Invalid intercom tool arguments/);

    for (const [toolName, toolArgs] of [
      ["intercom", { action: "list" }],
      ["delegate", { prompt: "Subagent forbidden" }],
      ["agent_runs", { action: "list" }],
    ] as const) {
      const subagentResp = await mcp.call("tools/call", {
        name: toolName,
        arguments: toolArgs,
        _meta: {
          "antigravity.google/conversation_id": "conv-sub-99998888",
          "antigravity.google/root_conversation_id": convId,
        },
      });
      assert.equal(record(subagentResp.result).isError, true);
      assert.match(mcpText(subagentResp), /only to main agy sessions/);
    }

    // 8. Closing MCP server unregisters agy, removes its socket, and preserves shell-owned wake file.
    await mcp.close();
    await waitFor(async () =>
      (await piPeer.listSessions()).some((session) => session.id === peerId) ? undefined : true,
    );
    assert.equal(existsSync(agyControlSocketPath(process.pid)), false);
    assert.equal(existsSync(wakePath), true);
  },
);

function mockReclaimTriggers(
  t: TestContext,
  watch: (
    dir: string,
    options: WatchOptionsWithStringEncoding,
    listener: WatchListener<string>,
  ) => fs.FSWatcher,
) {
  const watcher = t.mock.method(fs, "watch", watch);
  syncBuiltinESMExports();
  deferCleanup(t, () => {
    // Restore real timers before publishing built-in exports, even on early failure.
    t.mock.timers.reset();
    watcher.mock.restore();
    syncBuiltinESMExports();
  });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return watcher;
}

nodeTest(
  "AgyBridgeHub preserves a live socket, reclaims it without watch events, and only unlinks its own inode",
  async (t) => {
    isolatedAgent(t);
    const sharedLsPid = process.pid + 100_000;
    const socketPath = agyControlSocketPath(sharedLsPid);
    const hubA = new AgyBridgeHub(sharedLsPid);
    const hubB = new AgyBridgeHub(sharedLsPid);
    deferCleanup(t, async () => {
      await hubB.close();
      await hubA.close();
    });

    const socketA = await hubA.start();
    assert.equal(socketA, socketPath);

    // Exercise the fallback deterministically. The next test isolates watcher delivery.
    const watch = mockReclaimTriggers(t, () => {
      throw new Error("Directory watching unavailable");
    });

    // A second hub for the same Language Server must not steal or unlink the live socket.
    const socketB = await hubB.start();
    assert.equal(socketB, null);
    assert.equal(watch.mock.callCount(), 1);
    assert.equal(hubB.controlSocketPath, null);

    // Hub A's control socket remains live while Hub B waits to reclaim.
    assert.equal(existsSync(socketPath), true);
    const probeA = net.createConnection(socketPath);
    deferCleanup(t, () => {
      probeA.destroy();
    });
    await once(probeA, "connect");
    probeA.end();

    // Once Hub A closes, surviving Hub B automatically reclaims the shared socket and serves hooks.
    await hubA.close();
    t.mock.timers.runAll();
    t.mock.timers.reset();
    await waitFor(() => (hubB.controlSocketPath === socketPath ? true : undefined));
    const reply = await new Promise<string>((resolve, reject) => {
      const client = net.createConnection(socketPath);
      client.setEncoding("utf8");
      let buf = "";
      client.once("error", reject);
      client.once("connect", () => {
        client.write(
          `${JSON.stringify({ type: "hook", payload: { hookEventName: "PreToolUse" } })}\n`,
        );
      });
      client.on("data", (chunk: string) => {
        buf += chunk;
        if (buf.includes("\n")) {
          client.end();
          resolve(buf.trim());
        }
      });
    });
    assert.deepEqual(json(reply), { decision: "allow" });

    // If a successor binds a fresh inode at the path after an external replace, Hub B's close must not remove it.
    const successor = net.createServer();
    deferCleanup(
      t,
      () =>
        new Promise<void>((resolve) => {
          successor.close(() => resolve());
        }),
    );
    rmSync(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      successor.once("error", reject);
      successor.listen(socketPath, () => resolve());
    });

    await hubB.close();
    assert.equal(existsSync(socketPath), true);
    const probeSuccessor = net.createConnection(socketPath);
    deferCleanup(t, () => {
      probeSuccessor.destroy();
    });
    await once(probeSuccessor, "connect");
    probeSuccessor.end();
  },
);

nodeTest(
  "AgyBridgeHub rechecks a watcher notification received during a live socket probe",
  async (t) => {
    isolatedAgent(t);
    const lsPid = process.pid + 100_000;
    const socketPath = prepareAgyControlSocketPath(lsPid);
    const owner = net.createServer();
    deferCleanup(t, () => {
      owner.close();
    });
    owner.listen(socketPath);
    await once(owner, "listening");

    const watch = fs.watch;
    let notify: (() => void) | undefined;
    // Only the watcher may trigger a retry in this test; the fallback clock never advances.
    mockReclaimTriggers(t, (dir, options, listener) => {
      notify = () => listener("rename", path.basename(socketPath));
      return watch(dir, options);
    });
    const hub = new AgyBridgeHub(lsPid);
    deferCleanup(t, () => hub.close());
    assert.equal(await hub.start(), null);
    assert.ok(notify);
    const emitChange = notify;

    const connect = net.createConnection;
    t.mock.method(
      net,
      "createConnection",
      () => {
        const probe = connect(socketPath);
        probe.once("connect", () => {
          // Deliver the unlink notification before the hub consumes this successful connection.
          owner.close();
          emitChange();
        });
        return probe;
      },
      { times: 1 },
    );
    emitChange();
    await waitFor(() => (hub.controlSocketPath === socketPath ? true : undefined));
  },
);

nodeTest(
  "agy MCP server delegates native Pi child runs, delivers wake and hook completions without duplicates, and manages runs via agent_runs",
  async (t) => {
    const agentDir = isolatedAgent(t);
    const testRoot = mkdtempSync(path.join(text(process.env.HOME), "agy-delegate-root-"));
    const workspace = path.join(testRoot, "workspace");
    const subWorkspace = path.join(testRoot, "sub-workspace");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(subWorkspace, { recursive: true });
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

    const extraEnv = {
      PI_CODING_AGENT_DIR: agentDir,
      PI_PACKAGE_DIR: packageRoot(),
      SINGLE_AGENT_TEST_ROOT: testRoot,
      PI_OFFLINE: "1",
    };
    const mcp = await startMcpServer(t, extraEnv);
    const convId = "conv-delegate-11112222";
    const peerId = agyPeerId(convId);
    const meta = {
      "antigravity.google/conversation_id": convId,
      "antigravity.google/root_conversation_id": convId,
    };

    await runHook({ hookEventName: "SessionStart", conversationId: convId, cwd: workspace });

    // Empty inventory before any delegation, and honest rejection of context: "fork".
    const initialList = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "list" },
      _meta: meta,
    });
    assert.notEqual(record(initialList.result).isError, true);
    assert.equal(mcpText(initialList), "No saved agent runs.");

    const forkResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "MUST_NOT_FORK", context: "fork" },
      _meta: meta,
    });
    assert.equal(record(forkResp.result).isError, true);
    assert.match(mcpText(forkResp), /native Pi session journal to fork/);
    assert.match(mcpText(forkResp), /context: "fresh"/);

    // Spawn a real held child run with readOnly: true, explicit cwd, thinking, and null optional fields.
    const delegateResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: {
        prompt: "HOLD:first",
        name: "readonly-auditor",
        cwd: subWorkspace,
        readOnly: true,
        context: null,
        model: "null",
        thinking: "high",
      },
      _meta: meta,
    });
    assert.notEqual(record(delegateResp.result).isError, true, mcpText(delegateResp));
    const launchReceipt = record(json(mcpText(delegateResp)));
    const run1Id = text(launchReceipt.id);
    assert.equal(launchReceipt.receipt, "launch");
    assert.equal(launchReceipt.readOnly, true);
    assert.equal(launchReceipt.thinking, "high");
    assert.equal(launchReceipt.model, "single-agent-fixture/literal-model");

    // Active status snapshot is immediately published for AGY statusline consumers before completion.
    const liveStatus = readHarnessSubagentsStatus("agy", convId);
    assert.ok(liveStatus !== undefined, "expected active status snapshot right after delegate");
    assert.equal(liveStatus.activeCount, 1);
    const [liveRun] = liveStatus.active;
    assert.ok(liveRun !== undefined);
    assert.equal(liveRun.id, run1Id);
    assert.equal(liveRun.name, "readonly-auditor");
    assert.equal(liveRun.provider, "single-agent-fixture");
    assert.equal(liveRun.model, "literal-model");
    assert.equal(liveRun.thinking, "high");
    assert.equal(liveRun.readOnly, true);

    // Observe the real native child provider request on disk.
    const requestsPath = path.join(testRoot, "requests.jsonl");
    const firstReq = await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry.prompt === "HOLD:first"),
      15_000,
    );
    assert.equal(firstReq.cwd, realpathSync(subWorkspace));
    assert.equal(firstReq.root, peerId);
    assert.equal(firstReq.parent, peerId);
    assert.equal(firstReq.thinking, "high");
    assert.equal(firstReq.model, "literal-model");

    // Intercom lists the running child under the agy main session's group, and switching active main does not retire it.
    const intercomWithChildren = await waitFor(async () => {
      const resp = await mcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "list", children: true },
        _meta: meta,
      });
      const body = mcpText(resp);
      return body.includes("readonly-auditor") ? body : undefined;
    }, 10_000);
    assert.match(intercomWithChildren, /readonly-auditor/);

    await runHook({
      hookEventName: "SessionStart",
      conversationId: "conv-other-33334444",
      cwd: workspace,
    });
    const runsWhileRunning = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "list" },
      _meta: meta,
    });
    assert.match(mcpText(runsWhileRunning), new RegExp(`${run1Id} running`));
    assert.match(mcpText(runsWhileRunning), /\[read-only\]/);

    // Publish a tripwire note while the child is held: no completion can wake the parent for it.
    const { wakeLog, wakePath } = installFakeAgentApiWake(workspace, convId);
    const runDir = runDirectory(ownerDirectory(agentDir, peerId), run1Id);
    write(path.join(runDir, "overseer-notes.json"), {
      version: 1,
      notes: [
        {
          id: "local-ci",
          runId: run1Id,
          owner: peerId,
          at: Date.now(),
          model: "overseer-tripwire",
          summary: "Child ran a full local CI suite.",
          findings: [],
        },
      ],
    });
    const noteWake = await waitFor(() => readJsonLines(wakeLog)[0], 15_000);
    assert.ok(Array.isArray(noteWake.argv));
    assert.match(text(noteWake.argv[2]), /^--title=Overseer heads-up/u);
    assert.equal(noteWake.argv[3], convId);
    assert.match(text(noteWake.argv[4]), /Child ran a full local CI suite/u);

    writeFileSync(path.join(testRoot, "release-first"), "ok");

    const wakeEntry = await waitFor(() => readJsonLines(wakeLog)[1], 15_000);
    const wakeArgv = wakeEntry.argv;
    assert.ok(Array.isArray(wakeArgv));
    assert.equal(wakeArgv[0], "agentapi");
    assert.equal(wakeArgv[1], "send-message");
    assert.equal(wakeArgv[3], convId);
    assert.match(text(wakeArgv[2]), /^--title=Child run completed/);
    assert.match(text(wakeArgv[4]), new RegExp(run1Id));
    assert.match(text(wakeArgv[4]), /CHILD_LITERAL_RESULT:HOLD:first/);
    assert.match(text(wakeArgv[4]), /agent_runs/);
    // Status snapshot is removed once active runs drop to zero.
    assert.equal(existsSync(harnessSubagentsStatusPath("agy", convId)), false);

    // Durable receipt prevents duplicate hook delivery after agentapi succeeded.
    const stopAfterWake = await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(stopAfterWake, {});

    // Inspect output, then remove wake credentials and verify continue delivers completion at the Stop hook boundary once.
    const inspectRun1 = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "inspect", id: run1Id, offset: 0, length: 128 },
      _meta: meta,
    });
    assert.match(mcpText(inspectRun1), /CHILD_LITERAL_RESULT:HOLD:first/);

    rmSync(wakePath, { force: true });
    const continueResp = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "continue", id: run1Id, prompt: "SECOND_TURN_AUDIT" },
      _meta: meta,
    });
    assert.notEqual(record(continueResp.result).isError, true, mcpText(continueResp));
    const run2Id = text(record(json(mcpText(continueResp))).id);
    assert.notEqual(run2Id, run1Id);

    const hookDelivered = await waitFor(async () => {
      const resp = await runHook({
        hookEventName: "Stop",
        conversationId: convId,
        terminationReason: "NO_TOOL_CALL",
      });
      return resp.decision === "continue" ? text(resp.reason) : undefined;
    }, 15_000);
    assert.match(hookDelivered, new RegExp(run2Id));
    assert.match(hookDelivered, /CHILD_LITERAL_RESULT:SECOND_TURN_AUDIT/);

    const duplicateCheck = await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(duplicateCheck, {});

    // Spawn another held run and stop it cleanly via agent_runs({ action: "stop" }).
    await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "stop", id: run1Id },
      _meta: meta,
    });
    const stopTargetResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "HOLD:stopme", context: "fresh" },
      _meta: meta,
    });
    const run3Id = text(record(json(mcpText(stopTargetResp))).id);
    assert.equal(readHarnessSubagentsStatus("agy", convId)?.activeCount, 1);
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry.prompt === "HOLD:stopme"),
      15_000,
    );
    const stopCall = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "stop", id: run3Id },
      _meta: meta,
    });
    assert.notEqual(record(stopCall.result).isError, true, mcpText(stopCall));
    await waitFor(async () => {
      const inspectStopped = await mcp.call("tools/call", {
        name: "agent_runs",
        arguments: { action: "inspect", id: run3Id },
        _meta: meta,
      });
      const body = mcpText(inspectStopped);
      return /^Agent run \S+: (?:stopped|cancelled)\b/m.test(body) ? body : undefined;
    }, 15_000);
    await waitFor(
      () => (!existsSync(harnessSubagentsStatusPath("agy", convId)) ? true : undefined),
      5_000,
    );

    // Drain the stop completion notice if queued, then close MCP server and verify reconnect preserves saved runs without redelivering.
    await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    await mcp.close();

    const mcp2 = await startMcpServer(t, extraEnv);
    await runHook({ hookEventName: "SessionStart", conversationId: convId, cwd: workspace });
    const reconnectedList = await mcp2.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "list" },
      _meta: meta,
    });
    assert.match(mcpText(reconnectedList), new RegExp(run2Id));
    assert.match(mcpText(reconnectedList), new RegExp(run3Id));
    const afterReconnectStop = await runHook({
      hookEventName: "Stop",
      conversationId: convId,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(afterReconnectStop, {});
    await mcp2.close();
  },
);

nodeTest(
  "agy MCP server enforces readOnly write-blocking and delivers Overseer checkpoints for agent_runs approval",
  async (t) => {
    const agentDir = isolatedAgent(t);
    const testRoot = mkdtempSync(path.join(text(process.env.HOME), "agy-overseer-root-"));
    const gitRepo = path.join(testRoot, "repo");
    const skepticLog = path.join(testRoot, "skeptic.log");
    mkdirSync(path.join(gitRepo, "src"), { recursive: true });
    deferCleanup(t, () => removeTempDir(testRoot));

    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepo });
    execFileSync("git", ["config", "user.name", "Test"], { cwd: gitRepo });
    writeFileSync(path.join(gitRepo, "src", "timer.ts"), "export const INTERVAL_MS = 0;\n");
    execFileSync("git", ["add", "."], { cwd: gitRepo });
    execFileSync("git", ["commit", "-q", "-m", "initial"], { cwd: gitRepo });

    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "overseer-fixture",
        defaultModel: "native-overseer",
        defaultThinkingLevel: "off",
        extensions: [path.join(repoRoot, "test/fixtures/overseer-steer-provider.ts")],
        defaultProjectTrust: "always",
        retry: { enabled: false },
        compaction: { enabled: false },
        subagents: {
          overseer: {
            enabled: true,
            judge: "overseer-skeptic-fixture/grounded-skeptic",
          },
        },
      }),
    );

    const mcp = await startMcpServer(t, {
      OVERSEER_TEST_REPO: gitRepo,
      OVERSEER_TEST_SKEPTIC_LOG: skepticLog,
      PI_OFFLINE: "1",
    });
    const convId = "conv-overseer-22223333";
    const meta = {
      "antigravity.google/conversation_id": convId,
      "antigravity.google/root_conversation_id": convId,
    };
    await runHook({ hookEventName: "SessionStart", conversationId: convId, cwd: gitRepo });
    const { wakeLog } = installFakeAgentApiWake(testRoot, convId);

    // 1. Real readOnly write tool_call is blocked in the child without creating src/blocked.ts.
    const roResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "READ_ONLY_TRY_WRITE", readOnly: true },
      _meta: meta,
    });
    const roRunId = text(record(json(mcpText(roResp))).id);
    const roWake = await waitFor(
      () =>
        readJsonLines(wakeLog).find((entry) => {
          const argv = entry.argv;
          return Array.isArray(argv) && text(argv[4]).includes(roRunId);
        }),
      15_000,
    );
    assert.ok(Array.isArray(roWake.argv));
    assert.match(text(roWake.argv[4]), /BLOCKED_AS_EXPECTED/);
    assert.equal(existsSync(path.join(gitRepo, "src", "blocked.ts")), false);

    // 2. Real Overseer checkpoint pause wakes agy via agentapi, and agent_runs continue (without prompt) approves and resumes.
    const loopResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "TOOL_ERROR_LOOP" },
      _meta: meta,
    });
    const loopRunId = text(record(json(mcpText(loopResp))).id);
    const checkpointWake = await waitFor(
      () =>
        readJsonLines(wakeLog).find((entry) => {
          const argv = entry.argv;
          return (
            Array.isArray(argv) &&
            text(argv[2]).startsWith("--title=Overseer checkpoint") &&
            text(argv[4]).includes(loopRunId)
          );
        }),
      15_000,
    );
    assert.ok(Array.isArray(checkpointWake.argv));
    assert.match(text(checkpointWake.argv[4]), /Overseer checkpoint paused child run/);
    const pausedStatus = readHarnessSubagentsStatus("agy", convId);
    assert.ok(pausedStatus !== undefined, "expected active status snapshot at Overseer checkpoint");
    assert.equal(pausedStatus.activeCount, 1);
    const [pausedRun] = pausedStatus.active;
    assert.ok(pausedRun !== undefined);
    assert.equal(pausedRun.id, loopRunId);
    assert.ok(
      typeof pausedRun.paused === "string" && pausedRun.paused.length > 0,
      "expected active status snapshot to carry Overseer checkpoint pause label",
    );

    const wakeBody = text(checkpointWake.argv[4]);
    const checkpointMatch = /checkpointId:\s*"([^"]+)"/u.exec(wakeBody);
    assert.ok(
      checkpointMatch?.[1] !== undefined,
      `expected checkpointId in wake body: ${wakeBody}`,
    );
    const checkpointId = checkpointMatch[1];

    const unfencedResp = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "continue", id: loopRunId },
      _meta: meta,
    });
    assert.equal(record(unfencedResp.result).isError, true, "unfenced continue must not approve");
    assert.match(mcpText(unfencedResp), new RegExp(checkpointId));

    const approveResp = await mcp.call("tools/call", {
      name: "agent_runs",
      arguments: { action: "continue", id: loopRunId, checkpointId },
      _meta: meta,
    });
    assert.notEqual(record(approveResp.result).isError, true, mcpText(approveResp));
    assert.equal(record(json(mcpText(approveResp))).receipt, "checkpoint-approved");

    const settledWake = await waitFor(
      () =>
        readJsonLines(wakeLog).find((entry) => {
          const argv = entry.argv;
          return (
            Array.isArray(argv) &&
            text(argv[2]).startsWith("--title=Child run completed") &&
            text(argv[4]).includes(loopRunId)
          );
        }),
      15_000,
    );
    assert.ok(Array.isArray(settledWake.argv));
    assert.match(text(settledWake.argv[4]), /RECOVERED_AFTER_ERROR_STEER/);
    assert.equal(existsSync(harnessSubagentsStatusPath("agy", convId)), false);
  },
);

nodeTest(
  "agy preserves queued messages across USER_CANCELED Stop on a non-active conversation",
  async (t) => {
    const cwd = isolatedAgent(t);
    const mcp = await startMcpServer(t);
    const convA = "conv-cancel-queue-aaaa";
    const convB = "conv-cancel-queue-bbbb";
    const peerA = agyPeerId(convA);
    const metaA = {
      "antigravity.google/conversation_id": convA,
      "antigravity.google/root_conversation_id": convA,
    };

    await runHook({ hookEventName: "SessionStart", conversationId: convA, cwd });
    const piPeer = new IntercomClient();
    piPeer.on("error", () => {
      // Disconnects are handled in test teardown.
    });
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      { name: "pi-sender", cwd, model: "gpt-6.2", status: "idle" },
      "pi-sender-cancel",
    );
    await waitFor(async () => (await piPeer.listSessions()).find((s) => s.id === peerA));

    // Switch active conversation to convB while convA is still working.
    await runHook({ hookEventName: "SessionStart", conversationId: convB, cwd });

    const sent = await piPeer.send(peerA, { text: "Queued before USER_CANCELED" });
    assert.equal(sent.accepted, true);
    await waitFor(async () => {
      const resp = await mcp.call("tools/call", {
        name: "intercom",
        arguments: { action: "status" },
        _meta: metaA,
      });
      return mcpText(resp).includes("Queued inbound messages: 1") ? true : undefined;
    });

    // USER_CANCELED Stop skips draining the queue and must NOT retire convA while queued messages remain.
    const canceledStop = await runHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "USER_CANCELED",
    });
    assert.deepEqual(canceledStop, {});
    assert.equal(existsSync(agyConversationIndexPath(convA)), true);

    // Next invocation on convA drains and injects the preserved queued message.
    const preResp = await runHook({ hookEventName: "PreInvocation", conversationId: convA });
    const steps = preResp.injectSteps;
    assert.ok(Array.isArray(steps) && steps.length > 0, JSON.stringify(preResp));
    assert.match(
      text(record(record(steps[0]).systemMessage).systemMessage),
      /Queued before USER_CANCELED/,
    );

    // Once convA finishes normally with an empty queue, it retires cleanly.
    const finalStop = await runHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(finalStop, {});
    assert.equal(existsSync(agyConversationIndexPath(convA)), false);
  },
);

nodeTest(
  "agy tool call targeting an idle non-active conversation does not retire it before use",
  async (t) => {
    const agentDir = isolatedAgent(t);
    const testRoot = mkdtempSync(path.join(text(process.env.HOME), "agy-idle-target-"));
    const workspace = path.join(testRoot, "workspace");
    mkdirSync(workspace, { recursive: true });
    deferCleanup(t, () => removeTempDir(testRoot));

    writeFileSync(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        defaultProvider: "single-agent-fixture",
        defaultModel: "literal-model",
        defaultThinkingLevel: "off",
        extensions: [path.join(repoRoot, "test/fixtures/single-agent-provider.mjs")],
        defaultProjectTrust: "always",
        retry: { enabled: false },
        compaction: { enabled: false },
      }),
    );

    const mcp = await startMcpServer(t, {
      PI_CODING_AGENT_DIR: agentDir,
      PI_PACKAGE_DIR: packageRoot(),
      SINGLE_AGENT_TEST_ROOT: testRoot,
      PI_OFFLINE: "1",
    });
    const convA = "conv-idle-target-aaaa";
    const convB = "conv-idle-target-bbbb";
    const metaA = {
      "antigravity.google/conversation_id": convA,
      "antigravity.google/root_conversation_id": convA,
    };

    await runHook({ hookEventName: "SessionStart", conversationId: convA, cwd: workspace });
    const delegateResp = await mcp.call("tools/call", {
      name: "delegate",
      arguments: { prompt: "HOLD:idletarget", name: "idle-worker" },
      _meta: metaA,
    });
    assert.notEqual(record(delegateResp.result).isError, true, mcpText(delegateResp));

    const requestsPath = path.join(testRoot, "requests.jsonl");
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry.prompt === "HOLD:idletarget"),
      15_000,
    );

    // Switch activeMainId to convB, then Stop convA while its child run is still active.
    await runHook({ hookEventName: "SessionStart", conversationId: convB, cwd: workspace });
    const stoppedWhileActive = await runHook({
      hookEventName: "Stop",
      conversationId: convA,
      terminationReason: "NO_TOOL_CALL",
    });
    assert.deepEqual(stoppedWhileActive, {});
    assert.equal(existsSync(agyConversationIndexPath(convA)), true);

    // Finish convA's child run via wake so convA becomes idle with empty queue and zero active runs while convB stays active.
    const { wakeLog } = installFakeAgentApiWake(workspace, convA);
    writeFileSync(path.join(testRoot, "release-idletarget"), "ok");
    await waitFor(() => readJsonLines(wakeLog)[0], 15_000);
    await waitFor(
      () => (!existsSync(harnessSubagentsStatusPath("agy", convA)) ? true : undefined),
      5_000,
    );

    // Explicitly targeting convA with a tool call must NOT retire convA before returning it.
    const statusResp = await mcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "status" },
      _meta: metaA,
    });
    assert.notEqual(record(statusResp.result).isError, true, mcpText(statusResp));
    assert.match(mcpText(statusResp), new RegExp(`Session ID: ${agyPeerId(convA)}`));
  },
);

nodeTest(
  "agy hook rootConversationId classifies subagents and accepts explicit mains",
  async (t) => {
    const cwd = isolatedAgent(t);
    const mcp = await startMcpServer(t);
    const mainConv = "conv-root-main-1111";
    const subConv = "conv-root-sub-2222";

    await runHook({
      hookEventName: "SessionStart",
      conversationId: mainConv,
      rootConversationId: mainConv,
      cwd,
    });
    await waitFor(() => (existsSync(agyConversationIndexPath(mainConv)) ? true : undefined));

    const subResponse = await runHook({
      hookEventName: "SessionStart",
      conversationId: subConv,
      rootConversationId: mainConv,
      cwd,
    });
    assert.deepEqual(subResponse, {});
    assert.equal(existsSync(agyConversationIndexPath(subConv)), false);

    await runHook({
      hookEventName: "SessionStart",
      conversationId: subConv,
      rootConversationId: subConv,
      cwd,
    });
    await waitFor(() => (existsSync(agyConversationIndexPath(subConv)) ? true : undefined));

    await mcp.close();
  },
);
