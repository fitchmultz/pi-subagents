import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ConversationJournal } from "../../src/agent/journal-tail.ts";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { branchReports, REPORT_VERSION } from "../../src/agent/reports.ts";
import { write } from "../../src/agent/storage.ts";
import { telemetryText } from "../../src/agent/usage.ts";
import { renderInspection, renderInventory } from "../../src/agent/view.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { makeCompletedRun } from "../support/completion-usage-fixture.ts";
import { record, records, text } from "../support/assertions.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import { makeUsage, usageTempDir } from "../support/usage-journal-fixture.ts";

await test("LiveState tool reuse, branch departure, and Viewer frame.full message guard", async (t) => {
  const base = usageTempDir(t);
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(() => native.dispose());
  const manager = native.session.sessionManager;
  const model = native.faux.getModel();
  const state = new LiveState(
    native.session,
    () => undefined,
    (error) => {
      throw new Error("unexpected failure", { cause: error });
    },
  );
  state.observe(true);

  const socket = new net.Socket();
  t.after(() => socket.destroy());
  const viewer = new Viewer(socket, "detail");

  // B2-15: reusing a non-oldest tool ID at cap 256 does not evict the oldest unrelated tool.
  for (let i = 1; i <= 256; i += 1) {
    state.tool({
      type: "tool_execution_start",
      toolCallId: `tool-${i}`,
      toolName: "read",
      args: {},
    });
  }
  viewer.snapshot(state, `{"t":"snapshot","v":1,"leafId":null`, state.activity(false));
  const evictedBefore = state.evicted;
  state.tool({
    type: "tool_execution_start",
    toolCallId: "tool-100",
    toolName: "read",
    args: { v: 2 },
  });
  assert.equal(state.tools.size, 256);
  assert.equal(state.tools.has("tool-1"), true, "oldest unrelated tool-1 must remain");
  assert.equal(state.evicted, evictedBefore + 1);
  assert.equal(viewer.stale(state), true, "viewer must resync after reused tool ID");

  // B2-21: branch departure clears live message and tools without publishing historical entries.
  const branchA = manager.appendMessage({
    role: "user",
    content: "branch A",
    timestamp: 1,
  });
  state.resolve();
  manager.branch(branchA);
  const branchB = manager.appendMessage({
    role: "user",
    content: "branch B",
    timestamp: 2,
  });
  state.resolve();
  state.apply({
    type: "message_start",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "in-flight on B" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeUsage({ cost: { total: 0 } }),
      stopReason: "stop",
      timestamp: 3,
    },
  });
  assert.ok(state.message !== undefined);
  // Jump to branchA (not a descendant of watermark branchB -> departed === true).
  manager.branch(branchA);
  const settledBefore = state.settled;
  const evictedBeforeDepart = state.evicted;
  assert.equal(state.resolve(), true);
  assert.equal(state.message, undefined, "stale live message cleared on branch departure");
  assert.equal(state.tools.size, 0, "stale tools retired on branch departure");
  assert.equal(state.settled, settledBefore, "historical branch entries are not re-published");
  assert.equal(state.evicted, evictedBeforeDepart + 1);

  // B2-21 regression: branch switch followed by a new message_start before flush preserves the new message.
  manager.branch(branchB);
  const newBranchMessage = {
    role: "assistant" as const,
    content: [{ type: "text" as const, text: "started on B before flush" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeUsage({ cost: { total: 0 } }),
    stopReason: "stop" as const,
    timestamp: 3.5,
  };
  const currentMessage = () => state.message;
  state.apply({ type: "message_start", message: newBranchMessage });
  assert.equal(currentMessage()?.message, newBranchMessage);
  state.resolve();
  assert.equal(
    currentMessage()?.message,
    newBranchMessage,
    "resolve() must preserve a live message started after switching branches",
  );
  state.apply({ type: "message_end", message: newBranchMessage });
  state.observe(true);

  // B2-22: Viewer.delta skips message() when frame.full is already true from tools.
  viewer.snapshot(state, `{"t":"snapshot","v":1,"leafId":null`, state.activity(false));
  const bigArg = "a".repeat(50 * 1024);
  for (let i = 1; i <= 6; i += 1) {
    state.tool({
      type: "tool_execution_start",
      toolCallId: `big-${i}`,
      toolName: "bash",
      args: { payload: bigArg },
    });
  }
  state.apply({
    type: "message_start",
    message: {
      role: "assistant",
      content: [{ type: "text", text: "hello after full frame" }],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: makeUsage({ cost: { total: 0 } }),
      stopReason: "stop",
      timestamp: 4,
    },
  });
  const frame1Json = viewer.delta(state);
  assert.ok(frame1Json !== undefined);
  assert.ok(Buffer.byteLength(frame1Json, "utf8") <= 256 * 1024 - 4);
  const frame1 = record(JSON.parse(frame1Json));
  assert.equal(frame1["message"], undefined, "message skipped while frame is full");
  assert.equal(viewer.wants(state), true, "viewer stays dirty to deliver message on next frame");

  // Drain remaining tools + message across subsequent frames and confirm message arrives with reset: true.
  let messageFrame: Record<string, unknown> | undefined;
  for (let i = 0; i < 4 && viewer.wants(state); i += 1) {
    const nextJson = viewer.delta(state);
    if (nextJson === undefined) {
      break;
    }
    const parsed = record(JSON.parse(nextJson));
    if (isRecord(parsed["message"])) {
      messageFrame = parsed["message"];
    }
  }
  assert.ok(messageFrame !== undefined);
  assert.equal(messageFrame["reset"], true);
});

await test("journal lookup finds a tool call among large responses and honors cancellation", async (t) => {
  const dir = usageTempDir(t);
  const file = path.join(dir, "child.jsonl");
  fs.writeFileSync(
    file,
    [
      JSON.stringify({
        type: "session",
        version: 3,
        id: "s1",
        timestamp: "2026-01-01T00:00:00Z",
        cwd: dir,
      }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:01Z",
        message: {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "t".repeat(100_000) },
            { type: "text", text: "x".repeat(100_000) },
            {
              type: "toolCall",
              id: "tc-1",
              name: "bash",
              arguments: { command: "echo ok", nested: [1, 2] },
            },
          ],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02Z",
        message: { role: "toolResult", toolCallId: "tc-1", toolName: "bash", content: [] },
      }),
    ].join("\n") + "\n",
  );

  const journal = new ConversationJournal(file, "s1");
  journal.entries();
  const found = await journal.call("tc-1", "m2");
  assert.deepEqual(found, {
    type: "toolCall",
    id: "tc-1",
    name: "bash",
    arguments: { command: "echo ok", nested: [1, 2] },
  });

  // Preserves cancellation check.
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(journal.call("tc-1", "m2", aborted.signal));
});

await test("view/reports outputText guard, safeId, token wake-failure, sub-cent USD, surrogate-safe prefixes", async (t) => {
  const base = usageTempDir(t);
  const owner = "owner-b2-view";
  const longName = `${"n".repeat(255)}😀tail`;
  const longError = `${"e".repeat(2047)}😀tail`;
  const { dir, launch } = makeCompletedRun(base, owner, "run-view", {
    output: "😀ab",
    name: longName,
    error: longError,
  });

  // B2-20: empty UTF-8 continuation page does not render an inverted range like 2-1.
  const inspectedEmpty = renderInspection(base, launch, undefined, { offset: 1, length: 1 });
  const inspectedEmptyText = inspectedEmpty.content[0]?.text ?? "";
  assert.doesNotMatch(inspectedEmptyText, /Output bytes 2-1/);
  assert.match(inspectedEmptyText, /0 bytes at offset 2 of 6/);

  // B2-24: invalid traversal command.id is skipped without crashing or reading outside admissions/.
  write(path.join(dir, "commands", "bad.json"), {
    id: "../outside",
    runId: launch.id,
    action: "steer",
    prompt: "bad",
    createdAt: 100,
  });
  write(path.join(dir, "outside.json"), { id: "../outside", action: "steer", at: 999 });
  write(path.join(dir, "commands", "good.json"), {
    id: "cmd-good",
    runId: launch.id,
    action: "steer",
    prompt: "good",
    createdAt: 150,
  });
  write(path.join(dir, "admissions", "cmd-good.json"), {
    id: "cmd-good",
    action: "steer",
    at: 151,
  });

  // B2-25: token-scoped wake-failure-${token}.json fallback without extra process.json open.
  const actorToken = "tok-wake-view";
  const processFile = path.join(dir, "actor.lock", "process.json");
  write(processFile, { ...ownIdentity(), token: actorToken });
  write(path.join(dir, `wake-failure-${actorToken}.json`), {
    at: 500,
    reason: "token wake failed",
  });

  // B2-26: sub-cent spend ($0.0040) vs zero spend ($0.00).
  assert.equal(
    telemetryText({ turns: 1, compactions: 0, costUsd: 0.004 }),
    "1 turn, 0 compactions, $0.0040",
  );
  assert.equal(
    telemetryText({ turns: 0, compactions: 0, costUsd: 0 }),
    "0 turns, 0 compactions, $0.00",
  );

  write(path.join(dir, "result.json"), {
    id: launch.id,
    owner,
    status: "failed",
    endedAt: 200,
    error: longError,
    telemetry: { turns: 1, compactions: 0, costUsd: 0.004 },
  });

  const inspected = renderInspection(base, launch);
  const inspDetails = record(inspected.details);
  assert.equal(records(inspDetails["guidance"]).length, 1);
  assert.equal(records(inspDetails["guidance"])[0]?.["id"], "cmd-good");
  assert.equal(record(inspDetails["lastWakeFailure"])["reason"], "token wake failed");
  assert.match(inspected.content[0]?.text ?? "", /token wake failed/);
  assert.match(inspected.content[0]?.text ?? "", /\$0\.0040/);

  const opens = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  t.after(() => {
    opens.mock.restore();
    syncBuiltinESMExports();
  });
  const listed = await renderInventory(base, [launch], undefined, {});
  assert.equal(
    opens.mock.calls.filter((call) => call.arguments[0] === processFile).length,
    1,
    "renderInventory must open actor.lock/process.json only once",
  );
  const row = records(record(listed.details)["runs"])[0];
  assert.ok(row !== undefined);
  assert.equal(record(row["lastWakeFailure"])["reason"], "token wake failed");
  assert.match(listed.content[0]?.text ?? "", /\[wake failed: inspect\]/);
  assert.match(listed.content[0]?.text ?? "", /\$0\.0040/);

  // B2-27: surrogate-safe prefixes in view.ts and reports.ts.
  const listedName = text(row["name"]);
  const listedError = text(record(row["result"])["error"]);
  assert.equal(listedName.isWellFormed(), true);
  assert.equal(listedName.length, 255);
  assert.equal(listedError.isWellFormed(), true);
  assert.equal(listedError.length, 2047);

  const manager = SessionManager.inMemory(base);
  manager.appendCustomMessageEntry("agent-completion", "done", true, {
    owner: manager.getSessionId(),
    id: "rep-1",
    name: longName,
    completed: true,
    reportVersion: REPORT_VERSION,
    status: "interrupted",
  });
  const rep = branchReports(manager).get("rep-1");
  assert.ok(rep?.name !== undefined);
  assert.equal(rep.name.isWellFormed(), true);
  assert.equal(rep.name.length, 255);
});
