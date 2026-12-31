import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { Json } from "../../src/durable/index.ts";
import { groupDefinition } from "../../src/durable/state.ts";
import { numberValue, record, records, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

function placementFixture() {
  const gates: {
    started: PromiseWithResolvers<undefined>;
    placed: PromiseWithResolvers<undefined>;
  }[] = [];
  function pauseMove() {
    const gate = {
      started: Promise.withResolvers<undefined>(),
      placed: Promise.withResolvers<undefined>(),
    };
    gates.push(gate);
    return gate;
  }
  const notices: Json[] = [];
  const moves: Json[] = [];
  const prepared: string[] = [];
  const h = memory({
    locationPolicy: "host-adapter",
    inputDraft(notice) {
      notices.push(notice);
      return { content: notice.text };
    },
    hostLocation: {
      async prepare({ parentConversationId, cwd }) {
        assert.equal(h.inCommit(), false);
        assert.equal(parentConversationId, 1);
        prepared.push(cwd);
        return { machine: "local", folder: cwd };
      },
      async apply(input, context) {
        assert.equal(h.inCommit(), false);
        moves.push(input);
        const gate = gates.shift();
        if (gate !== undefined) {
          gate.started.resolve(undefined);
          await gate.placed.promise;
        }
        context.abortSignal?.throwIfAborted();
      },
    },
  });
  return { h, ...pauseMove(), pauseMove, notices, moves, prepared };
}

async function queuedContinuation(cwd = "/next") {
  const fixture = placementFixture();
  const { h } = fixture;
  const first = await h.call(
    "delegate",
    { task: "start", thinking: "low", model: "base/small" },
    1,
  );
  const to = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  await h.call("intercom", { action: "send", to, message: "earlier" });
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "finished");
  const options = {
    cwd,
    readOnly: true,
    model: "new/large:high",
    prompt: "next",
  };
  const { output: run, details } = await h.execution(
    "agent_runs",
    {
      action: "continue",
      runId: 1,
      ...options,
    },
    2,
  );
  assert.equal(run["readOnly"], true);
  assert.equal(run["model"], "new/large");
  assert.equal(details["model"], "new/large");
  assert.equal(h.member(to)["readOnly"], false);
  const replay = async () => {
    const receipt = await h.runs("continue", 1, options, 2);
    assert.equal(receipt["readOnly"], true);
    assert.deepEqual(receipt, run);
  };
  await replay();
  await h.step(reporter);
  await h.step(reporter);
  const childInputs = () => h.admissions.filter((a) => a.conversationId === to).slice(1);
  return { ...fixture, to, childInputs, replay, reporterId: numberValue(run["reporterId"]) };
}

nodeTest(
  "a move gates earlier Intercom messages, settings, and the primary submission",
  async () => {
    const { h, placed, started, moves, prepared, childInputs, to, reporterId, replay } =
      await queuedContinuation();
    const moving = h.step(reporterId);
    await started.promise;
    assert.deepEqual(prepared, ["/next"]);
    assert.deepEqual(moves, [
      { conversationId: to, target: { machine: "local", folder: "/next" } },
    ]);
    assert.deepEqual(childInputs(), []);
    assert.equal(h.config.get(to)?.thinkingLevel, "low");
    assert.equal((await h.runs("inspect", 2))["model"], "base/small");
    placed.resolve(undefined);
    assert.deepEqual((await moving)["checkpoint"], { phase: "dispatch" });
    await replay();
    assert.equal((await h.runs("inspect", 2))["readOnly"], true);
    assert.equal((await h.runs("inspect", 2))["model"], "new/large");
    assert.equal(h.member(to)["readOnly"], true);
    assert.deepEqual(childInputs(), []);
    assert.equal(h.config.get(to)?.thinkingLevel, "high");
    assert.deepEqual(h.config.get(to)?.model, { provider: "new", modelId: "large" });
    assert.equal(
      h.config.get(to)?.tools?.some(({ name }) => name === "edit"),
      false,
    );
    await h.step(reporterId);
    assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
    h.settle(numberValue(childInputs()[0]?.id), "done");
    await h.step(reporterId);
    assert.equal(childInputs()[1]?.draft.content, "next");
  },
);

nodeTest("failed continuation preserves settings and inbox until an explicit wake", async () => {
  const { h, placed, started, notices, childInputs, to, reporterId } = await queuedContinuation();
  const count = h.tasks.size;
  const moving = h.step(reporterId);
  await started.promise;
  placed.reject(new Error("missing folder"));
  assert.equal((await moving)["status"], "terminal");
  assert.equal(h.tasks.size, count);
  assert.deepEqual(childInputs(), []);
  assert.equal(h.config.get(to)?.thinkingLevel, "low");
  assert.deepEqual(h.config.get(to)?.model, { provider: "base", modelId: "small" });
  assert.equal((await h.runs("inspect", 2))["readOnly"], false);
  assert.equal(h.member(to)["readOnly"], false);
  assert.equal(notices.length, 2);
  assert.deepEqual(record(notices[1])["failure"], { reason: "failed", detail: "missing folder" });
  const retry = await h.runs("continue", 2, { prompt: "retry" });
  assert.equal(retry["readOnly"], false);
  assert.equal(
    h.config.get(to)?.tools?.some(({ name }) => name === "edit"),
    true,
  );
  await h.step(numberValue(retry["reporterId"]));
  assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
});

nodeTest("a failed fresh move reports once and retires the unplaced child", async () => {
  const { h, placed, started, notices, prepared } = placementFixture();
  const args = { task: "first", cwd: "/gone" };
  const run = await h.call("delegate", args, 1);
  await h.call("delegate", args, 1);
  assert.deepEqual(prepared, ["/gone"]);
  const send = () =>
    h.call("intercom", { action: "send", to: run["conversationId"], message: "hello" });
  assert.equal((await send())["status"], "queued");
  const moving = h.step(numberValue(run["reporterId"]));
  await started.promise;
  placed.reject(new Error("not found"));
  assert.equal((await moving)["status"], "terminal");
  assert.equal((await h.runs("inspect", 1))["status"], "failed");
  assert.equal(notices.length, 1);
  assert.deepEqual(record(notices[0])["failure"], { reason: "failed", detail: "not found" });
  await assert.rejects(send(), /Unknown recipient/);
  await assert.rejects(h.runs("continue", 1, { prompt: "retry" }), /Stale child/);
  assert.equal(h.tasks.size, 2);
  assert.deepEqual(
    h.admissions.map((a) => a.conversationId),
    [1],
  );
});

nodeTest("stop before placement skips the host move and retires an unplaced child", async () => {
  const { h, placed, moves } = placementFixture();
  const run = await h.call("delegate", { task: "start", cwd: "/next" }, 1);
  await h.runs("stop", 1);
  placed.resolve(undefined);
  assert.equal((await h.step(numberValue(run["reporterId"])))["status"], "terminal");
  assert.deepEqual(moves, []);
  assert.equal((await h.runs("inspect", 1))["status"], "aborted");
  await assert.rejects(
    h.call("intercom", { action: "send", to: run["conversationId"], message: "hello" }),
    /Unknown recipient/,
  );
  assert.deepEqual(
    h.admissions.map((a) => a.conversationId),
    [1],
  );
});

for (const action of ["stop", "abort"]) {
  nodeTest(
    `${action} before a continuation moves leaves the original child available to Intercom`,
    async () => {
      const { h, moves, placed, to, childInputs, reporterId } = await queuedContinuation();
      if (action === "stop") {
        await h.runs("stop", 2);
      }
      placed.resolve(undefined);
      await h.step(reporterId, action === "abort");
      assert.deepEqual(moves, []);
      if (action === "stop") {
        const aborted = await h.runs("inspect", 2);
        assert.equal(aborted["status"], "aborted");
        const successorId = numberValue(aborted["successor"]);
        const successor = await h.runs("inspect", successorId);
        assert.equal(successor["status"], "pending");
        const successorReporter = numberValue(successor["reporterId"]);
        assert.equal((await h.step(successorReporter))["status"], "sleeping");
        assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
        const wake = await h.call("intercom", { action: "send", to, message: "hello" });
        assert.equal(wake["status"], "sent");
        assert.equal(childInputs()[1]?.draft.content, "Intercom from 1: hello");
      } else {
        const wake = await h.call("intercom", { action: "send", to, message: "hello" });
        const reporter = numberValue(wake["reporterId"]);
        await h.step(reporter);
        assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
        h.settle(numberValue(childInputs()[0]?.id), "done");
        await h.step(reporter);
        assert.equal(childInputs()[1]?.draft.content, "Intercom from 1: hello");
      }
      assert.equal(h.member(to)["readOnly"], false);
    },
  );
}

async function verifyPlacementFence(fixture: Awaited<ReturnType<typeof queuedContinuation>>) {
  const { h, moves, to, childInputs } = fixture;
  const send = () => h.call("intercom", { action: "send", to, message: "hello" });
  assert.deepEqual(childInputs(), []);
  assert.equal(h.config.get(to)?.thinkingLevel, "low");
  assert.equal(h.member(to)["readOnly"], false);
  const count = h.tasks.size;
  await assert.rejects(send(), /continue.*cwd/);
  await assert.rejects(h.runs("continue", 2, { prompt: "unsafe" }), /continue.*cwd/);
  assert.equal(h.tasks.size, count);

  const attempts = moves.length;
  const retry = await h.runs("continue", 2, { cwd: "/B", readOnly: true, prompt: "retry" });
  await assert.rejects(send(), /continue.*cwd/);
  const reporter = numberValue(retry["reporterId"]);
  await h.step(reporter);
  assert.equal(moves.length, attempts + 1);
  for (const move of moves) {
    assert.deepEqual(move, { conversationId: to, target: { machine: "local", folder: "/B" } });
  }
  assert.equal(h.member(to)["readOnly"], true);
  assert.equal(
    h.config.get(to)?.tools?.some(({ name }) => name === "edit"),
    false,
  );
  assert.deepEqual(childInputs(), []);
  await h.step(reporter);
  assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
  h.settle(numberValue(childInputs()[0]?.id), "done");
  await h.step(reporter);
  assert.equal(childInputs()[1]?.draft.content, "retry");
  assert.equal((await send())["status"], "sent");
  assert.equal(childInputs()[2]?.draft.content, "Intercom from 1: hello");
}

nodeTest("stop after the host moves fences implicit wakes until re-placement commits", async () => {
  const fixture = await queuedContinuation("/B");
  const { h, placed, started, moves, reporterId } = fixture;
  const moving = h.step(reporterId);
  await started.promise;
  await h.runs("stop", 2);
  placed.resolve(undefined);
  assert.equal((await moving)["status"], "terminal");
  assert.equal((await h.runs("inspect", 2))["status"], "aborted");
  assert.equal(moves.length, 1);
  await verifyPlacementFence(fixture);
});

async function interruptedContinuation() {
  const fixture = await queuedContinuation("/B");
  const { h, reporterId, started, placed } = fixture;
  const abort = new AbortController();
  const moving = h.step(reporterId, false, { abortSignal: abort.signal });
  await started.promise;
  const attempted = { phase: "move", attempted: true };
  assert.deepEqual(h.tasks.get(reporterId)?.state["checkpoint"], attempted);
  abort.abort(new Error("worker restart"));
  placed.resolve(undefined);
  await assert.rejects(moving, /worker restart/);
  assert.deepEqual(h.tasks.get(reporterId)?.state["checkpoint"], attempted);
  return fixture;
}

nodeTest("stop before replay cannot forget a cancelled continuation's move attempt", async () => {
  const fixture = await interruptedContinuation();
  const { h, reporterId, moves } = fixture;
  await h.runs("stop", 2);
  assert.equal((await h.step(reporterId))["status"], "terminal");
  assert.equal((await h.runs("inspect", 2))["status"], "aborted");
  assert.equal(moves.length, 1);
  await verifyPlacementFence(fixture);
});

nodeTest("a failed replay cannot clear an uncertain continuation's move attempt", async () => {
  const fixture = await interruptedContinuation();
  const { h, reporterId, moves } = fixture;
  const retry = fixture.pauseMove();
  const moving = h.step(reporterId);
  await retry.started.promise;
  retry.placed.reject(new Error("folder disappeared"));
  assert.equal((await moving)["status"], "terminal");
  assert.equal((await h.runs("inspect", 2))["status"], "failed");
  assert.equal(moves.length, 2);
  await verifyPlacementFence(fixture);
});

nodeTest("aborting a move keeps the wake fence through a failed re-placement", async () => {
  const { h, pauseMove, to, childInputs, reporterId } = await interruptedContinuation();
  const send = () => h.call("intercom", { action: "send", to, message: "hello" });
  await h.step(reporterId, true);
  await assert.rejects(send(), /continue.*cwd/);
  const retry = await h.runs("continue", 2, { cwd: "/missing", prompt: "retry" });
  const { started, placed } = pauseMove();
  const moving = h.step(numberValue(retry["reporterId"]));
  await started.promise;
  placed.reject(new Error("missing folder"));
  await moving;
  await assert.rejects(send(), /continue.*cwd/);
  assert.deepEqual(childInputs(), []);
});

nodeTest("worker cancellation resumes the saved move before dispatch", async () => {
  const { h, placed, started, moves, notices } = placementFixture();
  const run = await h.call("delegate", { task: "start", cwd: "/next" }, 1);
  const reporter = numberValue(run["reporterId"]);
  const abort = new AbortController();
  const moving = h.step(reporter, false, { abortSignal: abort.signal });
  await started.promise;
  abort.abort(new Error("worker restart"));
  placed.resolve(undefined);
  await assert.rejects(moving, /worker restart/);
  assert.deepEqual(h.tasks.get(reporter)?.state["checkpoint"], { phase: "move", attempted: true });
  assert.deepEqual(notices, []);
  assert.equal((await h.runs("inspect", 1))["status"], "pending");
  assert.deepEqual((await h.step(reporter))["checkpoint"], { phase: "dispatch" });
  assert.equal(moves.length, 2);
  assert.deepEqual(moves[0], moves[1]);
  await h.step(reporter);
  assert.equal(h.admissions[0]?.draft.content, "start");
});

nodeTest(
  "stopping a continuation before or after its move withdraws inherited steers and preserves keeps",
  async () => {
    for (const afterMove of [false, true]) {
      const { h, started, placed } = placementFixture();
      const first = await h.call("delegate", { task: "primary" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      await h.step(reporter);
      const primary = h.admissions.find((item) => item.conversationId === child);
      assert.ok(primary);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "keep" }, 2))["status"],
        "sent",
      );
      const keep = h.admissions.find(
        (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep",
      );
      assert.ok(keep);
      assert.equal(
        (await h.runs("continue", numberValue(first["runId"]), { prompt: "steer one" }, 3))[
          "status"
        ],
        "steered",
      );
      assert.equal(
        (await h.runs("continue", numberValue(first["runId"]), { prompt: "steer two" }, 4))[
          "status"
        ],
        "steered",
      );
      const steers = h.admissions.filter(
        (item) =>
          item.conversationId === child &&
          (item.draft.content === "steer one" || item.draft.content === "steer two"),
      );
      assert.equal(steers.length, 2);
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "replacement", cwd: "/next" },
        30,
      );
      const replacementId = numberValue(replacement["runId"]);
      if (afterMove) {
        const moving = h.step(numberValue(replacement["reporterId"]));
        await started.promise;
        assert.equal((await h.runs("stop", replacementId, {}, 31))["status"], "stopping");
        placed.resolve(undefined);
        assert.equal((await moving)["status"], "terminal");
      } else {
        assert.equal((await h.runs("stop", replacementId, {}, 31))["status"], "stopping");
        assert.equal((await h.step(numberValue(replacement["reporterId"])))["status"], "terminal");
      }
      const aborted = await h.runs("inspect", replacementId);
      assert.equal(aborted["status"], "aborted");
      for (const steer of steers) {
        assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
        assert.equal(record(h.submissions.get(steer.id))["reason"], "aborted");
        assert.equal(
          h.inbox(child).items.some((item) => item.id === steer.id),
          false,
        );
      }
      assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
      if (afterMove) {
        // After a move attempt, the placement fence blocks implicit wakes until re-placement.
        assert.equal(aborted["successor"], undefined);
        const retry = await h.runs(
          "continue",
          replacementId,
          { prompt: "retry", cwd: "/next" },
          32,
        );
        const inherited = records(
          (await h.runs("inspect", numberValue(retry["runId"])))["secondary"],
        );
        assert.deepEqual(
          inherited.map((entry) => numberValue(entry["submissionId"])),
          [keep.id],
        );
      } else {
        const successor = await h.runs("inspect", numberValue(aborted["successor"]));
        assert.equal(successor["status"], "pending");
        const inherited = records(successor["secondary"]);
        assert.deepEqual(
          inherited.map((entry) => numberValue(entry["submissionId"])),
          [keep.id],
        );
        assert.ok(
          inherited.every((entry) => entry["keep"] === true && entry["inherited"] === true),
        );
        h.failures.continuePlacesInbox = true;
        assert.equal((await h.step(numberValue(successor["reporterId"])))["status"], "sleeping");
        assert.equal(h.submissions.get(keep.id)?.status, "placed");
        assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
      }
    }
  },
);

nodeTest(
  "stopping a replacement during its move does not adopt an already-placed inherited keep",
  async () => {
    const fixture = placementFixture();
    const { h } = fixture;
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "placed keep" }, 2))[
        "status"
      ],
      "sent",
    );
    const keep = h.admissions.find(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: placed keep",
    );
    assert.ok(keep);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement", cwd: "/next" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    const inherited = records((await h.runs("inspect", replacementId))["secondary"]);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry["submissionId"])),
      [keep.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keep.id);
    const keepRecord = h.submissions.get(keep.id);
    assert.ok(keepRecord);
    h.submissions.set(keep.id, { ...keepRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keep.id, inputs: [keep.id], taskId: 43 };
    const moving = h.step(replacementReporter);
    await fixture.started.promise;
    assert.equal((await h.runs("stop", replacementId, {}, 31))["status"], "stopping");
    fixture.placed.resolve(undefined);
    assert.equal((await moving)["status"], "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted["status"], "aborted");
    assert.equal(aborted["successor"], undefined);
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
  },
);

nodeTest(
  "IMP-033: aborting a continuation during move preserves inherited run.secondary for retry",
  async () => {
    const { h, placed, started } = placementFixture();
    const first = await h.call("delegate", { task: "first", name: "worker" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const primary1 = h.admissions[0];
    assert.ok(primary1);
    // Admit a kept Intercom send while child is running, then fail primary so keep stays queued in inbox.
    const sent = await h.call("intercom", { action: "send", to: child, message: "keep me" }, 2);
    assert.equal(sent["status"], "sent");
    const keepId = numberValue(sent["submissionId"]);
    h.settle(primary1.id, undefined, "model_error");
    assert.equal(h.submissions.get(keepId)?.status, "queued");
    assert.ok(h.inbox(child).items.some((item) => item.id === keepId));

    // Continue with cwd move: startRun inherits keepId onto run2.secondary.
    const second = await h.runs("continue", 1, { prompt: "move", cwd: "/next" }, 3);
    const run2Id = numberValue(second["runId"]);
    const reporter2 = numberValue(second["reporterId"]);
    assert.ok(
      records((await h.runs("inspect", run2Id))["secondary"]).some(
        (entry) => entry["submissionId"] === keepId,
      ),
    );

    // Abort run2 during its move phase before placement completes.
    const moving = h.step(reporter2);
    await started.promise;
    assert.equal((await h.step(reporter2, true))["status"], "terminal");
    placed.resolve(undefined);
    await moving.catch(() => {});

    // run2 MUST retain secondary tracking so a subsequent retry inherits it.
    assert.ok(
      records((await h.runs("inspect", run2Id))["secondary"]).some(
        (entry) => entry["submissionId"] === keepId,
      ),
    );
    const retry = await h.runs("continue", run2Id, { prompt: "retry", cwd: "/next" }, 4);
    const retryId = numberValue(retry["runId"]);
    assert.ok(
      records((await h.runs("inspect", retryId))["secondary"]).some(
        (entry) => entry["submissionId"] === keepId,
      ),
    );
  },
);

nodeTest(
  "IMP-036: replayed queued intercom send to a failed fresh child preserves child label and never labels it main",
  async () => {
    const { h, placed, started } = placementFixture();
    const run = await h.call("delegate", { task: "first", name: "worker", cwd: "/gone" }, 1);
    const sendArgs = { action: "send", to: run["conversationId"], message: "hello" };
    const firstSend = await h.execution("intercom", sendArgs, 5);
    assert.equal(firstSend.output["status"], "queued");
    assert.equal(firstSend.details["targetLabel"], "worker");

    const moving = h.step(numberValue(run["reporterId"]));
    await started.promise;
    placed.reject(new Error("not found"));
    assert.equal((await moving)["status"], "terminal");

    // Replay the queued send after interruptedPlacement deleted group.children[child].
    const replayed = await h.execution("intercom", sendArgs, 5);
    assert.equal(replayed.output["status"], "queued");
    assert.equal(replayed.details["targetLabel"], "worker");

    // Also verify unlabeled run omits targetLabel rather than falling back to "main".
    const h2 = placementFixture();
    const run2 = await h2.h.call("delegate", { task: "   ", cwd: "/gone" }, 1);
    const sendArgs2 = { action: "send", to: run2["conversationId"], message: "hello" };
    assert.equal((await h2.h.execution("intercom", sendArgs2, 5)).output["status"], "queued");
    const moving2 = h2.h.step(numberValue(run2["reporterId"]));
    await h2.started.promise;
    h2.placed.reject(new Error("not found"));
    assert.equal((await moving2)["status"], "terminal");
    const replayed2 = await h2.h.execution("intercom", sendArgs2, 5);
    assert.equal(replayed2.output["status"], "queued");
    assert.equal(replayed2.details["targetLabel"], undefined);
  },
);

nodeTest(
  "B7a-01: reporter.abort runs interruptedPlacement before failClosed for fresh and fenced moves",
  async () => {
    // 1) Fresh unplaced child with stopping + reason retires before failClosed can hand off
    {
      const { h, started, placed } = placementFixture();
      const first = await h.call("delegate", { task: "fresh", cwd: "/next" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      const abort = new AbortController();
      const moving = h.step(reporter, false, { abortSignal: abort.signal });
      await started.promise;
      // Queue a kept Intercom message while moving
      await h.call("intercom", { action: "send", to: child, message: "kept" }, 2);
      abort.abort(new Error("worker restart"));
      placed.resolve(undefined);
      await assert.rejects(moving, /worker restart/);

      // Force stopping + reason (e.g. closed signal) before reporter.abort runs
      const group = h.doc({ definition: groupDefinition }, 1);
      const run = record(record(group["runs"])["1"]);
      run["status"] = "stopping";
      run["reason"] = "Reporter closed unexpectedly";

      await h.step(reporter, true);
      const failed = await h.runs("inspect", 1);
      assert.equal(failed["status"], "failed");
      assert.equal(failed["successor"], undefined);
      assert.equal(record(group["children"])[String(child)], undefined);
    }

    // 2) Existing child with attempted move + stopping + reason sets placement fence before failClosed
    {
      const { h, to, reporterId } = await interruptedContinuation();
      await h.call("intercom", { action: "send", to, message: "kept during move" }, 9);
      const group = h.doc({ definition: groupDefinition }, 1);
      const run = record(record(group["runs"])["2"]);
      run["status"] = "stopping";
      run["reason"] = "Reporter closed unexpectedly";

      await h.step(reporterId, true);
      const failed = await h.runs("inspect", 2);
      assert.equal(failed["status"], "failed");
      assert.equal(failed["successor"], undefined);
      await assert.rejects(
        h.call("intercom", { action: "send", to, message: "after fence" }, 10),
        /continue.*cwd/,
      );
    }

    // 3) Closed-stop reconciliation during an attempted move sets placement fence before failClosed can hand off
    {
      const { h, to, reporterId } = await interruptedContinuation();
      await h.call("intercom", { action: "send", to, message: "kept before closed stop" }, 11);
      h.failures.result = "closed";
      await assert.rejects(h.runs("stop", 2, {}, 12), /marked failed/);
      delete h.failures.result;

      const failed = await h.runs("inspect", 2);
      assert.equal(failed["status"], "failed");
      assert.equal(failed["successor"], undefined);
      await assert.rejects(
        h.call("intercom", { action: "send", to, message: "after closed fence" }, 13),
        /continue.*cwd/,
      );
      // Subsequent reporter.abort completes cleanly without disturbing the fence
      assert.equal((await h.step(reporterId, true))["status"], "terminal");
      await assert.rejects(
        h.call("intercom", { action: "send", to, message: "still fenced" }, 14),
        /continue.*cwd/,
      );
    }

    // 4) Closed-stop reconciliation on a fresh unplaced child retires it before failClosed can hand off
    {
      const { h } = placementFixture();
      const first = await h.call("delegate", { task: "fresh", cwd: "/next" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      await h.call("intercom", { action: "send", to: child, message: "kept on fresh" }, 2);
      h.failures.result = "closed";
      await assert.rejects(h.runs("stop", 1, {}, 3), /marked failed/);
      delete h.failures.result;

      const failed = await h.runs("inspect", 1);
      assert.equal(failed["status"], "failed");
      assert.equal(failed["successor"], undefined);
      const group = h.doc({ definition: groupDefinition }, 1);
      assert.equal(record(group["children"])[String(child)], undefined);
      assert.equal((await h.step(reporter, true))["status"], "terminal");
    }
  },
);

nodeTest("an orphaned move leaves the queued Intercom receipt for an explicit retry", async () => {
  const { h, started, placed } = placementFixture();
  const first = await h.call("delegate", { task: "start", name: "worker" }, 1);
  const child = numberValue(first["conversationId"]);
  await h.step(numberValue(first["reporterId"]));
  const primary = h.admissions.find((admission) => admission.conversationId === child);
  assert.ok(primary);
  const sent = await h.call("intercom", { action: "send", to: child, message: "keep" }, 2);
  const keepId = numberValue(sent["submissionId"]);
  await h.runs("continue", 1, { prompt: "withdrawable steer" }, 3);
  const steer = h.admissions.find((admission) => admission.draft.content === "withdrawable steer");
  assert.ok(steer);
  h.settle(primary.id, undefined, "model_error");

  const move = await h.runs("continue", 1, { cwd: "/next", prompt: "move" }, 4);
  const moveId = numberValue(move["runId"]);
  const abort = new AbortController();
  const moving = h.step(numberValue(move["reporterId"]), false, { abortSignal: abort.signal });
  await started.promise;
  abort.abort(new Error("reporter removed"));
  placed.resolve(undefined);
  await assert.rejects(moving, /reporter removed/);
  h.failures.result = "closed";
  await assert.rejects(h.runs("stop", moveId, {}, 5), /marked failed/);
  delete h.failures.result;
  assert.equal((await h.runs("inspect", moveId))["successor"], undefined);
  assert.deepEqual(
    h.inbox(child).items.map((item) => item.id),
    [keepId],
  );
  assert.equal(record(h.submissions.get(steer.id))["reason"], "aborted");

  const retry = await h.runs("continue", moveId, { cwd: "/next", prompt: "retry" }, 6);
  const inspected = await h.runs("inspect", numberValue(retry["runId"]));
  assert.deepEqual(inspected["secondary"], [
    { submissionId: keepId, key: "secondary:2", keep: true, inherited: true },
  ]);
});

nodeTest(
  "B7a-04: stopped continuation after placement records result.cwd while skipping applyPlacementSettings",
  async () => {
    const started = Promise.withResolvers<undefined>();
    const placed = Promise.withResolvers<undefined>();
    const notices: Record<string, unknown>[] = [];
    const h = memory({
      locationPolicy: "host-adapter",
      inputDraft(notice) {
        notices.push(notice);
        return { content: notice.text };
      },
      hostLocation: {
        async prepare({ cwd }) {
          return { machine: "local", folder: cwd };
        },
        async apply({ target }, context) {
          started.resolve(undefined);
          await placed.promise;
          context.abortSignal?.throwIfAborted();
          return text(record(target)["folder"]);
        },
      },
    });
    const first = await h.call("delegate", { task: "initial" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    h.settle(numberValue(h.admissions[0]?.id), "done");
    await h.step(reporter1);

    const cont = await h.runs(
      "continue",
      1,
      { prompt: "move and lock", cwd: "/moved-dir", readOnly: true },
      2,
    );
    const reporter2 = numberValue(cont["reporterId"]);
    const moving = h.step(reporter2);
    await started.promise;
    await h.runs("stop", 2, {}, 3);
    placed.resolve(undefined);
    const terminal = await moving;
    assert.equal(terminal["status"], "terminal");

    const inspected = await h.runs("inspect", 2);
    assert.equal(inspected["status"], "aborted");
    assert.equal(inspected["cwd"], "/moved-dir");
    // applyPlacementSettings was skipped, so readOnly remained false on run & member
    assert.equal(inspected["readOnly"], false);
    assert.equal(h.member(child)["readOnly"], false);
    assert.equal(notices.at(-1)?.["cwd"], "/moved-dir");
  },
);
