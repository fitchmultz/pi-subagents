import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import {
  parseObserveCliArgs,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { extractClaudeToolContext } from "../../src/pi-intercom/claude/mcp-server.ts";
import { readClaudeTranscriptTitle } from "../../src/pi-intercom/claude/transcript.ts";
import { CodexAppServerPool, scanCodexTurnPage } from "../../src/pi-intercom/codex/app-server.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { isSocketLive, readLineFromSocket } from "../../src/pi-intercom/harness/daemon-protocol.ts";
import {
  harnessSubagentsStatusPath,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { sessionBusyState } from "../../src/pi-intercom/ui/session-format.ts";
import { text } from "../support/assertions.ts";

function sampleCodexSession(): SessionInfo {
  return {
    id: externalPeerId("codex", "01a276bb-c431-7c22-a1c2-404e43308592"),
    name: "codex-demo",
    cwd: "/tmp/demo",
    model: "codex (gpt-6.3-astra)",
    status: "idle",
  };
}

nodeTest("sessionBusyState recognizes working statuses alongside thinking and tool states", () => {
  const base: SessionInfo = { id: "peer-1", cwd: "/tmp", model: "claude" };
  assert.equal(sessionBusyState({ ...base, status: "idle" }), "idle");
  assert.equal(sessionBusyState({ ...base, status: "idle · waiting" }), "idle");
  assert.equal(sessionBusyState({ ...base, status: "thinking" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "working" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "working · auditing" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "tool: bash" }), "busy");
  assert.equal(sessionBusyState({ ...base, status: "custom" }), "unknown");
});

nodeTest("externalPeerId and parseExternalPeerId round-trip agy, claude, and codex owners", () => {
  for (const [harness, id] of [
    ["agy", "conv-12345678"],
    ["claude", "11111111-2222-3333-4444-555555555555"],
    ["codex", "01a276bb-c431-7c22-a1c2-404e43308592"],
  ] as const) {
    const peer = externalPeerId(harness, id);
    assert.equal(peer, `${harness}-${id}`);
    assert.deepEqual(parseExternalPeerId(peer), { harness, sessionId: id });
  }
  assert.equal(parseExternalPeerId("pi-1234567890abcdef"), undefined);
  assert.throws(() => externalPeerId("claude", "bad/id"), /Invalid Claude Code session ID/);
});

nodeTest(
  "readClaudeTranscriptTitle prefers custom-title over ai-title without scanning assistant bodies",
  (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "claude-title-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const transcript = path.join(dir, "session.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "AI Generated Title" }),
        JSON.stringify({ type: "custom-title", sessionId: "s1", customTitle: "Auth Reviewer" }),
      ].join("\n") + "\n",
    );
    assert.equal(readClaudeTranscriptTitle(transcript), "Auth Reviewer");

    const aiOnly = path.join(dir, "ai-only.jsonl");
    writeFileSync(
      aiOnly,
      `${JSON.stringify({ type: "ai-title", sessionId: "s2", aiTitle: "Fallback AI Title" })}\n`,
    );
    assert.equal(readClaudeTranscriptTitle(aiOnly), "Fallback AI Title");
  },
);

nodeTest(
  "CodexAppServerPool reads titles via thread/read and finalized replies via thread/turns/list",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "codex-appsrv-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const threadId = "01a276bb-c431-7c22-a1c2-404e43308592";
    const fakeCodex = path.join(dir, "fake-codex-appserver.mjs");
    writeFileSync(
      fakeCodex,
      [
        `#!${process.execPath}`,
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        "  if (msg.id === undefined) return;",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }) + "\\n");',
        "    return;",
        "  }",
        '  if (msg.method === "thread/read") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: "AppServer Thread Title", preview: "Preview fallback" } } }) + "\\n");',
        "    return;",
        "  }",
        '  if (msg.method === "thread/turns/list") {',
        '    const page2 = msg.params.cursor === "page-2";',
        "    const data = page2",
        '      ? [{ id: "turn-older", status: "completed", error: null, items: [{ type: "agentMessage", phase: "final_answer", text: "Older completed answer." }] }]',
        "      : [",
        '          { id: "turn-err", status: "failed", error: { message: "context window exceeded" }, items: [] },',
        '          { id: "turn-commentary", status: "completed", error: null, items: [{ type: "agentMessage", phase: "commentary", text: "Checking files..." }] },',
        '          { id: "turn-1", status: "completed", error: null, items: [{ type: "agentMessage", phase: "commentary", text: "Working..." }, { type: "agentMessage", phase: "final_answer", text: "AppServer completed response body." }] },',
        "        ];",
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data, nextCursor: page2 ? null : "page-2" } }) + "\\n");',
        "  }",
        "});",
      ].join("\n"),
    );
    chmodSync(fakeCodex, 0o755);

    const prevExe = process.env.PI_INTERCOM_CODEX_EXE;
    process.env.PI_INTERCOM_CODEX_EXE = fakeCodex;
    const pool = new CodexAppServerPool();
    t.after(() => {
      pool.closeAll();
      if (prevExe === undefined) {
        delete process.env.PI_INTERCOM_CODEX_EXE;
      } else {
        process.env.PI_INTERCOM_CODEX_EXE = prevExe;
      }
    });

    assert.equal(await pool.readThreadTitle(threadId, dir), "AppServer Thread Title");

    const page1 = await pool.readLastMessage({
      threadId,
      codexHome: dir,
      session: sampleCodexSession(),
      query: { offset: 0, limit: 18 },
    });
    assert.ok(!("error" in page1));
    assert.equal(page1.entryId, "turn-1");
    assert.equal(page1.text, "AppServer complete");
    assert.equal(page1.nextOffset, 18);
    assert.deepEqual(page1.latestTurnError, {
      entryId: "turn-err",
      error: "context window exceeded",
    });

    const page2 = await pool.readLastMessage({
      threadId,
      codexHome: dir,
      session: sampleCodexSession(),
      query: { entryId: "turn-1", offset: 18, limit: 64 },
    });
    assert.ok(!("error" in page2));
    assert.equal(page2.text, "d response body.");
    assert.equal(page2.nextOffset, undefined);

    const older = await pool.readLastMessage({
      threadId,
      codexHome: dir,
      session: sampleCodexSession(),
      query: { entryId: "turn-older" },
    });
    assert.ok(!("error" in older));
    assert.equal(older.entryId, "turn-older");
    assert.equal(older.text, "Older completed answer.");

    const missing = await pool.readLastMessage({
      threadId,
      codexHome: dir,
      session: sampleCodexSession(),
      query: { entryId: "turn-missing" },
    });
    assert.ok("error" in missing);

    // Pure commentary turns never qualify as a completed reply.
    const commentaryScan = scanCodexTurnPage(
      [
        {
          id: "t-only-commentary",
          status: "completed",
          items: [{ type: "agentMessage", phase: "commentary", text: "Thinking aloud" }],
        },
      ],
      undefined,
    );
    assert.equal(commentaryScan.matched, undefined);
    assert.equal(commentaryScan.sawCompleted, false);

    // Exhausting the page budget while nextCursor remains returns an explicit incomplete-search error,
    // and RPC errors / sudden child exits surface as errors without crashing the host process.
    const edgeCodex = path.join(dir, "fake-codex-edge.mjs");
    writeFileSync(
      edgeCodex,
      [
        `#!${process.execPath}`,
        'import { createInterface } from "node:readline";',
        "const rl = createInterface({ input: process.stdin });",
        'rl.on("line", (line) => {',
        "  const msg = JSON.parse(line);",
        "  if (msg.id === undefined) return;",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } }) + "\\n");',
        "    return;",
        "  }",
        '  if (msg.params?.threadId === "thread-deep") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [], nextCursor: "more-pages" } }) + "\\n");',
        "    return;",
        "  }",
        '  if (msg.params?.threadId === "thread-rpc-error") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "store unavailable" } }) + "\\n");',
        "    return;",
        "  }",
        '  if (msg.params?.threadId === "thread-epipe") {',
        "    process.exit(1);",
        "  }",
        "});",
      ].join("\n"),
    );
    chmodSync(edgeCodex, 0o755);
    process.env.PI_INTERCOM_CODEX_EXE = edgeCodex;
    const edgePool = new CodexAppServerPool();
    t.after(() => edgePool.closeAll());

    const deepRes = await edgePool.readLastMessage({
      threadId: "thread-deep",
      codexHome: dir,
      session: sampleCodexSession(),
      query: { entryId: "turn-far-away" },
    });
    assert.ok("error" in deepRes);
    assert.match(deepRes.error, /page limit/);

    const rpcErrRes = await edgePool.readLastMessage({
      threadId: "thread-rpc-error",
      codexHome: dir,
      session: sampleCodexSession(),
      query: {},
    });
    assert.ok("error" in rpcErrRes);
    assert.match(rpcErrRes.error, /store unavailable/);

    const epipeRes = await edgePool.readLastMessage({
      threadId: "thread-epipe",
      codexHome: dir,
      session: sampleCodexSession(),
      query: {},
    });
    assert.ok("error" in epipeRes);
    assert.match(epipeRes.error, /Could not read Codex thread history/);
  },
);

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

nodeTest("Claude Code and Codex hook transitions drain inbound messages cleanly", async (t) => {
  const config = loadConfig(() => undefined);
  const claudePeer = new ExternalPeer(
    "claude-unit-1111",
    config,
    {
      harness: "claude",
      wakeStatusNote: () => "Idle wake: test",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: text(process.env.HOME) },
  );
  const codexPeer = new ExternalPeer(
    "codex-unit-2222",
    config,
    {
      harness: "codex",
      wakeStatusNote: () => "Idle wake: test",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: text(process.env.HOME) },
  );
  t.after(async () => {
    await claudePeer.close();
    await codexPeer.close();
  });

  let waiterCanceled = 0;
  let claudeClosed = 0;
  const claudeCallbacks = {
    cancelWaiter: () => {
      waiterCanceled += 1;
    },
    closePeer: () => {
      claudeClosed += 1;
    },
  };

  claudePeer.queue.enqueue("m1", "Message for PostToolBatch");
  const preTool = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "PreToolUse", tool_name: "Bash" }),
    claudeCallbacks,
  );
  assert.deepEqual(preTool, {});
  assert.equal(claudePeer.currentStatus, "tool: Bash");

  const postBatch = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "PostToolBatch" }),
    claudeCallbacks,
  );
  assert.deepEqual(postBatch, {
    hookSpecificOutput: {
      hookEventName: "PostToolBatch",
      additionalContext: "Message for PostToolBatch",
    },
  });
  assert.equal(claudePeer.currentStatus, "working");

  claudePeer.queue.enqueue("m2", "Message before Stop");
  const stopBlock = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "Stop", last_assistant_message: "Done step 1" }),
    claudeCallbacks,
  );
  assert.deepEqual(stopBlock, { decision: "block", reason: "Message before Stop" });
  assert.equal(claudePeer.currentStatus, "working");

  const stopIdle = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "Stop", last_assistant_message: "Done step 2" }),
    claudeCallbacks,
  );
  assert.deepEqual(stopIdle, {});
  assert.equal(claudePeer.currentStatus, "idle");

  applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "UserPromptSubmit" }),
    claudeCallbacks,
  );
  assert.equal(waiterCanceled, 2);

  applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "SessionEnd" }),
    claudeCallbacks,
  );
  assert.equal(claudeClosed, 1);

  let codexClosed = 0;
  const codexCallbacks = {
    closePeer: () => {
      codexClosed += 1;
    },
    resolveTitle: () => "Codex Task",
  };
  codexPeer.queue.enqueue("c1", "Codex PostToolUse msg");
  const codexPost = applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "PostToolUse", tool_name: "shell" }),
    codexCallbacks,
  );
  assert.deepEqual(codexPost, {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "Codex PostToolUse msg",
    },
  });

  codexPeer.queue.enqueue("c2", "Codex Stop msg");
  const codexStop = applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "Stop", last_assistant_message: "Codex reply" }),
    codexCallbacks,
  );
  assert.deepEqual(codexStop, { decision: "block", reason: "Codex Stop msg" });

  // Failed PostModelRequest returns Codex to idle so subsequent messages can wake via codex queue.
  applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "PreModelRequest" }),
    codexCallbacks,
  );
  assert.equal(codexPeer.currentStatus, "thinking");
  applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({
      hook_event_name: "PostModelRequest",
      status: "failed",
      error: "quota exceeded",
    }),
    codexCallbacks,
  );
  assert.equal(codexPeer.currentStatus, "idle");

  // Non-waking Overseer notes (wake: false) never force a Stop block, but still drain on UserPromptSubmit.
  let noteCommitted = 0;
  claudePeer.queue.enqueue("n-quiet", "Heads-up note only", {
    wake: false,
    onDrain: () => {
      noteCommitted += 1;
    },
  });
  const quietStop = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "Stop" }),
    claudeCallbacks,
  );
  assert.deepEqual(quietStop, {});
  assert.equal(noteCommitted, 0);
  const promptDrain = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "UserPromptSubmit" }),
    claudeCallbacks,
  );
  assert.deepEqual(promptDrain, {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "Heads-up note only",
    },
  });
  assert.equal(noteCommitted, 1);

  // Two-phase take/rollback preserves items and does not run onDrain until committed.
  let deferredCommits = 0;
  codexPeer.queue.enqueue("c-rollback", "Must survive failed socket write", {
    onDrain: () => {
      deferredCommits += 1;
    },
  });
  const batch = codexPeer.takeQueuedInbound();
  assert.ok(batch !== undefined);
  assert.equal(deferredCommits, 0);
  assert.equal(codexPeer.queue.length, 0);
  batch.rollback();
  assert.equal(deferredCommits, 0);
  assert.equal(codexPeer.queue.length, 1);
  const redelivered = codexPeer.takeQueuedInbound();
  assert.ok(redelivered !== undefined);
  assert.equal(redelivered.text, "Must survive failed socket write");
  redelivered.commit();
  assert.equal(deferredCommits, 1);

  applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "SessionEnd" }),
    codexCallbacks,
  );
  assert.equal(codexClosed, 1);
});

nodeTest("MCP context extraction parses native Claude Code and Codex _meta payloads", () => {
  const claudeCtx = extractClaudeToolContext(
    {
      _meta: {
        "claudecode/toolUseId": "toolu_123",
        "claudecode/sessionId": "sess-meta",
      },
    },
    { CLAUDE_CODE_SESSION_ID: "sess-env", CLAUDE_PROJECT_DIR: "/work/app" },
    4242,
  );
  assert.deepEqual(claudeCtx, {
    toolUseId: "toolu_123",
    sessionId: "sess-meta",
    agentId: undefined,
    cwd: "/work/app",
    ownerPid: 4242,
  });

  const codexCtx = extractCodexToolContext(
    {
      _meta: {
        threadId: "thread-main",
        sessionId: "thread-main",
        "x-codex-turn-metadata": {
          thread_id: "thread-main",
          session_id: "thread-main",
          model: "gpt-6.3-astra",
          parent_thread_id: "thread-parent",
          subagent_kind: "worker",
        },
      },
    },
    { CODEX_HOME: "/tmp/codex-home" },
    5151,
  );
  assert.equal(codexCtx.threadId, "thread-main");
  assert.equal(codexCtx.sessionId, "thread-main");
  assert.equal(codexCtx.parentThreadId, "thread-parent");
  assert.equal(codexCtx.subagentKind, "worker");
  assert.equal(codexCtx.model, "gpt-6.3-astra");
  assert.equal(codexCtx.codexHome, "/tmp/codex-home");
  assert.equal(codexCtx.ownerPid, 5151);

  // Stale process-level CODEX_THREAD_ID / CODEX_SESSION_ID must never leak into partial or absent _meta.
  const staleEnv = {
    CODEX_THREAD_ID: "thread-stale-A",
    CODEX_SESSION_ID: "thread-stale-A",
    CODEX_HOME: "/tmp/codex-home",
  };
  const partialCodex = extractCodexToolContext({ _meta: { threadId: "thread-live-B" } }, staleEnv);
  assert.equal(partialCodex.threadId, "thread-live-B");
  assert.equal(partialCodex.sessionId, undefined);

  const absentCodex = extractCodexToolContext({ _meta: {} }, staleEnv);
  assert.equal(absentCodex.threadId, undefined);
  assert.equal(absentCodex.sessionId, undefined);
});

nodeTest(
  "observe-cli resolves --owner flags and active subagents for Claude and Codex",
  async (t) => {
    const fakeHome = mkdtempSync(path.join(text(process.env.HOME), "obs-multi-"));
    const agentDir = path.resolve(
      text(process.env.PI_CODING_AGENT_DIR ?? path.join(text(process.env.HOME), ".pi", "agent")),
    );
    const claudeId = "claude-obs-11112222";
    const claudeOwner = externalPeerId("claude", claudeId);
    const sleeper = spawn("/bin/sleep", ["600"], { detached: true, stdio: "ignore" });
    t.after(() => {
      if (sleeper.pid !== undefined && sleeper.pid > 0) {
        try {
          process.kill(-sleeper.pid, "SIGKILL");
        } catch {
          // Already exited.
        }
      }
      rmSync(fakeHome, { recursive: true, force: true });
      rmSync(harnessSubagentsStatusPath("claude", claudeId), { force: true });
      rmSync(ownerDirectory(agentDir, claudeOwner), { recursive: true, force: true });
    });
    await once(sleeper, "spawn");
    assert.ok(sleeper.pid !== undefined);

    assert.deepEqual(parseObserveCliArgs(["--owner", claudeOwner, "run-xyz"]), {
      owner: claudeOwner,
      runId: "run-xyz",
      waitOnEmpty: false,
      help: false,
    });
    assert.deepEqual(
      resolveAgyObserverTarget({ owner: claudeOwner }, { home: fakeHome, env: {} }),
      {
        owner: claudeOwner,
        conversationId: claudeId,
        source: "flag",
      },
    );

    const base = ownerDirectory(agentDir, claudeOwner);
    const runDir = path.join(base, "run-claude-live");
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(fakeHome, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: "run-claude-live",
      rootId: "run-claude-live",
      owner: claudeOwner,
      cwd: fakeHome,
      agentDir,
      sdk: fakeHome,
      entry: path.join(fakeHome, "entry.js"),
      sessionFile,
      sessionId: "sess-claude-live",
      prompt: "Check auth",
      context: "fresh",
      provider: "anthropic",
      model: "claude-sonnet-4-5",
      thinking: "low",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "actor.lock", "process.json"), {
      ...ownIdentity(sleeper.pid),
      token: "tok-claude-live",
    });
    writeHarnessSubagentsStatus("claude", claudeId, {
      version: 1,
      harness: "claude",
      conversationId: claudeId,
      owner: claudeOwner,
      mcpPid: process.pid,
      updatedAt: Date.now(),
      activeCount: 1,
      active: [
        {
          id: "run-claude-live",
          provider: "anthropic",
          model: "claude-sonnet-4-5",
          thinking: "low",
          status: "running",
          pid: sleeper.pid,
          createdAt: 1000,
        },
      ],
    });

    assert.deepEqual(resolveAgyObserverTarget({}, { home: fakeHome, env: {} }), {
      owner: claudeOwner,
      conversationId: claudeId,
      source: "active-status",
    });
  },
);
