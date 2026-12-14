import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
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
import {
  readClaudeLastMessage,
  readClaudeTranscriptTitle,
} from "../../src/pi-intercom/claude/transcript.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import {
  inferCodexHomeFromTranscript,
  readCodexLastMessage,
  readCodexRolloutPath,
  readCodexThreadTitle,
} from "../../src/pi-intercom/codex/storage.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import {
  harnessSubagentsStatusPath,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { sessionBusyState } from "../../src/pi-intercom/ui/session-format.ts";
import { text } from "../support/assertions.ts";

function sampleClaudeSession(): SessionInfo {
  return {
    id: externalPeerId("claude", "11111111-2222-3333-4444-555555555555"),
    name: "claude-demo",
    cwd: "/tmp/demo",
    model: "claude (claude-sonnet-4-5)",
    status: "idle",
  };
}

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
  "readClaudeLastMessage joins split assistant records, skips sidechains/tool-only records, surfaces API errors, and reads titles",
  (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "claude-transcript-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const transcript = path.join(dir, "session.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({
          type: "ai-title",
          sessionId: "s1",
          aiTitle: "AI Generated Title",
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-1",
          isSidechain: false,
          message: {
            id: "msg-1",
            role: "assistant",
            content: [{ type: "text", text: "Earlier answer" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-2",
          isSidechain: true,
          message: {
            id: "msg-side",
            role: "assistant",
            content: [{ type: "text", text: "Sidechain must be ignored" }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-3a",
          isSidechain: false,
          message: {
            id: "msg-2",
            role: "assistant",
            stop_reason: null,
            content: [
              { type: "thinking", thinking: "hidden thought" },
              { type: "text", text: "Part one." },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-3b",
          isSidechain: false,
          message: {
            id: "msg-2",
            role: "assistant",
            stop_reason: "end_turn",
            content: [{ type: "text", text: "Part two." }],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-4",
          isSidechain: false,
          message: {
            id: "msg-tool-commentary",
            role: "assistant",
            stop_reason: "tool_use",
            content: [
              { type: "text", text: "Checking files before answering..." },
              { type: "tool_use", id: "t2", name: "Read", input: {} },
            ],
          },
        }),
        JSON.stringify({
          type: "assistant",
          uuid: "u-5",
          isSidechain: false,
          isApiErrorMessage: true,
          error: "rate_limit_error: 429",
          message: {
            id: "msg-err",
            role: "assistant",
            content: [{ type: "text", text: "API error text" }],
          },
        }),
        JSON.stringify({
          type: "custom-title",
          sessionId: "s1",
          customTitle: "Auth Migration Reviewer",
        }),
      ].join("\n") + "\n",
    );

    assert.equal(readClaudeTranscriptTitle(transcript), "Auth Migration Reviewer");

    const page1 = readClaudeLastMessage(transcript, sampleClaudeSession(), {
      offset: 0,
      limit: 10,
    });
    assert.ok(!("error" in page1));
    assert.equal(page1.entryId, "msg-2");
    assert.equal(page1.text, "Part one.\n");
    assert.equal(page1.nextOffset, 10);
    assert.deepEqual(page1.latestTurnError, {
      entryId: "msg-err",
      error: "rate_limit_error: 429",
    });

    const page2 = readClaudeLastMessage(transcript, sampleClaudeSession(), {
      entryId: "msg-2",
      offset: 10,
      limit: 50,
    });
    assert.ok(!("error" in page2));
    assert.equal(page2.text, "Part two.");
    assert.equal(page2.nextOffset, undefined);

    const earlier = readClaudeLastMessage(transcript, sampleClaudeSession(), {
      entryId: "msg-1",
    });
    assert.ok(!("error" in earlier));
    assert.equal(earlier.text, "Earlier answer");

    const missing = readClaudeLastMessage(transcript, sampleClaudeSession(), {
      entryId: "msg-missing",
    });
    assert.ok("error" in missing);
  },
);

nodeTest(
  "readCodexLastMessage reads thread_history_1.sqlite, falls back to rollout JSONL, and reads titles",
  (t) => {
    const codexHome = mkdtempSync(path.join(text(process.env.HOME), "codex-store-"));
    t.after(() => rmSync(codexHome, { recursive: true, force: true }));
    const threadId = "01a276bb-c431-7c22-a1c2-404e43308592";
    const rolloutDir = path.join(codexHome, "sessions", "2026", "12", "14");
    mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, `rollout-2026-12-14-${threadId}.jsonl`);

    assert.equal(inferCodexHomeFromTranscript(rolloutPath), codexHome);

    // 1. Rollout fallback + session_index.jsonl before SQLite exists.
    writeFileSync(
      path.join(codexHome, "session_index.jsonl"),
      `${JSON.stringify({ id: threadId, thread_name: "Index Name", updated_at: "2026-12-14" })}\n`,
    );
    writeFileSync(
      rolloutPath,
      [
        JSON.stringify({
          ordinal: 1,
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            phase: "commentary",
            content: [{ type: "output_text", text: "Checking files..." }],
          },
        }),
        JSON.stringify({
          ordinal: 2,
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            phase: "final_answer",
            content: [{ type: "output_text", text: "Rollout final answer." }],
          },
        }),
      ].join("\n") + "\n",
    );

    assert.equal(readCodexThreadTitle(threadId, codexHome), "Index Name");
    const fromRollout = readCodexLastMessage({
      threadId,
      transcriptPath: rolloutPath,
      codexHome,
      session: sampleCodexSession(),
      query: {},
    });
    assert.ok(!("error" in fromRollout));
    assert.equal(fromRollout.entryId, "rollout-2");
    assert.equal(fromRollout.text, "Rollout final answer.");

    // 2. Populate state_5.sqlite + thread_history_1.sqlite and verify SQLite priority + error reporting.
    const stateDb = new DatabaseSync(path.join(codexHome, "state_5.sqlite"));
    stateDb.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, name TEXT, title TEXT)",
    );
    stateDb
      .prepare("INSERT INTO threads (id, rollout_path, name, title) VALUES (?, ?, ?, ?)")
      .run(threadId, rolloutPath, "SQLite Thread Name", "Fallback Title");
    stateDb.close();

    assert.equal(readCodexThreadTitle(threadId, codexHome), "SQLite Thread Name");
    assert.equal(readCodexRolloutPath(threadId, codexHome), rolloutPath);

    const historyDb = new DatabaseSync(path.join(codexHome, "thread_history_1.sqlite"));
    historyDb.exec(`
      CREATE TABLE thread_turns (
        thread_id TEXT, turn_id TEXT, rollout_ordinal INTEGER, status TEXT,
        error_json TEXT, final_agent_item_id TEXT
      );
      CREATE TABLE thread_items (
        thread_id TEXT, turn_id TEXT, item_id TEXT, item_type TEXT, item_json TEXT
      );
    `);
    historyDb
      .prepare("INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?)")
      .run(threadId, "turn-1", 1, "completed", null, "item-1");
    historyDb
      .prepare("INSERT INTO thread_items VALUES (?, ?, ?, ?, ?)")
      .run(
        threadId,
        "turn-1",
        "item-1",
        "agentMessage",
        JSON.stringify({ id: "item-1", text: "SQLite completed response body." }),
      );
    historyDb
      .prepare("INSERT INTO thread_turns VALUES (?, ?, ?, ?, ?, ?)")
      .run(
        threadId,
        "turn-2",
        2,
        "failed",
        JSON.stringify({ message: "context window exceeded" }),
        null,
      );
    historyDb.close();

    const fromDb = readCodexLastMessage({
      threadId,
      codexHome,
      session: sampleCodexSession(),
      query: { offset: 0, limit: 16 },
    });
    assert.ok(!("error" in fromDb));
    assert.equal(fromDb.entryId, "turn-1");
    assert.equal(fromDb.text, "SQLite completed");
    assert.equal(fromDb.nextOffset, 16);
    assert.deepEqual(fromDb.latestTurnError, {
      entryId: "turn-2",
      error: "context window exceeded",
    });

    const page2 = readCodexLastMessage({
      threadId,
      codexHome,
      session: sampleCodexSession(),
      query: { entryId: "turn-1", offset: 16, limit: 64 },
    });
    assert.ok(!("error" in page2));
    assert.equal(page2.text, " response body.");
    assert.equal(page2.nextOffset, undefined);

    // 3. Rollout commentary-only threads return empty, and ordinal-less pagination never splices appended replies.
    const noOrdinalDir = mkdtempSync(path.join(text(process.env.HOME), "codex-noorg-"));
    t.after(() => rmSync(noOrdinalDir, { recursive: true, force: true }));
    const noOrdinalRollout = path.join(noOrdinalDir, "rollout.jsonl");
    writeFileSync(
      noOrdinalRollout,
      `${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "commentary",
          content: [{ type: "output_text", text: "Still investigating..." }],
        },
      })}\n`,
    );
    const commentaryOnly = readCodexLastMessage({
      threadId: "thread-commentary-only",
      transcriptPath: noOrdinalRollout,
      codexHome: noOrdinalDir,
      session: sampleCodexSession(),
      query: {},
    });
    assert.ok(!("error" in commentaryOnly));
    assert.equal(commentaryOnly.entryId, null);
    assert.equal(commentaryOnly.text, "");

    const firstReplyLine = `${JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        phase: "final_answer",
        content: [{ type: "output_text", text: "First reply body" }],
      },
    })}\n`;
    writeFileSync(noOrdinalRollout, firstReplyLine);
    const firstPage = readCodexLastMessage({
      threadId: "thread-ordinal-less",
      transcriptPath: noOrdinalRollout,
      codexHome: noOrdinalDir,
      session: sampleCodexSession(),
      query: { offset: 0, limit: 6 },
    });
    assert.ok(!("error" in firstPage));
    assert.equal(firstPage.text, "First ");
    assert.ok(firstPage.entryId !== null);

    // Append a second ordinal-less final reply and verify pinned page 2 still reads reply 1.
    writeFileSync(
      noOrdinalRollout,
      `${firstReplyLine}${JSON.stringify({
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          phase: "final_answer",
          content: [{ type: "output_text", text: "Later different answer" }],
        },
      })}\n`,
    );
    const pinnedPage2 = readCodexLastMessage({
      threadId: "thread-ordinal-less",
      transcriptPath: noOrdinalRollout,
      codexHome: noOrdinalDir,
      session: sampleCodexSession(),
      query: { entryId: firstPage.entryId, offset: 6, limit: 64 },
    });
    assert.ok(!("error" in pinnedPage2));
    assert.equal(pinnedPage2.text, "reply body");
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
