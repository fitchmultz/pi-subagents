import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { numberValue } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest("local Intercom cannot send to a child in another group", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
  await assert.rejects(
    h.call(
      "intercom",
      { action: "send", to: numberValue(run["conversationId"]), message: "no" },
      6,
      2,
    ),
    /Unknown recipient/,
  );
  assert.equal(h.admissions.length, 0);
});

for (const lag of [false, true]) {
  nodeTest(
    `local send wakes a settled child ${lag ? "before" : "after"} its reporter finishes`,
    async () => {
      const h = memory();
      const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "done");
      if (!lag) {
        await h.step(reporter);
      }

      const args = { action: "send", to: "one", message: "again" };
      const { output: wake, details } = await h.execution("intercom", args, 8);
      assert.equal(wake["conversationId"], child);
      assert.equal(wake["runId"], 8);
      assert.equal(wake["predecessor"], 1);
      assert.equal(details["recipientName"], "one");
      assert.deepEqual(await h.call("intercom", args, 8), wake);
      if (lag) {
        await h.step(reporter);
      }
      const pending = { ...args, message: "queued before dispatch" };
      const queued = await h.call("intercom", pending, 12);
      assert.deepEqual(queued, { conversationId: child, runId: 8, status: "queued" });
      assert.deepEqual(await h.call("intercom", pending, 12), queued);

      const wakeReporter = numberValue(wake["reporterId"]);
      await h.step(wakeReporter);
      const primary = h.admissions.at(-1);
      assert.ok(primary);
      assert.equal(primary.draft.content, "Intercom from 1: again");
      assert.equal(primary.draft.requestId, "fitchmultz.subagents:send:8");
      assert.equal(primary.draft.onAbort, "withdraw");
      assert.equal(primary.draft.whenBusy, "steer");
      assert.equal(h.submissions.get(primary.id)?.status, "placed");
      await h.step(wakeReporter);
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: queued before dispatch");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");

      const steer = await h.call("intercom", args, 9);
      assert.equal(steer["status"], "sent");
      assert.equal(h.admissions.at(-1)?.draft.whenBusy, "steer");
      assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:send:9");
      await h.call("delegate", { task: "hi", name: "one" }, 10);
      await assert.rejects(h.call("intercom", args, 11), /Ambiguous/);
      const byId = { ...args, to: child };
      const sentById = await h.execution("intercom", byId, 13);
      assert.equal(sentById.details["recipientName"], null);
      const count = h.admissions.length;
      const replayedWake = await h.execution("intercom", args, 8);
      assert.equal(replayedWake.details["recipientName"], "one");
      assert.deepEqual(replayedWake.output, wake);
      assert.deepEqual(await h.call("intercom", args, 9), steer);
      assert.deepEqual(await h.call("intercom", pending, 12), queued);
      assert.equal((await h.execution("intercom", byId, 13)).details["recipientName"], null);
      assert.equal(h.admissions.length, count);
    },
  );
}

nodeTest("Intercom restores a settled child's model before waking it", async () => {
  const model = { provider: "alternate", modelId: "target" };
  let loaded = true;
  let loadingRefused = true;
  const attempts: number[] = [];
  const catalog = { getModel: () => (loaded ? { reasoning: true } : undefined) };
  const h = memory(
    {
      async prepareModels(id, _context, models) {
        if (id === undefined || id === 1) {
          return;
        }
        assert.equal(h.inCommit(), false);
        assert.equal(models, catalog);
        assert.deepEqual(h.config.get(id)?.model, model);
        attempts.push(id);
        if (loadingRefused) {
          throw new Error("Alternate provider cannot load");
        }
        loaded = true;
      },
    },
    { models: catalog },
  );
  const first = await h.call("delegate", { task: "Review", model: "alternate/target" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  const send = { action: "send", to: child, message: "Take another look" };
  assert.equal(
    (await h.call("intercom", { ...send, message: "Guide the first run" }, 2))["status"],
    "queued",
  );
  assert.deepEqual(attempts, []);
  await h.step(reporter);
  await h.step(reporter);
  for (const admission of h.admissions.filter(({ conversationId }) => conversationId === child)) {
    h.settle(admission.id, "Done");
  }
  await h.step(reporter);

  loaded = false;
  await assert.rejects(h.call("intercom", send, 3), /Alternate provider cannot load/u);
  assert.equal((await h.runs("inspect", 1))["status"], "answered");
  loadingRefused = false;
  const wake = await h.call("intercom", send, 3);
  assert.equal(wake["predecessor"], 1);
  assert.equal(wake["conversationId"], child);
  assert.deepEqual(await h.call("intercom", send, 3), wake);
  assert.deepEqual(attempts, [child, child]);
  await h.step(numberValue(wake["reporterId"]));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: Take another look");
});

nodeTest("local send queues behind an unplaced primary even after the host run ends", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(first["conversationId"]);
  await h.step(numberValue(first["reporterId"]));
  h.settle(numberValue(h.admissions[0]?.id), undefined, "model_error");

  const second = await h.runs("continue", 1, { prompt: "replacement" }, 10);
  await h.hostAdmit(child, "host live");
  await h.step(numberValue(second["reporterId"]));
  const primary = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "replacement",
  );
  assert.ok(primary);
  assert.equal(h.submissions.get(primary.id)?.status, "queued");
  h.settleRun(child, { reason: "model_error" });

  const sent = await h.call("intercom", { action: "send", to: child, message: "follow-up" }, 11);
  assert.deepEqual(sent, { conversationId: child, runId: 10, status: "queued" });
  assert.equal(h.submissions.get(primary.id)?.status, "queued");
  assert.ok(h.inbox(child).items.some((item) => item.id === primary.id));
});
