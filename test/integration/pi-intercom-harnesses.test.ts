import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { packageRoot } from "../../src/agent/host.ts";
import { agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { agyControlSocketPath } from "../../src/pi-intercom/broker/paths.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { harnessSubagentsStatusPath } from "../../src/pi-intercom/harness/paths.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { json, record, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";

const execFileAsync = promisify(execFile);
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

function isolatedAgent(t: TestContext): string {
  const previous = process.env.PI_CODING_AGENT_DIR;
  const directory = mkdtempSync(path.join(text(process.env.HOME), "harness-agent-"));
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

async function waitFor<T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await predicate();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Condition not met within ${timeoutMs}ms`);
    }
    await delay(50);
  }
}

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
    if (typeof parsed.id === "number") {
      const resolve = pending.get(parsed.id);
      if (resolve) {
        pending.delete(parsed.id);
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
  assert.equal(record(initResp.result).protocolVersion, "2025-11-25");
  return { proc, call, close };
}

function mcpText(response: Readonly<Record<string, unknown>>): string {
  const result = record(response.result);
  const content = result.content;
  assert.ok(Array.isArray(content) && content.length > 0);
  return text(record(content[0]).text);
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
  dir: string,
  options: {
    readonly threadTitle?: string | undefined;
    readonly turnText?: string | undefined;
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
      '    if (msg.method === "thread/read") {',
      `      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: ${JSON.stringify(threadTitle)}, preview: ${JSON.stringify(threadTitle)} } } }) + "\\n");`,
      "      return;",
      "    }",
      '    if (msg.method === "thread/turns/list") {',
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
  return { exe, log };
}

nodeTest(
  "Pi, Antigravity, Claude Code, and Codex interoperate end-to-end on discovery, status, claims, last, wake, and messaging",
  async (t) => {
    isolatedAgent(t);
    const workspace = mkdtempSync(path.join(text(process.env.HOME), "cross-harness-ws-"));
    const codexHome = path.join(workspace, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    deferCleanup(t, () => removeTempDir(workspace));

    const fakeCodex = installFakeCodexCli(workspace);
    const prevCodexExe = process.env.PI_INTERCOM_CODEX_EXE;
    process.env.PI_INTERCOM_CODEX_EXE = fakeCodex.exe;
    deferCleanup(t, () => {
      if (prevCodexExe === undefined) {
        delete process.env.PI_INTERCOM_CODEX_EXE;
      } else {
        process.env.PI_INTERCOM_CODEX_EXE = prevCodexExe;
      }
    });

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

    // Claude list shows Pi, Agy, and Codex (including Codex working_on and Agy working -> state:busy).
    const claudeListResp = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    const claudeListText = mcpText(claudeListResp);
    assert.match(claudeListText, /pi-coordinator/);
    assert.match(claudeListText, /agy-.*state:busy/);
    assert.match(claudeListText, /Codex Builder.*working_on:Implementing queue watcher/);

    // Codex list shows Pi, Agy, and Claude (including Claude working_on and tool status).
    const codexListResp = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "list" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    const codexListText = mcpText(codexListResp);
    assert.match(codexListText, /pi-coordinator/);
    assert.match(codexListText, /Claude Reviewer.*working_on:Auditing OAuth tokens.*state:busy/);

    // 6. Zero-turn `last` across all 3 external harnesses:
    // - Claude serves cached Stop.last_assistant_message directly (zero transcript lag).
    // - Codex falls back to documented codex app-server thread/turns/list before Stop, then prefers cached Stop reply.
    // - Agy serves transcript.jsonl.
    const claudeLast = await piPeer.last(claudeId);
    assert.ok(!("error" in claudeLast));
    assert.equal(claudeLast.entryId, "stop-1");
    assert.equal(claudeLast.text, "Claude finalized security review.");

    const codexLastFromClaude = await claudeMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "last", to: "Codex Builder" },
      _meta: { "claudecode/toolUseId": "toolu_claude_claim_1" },
    });
    assert.match(mcpText(codexLastFromClaude), /Codex finalized schema patch\./);

    const agyLastFromCodex = await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "last", to: agyId },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    assert.match(mcpText(agyLastFromCodex), /Agy finalized report\./);

    // 7. Busy steering: Pi -> Claude (drained on PostToolBatch) & Claude -> Codex (busy drained on PostToolUse).
    assert.equal((await piPeer.send(claudeId, { text: "Check refresh rotation" })).accepted, true);
    const claudeBatchResp = await waitFor(async () => {
      const resp = await runHookScript("src/pi-intercom/claude/hook-cli.ts", {
        hook_event_name: "PostToolBatch",
        session_id: claudeSessionId,
        cwd: workspace,
      });
      return resp.hookSpecificOutput !== undefined ? resp : undefined;
    });
    assert.match(
      text(record(claudeBatchResp.hookSpecificOutput).additionalContext),
      /Check refresh rotation/,
    );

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
      return resp.hookSpecificOutput !== undefined ? resp : undefined;
    });
    assert.match(
      text(record(codexPostResp.hookSpecificOutput).additionalContext),
      /Steer while busy/,
    );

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
    const queuedArgv = queuedCall.argv;
    assert.ok(Array.isArray(queuedArgv));
    assert.equal(queuedArgv[0], "queue");
    assert.equal(queuedArgv[1], "--thread");
    assert.equal(queuedArgv[2], codexThreadId);
    assert.equal(queuedArgv[3], "--message");
    assert.match(text(queuedArgv[4]), /Wake idle Codex via queue/);
    assert.equal(queuedCall.codexHome, codexHome);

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

    // 9. Bidirectional send back to Pi from Codex & Claude.
    const piInbox: Message[] = [];
    piPeer.on("message", (_from: SessionInfo, message: Message) => {
      piInbox.push(message);
    });
    await codexMcp.call("tools/call", {
      name: "intercom",
      arguments: { action: "send", to: "pi-coordinator", message: "Hello from Codex" },
      _meta: { threadId: codexThreadId, sessionId: codexThreadId },
    });
    await claudeMcp.call("tools/call", {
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
    assert.equal(record(identitylessCodex.result).isError, true);
    assert.match(mcpText(identitylessCodex), /Could not determine Codex thread ID/);

    const identitylessClaude = await hub.executeToolDirect({
      harness: "claude",
      tool: "intercom",
      args: { action: "status" },
      context: {},
    });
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
      return resp.decision === "block" ? resp : undefined;
    });
    assert.match(text(blockedStopResp.reason), /Block first stop/);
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
    assert.equal(record(claudeSubagentResp.result).isError, true);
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
    assert.equal(record(codexSubagentResp.result).isError, true);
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

nodeTest(
  "Claude Code and Codex delegate native Pi child runs and receive completion wakes with subagent status",
  async (t) => {
    const agentDir = isolatedAgent(t);
    const testRoot = mkdtempSync(path.join(text(process.env.HOME), "harness-delegate-"));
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

    const prevPkgDir = process.env.PI_PACKAGE_DIR;
    const prevTestRoot = process.env.SINGLE_AGENT_TEST_ROOT;
    const prevOffline = process.env.PI_OFFLINE;
    process.env.PI_PACKAGE_DIR = packageRoot();
    process.env.SINGLE_AGENT_TEST_ROOT = testRoot;
    process.env.PI_OFFLINE = "1";
    deferCleanup(t, () => {
      if (prevPkgDir === undefined) {
        delete process.env.PI_PACKAGE_DIR;
      } else {
        process.env.PI_PACKAGE_DIR = prevPkgDir;
      }
      if (prevTestRoot === undefined) {
        delete process.env.SINGLE_AGENT_TEST_ROOT;
      } else {
        process.env.SINGLE_AGENT_TEST_ROOT = prevTestRoot;
      }
      if (prevOffline === undefined) {
        delete process.env.PI_OFFLINE;
      } else {
        process.env.PI_OFFLINE = prevOffline;
      }
    });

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
    assert.equal(record(forkResp.result).isError, true);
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
    assert.notEqual(record(delegateResp.result).isError, true, mcpText(delegateResp));
    const launchReceipt = record(json(mcpText(delegateResp)));
    const runId = text(launchReceipt.id);

    const requestsPath = path.join(testRoot, "requests.jsonl");
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry.prompt === "HOLD:claude"),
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

    // Codex delegates a native Pi child run and receives completion wake via `codex queue` while idle.
    const fakeCodex = installFakeCodexCli(testRoot);
    const prevCodexExe = process.env.PI_INTERCOM_CODEX_EXE;
    process.env.PI_INTERCOM_CODEX_EXE = fakeCodex.exe;
    deferCleanup(t, () => {
      if (prevCodexExe === undefined) {
        delete process.env.PI_INTERCOM_CODEX_EXE;
      } else {
        process.env.PI_INTERCOM_CODEX_EXE = prevCodexExe;
      }
    });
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
    assert.notEqual(record(codexDelegateResp.result).isError, true, mcpText(codexDelegateResp));
    const codexRunId = text(record(json(mcpText(codexDelegateResp))).id);
    await waitFor(
      () => readJsonLines(requestsPath).find((entry) => entry.prompt === "HOLD:codex"),
      15_000,
    );
    assert.equal(existsSync(harnessSubagentsStatusPath("codex", codexThreadId)), true);

    await runHookScript("src/pi-intercom/codex/hook-cli.ts", {
      hook_event_name: "Stop",
      session_id: codexThreadId,
      cwd: workspace,
    });
    writeFileSync(path.join(testRoot, "release-codex"), "ok");
    const codexCompletion = await waitFor(() => readJsonLines(fakeCodex.log)[0], 10_000);
    const codexArgv = codexCompletion.argv;
    assert.ok(Array.isArray(codexArgv));
    assert.equal(codexArgv[0], "queue");
    assert.equal(codexArgv[2], codexThreadId);
    assert.match(text(codexArgv[4]), new RegExp(codexRunId));
    assert.match(text(codexArgv[4]), /CHILD_LITERAL_RESULT:HOLD:codex/);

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
