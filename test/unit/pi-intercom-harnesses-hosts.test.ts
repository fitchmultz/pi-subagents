import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import type { Launch } from "../../src/agent/contracts.ts";
import type { Completion } from "../../src/agent/notifications.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import {
  parseObserveCliArgs,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { extractClaudeToolContext } from "../../src/pi-intercom/claude/mcp-server.ts";
import { readClaudeTranscriptTitle } from "../../src/pi-intercom/claude/transcript.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import {
  formatExternalAgentNotice,
  sliceLastPage,
} from "../../src/pi-intercom/harness/delivery.ts";
import {
  EXTERNAL_INTERCOM_INPUT_SCHEMA,
  ExternalMcpServer,
  parseExternalToolCall,
} from "../../src/pi-intercom/harness/mcp-server.ts";
import {
  harnessSubagentsStatusPath,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { executeExternalIntercomTool } from "../../src/pi-intercom/harness/peer-tools.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { sessionBusyState } from "../../src/pi-intercom/ui/session-format.ts";
import { record, text } from "../support/assertions.ts";
import { sampleCodexSession } from "../support/pi-intercom-harnesses.ts";
import { observeReads } from "../support/runtime-fs.ts";

const invisibleReplies = [
  "\u200b",
  "\u200c",
  "\u2063",
  "\u200c\u200c\n",
  "\u200b \u200b",
  " \u200d",
  " \ufe0f",
  "\u0301",
  "\u1734",
  "\x1b[31m\x1b[0m",
  "\x1b[1 q",
  "\x1b]8;;https://example.com\x07\x1b]8;;\x07",
  "\x1b_pi:c\x07",
  "\x1bPqABC\x1b\\",
];
const visibleReplies = [
  "Done",
  "!",
  "好",
  "👩‍💻",
  "🇯🇵",
  "\u093e",
  "\u065f",
  "\u200ba\u200b",
  "\x1b[32mOK\x1b[0m",
];

nodeTest("invisible Stop replies leave the previous cached answer intact", async (t) => {
  const { peer } = createManagedClaudePeer(
    loadConfig(() => undefined),
    "reply-cache",
    {
      cwd: text(process.env["HOME"]),
    },
  );
  t.after(() => peer.close());
  const reader = await peer.ensureConnected();
  for (const [index, reply] of visibleReplies.entries()) {
    const entryId = `answer-${index}`;
    peer.recordCompletedReply(reply, entryId);
    for (const invisible of invisibleReplies) {
      peer.recordCompletedReply(invisible);
    }
    const result = await reader.last(peer.peerId);
    assert.ok(!("error" in result));
    assert.equal(result.text, reply);
    assert.equal(result.entryId, entryId);
  }
});

nodeTest("agy skips invisible planner responses and pages the original visible text", () => {
  const cwd = text(process.env["HOME"]);
  const transcript = path.join(cwd, "transcript.jsonl");
  const session = { id: "agy-replies", model: "agy", cwd };
  const planner = { source: "MODEL", type: "PLANNER_RESPONSE", status: "DONE" };
  const truncated = { ...planner, step_index: invisibleReplies.length + 1 };
  const padding = "\u200b".repeat(2048);
  writeFileSync(
    path.join(cwd, "transcript_full.jsonl"),
    JSON.stringify({ ...truncated, content: padding.repeat(3) }) + "\n",
  );
  for (const reply of visibleReplies) {
    const lines = [reply, ...invisibleReplies].map((content, index) =>
      JSON.stringify({ ...planner, step_index: index, content }),
    );
    lines.push(
      JSON.stringify({
        ...truncated,
        content: `${padding}...truncated...${padding}`,
        truncated_fields: ["content"],
      }),
    );
    writeFileSync(transcript, lines.join("\n") + "\n");
    const result = readAgyLastMessage(transcript, session, {});
    assert.ok(!("error" in result));
    assert.equal(result.text, reply);
    assert.equal(result.entryId, "step-0");
  }
  const pinned = readAgyLastMessage(transcript, session, {
    entryId: `step-${truncated.step_index}`,
  });
  assert.ok("error" in pinned);
});

nodeTest("past EOF returns an empty final external page with the true total", () => {
  const session = sampleCodexSession();
  assert.deepEqual(
    sliceLastPage({ session, entryId: "answer", fullText: "hi", offset: 99, limit: 10 }),
    {
      session,
      entryId: "answer",
      text: "",
      offset: 2,
      totalLength: 2,
    },
  );
});

nodeTest(
  "Claude Stop scans only appended bytes for AI titles and resets after rotation and truncation",
  (t) => {
    const cwd = text(process.env["HOME"]);
    const transcriptPath = path.join(cwd, "large-title.jsonl");
    const title = (aiTitle: string) => JSON.stringify({ type: "ai-title", aiTitle }) + "\n";
    const history =
      title("Original") + '{"type":"assistant","text":"large 😀 history"}\n'.repeat(24_000);
    writeFileSync(transcriptPath, history);
    const { peer } = createManagedClaudePeer(
      loadConfig(() => undefined),
      "claude-title-test",
      { cwd },
    );
    t.after(() => peer.close());
    const update = t.mock.method(peer, "updateTitle");
    const stop = () => {
      applyClaudeHookEvent(
        peer,
        { hookEventName: "Stop", transcriptPath },
        { cancelWaiter: () => undefined, closePeer: () => undefined },
      );
      return update.mock.calls.at(-1)?.arguments[0];
    };
    const reads: { count: number; position: number | bigint | null }[] = [];
    observeReads(t, (read) => reads.push(read));
    assert.equal(stop(), "Original");
    assert.ok(reads.some((read) => read.position === 0));
    reads.length = 0;
    const appended = '{"type":"assistant"}\n';
    appendFileSync(transcriptPath, appended);
    assert.equal(stop(), "Original");
    assert.deepEqual(
      reads.map(({ position, count }) => [position, count]),
      [[Buffer.byteLength(history), Buffer.byteLength(appended)]],
    );
    reads.length = 0;
    assert.equal(stop(), "Original");
    assert.equal(reads.length, 0);
    appendFileSync(transcriptPath, title("Updated"));
    assert.equal(stop(), "Updated");
    const splitTitle = Buffer.from('{"type":"custom-title","customTitle":"Renamed 😀"}\n');
    const split = splitTitle.indexOf("😀") + 1;
    appendFileSync(transcriptPath, splitTitle.subarray(0, split));
    assert.equal(stop(), "Updated");
    reads.length = 0;
    const tail = Buffer.concat([splitTitle.subarray(split), Buffer.from(title("Ignored"))]);
    appendFileSync(transcriptPath, tail);
    assert.equal(stop(), "Renamed 😀");
    assert.equal(
      reads.reduce((total, read) => total + read.count, 0),
      tail.length,
    );
    writeFileSync(transcriptPath, title("Truncated"));
    assert.equal(stop(), "Truncated");
    renameSync(transcriptPath, transcriptPath + ".old");
    writeFileSync(transcriptPath, title("A rotated file with more bytes"));
    assert.equal(stop(), "A rotated file with more bytes");
  },
);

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
    const dir = mkdtempSync(path.join(text(process.env["HOME"]), "claude-title-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { peer } = createManagedClaudePeer(
      loadConfig(() => undefined),
      "title-unit",
      { cwd: dir },
    );
    t.after(() => peer.close());
    const transcript = path.join(dir, "session.jsonl");
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: "ai-title", sessionId: "s1", aiTitle: "AI Generated Title" }),
        JSON.stringify({ type: "custom-title", sessionId: "s1", customTitle: "Auth Reviewer" }),
      ].join("\n") + "\n",
    );
    assert.equal(readClaudeTranscriptTitle(peer, transcript), "Auth Reviewer");

    const aiOnly = path.join(dir, "ai-only.jsonl");
    writeFileSync(
      aiOnly,
      `${JSON.stringify({ type: "ai-title", sessionId: "s2", aiTitle: "Fallback AI Title" })}\n`,
    );
    assert.equal(readClaudeTranscriptTitle(peer, aiOnly), "Fallback AI Title");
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
    { cwd: text(process.env["HOME"]) },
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
    { cwd: text(process.env["HOME"]) },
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
  assert.deepEqual(preTool.response, {});
  assert.equal(claudePeer.currentStatus, "tool: Bash");

  const postBatch = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "PostToolBatch" }),
    claudeCallbacks,
  );
  assert.ok(postBatch.batch);
  postBatch.batch.commit();
  assert.deepEqual(postBatch.response, {
    hookSpecificOutput: {
      hookEventName: "PostToolBatch",
      additionalContext: "Message for PostToolBatch",
    },
  });
  assert.equal(claudePeer.currentStatus, "working");

  let noteCommitted = 0;
  claudePeer.queue.enqueue("note", "Child run completed", {
    onDrain: () => {
      noteCommitted += 1;
    },
  });
  const stopBlock = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "Stop", last_assistant_message: "Done step 1" }),
    claudeCallbacks,
  );
  assert.ok(stopBlock.batch);
  assert.equal(noteCommitted, 0);
  stopBlock.batch.commit();
  assert.equal(noteCommitted, 1);
  assert.deepEqual(stopBlock.response, { decision: "block", reason: "Child run completed" });
  assert.equal(claudePeer.currentStatus, "working");

  const stopIdle = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "Stop", last_assistant_message: "Done step 2" }),
    claudeCallbacks,
  );
  assert.deepEqual(stopIdle.response, {});
  assert.equal(claudePeer.currentStatus, "idle");

  claudePeer.queue.enqueue("m2", "Message before prompt");
  const promptDrain = applyClaudeHookEvent(
    claudePeer,
    parseClaudeHookInput({ hook_event_name: "UserPromptSubmit" }),
    claudeCallbacks,
  );
  assert.equal(waiterCanceled, 2);
  assert.ok(promptDrain.batch);
  promptDrain.batch.commit();
  assert.deepEqual(promptDrain.response, {
    hookSpecificOutput: {
      hookEventName: "UserPromptSubmit",
      additionalContext: "Message before prompt",
    },
  });
  assert.equal(noteCommitted, 1);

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
  };
  const dispatch = (hook_event_name: string, review_only?: boolean) =>
    applyCodexHookEvent(
      codexPeer,
      parseCodexHookInput({ hook_event_name, tool_name: "shell", review_only }),
      codexCallbacks,
    );
  codexPeer.queue.enqueue("start", "Context for resumed thread");
  const start = dispatch("SessionStart");
  assert.deepEqual(start.response, {
    hookSpecificOutput: {
      hookEventName: "SessionStart",
      additionalContext: "Context for resumed thread",
    },
  });
  assert.ok(start.batch);
  start.batch.commit();
  dispatch("PreModelRequest");
  codexPeer.queue.enqueue("pre", "Review the migration first");
  assert.deepEqual(dispatch("PreToolUse", true), { response: {} });
  assert.equal(codexPeer.currentStatus, "thinking");
  const pre = dispatch("PreToolUse");
  assert.equal(codexPeer.currentStatus, "tool: shell");
  assert.deepEqual(pre.response, {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      additionalContext: "Review the migration first",
    },
  });
  assert.ok(pre.batch);
  pre.batch.commit();
  assert.deepEqual(dispatch("PreToolUse", false), { response: {} });
  codexPeer.queue.enqueue("c1", "Codex PostToolUse msg");
  const codexPost = applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "PostToolUse", tool_name: "shell" }),
    codexCallbacks,
  );
  assert.ok(codexPost.batch);
  codexPost.batch.commit();
  assert.deepEqual(codexPost.response, {
    hookSpecificOutput: {
      hookEventName: "PostToolUse",
      additionalContext: "Codex PostToolUse msg",
    },
  });

  codexPeer.queue.enqueue("note", "Child run completed");
  const codexStop = applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "Stop", last_assistant_message: "Codex reply" }),
    codexCallbacks,
  );
  assert.ok(codexStop.batch);
  codexStop.batch.commit();
  assert.deepEqual(codexStop.response, { decision: "block", reason: "Child run completed" });
  assert.equal(codexPeer.queue.hasPending, false);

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

  // Two-phase take/rollback preserves items and does not run onDrain until committed.
  let deferredCommits = 0;
  codexPeer.queue.enqueue("c-rollback", "Must survive failed socket write", {
    onDrain: () => {
      deferredCommits += 1;
    },
  });
  const batch = codexPeer.queue.take();
  assert.ok(batch !== undefined);
  assert.equal(deferredCommits, 0);
  assert.equal(codexPeer.queue.length, 0);
  batch.rollback();
  assert.equal(deferredCommits, 0);
  assert.equal(codexPeer.queue.length, 1);
  const redelivered = codexPeer.queue.take();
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
    const fakeHome = mkdtempSync(path.join(text(process.env["HOME"]), "obs-multi-"));
    const agentDir = path.resolve(
      text(
        process.env["PI_CODING_AGENT_DIR"] ?? path.join(text(process.env["HOME"]), ".pi", "agent"),
      ),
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
    assert.deepEqual(
      resolveAgyObserverTarget({ conversationId: claudeId }, { home: fakeHome, env: {} }),
      {
        owner: claudeOwner,
        conversationId: claudeId,
        source: "flag",
      },
    );
  },
);

nodeTest("sliceLastPage keeps UTF-16 surrogate pairs intact at page boundaries", () => {
  const session = sampleCodexSession();
  const page = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 0,
    limit: 2,
  });
  assert.ok(!("error" in page));
  assert.equal(page.entryId, "answer");
  assert.equal(page.text, "A");
  assert.equal(page.offset, 0);
  assert.equal(page.totalLength, 5);
  assert.equal(page.nextOffset, 1);

  const next = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 1,
    limit: 2,
  });
  assert.ok(!("error" in next));
  assert.equal(next.entryId, "answer");
  assert.equal(next.text, "😀");
  assert.equal(next.offset, 1);
  assert.equal(next.nextOffset, 3);

  const alignedOffset = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 2,
    limit: 10,
  });
  assert.ok(!("error" in alignedOffset));
  assert.equal(alignedOffset.entryId, "answer");
  assert.equal(alignedOffset.text, "😀BC");
  assert.equal(alignedOffset.offset, 1);

  const snappedPage = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "A😀BC",
    offset: 2,
    limit: 2,
  });
  assert.ok(!("error" in snappedPage));
  assert.equal(snappedPage.text, "😀");
  assert.equal(snappedPage.offset, 1);
  assert.equal(snappedPage.nextOffset, 3);

  const single = sliceLastPage({
    session,
    entryId: "answer",
    fullText: "😀",
    offset: 0,
    limit: 1,
  });
  assert.ok(!("error" in single));
  assert.equal(single.entryId, "answer");
  assert.equal(single.text, "😀");
  assert.equal(single.nextOffset, undefined);
});

nodeTest("external notices prefer explicit details.status over result.status", () => {
  const notice: Completion = {
    id: "run-12345678",
    owner: "claude-conv-1234",
    message: {
      customType: "agent-completion",
      content: "Child exited before saving a result.",
      display: true,
      details: { status: "interrupted", result: { status: "completed" } },
    },
  };
  const formatted = formatExternalAgentNotice(notice);
  assert.equal(formatted.title, "Child run interrupted (run-1234)");
  assert.match(formatted.text, /Child run interrupted/);
});

nodeTest("external MCP schema uses string enums and preserves exact=true validation", () => {
  const schema = record(JSON.parse(JSON.stringify(EXTERNAL_INTERCOM_INPUT_SCHEMA)));
  const properties = record(schema["properties"]);
  const action = record(properties["action"]);
  assert.equal(action["type"], "string");
  assert.deepEqual(action["enum"], ["list", "send", "status", "last", "claim"]);
  const scope = record(properties["scope"]);
  assert.equal(scope["type"], "string");
  assert.deepEqual(scope["enum"], ["project", "all"]);
  const attachments = record(properties["attachments"]);
  const attachmentType = record(record(record(attachments["items"])["properties"])["type"]);
  assert.equal(attachmentType["type"], "string");
  assert.deepEqual(attachmentType["enum"], ["file", "snippet", "context"]);

  const exactFalse = parseExternalToolCall({
    name: "intercom",
    arguments: { action: "send", to: "peer", message: "hi", exact: false },
  });
  if (!exactFalse.ok || exactFalse.tool !== "intercom") {
    assert.fail("expected exact=false intercom call to parse");
  }
  assert.equal(exactFalse.value.exact, undefined);

  const exactTrue = parseExternalToolCall({
    name: "intercom",
    arguments: { action: "send", to: "peer", message: "hi", exact: true },
  });
  if (!exactTrue.ok || exactTrue.tool !== "intercom") {
    assert.fail("expected exact=true intercom call to parse");
  }
  assert.equal(exactTrue.value.exact, true);

  const exactList = parseExternalToolCall({
    name: "intercom",
    arguments: { action: "list", exact: true },
  });
  assert.equal(exactList.ok, false);

  const modelNull = parseExternalToolCall({
    name: "agent_runs",
    arguments: { action: "continue", id: "run-1", model: "null" },
  });
  if (!modelNull.ok || modelNull.tool !== "agent_runs") {
    assert.fail("expected model='null' agent_runs call to parse");
  }
  assert.equal(modelNull.value.model, undefined);
});

nodeTest("external MCP suppresses results after notifications/cancelled", async (t) => {
  const writes: string[] = [];
  t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
    writes.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  });
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const server = new ExternalMcpServer({
    extractContext: () => ({}),
    execute: async () => {
      started.resolve(undefined);
      await release.promise;
      return { content: [{ type: "text", text: "late result" }] };
    },
  });
  const call = server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "intercom", arguments: { action: "list" } },
    }),
  );
  await started.promise;
  await server.handleLine(
    JSON.stringify({
      jsonrpc: "2.0",
      method: "notifications/cancelled",
      params: { requestId: 7 },
    }),
  );
  release.resolve(undefined);
  await call;
  assert.deepEqual(writes, []);
});

nodeTest("Claude StopFailure prefers assistant output, error details, then raw error type", (t) => {
  const { peer } = createManagedClaudePeer(
    loadConfig(() => undefined),
    "claude-failure-1234",
    {
      cwd: text(process.env["HOME"]),
    },
  );
  t.after(() => peer.close());
  const recordError = t.mock.method(peer, "recordTurnError");
  const lastError = () => recordError.mock.calls.at(-1)?.arguments[0];
  const callbacks = { cancelWaiter: () => undefined, closePeer: () => undefined };
  const apply = (payload: Readonly<Record<string, unknown>>) =>
    applyClaudeHookEvent(peer, parseClaudeHookInput(payload), callbacks);

  apply({
    hook_event_name: "StopFailure",
    last_assistant_message: "Assistant explanation",
    error_details: { message: "Rendered details" },
    error: "rate_limit",
  });
  assert.equal(lastError(), "Assistant explanation");
  apply({
    hook_event_name: "StopFailure",
    error_details: { message: "Rendered details" },
    error: "rate_limit",
  });
  assert.equal(lastError(), "Rendered details");
  apply({
    hook_event_name: "StopFailure",
    error_details: "String details",
    error: "rate_limit",
  });
  assert.equal(lastError(), "String details");
  apply({ hook_event_name: "StopFailure", error: "rate_limit" });
  assert.equal(lastError(), "rate_limit");
});

nodeTest(
  "ExternalMcpServer keeps numeric and string JSON-RPC IDs distinct for cancellation",
  async (t) => {
    const writes: string[] = [];
    t.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => {
      writes.push(String(chunk));
      return true;
    });
    const started = new Map<string, AbortSignal>();
    const releases = new Map<string, ReturnType<typeof Promise.withResolvers<undefined>>>();
    const server = new ExternalMcpServer({
      extractContext: () => ({}),
      execute: async (call, _ctx, signal) => {
        const key =
          call.tool === "intercom" && typeof call.value.message === "string"
            ? call.value.message
            : "unknown";
        started.set(key, signal);
        const gate = Promise.withResolvers<undefined>();
        releases.set(key, gate);
        await gate.promise;
        return { content: [{ type: "text", text: key }] };
      },
    });
    const numCall = server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "intercom", arguments: { action: "claim", message: "num" } },
      }),
    );
    const strCall = server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        id: "1",
        method: "tools/call",
        params: { name: "intercom", arguments: { action: "claim", message: "str" } },
      }),
    );
    await server.handleLine(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: "1" },
      }),
    );
    assert.equal(started.get("str")?.aborted, true);
    assert.equal(started.get("num")?.aborted, false);
    releases.get("num")?.resolve(undefined);
    releases.get("str")?.resolve(undefined);
    await Promise.all([numCall, strCall]);
    assert.equal(writes.length, 1);
    assert.match(writes[0] ?? "", /"id":1/);
  },
);

nodeTest(
  "external list and status mark peers without a last reader and preserve last page limit",
  async (t) => {
    const cwd = text(process.env["HOME"]);
    const { peer } = createManagedClaudePeer(
      loadConfig(() => undefined),
      "external-reader-check",
      {
        cwd,
      },
    );
    t.after(() => peer.close());
    await peer.ensureConnected();
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    await sender.connect(
      { name: "external-sender-check", cwd, model: "fixture", status: "idle" },
      "external-sender-check",
    );
    peer.recordCompletedReply("ABCDEFGHIJ", "reply-1");

    const list = await peer.executeTool({ action: "list" }, undefined);
    const listText = text(list.content[0]?.text);
    assert.match(listText, /• external-sender-check .*no last reader/);
    assert.equal(listText.match(/no last reader/g)?.length, 1);
    const status = await peer.executeTool({ action: "status" }, undefined);
    const statusText = text(status.content[0]?.text);
    assert.match(statusText, /• external-sender-check .*no last reader/);
    assert.equal(statusText.match(/no last reader/g)?.length, 1);

    const last = await peer.executeTool(
      { action: "last", to: peer.peerId, offset: 0, limit: 4 },
      undefined,
    );
    assert.match(text(last.content[1]?.text), /"offset":4/);
    assert.match(text(last.content[1]?.text), /"limit":4/);
  },
);

nodeTest(
  "executeExternalIntercomTool validates remote last, missing to, and long claim before connecting",
  async () => {
    let connectCalls = 0;
    const config = {
      ...loadConfig(() => undefined),
      device: "local-box",
      otherDevices: ["remote-box"],
    };
    const peer = {
      ensureConnected: () => {
        connectCalls += 1;
        return Promise.reject(new Error("should not connect"));
      },
      devices: new RemoteDevices(config, false),
      wakeStatusNote: () => "fixture",
      queuedInboundCount: () => 0,
      setWorkingOn: () => undefined,
      markActivity: () => undefined,
      syncPresence: () => undefined,
    };

    const remoteLast = await executeExternalIntercomTool(
      peer,
      { action: "last", to: "alpha@remote-box" },
      undefined,
    );
    assert.equal(remoteLast.isError, true);
    assert.match(text(remoteLast.content[0]?.text), /local-only/);

    const missingTo = await executeExternalIntercomTool(peer, { action: "last" }, undefined);
    assert.equal(missingTo.isError, true);
    assert.match(text(missingTo.content[0]?.text), /Missing 'to' parameter/);

    const longClaim = await executeExternalIntercomTool(
      peer,
      { action: "claim", message: "x".repeat(300) },
      undefined,
    );
    assert.equal(longClaim.isError, true);
    assert.match(text(longClaim.content[0]?.text), /Shorten the claim/);

    assert.equal(connectCalls, 0);
  },
);
