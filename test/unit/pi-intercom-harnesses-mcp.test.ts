import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { extractClaudeToolContext } from "../../src/pi-intercom/claude/mcp-server.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import {
  EXTERNAL_INTERCOM_INPUT_SCHEMA,
  ExternalMcpServer,
  parseExternalToolCall,
} from "../../src/pi-intercom/harness/mcp-server.ts";
import { record } from "../support/assertions.ts";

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
