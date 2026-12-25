import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
import type { Launch } from "../../src/agent/contracts.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { ownerDirectory, write } from "../../src/agent/storage.ts";
import {
  parseObserveCliArgs,
  resolveAgyObserverTarget,
} from "../../src/pi-intercom/agy/observe-cli.ts";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { extractClaudeToolContext } from "../../src/pi-intercom/claude/mcp-server.ts";
import { readClaudeTranscriptTitle } from "../../src/pi-intercom/claude/transcript.ts";
import { CodexAppServerPool, scanCodexTurnPage } from "../../src/pi-intercom/codex/app-server.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../../src/pi-intercom/codex/hooks.ts";
import { extractCodexToolContext } from "../../src/pi-intercom/codex/mcp-server.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { ExternalAgentOwner } from "../../src/pi-intercom/harness/agent-runs.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { sliceLastPage } from "../../src/pi-intercom/harness/delivery.ts";
import {
  isSocketLive,
  readLineFromSocket,
  writeJsonLineAndEndAsync,
} from "../../src/pi-intercom/harness/daemon-protocol.ts";
import {
  harnessSubagentsStatusPath,
  writeHarnessSubagentsStatus,
} from "../../src/pi-intercom/harness/paths.ts";
import { ExternalPeer } from "../../src/pi-intercom/harness/peer.ts";
import { externalPeerId, parseExternalPeerId } from "../../src/pi-intercom/harness/types.ts";
import type { SessionInfo } from "../../src/pi-intercom/types.ts";
import { sessionBusyState } from "../../src/pi-intercom/ui/session-format.ts";
import { readJson, record, text } from "../support/assertions.ts";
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

    assert.equal(await pool.readThreadTitle(threadId, dir), "AppServer Thread Title");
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
    setTimeout(()=>respond({thread:{name:"pages: " + pages}}),5250);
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
    const title = pool.readThreadTitle("other", dir);
    const started = performance.now();
    const result = await pool.readLastMessage({
      threadId: "slow",
      codexHome: dir,
      session: sampleCodexSession(),
      query: {},
    });
    const elapsed = performance.now() - started;
    assert.equal(await title, "pages: 2");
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
    peer.queue.enqueue("note", "Overseer heads-up", { onDrain: () => committed.push("note") });
    peer.queue.enqueue("work", "Work", { onDrain: () => committed.push("work") });
    event("Interrupt");
    assert.equal(peer.queue.length, 2);
    assert.deepEqual(deliveries, []);
    event("PreModelRequest");
    event("PostModelRequest", "failed");
    assert.deepEqual(deliveries, ["Overseer heads-up\n\n---\n\nWork"]);
    assert.equal(peer.canRetireWhenIdle, false);
    assert.deepEqual(committed, []);
    result.resolve({ ok: false });
    await result.promise;
    assert.deepEqual(committed, []);
    const retry = event("UserPromptSubmit");
    assert.equal(retry.batch?.text, "Overseer heads-up\n\n---\n\nWork");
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
  claudePeer.queue.enqueue("note", "Overseer heads-up", {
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
  assert.deepEqual(stopBlock.response, { decision: "block", reason: "Overseer heads-up" });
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
    resolveTitle: () => "Codex Task",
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

  codexPeer.queue.enqueue("note", "Overseer heads-up");
  const codexStop = applyCodexHookEvent(
    codexPeer,
    parseCodexHookInput({ hook_event_name: "Stop", last_assistant_message: "Codex reply" }),
    codexCallbacks,
  );
  assert.ok(codexStop.batch);
  codexStop.batch.commit();
  assert.deepEqual(codexStop.response, { decision: "block", reason: "Overseer heads-up" });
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
  },
);
