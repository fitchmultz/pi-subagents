import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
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
import {
  CodexAppServerPool,
  scanCodexTurnPage,
  withCodexAppServer,
} from "../../src/pi-intercom/codex/app-server.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import { resolveCodexLaunch, sendViaCodexQueue } from "../../src/pi-intercom/codex/wake.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { ExternalHarnessHub } from "../../src/pi-intercom/harness/daemon.ts";
import {
  createManagedClaudePeer,
  createManagedCodexPeer,
} from "../../src/pi-intercom/harness/daemon-peers.ts";
import { InboundQueue } from "../../src/pi-intercom/harness/inbound-queue.ts";
import { executeExternalIntercomTool } from "../../src/pi-intercom/harness/peer-tools.ts";
import { RemoteDevices } from "../../src/pi-intercom/devices.ts";
import {
  formatExternalAgentNotice,
  sliceLastPage,
} from "../../src/pi-intercom/harness/delivery.ts";
import {
  ensureHarnessDaemonRunning,
  isSocketLive,
  parseHubToolResult,
  readLineFromSocket,
  writeJsonLineAndEndAsync,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import {
  EXTERNAL_INTERCOM_INPUT_SCHEMA,
  ExternalMcpServer,
  parseExternalToolCall,
} from "../../src/pi-intercom/harness/mcp-server.ts";
import {
  harnessSubagentsStatusPath,
  readHarnessSubagentsStatusWithIdentity,
  removeOwnedEndpoint,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { sessionBusyState } from "../../src/pi-intercom/ui/session-format.ts";
import { json, readJson, record, text } from "../support/assertions.ts";
import { waitForValue } from "../support/native-readiness.ts";
import { observeReads } from "../support/runtime-fs.ts";

nodeTest("a failed end callback precedes the socket error and is not a delivery", async () => {
  const socket = new net.Socket();
  const failure = once(socket, "error");
  assert.equal(await writeJsonLineAndEndAsync(socket, { reason: "undelivered" }), false);
  assert.equal(record((await failure)[0]).code, "ERR_SOCKET_CLOSED");
});

nodeTest("close during owner directory creation leaves no live attachment", async (t) => {
  const create = () =>
    new ExternalAgentOwner({
      owner: "claude-attach-race",
      cwd: () => text(process.env.HOME),
      deliverNotice: async () => assert.fail("unexpected delivery"),
    });
  const owner = create();
  mkdirSync(owner.base, { recursive: true });
  const attachment = path.join(owner.base, "attachment.json");
  const paused = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const mkdir = fs.promises.mkdir;
  const held = t.mock.method(fs.promises, "mkdir", async (...args: Parameters<typeof mkdir>) => {
    if (args[0] === owner.base) {
      paused.resolve(undefined);
      await release.promise;
    }
    return await mkdir(...args);
  });
  owner.resumeIfPresent();
  await paused.promise;
  const closing = owner.close();
  release.resolve(undefined);
  await closing;
  held.mock.restore();
  assert.equal(existsSync(attachment), false);
  const replacement = create();
  t.after(() => replacement.close());
  await replacement.runs({ action: "list" });
  assert.equal(record(readJson(attachment)).attached, true);
  await replacement.close();
  assert.equal(record(readJson(attachment)).attached, false);
});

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
      cwd: text(process.env.HOME),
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
  const cwd = text(process.env.HOME);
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
    const cwd = text(process.env.HOME);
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

function sampleCodexSession(): SessionInfo {
  return {
    id: externalPeerId("codex", "01a276bb-c431-7c22-a1c2-404e43308592"),
    name: "codex-demo",
    cwd: "/tmp/demo",
    model: "codex (gpt-6.3-astra)",
    status: "idle",
  };
}

const waitFor = <T>(
  predicate: () => Promise<T | undefined> | T | undefined,
  timeoutMs = 5000,
): Promise<T> => waitForValue(predicate, timeoutMs, 10);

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
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { thread: { id: msg.params.threadId, name: "AppServer Thread Title", preview: "Preview fallback", createdAt: msg.params.threadId === "millis" ? 1700000000123 : 1700000000 } } }) + "\\n");',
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

    assert.equal((await pool.readThreadInfo(threadId, dir)).title, "AppServer Thread Title");
    assert.deepEqual(await pool.readThreadInfo(threadId, dir), {
      title: "AppServer Thread Title",
      createdAtMs: 1700000000000,
    });
    assert.equal((await pool.readThreadInfo("millis", dir)).createdAtMs, 1700000000123);
    assert.equal(await pool.hasActiveTurn(threadId, dir), false);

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

    // Repeated pagination cursors, RPC errors, and sudden child exits surface as explicit errors
    // without looping forever or crashing the host process.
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
        '  if (msg.params?.threadId === "thread-cycle") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { data: [], nextCursor: "same-cursor" } }) + "\\n");',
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

    const cycleRes = await edgePool.readLastMessage({
      threadId: "thread-cycle",
      codexHome: dir,
      session: sampleCodexSession(),
      query: { entryId: "turn-far-away" },
    });
    assert.ok("error" in cycleRes);
    assert.match(cycleRes.error, /repeated a turn-list pagination cursor/);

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
  "Codex history shares a single sub-relay deadline across pages without closing other pooled reads",
  async (t) => {
    const dir = text(process.env.HOME);
    const exe = path.join(dir, "slow-codex.mjs");
    writeFileSync(
      exe,
      `#!${process.execPath}
import { createInterface } from "node:readline";
let pages = 0;
createInterface({input:process.stdin}).on("line", line => {
  const {id,method,params} = JSON.parse(line);
  if(id === undefined) return;
  const respond = result => console.log(JSON.stringify({id,result}));
  if(method === "initialize") return respond({});
  if(method === "thread/read") {
    respond({thread:{name:"pages: " + pages}});
    return;
  }
  const page = ++pages;
  setTimeout(()=>respond({data:[],nextCursor:page<3 ? String(page) : null}), 2600);
});
`,
      { mode: 0o755 },
    );
    const prev = process.env.PI_INTERCOM_CODEX_EXE;
    process.env.PI_INTERCOM_CODEX_EXE = exe;
    const pool = new CodexAppServerPool();
    t.after(() => {
      pool.closeAll();
      if (prev === undefined) {
        delete process.env.PI_INTERCOM_CODEX_EXE;
      } else {
        process.env.PI_INTERCOM_CODEX_EXE = prev;
      }
    });
    const started = performance.now();
    const result = await pool.readLastMessage({
      threadId: "slow",
      codexHome: dir,
      session: sampleCodexSession(),
      query: {},
    });
    const elapsed = performance.now() - started;
    assert.equal((await pool.readThreadInfo("other", dir)).title, "pages: 2");
    assert.ok("error" in result);
    assert.match(result.error, /timed out/i);
    assert.ok(elapsed < 5000, `broker deadline exceeded: ${elapsed}ms`);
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

nodeTest(
  "Codex retries failed turns through idle delivery, preserving notes and cancellation",
  async (t) => {
    const deliveries: string[] = [];
    const result = Promise.withResolvers<{ ok: boolean }>();
    const peer = new ExternalPeer(
      "codex-retry",
      loadConfig(() => undefined),
      {
        harness: "codex",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, body, context) => {
          assert.equal(context.isIdle, true);
          deliveries.push(body);
          return result.promise;
        },
        readLastMessage: () => assert.fail("unexpected read"),
      },
      { cwd: text(process.env.HOME) },
    );
    t.after(() => peer.close());
    const event = (hookEventName: string, status?: string) =>
      applyCodexHookEvent(peer, { hookEventName, status }, { closePeer: () => undefined });
    const committed: string[] = [];
    event("PreModelRequest");
    peer.queue.enqueue("note", "Child run completed", { onDrain: () => committed.push("note") });
    peer.queue.enqueue("work", "Work", { onDrain: () => committed.push("work") });
    event("Interrupt");
    assert.equal(peer.queue.length, 2);
    assert.deepEqual(deliveries, []);
    event("PreModelRequest");
    event("PostModelRequest", "failed");
    assert.deepEqual(deliveries, ["Child run completed\n\n---\n\nWork"]);
    assert.equal(peer.canRetireWhenIdle, false);
    assert.deepEqual(committed, []);
    result.resolve({ ok: false });
    await result.promise;
    assert.deepEqual(committed, []);
    const retry = event("UserPromptSubmit");
    assert.equal(retry.batch?.text, "Child run completed\n\n---\n\nWork");
    retry.batch.commit();
    assert.deepEqual(committed, ["note", "work"]);
    peer.queue.enqueue("late", "Closed before rollback");
    const pending = event("Stop");
    assert.ok(pending.batch);
    await peer.close();
    pending.batch.rollback();
    pending.onRollback?.();
    assert.equal(deliveries.length, 1);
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

const DESKTOP_CODEX_DIR =
  "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS";

nodeTest("Codex launch preserves unset PATH behavior", (t) => {
  t.mock.property(process, "env", { ...process.env });
  delete process.env.PI_INTERCOM_CODEX_EXE;
  delete process.env.PATH;
  const defaultLaunch = resolveCodexLaunch();
  assert.equal(
    defaultLaunch.env.PATH,
    process.platform === "darwin"
      ? `/usr/bin:/bin:/usr/sbin:/sbin${path.delimiter}${DESKTOP_CODEX_DIR}`
      : undefined,
  );

  process.env.PI_INTERCOM_CODEX_EXE = "/env/codex";
  assert.equal(resolveCodexLaunch().env.PATH, undefined);
  assert.equal(resolveCodexLaunch({ codexExe: "/custom/codex" }).env.PATH, undefined);
});

nodeTest("Codex queue resolves relative and empty PATH entries from options.cwd", async (t) => {
  const dir = mkdtempSync(path.join(text(process.env.HOME), "codex-path-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, "bin");
  mkdirSync(bin);
  const log = path.join(dir, "queue.jsonl");
  const script = [
    `#!${process.execPath}`,
    'import { appendFileSync } from "node:fs";',
    `appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), cwd: process.cwd(), path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");`,
  ].join("\n");
  writeFileSync(path.join(bin, "codex"), script, { mode: 0o755 });
  writeFileSync(path.join(dir, "codex"), script, { mode: 0o755 });
  t.mock.property(process, "env", { ...process.env });
  delete process.env.PI_INTERCOM_CODEX_EXE;
  const expectedPath = (value: string) =>
    process.platform === "darwin" ? `${value}${path.delimiter}${DESKTOP_CODEX_DIR}` : value;

  process.env.PATH = "bin";
  assert.deepEqual(
    await sendViaCodexQueue("thread-relative", "hello relative", { cwd: dir, codexHome: dir }),
    { ok: true },
  );
  process.env.PATH = "";
  assert.deepEqual(
    await sendViaCodexQueue("thread-empty", "hello cwd", { cwd: dir, codexHome: dir }),
    { ok: true },
  );
  const entries = fs
    .readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .map((line) => record(json(line)));
  assert.equal(entries.length, 2);
  const [first, second] = entries;
  assert.ok(first !== undefined);
  assert.ok(second !== undefined);
  assert.deepEqual(first.argv, [
    "queue",
    "--thread",
    "thread-relative",
    "--message",
    "hello relative",
  ]);
  assert.equal(first.path, expectedPath("bin"));
  assert.equal(first.codexHome, dir);
  assert.equal(fs.realpathSync(text(first.cwd)), fs.realpathSync(dir));
  assert.deepEqual(second.argv, ["queue", "--thread", "thread-empty", "--message", "hello cwd"]);
  assert.equal(second.path, expectedPath(""));
  assert.equal(second.codexHome, dir);
  assert.equal(fs.realpathSync(text(second.cwd)), fs.realpathSync(dir));
});

nodeTest(
  "Codex queue and app-server honor override precedence without Desktop fallback",
  async (t) => {
    const dir = mkdtempSync(path.join(text(process.env.HOME), "codex-override-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const pathBin = path.join(dir, "path-bin");
    mkdirSync(pathBin);
    const logs = {
      path: path.join(dir, "path.jsonl"),
      env: path.join(dir, "env.jsonl"),
      explicit: path.join(dir, "explicit.jsonl"),
    };
    const writeFake = (file: string, marker: string, log: string) => {
      writeFileSync(
        file,
        [
          `#!${process.execPath}`,
          'import { appendFileSync } from "node:fs";',
          'import { createInterface } from "node:readline";',
          `const log = ${JSON.stringify(log)};`,
          `const marker = ${JSON.stringify(marker)};`,
          'if (process.argv[2] === "queue") {',
          '  appendFileSync(log, JSON.stringify({ kind: "queue", marker, path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");',
          '} else if (process.argv[2] === "app-server") {',
          '  appendFileSync(log, JSON.stringify({ kind: "app-server", marker, path: process.env.PATH, codexHome: process.env.CODEX_HOME }) + "\\n");',
          '  createInterface({ input: process.stdin }).on("line", (line) => {',
          "    const message = JSON.parse(line);",
          "    if (message.id !== undefined) {",
          '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }) + "\\n");',
          "    }",
          "  });",
          "}",
        ].join("\n"),
        { mode: 0o755 },
      );
    };
    writeFake(path.join(pathBin, "codex"), "path", logs.path);
    const envExe = path.join(dir, "env-codex.mjs");
    writeFake(envExe, "env", logs.env);
    const explicitExe = path.join(dir, "explicit-codex.mjs");
    writeFake(explicitExe, "explicit", logs.explicit);
    t.mock.property(process, "env", { ...process.env });
    process.env.PATH = pathBin;
    delete process.env.PI_INTERCOM_CODEX_EXE;

    assert.deepEqual(await sendViaCodexQueue("thread-path", "msg", { cwd: dir, codexHome: dir }), {
      ok: true,
    });
    await withCodexAppServer(dir, undefined, async () => undefined);

    process.env.PI_INTERCOM_CODEX_EXE = envExe;
    assert.deepEqual(await sendViaCodexQueue("thread-env", "msg", { cwd: dir, codexHome: dir }), {
      ok: true,
    });
    await withCodexAppServer(dir, undefined, async () => undefined);

    assert.deepEqual(
      await sendViaCodexQueue("thread-explicit", "msg", {
        cwd: dir,
        codexHome: dir,
        codexExe: explicitExe,
      }),
      { ok: true },
    );
    await withCodexAppServer(dir, explicitExe, async () => undefined);

    const readEntries = (file: string) =>
      fs
        .readFileSync(file, "utf8")
        .trim()
        .split("\n")
        .map((line) => record(json(line)));
    const defaultPath =
      process.platform === "darwin" ? `${pathBin}${path.delimiter}${DESKTOP_CODEX_DIR}` : pathBin;
    const pathEntries = readEntries(logs.path);
    assert.deepEqual(
      pathEntries.map((entry) => [entry.kind, entry.marker, entry.path, entry.codexHome]),
      [
        ["queue", "path", defaultPath, dir],
        ["app-server", "path", defaultPath, dir],
      ],
    );
    const envEntries = readEntries(logs.env);
    assert.deepEqual(
      envEntries.map((entry) => [entry.kind, entry.marker, entry.path, entry.codexHome]),
      [
        ["queue", "env", pathBin, dir],
        ["app-server", "env", pathBin, dir],
      ],
    );
    const explicitEntries = readEntries(logs.explicit);
    assert.deepEqual(
      explicitEntries.map((entry) => [entry.kind, entry.marker, entry.path, entry.codexHome]),
      [
        ["queue", "explicit", pathBin, dir],
        ["app-server", "explicit", pathBin, dir],
      ],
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
  const properties = record(schema.properties);
  const action = record(properties.action);
  assert.equal(action.type, "string");
  assert.deepEqual(action.enum, ["list", "send", "status", "last", "claim"]);
  const scope = record(properties.scope);
  assert.equal(scope.type, "string");
  assert.deepEqual(scope.enum, ["project", "all"]);
  const attachments = record(properties.attachments);
  const attachmentType = record(record(record(attachments.items).properties).type);
  assert.equal(attachmentType.type, "string");
  assert.deepEqual(attachmentType.enum, ["file", "snippet", "context"]);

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

nodeTest("harness hub rejects Codex hook payloads with mismatched thread IDs", async (t) => {
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
  const socket = await hub.start();
  assert.ok(socket !== null);
  t.after(() => hub.close());
  const started = t.mock.method(ExternalPeer.prototype, "start", () => undefined);
  const reply = await readLineFromSocket(
    socket,
    JSON.stringify({
      type: "hook",
      harness: "codex",
      payload: {
        hook_event_name: "PreModelRequest",
        thread_id: "review-thread-1234",
        session_id: "main-thread-1234",
        cwd: text(process.env.HOME),
      },
    }),
    2000,
  );
  assert.ok(reply.line !== undefined);
  assert.deepEqual(json(reply.line), {});
  assert.equal(started.mock.callCount(), 0);
});

nodeTest("failed tool-triggered reconnect keeps the scheduled reconnect timer", async (t) => {
  const dir = mkdtempSync(path.join(text(process.env.HOME), "reconnect-"));
  const log = path.join(dir, "attempts.log");
  const script = path.join(dir, "failing-broker.mjs");
  writeFileSync(
    script,
    [
      `#!${process.execPath}`,
      'import { appendFileSync } from "node:fs";',
      `appendFileSync(${JSON.stringify(log)}, "attempt\\n");`,
      "process.exit(1);",
    ].join("\n"),
    { mode: 0o755 },
  );
  const attempts = () =>
    existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length : 0;
  const config = {
    ...loadConfig(() => undefined),
    brokerCommand: script,
    brokerArgs: [],
  };
  const peer = new ExternalPeer(
    "codex-reconnect-test",
    config,
    {
      harness: "codex",
      wakeStatusNote: () => "fixture",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: dir },
  );
  // A broker started by an earlier test would bypass this fixture's failing executable.
  const previousRuntime = process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PI_INTERCOM_RUNTIME_DIR = path.join(dir, "ic");
  t.after(async () => {
    try {
      await peer.close();
    } finally {
      if (previousRuntime === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = previousRuntime;
      }
      rmSync(dir, { recursive: true, force: true });
    }
  });
  peer.start();
  await waitFor(
    () => (attempts() >= 1 && Reflect.get(peer, "reconnectTimer") !== null ? true : undefined),
    3000,
  );
  await assert.rejects(peer.ensureConnected());
  assert.ok(attempts() >= 2);
  await waitFor(() => (attempts() >= 3 ? true : undefined), 2500);
});

nodeTest("Claude waiter survives Stop suppression and sets working on wake", async (t) => {
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
  const socket = await hub.start();
  assert.ok(socket !== null);
  t.after(() => hub.close());
  const sender = new IntercomClient();
  t.after(() => sender.disconnect());
  const cwd = text(process.env.HOME);
  const sessionId = "claude-race-11112222";
  const peerId = externalPeerId("claude", sessionId);
  const hubRequest = async (body: Readonly<Record<string, unknown>>) => {
    const reply = await readLineFromSocket(socket, JSON.stringify(body), 5000);
    return record(json(reply.line ?? "null"));
  };
  const hook = (event: string, extra: Readonly<Record<string, unknown>> = {}) =>
    hubRequest({
      type: "hook",
      harness: "claude",
      payload: { hook_event_name: event, session_id: sessionId, cwd, ...extra },
    });
  const tool = async (args: Readonly<Record<string, unknown>>) =>
    parseHubToolResult(
      await hubRequest({
        type: "tool",
        harness: "claude",
        tool: "intercom",
        args,
        context: { sessionId },
      }),
    );
  const statusText = async () => text((await tool({ action: "status" })).content[0]?.text);

  await hook("SessionStart");
  await sender.connect({ cwd, model: "fixture", status: "idle" }, "claude-race-sender");
  assert.equal((await sender.send(peerId, { text: "Block first stop" })).accepted, true);
  await waitFor(async () =>
    (await statusText()).includes("Queued inbound messages: 1") ? true : undefined,
  );
  const blocked = await hook("Stop");
  assert.equal(blocked.decision, "block");

  const waiter = net.connect(socket);
  waiter.setEncoding("utf8");
  await once(waiter, "connect");
  t.after(() => waiter.destroy());
  const waiterWake = Promise.withResolvers<Record<string, unknown>>();
  let waiterBuffer = "";
  waiter.on("data", (chunk: string) => {
    waiterBuffer += chunk;
    const newline = waiterBuffer.indexOf("\n");
    if (newline !== -1) {
      waiterWake.resolve(json(waiterBuffer.slice(0, newline)));
      waiterBuffer = waiterBuffer.slice(newline + 1);
    }
  });
  waiter.on("close", () => waiterWake.resolve({ wake: false, closed: true }));
  waiter.write(`${JSON.stringify({ type: "wait_inbound", harness: "claude", sessionId })}\n`);
  await waitFor(async () =>
    (await statusText()).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined,
  );

  assert.deepEqual(await hook("Stop"), {});
  assert.equal((await sender.send(peerId, { text: "Wake after clean stop" })).accepted, true);
  const wake = await waiterWake.promise;
  assert.equal(wake.wake, true);
  assert.match(text(wake.text), /Wake after clean stop/);
  await waitFor(async () =>
    (await sender.listSessions()).find((row) => row.id === peerId && row.status === "working"),
  );
});

nodeTest("Codex PreToolUse and PostToolUse preserve peer cwd", async (t) => {
  const root = text(process.env.HOME);
  const toolCwd = path.join(root, "tool-workdir");
  const peer = new ExternalPeer(
    "codex-cwd-preserve-1234",
    loadConfig(() => undefined),
    {
      harness: "codex",
      wakeStatusNote: () => "fixture",
      deliverWake: () => Promise.resolve({ ok: false }),
      readLastMessage: (_id, _path, session) => ({
        session,
        entryId: null,
        text: "",
        offset: 0,
        totalLength: 0,
      }),
    },
    { cwd: root },
  );
  t.after(() => peer.close());
  const transport = await peer.ensureConnected();
  const callbacks = { closePeer: () => undefined };
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({ hook_event_name: "SessionStart", workspace_cwd: root, cwd: root }),
    callbacks,
  );
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({
      hook_event_name: "PreToolUse",
      workspace_cwd: toolCwd,
      cwd: toolCwd,
      tool_name: "shell",
    }),
    callbacks,
  );
  applyCodexHookEvent(
    peer,
    parseCodexHookInput({
      hook_event_name: "PostToolUse",
      workspace_cwd: toolCwd,
      cwd: toolCwd,
      tool_name: "shell",
    }),
    callbacks,
  );
  const row = await waitFor(async () => {
    const current = (await transport.listSessions()).find((session) => session.id === peer.peerId);
    return current?.status === "working" ? current : undefined;
  });
  assert.equal(row.cwd, root);
});

nodeTest(
  "Codex compaction requests are ignored and retries clear transient failures",
  async (t) => {
    const cwd = text(process.env.HOME);
    const deliveries: string[] = [];
    const peer = new ExternalPeer(
      "codex-compaction-1234",
      loadConfig(() => undefined),
      {
        harness: "codex",
        wakeStatusNote: () => "fixture",
        deliverWake: async (_id, _title, body) => {
          deliveries.push(body);
          return { ok: true };
        },
        readLastMessage: (_id, _path, session) => ({
          session,
          entryId: null,
          text: "",
          offset: 0,
          totalLength: 0,
        }),
      },
      { cwd },
    );
    t.after(() => peer.close());
    const transport = await peer.ensureConnected();
    const callbacks = { closePeer: () => undefined };
    const event = (payload: Readonly<Record<string, unknown>>) =>
      applyCodexHookEvent(peer, parseCodexHookInput(payload), callbacks);

    event({ hook_event_name: "SessionStart" });
    event({ hook_event_name: "PreModelRequest", kind: "background_compaction", attempt_number: 1 });
    assert.equal(peer.currentStatus, "idle");
    peer.queue.enqueue("queued-note", "queued note");
    event({
      hook_event_name: "PostModelRequest",
      kind: "foreground_compaction",
      attempt_number: 1,
      status: "failed",
      error: "compaction failed",
    });
    assert.equal(peer.currentStatus, "idle");
    assert.deepEqual(deliveries, []);
    assert.equal(peer.queue.length, 1);

    event({ hook_event_name: "PreModelRequest", kind: "sampling", attempt_number: 1 });
    assert.equal(peer.currentStatus, "thinking");
    event({
      hook_event_name: "PostModelRequest",
      kind: "sampling",
      attempt_number: 1,
      status: "failed",
      error: "quota exceeded",
    });
    assert.deepEqual(deliveries, ["queued note"]);
    await waitFor(async () =>
      (await transport.listSessions()).find(
        (row) => row.id === peer.peerId && row.lastTurnError === "quota exceeded",
      ),
    );
    event({ hook_event_name: "PreModelRequest", kind: "sampling", attempt_number: 2 });
    assert.equal(peer.currentStatus, "thinking");
    await waitFor(async () => {
      const row = (await transport.listSessions()).find((session) => session.id === peer.peerId);
      return row?.status === "thinking" && row.lastTurnError === undefined ? row : undefined;
    });
  },
);

nodeTest("Claude StopFailure prefers assistant output, error details, then raw error type", (t) => {
  const { peer } = createManagedClaudePeer(
    loadConfig(() => undefined),
    "claude-failure-1234",
    {
      cwd: text(process.env.HOME),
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
  "external list and status mark peers without a last reader and preserve last page limit",
  async (t) => {
    const cwd = text(process.env.HOME);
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
  "InboundQueue clearEpoch prevents cleared rollback resurrection and releases seenIds",
  () => {
    const queue = new InboundQueue();
    const evicted: string[] = [];
    assert.equal(queue.remember("msg-1"), true);
    queue.enqueue("msg-1", "hello", { onEvict: () => evicted.push("msg-1") });
    const batch = queue.take();
    assert.ok(batch !== undefined);
    queue.clear();
    batch.rollback();
    assert.equal(queue.length, 0);
    assert.equal(queue.hasPending, false);
    assert.deepEqual(evicted, ["msg-1"]);
    assert.equal(
      queue.remember("msg-1"),
      true,
      "evicted ID can be re-accepted after clear+rollback",
    );
  },
);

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

nodeTest("readHarnessSubagentsStatusWithIdentity binds fd identity against TOCTOU unlink", (t) => {
  const sessionId = "toctou-status-1234";
  const statusPath = harnessSubagentsStatusPath("claude", sessionId);
  t.after(() => rmSync(statusPath, { force: true }));
  writeHarnessSubagentsStatus("claude", sessionId, {
    version: 1,
    harness: "claude",
    conversationId: sessionId,
    owner: externalPeerId("claude", sessionId),
    mcpPid: 99999999,
    updatedAt: 1000,
    activeCount: 0,
    active: [],
  });
  const readOld = readHarnessSubagentsStatusWithIdentity("claude", sessionId);
  assert.ok(readOld !== undefined);
  // Replace path with a new inode before attempting removal using the old fd identity.
  writeHarnessSubagentsStatus("claude", sessionId, {
    version: 1,
    harness: "claude",
    conversationId: sessionId,
    owner: externalPeerId("claude", sessionId),
    mcpPid: process.pid,
    updatedAt: 2000,
    activeCount: 0,
    active: [],
  });
  removeOwnedEndpoint(readOld.endpoint);
  assert.equal(existsSync(statusPath), true, "replacement inode must survive stale unlink");

  // On POSIX, a FIFO at the status path must be rejected non-blockingly without hanging.
  if (process.platform !== "win32") {
    const fifoId = "fifo-status-1234";
    const fifoPath = harnessSubagentsStatusPath("claude", fifoId);
    rmSync(fifoPath, { force: true });
    execFileSync("mkfifo", [fifoPath]);
    t.after(() => rmSync(fifoPath, { force: true }));
    assert.equal(readHarnessSubagentsStatusWithIdentity("claude", fifoId), undefined);
  }
});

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

nodeTest(
  "ensureHarnessDaemonRunning aborts early on daemon spawn failure without polling 5s",
  async (t) => {
    const prevRuntime = process.env.PI_INTERCOM_RUNTIME_DIR;
    const isolatedDir = mkdtempSync(path.join(text(process.env.HOME), "spawn-fail-"));
    process.env.PI_INTERCOM_RUNTIME_DIR = isolatedDir;
    const origExecPath = process.execPath;
    Object.defineProperty(process, "execPath", {
      value: path.join(isolatedDir, "missing-node"),
      configurable: true,
    });
    t.after(() => {
      Object.defineProperty(process, "execPath", { value: origExecPath, configurable: true });
      if (prevRuntime === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = prevRuntime;
      }
      rmSync(isolatedDir, { recursive: true, force: true });
    });
    const started = performance.now();
    await assert.rejects(ensureHarnessDaemonRunning(), /Failed to spawn/);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1500, `Expected early bailout on spawn error, got ${elapsed}ms`);
  },
);

nodeTest(
  "ExternalHarnessHub keeps Stop suppression across Notification/CwdChanged/PostModelSwitch and handles server errors",
  async (t) => {
    const hub = new ExternalHarnessHub({ autoShutdownOnIdle: false });
    const create = t.mock.method(net, "createServer");
    const setStatusCalls = t.mock.method(ExternalPeer.prototype, "setStatus");
    const socket = await hub.start();
    assert.ok(socket !== null);
    t.after(() => hub.close());
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    const cwd = text(process.env.HOME);
    const sessionId = "claude-suppress-keep-1234";
    const peerId = externalPeerId("claude", sessionId);
    const hubRequest = async (body: Readonly<Record<string, unknown>>) => {
      const reply = await readLineFromSocket(socket, JSON.stringify(body), 5000);
      return record(json(reply.line ?? "null"));
    };
    const hook = (event: string, extra: Readonly<Record<string, unknown>> = {}) =>
      hubRequest({
        type: "hook",
        harness: "claude",
        payload: { hook_event_name: event, session_id: sessionId, cwd, ...extra },
      });

    await hook("SessionStart");
    await sender.connect({ cwd, model: "fixture", status: "idle" }, "suppress-sender");
    assert.equal((await sender.send(peerId, { text: "First blocked stop" })).accepted, true);
    await waitFor(async () => {
      const status = parseHubToolResult(
        await hubRequest({
          type: "tool",
          harness: "claude",
          tool: "intercom",
          args: { action: "status" },
          context: { sessionId },
        }),
      );
      return text(status.content[0]?.text).includes("Queued inbound messages: 1")
        ? true
        : undefined;
    });
    assert.equal((await hook("Stop")).decision, "block");

    // Unrelated hooks must not clear suppressWaitUntil.
    await hook("Notification");
    await hook("CwdChanged", { new_cwd: cwd });
    await hook("PostModelSwitch", { to_model: "claude-opus" });

    // Force peer idle without going through a clearing hook so suppressWaitUntil is the sole guard.
    const capturedPeer = setStatusCalls.mock.calls.at(-1)?.this;
    assert.ok(capturedPeer instanceof ExternalPeer);
    capturedPeer.setStatus("idle");

    // Arm waiter and send a second message while still suppressed; waiter must not wake.
    const statusText = async () =>
      text(
        parseHubToolResult(
          await hubRequest({
            type: "tool",
            harness: "claude",
            tool: "intercom",
            args: { action: "status" },
            context: { sessionId },
          }),
        ).content[0]?.text,
      );
    const waiter = net.connect(socket);
    waiter.setEncoding("utf8");
    await once(waiter, "connect");
    t.after(() => waiter.destroy());
    let wokeEarly = false;
    waiter.on("data", (chunk: string) => {
      if (chunk.includes('"wake":true')) {
        wokeEarly = true;
      }
    });
    waiter.write(`${JSON.stringify({ type: "wait_inbound", harness: "claude", sessionId })}\n`);
    await waitFor(async () =>
      (await statusText()).includes("Idle wake: Ready (asyncRewake hook)") ? true : undefined,
    );
    assert.equal((await sender.send(peerId, { text: "Second during suppression" })).accepted, true);
    await waitFor(async () =>
      (await statusText()).includes("Queued inbound messages: 1") ? true : undefined,
    );
    assert.equal(wokeEarly, false, "unrelated hooks must not clear blocked Stop suppression");

    // Post-listen server error closes hub cleanly without crashing.
    const server = create.mock.calls[0]?.result;
    assert.ok(server !== undefined);
    server.emit("error", new Error("synthetic daemon server error"));
    await waitFor(() => (server.listening ? undefined : true), 2000);
  },
);

nodeTest(
  "ExternalPeer tracks active operations in canRetireWhenIdle, forgets notice IDs on deliverWake throw, and memoizes close()",
  async (t) => {
    const cwd = text(process.env.HOME);
    const agentDir = path.join(cwd, ".pi", "agent");
    const gate = Promise.withResolvers<undefined>();
    let noticeAttempts = 0;
    const peer = new ExternalPeer(
      "peer-ops-1234",
      loadConfig(() => undefined),
      {
        harness: "claude",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, _text, context) => {
          if (context.isAgentNotice) {
            noticeAttempts += 1;
            if (noticeAttempts === 1) {
              return Promise.reject(new Error("transient notice wake failure"));
            }
          }
          return Promise.resolve({ ok: false, reason: "queued" });
        },
        readLastMessage: async (_id, _path, session) => {
          await gate.promise;
          return { session, entryId: "e1", text: "ok", offset: 0, totalLength: 2 };
        },
      },
      { cwd },
    );
    const ownerBase = ownerDirectory(agentDir, peer.peerId);
    t.after(async () => {
      await peer.close();
      rmSync(ownerBase, { recursive: true, force: true });
    });
    await peer.ensureConnected();
    const sender = new IntercomClient();
    t.after(() => sender.disconnect());
    await sender.connect({ cwd, model: "fixture", status: "idle" }, "ops-sender");

    assert.equal(peer.canRetireWhenIdle, true);
    const lastCall = sender.last(peer.peerId, {});
    await waitFor(() => (peer.canRetireWhenIdle ? undefined : true), 2000);
    assert.equal(peer.canRetireWhenIdle, false, "in-flight last request must block retirement");
    gate.resolve(undefined);
    await lastCall;
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);

    // Seed a completed child run so deliverAgentNotice fires; rejection must forget key & release hold so retry succeeds.
    const runId = "run-forget-retry-1";
    const runDir = path.join(ownerBase, runId);
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(runDir, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: runId,
      rootId: runId,
      owner: peer.peerId,
      cwd,
      agentDir,
      sdk: cwd,
      entry: path.join(cwd, "entry.js"),
      sessionFile,
      sessionId: "sess-forget-retry-1",
      prompt: "retry notice",
      context: "fresh",
      provider: "test",
      model: "test",
      thinking: "off",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner: peer.peerId,
      status: "completed",
      endedAt: 1001,
    });
    await peer.executeAgentRuns({ action: "list" });
    await waitFor(() => (noticeAttempts >= 1 ? true : undefined), 3000);
    // Re-trigger a scan via runs({ action: "list" }) or waiting for retry poll; once noticeAttempts === 2 the notice is queued.
    await waitFor(() => (peer.queue.length === 1 ? true : undefined), 5000);
    assert.ok(noticeAttempts >= 2);

    // Concurrent close() callers share the same shutdown promise.
    const close1 = peer.close();
    const close2 = peer.close();
    assert.equal(close1, close2);
    await Promise.all([close1, close2]);
  },
);

nodeTest("createManagedCodexPeer uses live updated cwd and skips wake after close", async (t) => {
  const initialCwd = mkdtempSync(path.join(text(process.env.HOME), "codex-cwd-a-"));
  const updatedCwd = mkdtempSync(path.join(text(process.env.HOME), "codex-cwd-b-"));
  const codexHome = mkdtempSync(path.join(text(process.env.HOME), "codex-home-"));
  const binDir = path.join(updatedCwd, "bin");
  mkdirSync(binDir, { recursive: true });
  const argsFile = path.join(updatedCwd, "codex-cwd.txt");
  const fakeCodexBin = path.join(binDir, "codex");
  writeFileSync(
    fakeCodexBin,
    `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argsFile)}, process.cwd());\n`,
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  const prevCodexExe = process.env.PI_INTERCOM_CODEX_EXE;
  process.env.PATH = "bin";
  delete process.env.PI_INTERCOM_CODEX_EXE;
  const pool = new CodexAppServerPool();
  t.after(() => {
    pool.closeAll();
    if (prevPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = prevPath;
    }
    if (prevCodexExe === undefined) {
      delete process.env.PI_INTERCOM_CODEX_EXE;
    } else {
      process.env.PI_INTERCOM_CODEX_EXE = prevCodexExe;
    }
    rmSync(initialCwd, { recursive: true, force: true });
    rmSync(updatedCwd, { recursive: true, force: true });
    rmSync(codexHome, { recursive: true, force: true });
  });

  const entry = createManagedCodexPeer({
    config: loadConfig(() => undefined),
    appServers: pool,
    sessionId: "codex-live-cwd-1234",
    codexHome,
    initial: { cwd: initialCwd },
  });
  t.after(() => entry.peer.close());
  entry.peer.updateMetadata({ cwd: updatedCwd });
  assert.equal(entry.peer.currentCwd, updatedCwd);
  entry.peer.queue.enqueue("m1", "wake with updated cwd");
  entry.peer.deliverQueuedWake();
  await waitFor(() => (existsSync(argsFile) ? true : undefined), 3000);
  assert.equal(fs.realpathSync(fs.readFileSync(argsFile, "utf8")), fs.realpathSync(updatedCwd));
});

nodeTest(
  "ExternalPeer retries failed durable receipt writes without re-delivering an already-delivered wake",
  async (t) => {
    if (process.getuid?.() === 0) {
      return;
    }
    const cwd = text(process.env.HOME);
    const agentDir = path.join(cwd, ".pi", "agent");
    let wakeCalls = 0;
    const peer = new ExternalPeer(
      "peer-receipt-retry-1234",
      loadConfig(() => undefined),
      {
        harness: "claude",
        wakeStatusNote: () => "fixture",
        deliverWake: (_id, _title, _text, context) => {
          if (context.isAgentNotice) {
            wakeCalls += 1;
            return Promise.resolve({ ok: true });
          }
          return Promise.resolve({ ok: false, reason: "queued" });
        },
        readLastMessage: (_id, _path, session) => ({
          session,
          entryId: null,
          text: "",
          offset: 0,
          totalLength: 0,
        }),
      },
      { cwd },
    );
    const ownerBase = ownerDirectory(agentDir, peer.peerId);
    t.after(async () => {
      if (existsSync(ownerBase)) {
        chmodSync(ownerBase, 0o700);
      }
      await peer.close();
      rmSync(ownerBase, { recursive: true, force: true });
    });

    mkdirSync(ownerBase, { recursive: true, mode: 0o700 });
    await peer.executeAgentRuns({ action: "list" });

    const runId = "run-delivered-unrecorded-1";
    const runDir = path.join(ownerBase, runId);
    mkdirSync(runDir, { recursive: true });
    const sessionFile = path.join(runDir, "child.jsonl");
    writeFileSync(sessionFile, "");
    const launch: Launch = {
      version: 1,
      id: runId,
      rootId: runId,
      owner: peer.peerId,
      cwd,
      agentDir,
      sdk: cwd,
      entry: path.join(cwd, "entry.js"),
      sessionFile,
      sessionId: "sess-delivered-unrecorded-1",
      prompt: "durable receipt retry",
      context: "fresh",
      provider: "test",
      model: "test",
      thinking: "off",
      trusted: true,
      createdAt: 1000,
    };
    write(path.join(runDir, "launch.json"), launch);
    write(path.join(runDir, "result.json"), {
      id: runId,
      owner: peer.peerId,
      status: "completed",
      endedAt: 1001,
    });

    const receiptsFile = path.join(ownerBase, "claude-receipts.json");
    chmodSync(ownerBase, 0o500);
    try {
      await peer.executeAgentRuns({ action: "list" });
      await waitFor(() => (wakeCalls === 1 ? true : undefined), 3000);
      await delay(50);
      assert.equal(existsSync(receiptsFile), false, "receipt write fails while dir is read-only");
      assert.equal(
        peer.canRetireWhenIdle,
        false,
        "peer must not retire while an unrecorded receipt is pending retry",
      );
    } finally {
      chmodSync(ownerBase, 0o700);
    }

    await waitFor(() => (existsSync(receiptsFile) ? true : undefined), 3000);
    const saved = record(json(fs.readFileSync(receiptsFile, "utf8")));
    assert.deepEqual(saved.completions, [runId]);
    assert.equal(wakeCalls, 1, "receipt retry must not re-deliver the wake");
    await waitFor(() => (peer.canRetireWhenIdle ? true : undefined), 2000);
  },
);
