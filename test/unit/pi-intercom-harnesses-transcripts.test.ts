import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test as nodeTest } from "node:test";
import { readAgyLastMessage } from "../../src/pi-intercom/agy/transcript.ts";
import { applyClaudeHookEvent, parseClaudeHookInput } from "../../src/pi-intercom/claude/hooks.ts";
import { readClaudeTranscriptTitle } from "../../src/pi-intercom/claude/transcript.ts";
import { loadConfig } from "../../src/pi-intercom/config.ts";
import { createManagedClaudePeer } from "../../src/pi-intercom/harness/daemon-peers.ts";
import { text } from "../support/assertions.ts";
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
