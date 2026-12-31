import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { InputNotice } from "../../src/durable/types.ts";
import { numberValue, records } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest("only a visible final reply answers a natively settled child run", async () => {
  const notices: InputNotice[] = [];
  const h = memory({
    inputDraft(notice) {
      notices.push(notice);
      return { content: notice.text };
    },
  });
  const cases = [
    ["truncated", "Partial findings", "length", false, "The model reached its output limit."],
    ["empty", "", "stop", false, "No final reply."],
    ["invisible", "\u200b\x1b[31m\x1b[0m", "stop", false, "No final reply."],
    ["silent", "Saving the findings", "toolUse", true, "No final reply."],
    ["tool-with-stop", "Saving the findings", "stop", true, "No final reply."],
    ["visible", "I couldn't reproduce the failure.", "stop", false, undefined],
  ] as const;
  const runIds = new Map<string, number>();
  for (const [name, text, stopReason, toolCall, reason] of cases) {
    const { runId, reporterId, conversationId } = await h.call("delegate", { task: name, name });
    const id = numberValue(runId);
    runIds.set(name, id);
    const reporter = numberValue(reporterId);
    await h.step(reporter);
    const submissionId = numberValue(h.admissions.at(-1)?.id);
    h.settle(submissionId, text);
    const receipt = h.submissions.get(submissionId);
    assert.ok(receipt?.status === "done");
    const entry = h.entries.find((item) => item.id === receipt.answer);
    assert.ok(entry);
    entry.model = [
      {
        role: "assistant",
        stopReason,
        content: [{ type: "text", text }, ...(toolCall ? [{ type: "toolCall" }] : [])],
      },
    ];
    await h.step(reporter);

    const inspected = await h.runs("inspect", id);
    assert.equal(inspected["status"], reason === undefined ? "answered" : "unanswered", name);
    assert.equal(inspected["reason"], reason, name);
    assert.equal(inspected["answerEntryId"], entry.id, name);
    assert.equal(inspected["text"], text, name);
    const notice = notices.at(-1);
    assert.ok(notice);
    assert.equal(notice.conversation, String(conversationId), name);
    assert.equal(notice.outcome, reason === undefined ? "answered" : "failed", name);
    assert.equal(notice.body, reason === undefined ? text : "", name);
    assert.equal(notice.failure?.detail, reason, name);
  }

  const unhandled = async () =>
    records((await h.call("agent_runs", { action: "unhandled" }))["runs"]);
  assert.deepEqual(
    (await unhandled()).filter((run) => run["status"] === "unanswered").map((run) => run["name"]),
    ["tool-with-stop", "silent", "invisible", "empty", "truncated"],
  );
  const truncated = numberValue(runIds.get("truncated"));
  const silent = numberValue(runIds.get("silent"));
  await h.runs("handled", silent);
  const continued = await h.runs("continue", truncated, { prompt: "Finish the report." });
  assert.equal(continued["conversationId"], (await h.runs("inspect", truncated))["conversationId"]);
  assert.equal(continued["predecessor"], truncated);
  assert.ok(
    !(await unhandled()).some((run) => run["runId"] === truncated || run["runId"] === silent),
  );
});
