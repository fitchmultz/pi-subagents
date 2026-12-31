import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { negotiateSubagentsComposition, SUBAGENTS_PEER_PROTOCOL } from "../../src/durable/index.ts";
import { numberValue } from "../support/assertions.ts";
import { invoke, memory } from "../support/durable-engine-memory.ts";

for (const host of ["durable", "roam"] as const) {
  nodeTest(`${host}: only the current owned assignment generation retries`, async () => {
    const h = memory({ host });
    const { toolNames } = negotiateSubagentsComposition({
      protocol: SUBAGENTS_PEER_PROTOCOL,
      host,
    });
    const retry = h.hook("pi.generation")?.onRetryExhausted;
    const failure = { attempt: 2, reason: "model_error" } as const;
    await h.hostAdmit(1, "Direct parent prompt");
    const parentTask = numberValue(h.doc(h.live, 1).run?.taskId);
    assert.equal(await invoke(retry, failure, h.api(parentTask, 1), {}), undefined);

    const first = await h.call(toolNames.delegate, { task: "Original assignment" });
    const child = numberValue(first["conversationId"]);
    await h.step(numberValue(first["reporterId"]));
    const originalTask = numberValue(h.doc(h.live, child).run?.taskId);
    assert.deepEqual(await invoke(retry, failure, h.api(originalTask, child), {}), { retry: true });

    h.hostToolBoundary(child);
    const activeTask = numberValue(h.doc(h.live, child).run?.taskId);
    assert.notEqual(activeTask, originalTask);
    assert.equal(await invoke(retry, failure, h.api(originalTask, child), {}), undefined);
    const interrupted = { attempt: 3, reason: "interrupted" } as const;
    assert.deepEqual(await invoke(retry, interrupted, h.api(activeTask, child), {}), {
      retry: true,
    });

    const stopped = await h.call(toolNames.agentRuns, {
      action: "stop",
      runId: numberValue(first["runId"]),
    });
    assert.equal(stopped["status"], "stopping");
    assert.equal(h.doc(h.live, child).run?.taskId, activeTask);
    assert.equal(await invoke(retry, failure, h.api(activeTask, child), {}), undefined);
  });
}

nodeTest("a placed assignment does not extend a generation the host started", async () => {
  const h = memory();
  const receipt = await h.call("delegate", { task: "Assignment behind host work" });
  const child = numberValue(receipt["conversationId"]);
  const opener = await h.hostAdmit(child, "Direct child prompt");
  await h.step(numberValue(receipt["reporterId"]));
  const assignment = h.admissions.find(
    (item) => item.draft.content === "Assignment behind host work",
  );
  assert.ok(assignment);
  h.hostToolBoundary(child);
  const live = h.doc(h.live, child).run;
  assert.deepEqual(live?.inputs, [opener, assignment.id]);
  assert.equal(h.submissions.get(assignment.id)?.status, "placed");
  const retry = h.hook("pi.generation")?.onRetryExhausted;
  assert.equal(
    await invoke(
      retry,
      { attempt: 2, reason: "model_error" },
      h.api(numberValue(live.taskId), child),
      {},
    ),
    undefined,
  );
});

nodeTest(
  "a transferred steer retries before successor dispatch until explicitly stopped",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "Original assignment" }, 1);
    const child = numberValue(first["conversationId"]);
    const firstId = numberValue(first["runId"]);
    const queued = await h.runs("continue", firstId, { prompt: "Earlier steer" }, 2);
    assert.equal(queued["status"], "queued");
    await h.step(numberValue(first["reporterId"]));
    const original = h.admissions.find((item) => item.draft.content === "Original assignment");
    assert.ok(original);
    h.settle(original.id, "Original answer");

    const next = await h.runs(
      "continue",
      firstId,
      { prompt: "Next assignment", readOnly: true },
      3,
    );
    const runId = numberValue(next["runId"]);
    const reporter = numberValue(next["reporterId"]);
    await h.step(reporter);
    assert.equal((await h.runs("inspect", runId))["status"], "pending");
    const before = h.admissions.find((item) => item.draft.content === "Earlier steer");
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "placed");
    assert.equal(
      h.admissions.some((item) => item.draft.content === "Next assignment"),
      false,
    );
    const live = h.doc(h.live, child).run;
    assert.deepEqual(live?.inputs, [before.id]);

    const retry = h.hook("pi.generation")?.onRetryExhausted;
    const failure = { attempt: 2, reason: "model_error" } as const;
    const taskId = numberValue(live.taskId);
    assert.deepEqual(await invoke(retry, failure, h.api(taskId, child), {}), { retry: true });
    assert.equal((await h.runs("stop", runId, {}, 4))["status"], "stopping");
    assert.equal(h.doc(h.live, child).run?.taskId, taskId);
    assert.equal(await invoke(retry, failure, h.api(taskId, child), {}), undefined);
    await h.step(reporter);
    assert.deepEqual(h.aborted, [child]);
    assert.equal((await h.runs("inspect", runId))["status"], "aborted");
  },
);
