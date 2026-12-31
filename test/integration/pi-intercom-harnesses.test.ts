import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { agyPeerId } from "../../src/pi-intercom/agy/paths.ts";
import { IntercomClient } from "../../src/pi-intercom/broker/client.ts";
import {
  parseHubToolResult,
  parseJsonRecord,
  readLineFromSocket,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import { externalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { Message, SessionInfo } from "../../src/pi-intercom/types.ts";
import { record, records, text } from "../support/assertions.ts";
import { deferCleanup, removeTempDir } from "../support/cleanup.ts";
import {
  armClaudeWaiter,
  assertExactReply,
  installFakeCodexCli,
  isolateCodexHome,
  isolatedAgent,
  mcpText,
  readJsonLines,
  runAgyHook,
  runClaudeHook,
  runCodexHook,
  startAgyMcp,
  startStdioMcp,
  waitFor,
} from "../support/external-harness-fixtures.ts";

isolateCodexHome();

nodeTest(
  "Pi, Antigravity, Claude Code, and Codex interoperate end-to-end on discovery, status, claims, last, wake, and messaging",
  async (t) => {
    isolatedAgent(t);
    const workspace = mkdtempSync(path.join(text(process.env["HOME"]), "cross-harness-ws-"));
    const codexHome = path.join(workspace, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    deferCleanup(t, () => removeTempDir(workspace));

    const fakeCodex = installFakeCodexCli(t, workspace);
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const hubSocket = await hub.start();
    assert.ok(hubSocket !== null);
    deferCleanup(t, () => hub.close());

    // 1. Register Agy, Claude Code, and Codex peers and start their MCP servers.
    const agyMcp = await startAgyMcp(t);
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
    await runAgyHook({
      hookEventName: "SessionStart",
      conversationId: agyConvId,
      cwd: workspace,
      transcriptPath: agyTranscript,
      modelName: "Gemini 4 Neon",
    });

    const claudeSessionId = "11111111-aaaa-4bbb-8ccc-222222222222";
    const claudeId = externalPeerId("claude", claudeSessionId);
    await runClaudeHook({
      hook_event_name: "SessionStart",
      session_id: claudeSessionId,
      cwd: workspace,
      model: "claude-sonnet-4-5",
      session_title: "Claude Reviewer",
      source: "startup",
    });
    await runClaudeHook({
      hook_event_name: "Stop",
      session_id: claudeSessionId,
      cwd: workspace,
      last_assistant_message: "Claude finalized security review.",
    });
    const claudeMcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
      CLAUDE_PROJECT_DIR: workspace,
    });

    const codexThreadId = "01a276bb-c431-7c22-a1c2-404e43308592";
    const codexId = externalPeerId("codex", codexThreadId);
    const codexEnv = { CODEX_HOME: codexHome };
    await runCodexHook(
      {
        hook_event_name: "SessionStart",
        session_id: codexThreadId,
        cwd: workspace,
        model: "gpt-6.3-astra",
        source: "startup",
      },
      codexEnv,
    );
    const codexMcp = await startStdioMcp(t, "src/pi-intercom/codex/mcp-server.ts", codexEnv);
    const claudeMeta = { "claudecode/toolUseId": "toolu_claude_claim_1" };
    const codexMeta = { threadId: codexThreadId, sessionId: codexThreadId };

    // 2. Connect a Pi peer and verify 4-way discovery (including async app-server title).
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

    // 3. Claims & live status transitions.
    await runClaudeHook({
      hook_event_name: "PreToolUse",
      session_id: claudeSessionId,
      cwd: workspace,
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_claim_1",
    });
    assert.match(
      mcpText(
        await claudeMcp.tool(
          "intercom",
          { action: "claim", message: "Auditing OAuth tokens" },
          claudeMeta,
        ),
      ),
      /Updated workingOn claim: Auditing OAuth tokens/,
    );
    assert.match(
      mcpText(
        await codexMcp.tool(
          "intercom",
          { action: "claim", message: "Implementing queue watcher" },
          {
            ...codexMeta,
            "x-codex-turn-metadata": {
              thread_id: codexThreadId,
              session_id: codexThreadId,
              model: "gpt-6.3-astra",
            },
          },
        ),
      ),
      /Updated workingOn claim: Implementing queue watcher/,
    );

    const claudeListText = mcpText(
      await claudeMcp.tool("intercom", { action: "list" }, claudeMeta),
    );
    assert.match(claudeListText, /pi-coordinator/);
    assert.match(claudeListText, /agy-.*\[working\]/);
    assert.match(claudeListText, /Codex Builder.*working_on:Implementing queue watcher/);

    const codexListResp = await codexMcp.tool("intercom", { action: "list" }, codexMeta);
    const codexListText = mcpText(codexListResp);
    assert.match(codexListText, /pi-coordinator/);
    assert.equal(record(codexListResp["result"])["structuredContent"], undefined);
    assert.match(
      codexListText,
      /Claude Reviewer.*tool: mcp__pi-intercom__intercom.*working_on:Auditing OAuth tokens/,
    );

    // 4. Zero-turn `last` across all 3 external harnesses.
    const claudeLast = await piPeer.last(claudeId);
    assert.ok(!("error" in claudeLast));
    assert.match(text(claudeLast.entryId), /^stop-/);
    assert.equal(claudeLast.text, "Claude finalized security review.");

    const codexLastFromClaude = await claudeMcp.tool(
      "intercom",
      { action: "last", to: "Codex Builder" },
      claudeMeta,
    );
    assert.match(mcpText(codexLastFromClaude), /Codex finalized schema patch\./);
    const claudePage = record(record(codexLastFromClaude["result"])["structuredContent"]);
    assert.equal(record(claudePage["session"])["id"], codexId);
    assert.equal(claudePage["text"], "Codex finalized schema patch.");

    const agyLastFromCodex = await codexMcp.tool(
      "intercom",
      { action: "last", to: agyId },
      codexMeta,
    );
    assert.match(mcpText(agyLastFromCodex), /Agy finalized report\./);
    assert.equal(
      record(record(record(agyLastFromCodex["result"])["structuredContent"])["session"])["id"],
      agyId,
    );
    const lastFromAgy = await agyMcp.tool(
      "intercom",
      { action: "last", to: [claudeId, codexId], exact: true },
      { "antigravity.google/conversation_id": agyConvId },
    );
    const agyResults = records(
      record(record(lastFromAgy["result"])["structuredContent"])["results"],
    );
    assert.deepEqual(
      agyResults.map((row) => record(record(row["details"])["session"])["id"]),
      [claudeId, codexId],
    );

    // 5. Busy steering: Pi -> Claude (PostToolBatch) & Claude -> Codex (PostToolUse).
    assert.equal((await piPeer.send(claudeId, { text: "Check refresh rotation" })).accepted, true);
    const claudeBatchResp = await waitFor(async () => {
      const resp = await runClaudeHook({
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

    await runCodexHook(
      { hook_event_name: "UserPromptSubmit", session_id: codexThreadId, cwd: workspace },
      codexEnv,
    );
    assert.match(
      mcpText(
        await claudeMcp.tool(
          "intercom",
          { action: "send", to: "Codex Builder", message: "Steer while busy" },
          claudeMeta,
        ),
      ),
      /Message sent to Codex Builder/,
    );
    const codexPostResp = await waitFor(async () => {
      const resp = await runCodexHook(
        { hook_event_name: "PostToolUse", session_id: codexThreadId, cwd: workspace },
        codexEnv,
      );
      return resp["hookSpecificOutput"] !== undefined ? resp : undefined;
    });
    const codexContext = text(record(codexPostResp["hookSpecificOutput"])["additionalContext"]);
    assert.match(codexContext, /Steer while busy/);
    assertExactReply(codexContext, claudeId);

    // 6. Idle wake: Codex (queue) & Claude (asyncRewake hook exit 2).
    await runCodexHook(
      {
        hook_event_name: "Stop",
        session_id: codexThreadId,
        cwd: workspace,
        last_assistant_message: "Codex turn complete.",
      },
      codexEnv,
    );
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
    assert.deepEqual(queuedArgv.slice(0, 4), ["queue", "--thread", codexThreadId, "--message"]);
    assert.match(text(queuedArgv[4]), /Wake idle Codex via queue/);
    assertExactReply(text(queuedArgv[4]), "pi-coord-4way-0001");
    assert.equal(queuedCall["codexHome"], codexHome);

    // An empty newer Stop invalidates only the unpinned fast path.
    await runCodexHook(
      {
        hook_event_name: "Stop",
        session_id: codexThreadId,
        turn_id: "newer-turn",
        last_assistant_message: "  ",
      },
      codexEnv,
    );
    const pinned = await piPeer.last(codexId, { entryId: text(codexCachedLast.entryId) });
    assert.equal(record(pinned)["text"], "Codex turn complete.");
    assert.equal(record(await piPeer.last(codexId))["text"], "Codex finalized schema patch.");

    await runClaudeHook({
      hook_event_name: "Stop",
      session_id: claudeSessionId,
      cwd: workspace,
      last_assistant_message: "Claude turn complete.",
    });
    const claudeWaiter = await armClaudeWaiter(claudeMcp, claudeSessionId, claudeMeta);
    assert.match(
      mcpText(
        await codexMcp.tool(
          "intercom",
          { action: "send", to: "Claude Reviewer", message: "Wake idle Claude now" },
          codexMeta,
        ),
      ),
      /Message sent to Claude Reviewer/,
    );
    assert.equal(await claudeWaiter.exitCode, 2);
    assert.match(claudeWaiter.stderr(), /Wake idle Claude now/);
    assert.match(claudeWaiter.stderr(), /Codex Builder/);
    assertExactReply(claudeWaiter.stderr(), codexId);

    // 7. Bidirectional send back to Pi from Codex & Claude.
    const piInbox: Message[] = [];
    piPeer.on("message", (_from: SessionInfo, message: Message) => {
      piInbox.push(message);
    });
    const codexPiReceipt = await codexMcp.tool(
      "intercom",
      { action: "send", to: "pi-coordinator", message: "Hello from Codex" },
      codexMeta,
    );
    const claudePiReceipt = await claudeMcp.tool(
      "intercom",
      { action: "send", to: "pi-coordinator", message: "Hello from Claude" },
      claudeMeta,
    );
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

    // 8. SessionEnd hooks unregister both peers cleanly.
    await runClaudeHook({ hook_event_name: "SessionEnd", session_id: claudeSessionId });
    await runCodexHook({ hook_event_name: "SessionEnd", session_id: codexThreadId });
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
  "Claude /clear transitions identity, fast Stop re-arms idle wake, and identity-less or subagent calls fail closed",
  async (t) => {
    isolatedAgent(t);
    const workspace = mkdtempSync(path.join(text(process.env["HOME"]), "harness-guards-ws-"));
    const codexHome = path.join(workspace, "codex-home");
    mkdirSync(codexHome, { recursive: true });
    deferCleanup(t, () => removeTempDir(workspace));
    installFakeCodexCli(t, workspace);

    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const hubSocket = await hub.start();
    assert.ok(hubSocket !== null);
    deferCleanup(t, () => hub.close());

    const claudeSessionId = "11111111-aaaa-4bbb-8ccc-222222222223";
    const clearedSessionId = "33333333-aaaa-4bbb-8ccc-444444444444";
    const clearedPeerId = externalPeerId("claude", clearedSessionId);
    const codexThreadId = "01a276bb-c431-7c22-a1c2-404e43308593";

    await runClaudeHook({
      hook_event_name: "SessionStart",
      session_id: claudeSessionId,
      cwd: workspace,
      source: "startup",
    });
    const claudeMcp = await startStdioMcp(t, "src/pi-intercom/claude/mcp-server.ts", {
      CLAUDE_CODE_SESSION_ID: claudeSessionId,
      CLAUDE_PROJECT_DIR: workspace,
    });
    await runCodexHook(
      {
        hook_event_name: "SessionStart",
        session_id: codexThreadId,
        cwd: workspace,
        source: "startup",
      },
      { CODEX_HOME: codexHome },
    );
    const codexMcp = await startStdioMcp(t, "src/pi-intercom/codex/mcp-server.ts", {
      CODEX_HOME: codexHome,
    });
    const piPeer = new IntercomClient();
    deferCleanup(t, () => piPeer.disconnect());
    await piPeer.connect(
      { name: "pi-guard-sender", cwd: workspace, model: "fixture", status: "idle" },
      "pi-guard-0001",
    );

    // Claude /clear routes MCP calls to the new session even with stale startup env.
    await runClaudeHook({
      hook_event_name: "SessionStart",
      session_id: clearedSessionId,
      cwd: workspace,
      source: "clear",
    });
    await runClaudeHook({
      hook_event_name: "PreToolUse",
      session_id: clearedSessionId,
      cwd: workspace,
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_after_clear_1",
    });
    const clearedMeta = { "claudecode/toolUseId": "toolu_claude_after_clear_1" };
    assert.match(
      mcpText(await claudeMcp.tool("intercom", { action: "status" }, clearedMeta)),
      new RegExp(clearedPeerId),
    );

    // Identity-less MCP calls fail closed instead of guessing when multiple peers exist.
    const identitylessCodex = await codexMcp.tool("intercom", { action: "status" });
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

    // Fast Stop continuation: a blocking Stop followed immediately by a clean Stop re-arms idle wake.
    assert.equal((await piPeer.send(clearedPeerId, { text: "Block first stop" })).accepted, true);
    const blockedStopResp = await waitFor(async () => {
      const resp = await runClaudeHook({
        hook_event_name: "Stop",
        session_id: clearedSessionId,
        cwd: workspace,
      });
      return resp["decision"] === "block" ? resp : undefined;
    });
    assert.match(text(blockedStopResp["reason"]), /Block first stop/);
    assert.deepEqual(
      await runClaudeHook({
        hook_event_name: "Stop",
        session_id: clearedSessionId,
        cwd: workspace,
      }),
      {},
    );

    const fastWaiter = await armClaudeWaiter(claudeMcp, clearedSessionId, clearedMeta);
    assert.equal(
      (await piPeer.send(clearedPeerId, { text: "Fast continuation wake" })).accepted,
      true,
    );
    assert.equal(await fastWaiter.exitCode, 2);
    assert.match(fastWaiter.stderr(), /Fast continuation wake/);
    await runClaudeHook({ hook_event_name: "SessionEnd", session_id: clearedSessionId });

    // Internal subagent isolation for both Claude Code and Codex.
    await runClaudeHook({
      hook_event_name: "PreToolUse",
      session_id: claudeSessionId,
      agent_id: "subagent-abc",
      tool_name: "mcp__pi-intercom__intercom",
      tool_use_id: "toolu_claude_subagent_1",
    });
    const claudeSubagentResp = await claudeMcp.tool(
      "intercom",
      { action: "list" },
      { "claudecode/toolUseId": "toolu_claude_subagent_1" },
    );
    assert.equal(record(claudeSubagentResp["result"])["isError"], true);
    assert.match(mcpText(claudeSubagentResp), /only to main Claude Code sessions/);

    const codexSubagentResp = await codexMcp.tool(
      "intercom",
      { action: "list" },
      {
        threadId: "child-thread-9999",
        sessionId: codexThreadId,
        "x-codex-turn-metadata": {
          thread_id: "child-thread-9999",
          session_id: codexThreadId,
          parent_thread_id: codexThreadId,
        },
      },
    );
    assert.equal(record(codexSubagentResp["result"])["isError"], true);
    assert.match(mcpText(codexSubagentResp), /only to main Codex sessions/);

    await runClaudeHook({ hook_event_name: "SessionEnd", session_id: claudeSessionId });
    await runCodexHook({ hook_event_name: "SessionEnd", session_id: codexThreadId });
    await claudeMcp.close();
    await codexMcp.close();
  },
);
