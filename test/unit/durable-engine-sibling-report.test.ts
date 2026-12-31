import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { InputNotice } from "../../src/durable/index.ts";
import { numberValue } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

const original = "The deployment passed. All four replicas are healthy.";
const revised = "The deployment passed. All five replicas are healthy.";

async function fixture() {
  const notices: InputNotice[] = [];
  const h = memory({
    inputDraft(notice) {
      notices.push(notice);
      return { content: notice.text };
    },
  });
  const sender = await h.call("delegate", { task: "Review", name: "reviewer" });
  const worker = await h.call("delegate", { task: "Deploy", name: "worker" });
  const child = numberValue(worker["conversationId"]);
  const runId = numberValue(worker["runId"]);
  const reporter = numberValue(worker["reporterId"]);
  const send = (from = numberValue(sender["conversationId"])) =>
    h.call("intercom", { action: "send", to: child, message: "Review update" }, undefined, from);
  function placeInputs() {
    // The memory engine tracks placement but omits Durable's resulting user entries.
    const live = h.doc(h.live, child).run;
    assert.ok(live);
    for (const id of live.inputs) {
      const submission = h.submissions.get(id);
      const draft = h.admissions.find((item) => item.id === id)?.draft;
      assert.ok(submission && typeof draft?.content === "string");
      submission.entry ??= h.addEntry({
        conversationId: child,
        kind: "pi.user",
        model: [{ role: "user", content: draft.content }],
      });
    }
  }
  async function finish() {
    assert.equal((await h.step(reporter))["status"], "terminal");
    assert.equal(notices.length, 1);
    return { notice: notices[0], run: await h.runs("inspect", runId) };
  }
  return { h, child, runId, reporter, send, placeInputs, finish };
}

nodeTest("queued sibling delivery leaves the completed assignment as the report", async () => {
  const f = await fixture();
  assert.equal((await f.send())["status"], "queued");
  await f.h.step(f.reporter);
  await f.h.step(f.reporter);
  f.placeInputs();
  f.h.settleRun(f.child, { answer: original });
  f.placeInputs();
  f.h.addEntry({
    conversationId: f.child,
    kind: "pi.compaction",
    data: { reason: "threshold" },
  });
  f.h.settleRun(f.child, { answer: " \n" });
  f.h.addEntry({ conversationId: f.child, kind: "fixture.audit" });

  const { notice, run } = await f.finish();
  assert.equal(notice?.body, original);
  assert.equal(run["text"], original);
  assert.equal(run["turns"], 2);
  assert.equal(run["compactions"], 1);
});

nodeTest(
  "silent sibling turns preserve the latest complete report through a provider retry",
  async () => {
    const f = await fixture();
    await f.h.step(f.reporter);
    for (const answer of [original, revised, " \n"]) {
      assert.equal((await f.send())["status"], "sent");
      f.placeInputs();
      f.h.settleRun(f.child, { answer });
    }
    f.placeInputs();
    const task = numberValue(f.h.doc(f.h.live, f.child).run?.taskId);
    f.h.addEntry({
      conversationId: f.child,
      kind: "pi.assistant",
      byTaskId: task,
      model: [{ role: "assistant", stopReason: "error", content: [] }],
    });
    f.h.settleRun(f.child, { answer: "\n" });
    const terminal = f.h.entries.at(-1);
    assert.ok(terminal);
    terminal.byTaskId = task;

    const { notice, run } = await f.finish();
    assert.equal(notice?.body, revised);
    assert.equal(run["text"], revised);
    assert.equal(run["turns"], 4);
  },
);

for (const laterWork of [
  "parent Intercom",
  "coalesced parent steer",
  "failed parent steer",
  "tool round",
]) {
  nodeTest(`a silent tail cannot hide ${laterWork}`, async () => {
    const f = await fixture();
    await f.h.step(f.reporter);
    const rejectedParent =
      laterWork === "failed parent steer"
        ? await f.h.runs("continue", f.runId, { prompt: "Deploy again" })
        : undefined;
    await f.send(laterWork === "parent Intercom" ? 1 : undefined);
    if (rejectedParent !== undefined) {
      const id = numberValue(rejectedParent["submissionId"]);
      const receipt = f.h.submissions.get(id);
      assert.equal(receipt?.status, "queued");
      f.h.submissions.set(id, { ...receipt, status: "unanswered", reason: "input_too_large" });
      const inbox = f.h.inbox(f.child);
      inbox.items = inbox.items.filter((item) => item.id !== id);
    }
    if (laterWork === "coalesced parent steer") {
      await f.h.runs("continue", f.runId, { prompt: "Deploy again" });
    }
    f.placeInputs();
    f.h.settleRun(f.child, { answer: original });
    if (laterWork === "coalesced parent steer") {
      // Reproduce the boundary with both steers placed (native steeringMode: "all").
      const parent = f.h.inbox(f.child).items.at(0);
      assert.ok(parent);
      f.h.reserveHostSteer(f.child, parent.id).accept();
    }
    f.placeInputs();
    if (laterWork === "tool round") {
      f.h.addEntry({
        conversationId: f.child,
        kind: "pi.assistant",
        model: [{ role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall" }] }],
      });
      f.h.addEntry({ conversationId: f.child, kind: "pi.tool-result" });
    }
    f.h.settleRun(f.child, { answer: "\n" });

    const { notice, run } = await f.finish();
    assert.equal(notice?.outcome, "failed");
    assert.equal(run["status"], "unanswered");
  });
}
