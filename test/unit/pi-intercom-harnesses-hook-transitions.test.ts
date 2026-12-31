import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { text } from "../support/assertions.ts";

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
