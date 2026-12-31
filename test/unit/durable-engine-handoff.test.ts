import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { SubagentsDurableOptions } from "../../src/durable/index.ts";
import { numberValue, record, records, text } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "stop before dispatch hands kept messages to one tracked successor without the abandoned task or steers",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "abandoned" }, 1);
    const child = numberValue(first["conversationId"]);
    const send = { action: "send", to: child, message: "keep one" };
    const receipt = await h.call("intercom", send, 2);
    await h.runs("continue", 1, { prompt: "withdraw me" }, 3);
    await h.call("intercom", { ...send, message: "keep two" }, 4);
    await h.runs("stop", 1, {}, 5);
    await h.step(numberValue(first["reporterId"]));
    assert.deepEqual(
      h.admissions.map((item) => item.conversationId),
      [1],
    );
    const prior = await h.runs("inspect", 1);
    assert.equal(prior["status"], "aborted");
    const successor = await h.runs("inspect", numberValue(prior["successor"]));
    assert.equal(successor["predecessor"], 1);
    assert.equal(successor["status"], "pending");
    assert.equal(successor["conversationId"], child);
    assert.equal(successor["anchorId"], first["anchorId"]);
    assert.deepEqual(await h.call("intercom", send, 2), receipt);
    assert.equal(h.tasks.size, 3);
    // A second stop cannot lose the wake message that is now the primary input.
    await h.runs("stop", numberValue(successor["runId"]), {}, 6);
    await h.step(numberValue(successor["reporterId"]));
    const again = await h.runs("inspect", numberValue(successor["runId"]));
    const final = await h.runs("inspect", numberValue(again["successor"]));
    await h.step(numberValue(final["reporterId"]));
    const sent = h.admissions.find((item) => item.conversationId === child);
    assert.ok(sent);
    assert.equal(sent.conversationId, child);
    assert.equal(sent.draft.content, "Intercom from 1: keep one");
    assert.equal(sent.draft.requestId, "fitchmultz.subagents:send:2");
    assert.equal(sent.draft.onAbort, "withdraw");
    assert.equal(sent.draft.notify?.taskId, final["reporterId"]);
    await h.step(numberValue(final["reporterId"]));
    assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: keep two");
    h.settle(sent.id, "received");
    h.settle(numberValue(h.admissions.at(-1)?.id), "received");
    await h.step(numberValue(final["reporterId"]));
    assert.equal((await h.runs("inspect", numberValue(final["runId"])))["text"], "received");
  },
);

nodeTest(
  "stopping an adopted continuation again before dispatch preserves adoption without a blank input",
  async () => {
    for (const pendingFollowup of [false, true]) {
      const h = memory();
      const first = await h.call("delegate", { task: "keep-wake" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      await h.step(reporter);
      const wake = await h.call("intercom", { action: "send", to: child, message: "keep wake" }, 2);
      assert.equal(wake["status"], "sent");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      const stop = await h.runs("stop", 1, {}, 3);
      assert.equal(stop["status"], "stopping");
      await h.step(reporter);
      const prior = await h.runs("inspect", 1);
      assert.equal(prior["status"], "aborted");
      const adopted = await h.runs("inspect", numberValue(prior["successor"]));
      assert.equal(adopted["predecessor"], 1);
      assert.equal(adopted["status"], "pending");
      assert.equal(adopted["conversationId"], child);
      if (pendingFollowup) {
        const queued = await h.call(
          "intercom",
          { action: "send", to: child, message: "keep follow" },
          4,
        );
        assert.equal(queued["status"], "queued");
      }
      assert.equal(
        (await h.runs("stop", numberValue(adopted["runId"]), {}, 5))["status"],
        "stopping",
      );
      await h.step(numberValue(adopted["reporterId"]));
      const again = await h.runs("inspect", numberValue(adopted["runId"]));
      assert.equal(again["status"], "aborted");
      const retained = await h.runs("inspect", numberValue(again["successor"]));
      assert.equal(retained["predecessor"], adopted["runId"]);
      assert.equal(retained["status"], "pending");
      const childDrafts = () =>
        h.admissions.filter((item) => item.conversationId === child).map((item) => item.draft);
      assert.deepEqual(
        childDrafts().map((draft) => draft.content),
        ["keep-wake", "Intercom from 1: keep wake"],
      );
      await h.step(numberValue(retained["reporterId"]));
      const continues = [...h.submissions.values()].filter(
        (submission) => submission.conversationId === child && submission.type === "continue",
      );
      assert.equal(continues.length, 1);
      assert.equal(continues[0]?.status, "placed");
      assert.deepEqual(
        childDrafts().map((draft) => draft.content),
        ["keep-wake", "Intercom from 1: keep wake"],
      );
      if (pendingFollowup) {
        await h.step(numberValue(retained["reporterId"]));
        const followup = childDrafts().at(-1);
        assert.ok(followup);
        assert.equal(followup.content, "Intercom from 1: keep follow");
        assert.equal(followup.onAbort, "keep");
      }
    }
  },
);

async function adoptedKeepsAwaitingSecond(options: SubagentsDurableOptions = {}) {
  const h = memory(options);
  const first = await h.call("delegate", { task: "keep" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  await h.step(reporter);
  const send = (message: string, id: number) =>
    h.call("intercom", { action: "send", to: child, message }, id);
  assert.equal((await send("keep one", 2))["status"], "sent");
  assert.equal((await send("keep two", 3))["status"], "sent");
  const keepOne = h.admissions.find(
    (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep one",
  );
  const keepTwo = h.admissions.find(
    (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep two",
  );
  assert.ok(keepOne);
  assert.ok(keepTwo);
  assert.equal(h.submissions.get(keepOne.id)?.status, "queued");
  assert.equal(h.submissions.get(keepTwo.id)?.status, "queued");
  await h.runs("stop", 1, {}, 4);
  await h.step(reporter);
  const prior = await h.runs("inspect", 1);
  assert.equal(prior["status"], "aborted");
  const adopted = await h.runs("inspect", numberValue(prior["successor"]));
  const adoptedId = numberValue(adopted["runId"]);
  const adoptedReporter = numberValue(adopted["reporterId"]);
  assert.equal((await h.step(adoptedReporter))["status"], "sleeping");
  assert.equal((await h.runs("inspect", adoptedId))["status"], "running");
  await h.runs("stop", adoptedId, {}, 5);
  await h.step(adoptedReporter);
  const again = await h.runs("inspect", adoptedId);
  assert.equal(again["status"], "aborted");
  const retained = await h.runs("inspect", numberValue(again["successor"]));
  const retainedId = numberValue(retained["runId"]);
  const retainedReporter = numberValue(retained["reporterId"]);
  assert.equal(retained["predecessor"], adoptedId);
  assert.equal(retained["status"], "pending");
  assert.equal((await h.step(retainedReporter))["status"], "sleeping");
  const primary = [...h.submissions.values()].find(
    (submission) =>
      submission.conversationId === child &&
      submission.type === "continue" &&
      submission.status === "placed",
  );
  assert.ok(primary);
  const firstAnswer = h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "first adopted answer" }] }],
  });
  const keepOneRecord = h.submissions.get(keepOne.id);
  assert.ok(keepOneRecord);
  h.submissions.set(keepOne.id, { ...keepOneRecord, status: "done", answer: firstAnswer });
  h.submissions.set(primary.id, { ...primary, status: "done", answer: firstAnswer });
  const keepTwoRecord = h.submissions.get(keepTwo.id);
  assert.ok(keepTwoRecord);
  h.submissions.set(keepTwo.id, { ...keepTwoRecord, status: "placed" });
  h.inbox(child).items = [];
  h.doc(h.live, child).run = { first: keepTwo.id, inputs: [keepTwo.id], taskId: 42 };
  return { h, child, retainedId, retainedReporter, keepTwo };
}

nodeTest(
  "adoption preserves queued keep tracking and wakes when a later keep settles",
  async () => {
    const { h, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
    const watchState = await h.step(retainedReporter);
    assert.equal(watchState["status"], "running");
    assert.equal(record(watchState["checkpoint"])["phase"], "watch");
    const watching = h.step(retainedReporter);
    await new Promise((done) => {
      setImmediate(done);
    });
    h.settle(keepTwo.id, "second adopted answer");
    const afterWatch = await watching;
    assert.equal(afterWatch["status"], "running");
    assert.equal(record(afterWatch["checkpoint"])["phase"], "settled");
    await h.step(retainedReporter);
    const final = await h.runs("inspect", retainedId);
    assert.equal(final["status"], "answered");
    assert.equal(final["text"], "second adopted answer");
    const report = h.admissions.at(-1);
    assert.ok(report);
    assert.equal(report.conversationId, 1);
    assert.match(text(report.draft.content), /second adopted answer/);
    for (const message of ["Intercom from 1: keep one", "Intercom from 1: keep two"]) {
      assert.equal(
        h.admissions.filter((item) => item.draft.content === message).length,
        1,
        `${message} must stay once-only`,
      );
    }
  },
);

nodeTest(
  "adoption watch catches an inherited settlement that precedes its phase baseline",
  async () => {
    const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
    const watchState = await h.step(retainedReporter);
    assert.equal(watchState["status"], "running");
    assert.equal(record(watchState["checkpoint"])["phase"], "watch");
    // The inherited keep settles and Durable starts the next generation before the watch phase runs.
    h.settle(keepTwo.id, "raced adopted answer");
    h.doc(h.live, child).run = { first: keepTwo.id, inputs: [keepTwo.id], taskId: 43 };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const afterWatch = await Promise.race([
      h.step(retainedReporter),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("watch missed between-phase settlement")), 500);
      }),
    ]).finally(() => clearTimeout(timer));
    assert.equal(afterWatch["status"], "running");
    assert.equal(record(afterWatch["checkpoint"])["phase"], "settled");
    await h.step(retainedReporter);
    const final = await h.runs("inspect", retainedId);
    assert.equal(final["status"], "answered");
    assert.equal(final["text"], "raced adopted answer");
    const report = h.admissions.at(-1);
    assert.ok(report);
    assert.equal(report.conversationId, 1);
    assert.match(text(report.draft.content), /raced adopted answer/);
    for (const message of ["Intercom from 1: keep one", "Intercom from 1: keep two"]) {
      assert.equal(
        h.admissions.filter((item) => item.draft.content === message).length,
        1,
        `${message} must stay once-only`,
      );
    }
  },
);

nodeTest("saved watch checkpoints without a baseline recheck settlement", async () => {
  const { h, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
  const stored = h.tasks.get(retainedReporter);
  assert.ok(stored);
  const settled = record(record(stored.state)["checkpoint"]);
  const submissionId = numberValue(settled["submissionId"]);
  stored.state = {
    status: "running",
    checkpoint: { phase: "watch", submissionId, stopping: true, abortedYield: true },
  };
  const legacy = await h.step(retainedReporter);
  assert.deepEqual(record(legacy["checkpoint"]), {
    phase: "settled",
    submissionId,
    stopping: true,
    abortedYield: true,
  });
  stored.state = { status: "running", checkpoint: { phase: "watch", submissionId } };
  const rechecked = await h.step(retainedReporter);
  assert.deepEqual(record(rechecked["checkpoint"]), { phase: "settled", submissionId });
  const watching = await h.step(retainedReporter);
  const watchCheckpoint = record(watching["checkpoint"]);
  assert.equal(watchCheckpoint["phase"], "watch");
  assert.deepEqual(watchCheckpoint["baseline"], {
    live: { inputs: [keepTwo.id], taskId: 42, yieldTaskCount: 0 },
    status: "running",
    inbox: [],
  });
});

nodeTest("stopping a run preserves its live kept Intercom generation", async () => {
  const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
  const abortedBefore = [...h.aborted];
  const before = await h.runs("inspect", retainedId);
  assert.ok(
    records(before["secondary"]).some(
      (entry) => entry["keep"] === true && numberValue(entry["submissionId"]) === keepTwo.id,
    ),
  );
  assert.equal((await h.runs("stop", retainedId, {}, 60))["status"], "stopping");
  let state = await h.step(retainedReporter);
  for (let step = 0; state["status"] !== "terminal" && step < 4; step++) {
    state = await h.step(retainedReporter);
  }
  assert.equal(state["status"], "terminal");
  const result = await h.runs("inspect", retainedId);
  assert.equal(result["status"], "answered");
  assert.equal(result["text"], "first adopted answer");
  assert.deepEqual(h.aborted, abortedBefore);
  assert.deepEqual(h.doc(h.live, child).run?.inputs, [keepTwo.id]);
  assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
});

nodeTest(
  "a stop accepted between readSignal and settlement never enters a stopping watch baseline",
  async () => {
    const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
    const abortedBefore = [...h.aborted];
    h.failures.beforeCommit = async () => {
      assert.equal((await h.runs("stop", retainedId, {}, 60))["status"], "stopping");
    };
    const state = await h.step(retainedReporter);
    assert.equal(state["status"], "terminal");
    const result = await h.runs("inspect", retainedId);
    assert.equal(result["status"], "answered");
    assert.equal(result["text"], "first adopted answer");
    assert.deepEqual(h.aborted, abortedBefore);
    assert.deepEqual(h.doc(h.live, child).run?.inputs, [keepTwo.id]);
  },
);

nodeTest("a superseded reporter settles cleanly without adopting a queued keep input", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const send = await h.call("intercom", { action: "send", to: child, message: "queued keep" }, 2);
  assert.equal(send["status"], "sent");
  const keep = h.admissions.find(
    (item) =>
      item.conversationId === child && item.draft.content === "Intercom from 1: queued keep",
  );
  assert.ok(keep);
  assert.equal(h.submissions.get(keep.id)?.status, "queued");
  h.settle(primary.id, undefined, "model_error");
  const next = await h.runs("continue", 1, { prompt: "replacement" }, 3);
  assert.equal(next["status"], "pending");
  const settled = await h.step(reporter);
  assert.equal(settled["status"], "terminal");
  const failed = await h.runs("inspect", 1);
  assert.equal(failed["status"], "failed");
  assert.match(text(failed["reason"]), /model_error/);
  assert.equal(failed["successor"], next["runId"]);
  assert.equal(h.member(child)["latestRunId"], numberValue(next["runId"]));
  const report = h.admissions.at(-1);
  assert.ok(report);
  assert.equal(report.conversationId, 1);
  assert.match(text(report.draft.content), /failed/);
  assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
});

nodeTest(
  "aborting an adopted continuation with a dispatched primary adopts queued child keeps",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "keep-wake" }, 1);
    const child = numberValue(first["conversationId"]);
    const firstReporter = numberValue(first["reporterId"]);
    await h.step(firstReporter);
    const send = await h.call("intercom", { action: "send", to: child, message: "keep me" }, 2);
    assert.equal(send["status"], "sent");
    const keep = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep me",
    );
    assert.ok(keep);
    assert.equal(h.submissions.get(keep.id)?.status, "queued");
    await h.runs("stop", 1, {}, 3);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", 1);
    assert.equal(prior["status"], "aborted");
    const adopted = await h.runs("inspect", numberValue(prior["successor"]));
    const adoptedId = numberValue(adopted["runId"]);
    const adoptedReporter = numberValue(adopted["reporterId"]);
    assert.equal(adopted["status"], "pending");
    const dispatched = await h.step(adoptedReporter);
    assert.equal(dispatched["status"], "sleeping");
    const running = await h.runs("inspect", adoptedId);
    assert.equal(running["status"], "running");
    assert.ok(typeof running["submissionId"] === "number");
    assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
    const aborted = await h.step(adoptedReporter, true);
    assert.equal(aborted["status"], "terminal");
    const failed = await h.runs("inspect", adoptedId);
    assert.equal(failed["status"], "failed");
    assert.equal(failed["reason"], "Reporter aborted");
    const successor = await h.runs("inspect", numberValue(failed["successor"]));
    assert.equal(successor["predecessor"], adoptedId);
    assert.equal(successor["status"], "pending");
    assert.equal(h.member(child)["latestRunId"], numberValue(successor["runId"]));
    assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
    await h.step(numberValue(successor["reporterId"]));
    assert.equal((await h.runs("inspect", numberValue(successor["runId"])))["status"], "running");
  },
);

nodeTest(
  "superseding a failed run transfers queued inbox submissions to its successor",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to: child, message }, id);
    assert.equal((await send("keep one", 2))["status"], "sent");
    assert.equal((await send("keep two", 3))["status"], "sent");
    const keeps = h.admissions.filter(
      (item) =>
        item.conversationId === child &&
        (item.draft.content === "Intercom from 1: keep one" ||
          item.draft.content === "Intercom from 1: keep two"),
    );
    assert.equal(keeps.length, 2);
    assert.ok(keeps.every((item) => h.submissions.get(item.id)?.status === "queued"));
    h.settle(primary.id, undefined, "model_error");
    const next = await h.runs("continue", 1, { prompt: "replacement" }, 4);
    assert.equal(next["status"], "pending");
    assert.equal((await h.runs("inspect", 1))["secondary"], undefined);
    const successor = await h.runs("inspect", numberValue(next["runId"]));
    const secondary = records(successor["secondary"]);
    assert.deepEqual(
      secondary.map((entry) => numberValue(entry["submissionId"])),
      keeps.map((item) => item.id),
    );
    assert.ok(secondary.every((entry) => entry["inherited"] === true && entry["keep"] === true));
    assert.equal((await h.step(reporter))["status"], "terminal");
    const superseded = await h.runs("inspect", 1);
    assert.equal(superseded["status"], "failed");
    assert.equal(superseded["successor"], next["runId"]);
    const supersededReport = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
    );
    assert.ok(supersededReport);
    assert.match(text(supersededReport.draft.content), /failed/);
    const successorReporter = numberValue(successor["reporterId"]);
    h.failures.continuePlacesInbox = true;
    assert.equal((await h.step(successorReporter))["status"], "sleeping");
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "watch");
    h.settleRun(child, { answer: "first keep answer" });
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "settled");
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "watch");
    h.settleRun(child, { answer: "second keep answer" });
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "settled");
    assert.equal((await h.step(successorReporter))["status"], "terminal");
    const finished = await h.runs("inspect", numberValue(next["runId"]));
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "second keep answer");
    const successorReport = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${successorReporter}`,
    );
    assert.ok(successorReport);
    assert.match(text(successorReport.draft.content), /second keep answer/);
    for (const message of ["Intercom from 1: keep one", "Intercom from 1: keep two"]) {
      assert.equal(
        h.admissions.filter((item) => item.draft.content === message).length,
        1,
        `${message} must stay once-only`,
      );
    }
  },
);

nodeTest("failure recovery adopts ordinary steers retained by afterFailedRun keep", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("continue", 1, { prompt: "steer one" }, 2))["status"], "steered");
  assert.equal((await h.runs("continue", 1, { prompt: "steer two" }, 3))["status"], "steered");
  const steers = h.admissions.filter(
    (item) =>
      item.conversationId === child &&
      (item.draft.content === "steer one" || item.draft.content === "steer two"),
  );
  assert.equal(steers.length, 2);
  assert.ok(steers.every((item) => h.submissions.get(item.id)?.status === "queued"));
  h.settle(primary.id, undefined, "model_error");
  assert.equal((await h.step(reporter))["status"], "terminal");
  const failed = await h.runs("inspect", 1);
  assert.equal(failed["status"], "failed");
  const successor = await h.runs("inspect", numberValue(failed["successor"]));
  const secondary = records(successor["secondary"]);
  assert.deepEqual(
    secondary.map((entry) => numberValue(entry["submissionId"])),
    steers.map((item) => item.id),
  );
  assert.ok(secondary.every((entry) => entry["inherited"] === true && entry["keep"] === false));
  const successorReporter = numberValue(successor["reporterId"]);
  h.failures.continuePlacesInbox = true;
  assert.equal((await h.step(successorReporter))["status"], "sleeping");
  h.settleRun(child, { answer: "first steer answer" });
  assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "watch");
  h.settleRun(child, { answer: "second steer answer" });
  assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "settled");
  assert.equal((await h.step(successorReporter))["status"], "terminal");
  const finished = await h.runs("inspect", numberValue(failed["successor"]));
  assert.equal(finished["status"], "answered");
  assert.equal(finished["text"], "second steer answer");
  const report = h.admissions.find(
    (item) => item.draft.requestId === `fitchmultz.subagents:report:${successorReporter}`,
  );
  assert.ok(report);
  assert.match(text(report.draft.content), /second steer answer/);
});

nodeTest("aborting a run still drops queued ordinary steers instead of adopting them", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  assert.equal((await h.runs("continue", 1, { prompt: "drop me" }, 2))["status"], "steered");
  const steer = h.admissions.find(
    (item) => item.conversationId === child && item.draft.content === "drop me",
  );
  assert.ok(steer);
  assert.equal(h.submissions.get(steer.id)?.status, "queued");
  await h.runs("stop", 1, {}, 3);
  assert.equal((await h.step(reporter))["status"], "terminal");
  const finished = await h.runs("inspect", 1);
  assert.equal(finished["status"], "aborted");
  assert.equal(finished["successor"], undefined);
  assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(steer.id))["reason"], "aborted");
});

nodeTest(
  "stopping an adopted continuation before dispatch withdraws retained ordinary steers",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.runs("continue", numberValue(run["runId"]), { prompt: "steer one" }, 2))["status"],
      "steered",
    );
    assert.equal(
      (await h.runs("continue", numberValue(run["runId"]), { prompt: "steer two" }, 3))["status"],
      "steered",
    );
    const steers = h.admissions.filter(
      (item) =>
        item.conversationId === child &&
        (item.draft.content === "steer one" || item.draft.content === "steer two"),
    );
    assert.equal(steers.length, 2);
    h.settle(primary.id, undefined, "model_error");
    assert.equal((await h.step(reporter))["status"], "terminal");
    const failed = await h.runs("inspect", numberValue(run["runId"]));
    assert.equal(failed["status"], "failed");
    const adopted = await h.runs("inspect", numberValue(failed["successor"]));
    assert.equal(adopted["status"], "pending");
    assert.equal(records(adopted["secondary"]).length, 2);
    assert.equal(
      (await h.runs("stop", numberValue(adopted["runId"]), {}, 10))["status"],
      "stopping",
    );
    assert.equal((await h.step(numberValue(adopted["reporterId"])))["status"], "terminal");
    const aborted = await h.runs("inspect", numberValue(adopted["runId"]));
    assert.equal(aborted["status"], "aborted");
    assert.equal(aborted["successor"], undefined);
    assert.equal(aborted["secondary"], undefined);
    for (const steer of steers) {
      assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(steer.id))["reason"], "aborted");
      assert.equal(
        h.inbox(child).items.some((item) => item.id === steer.id),
        false,
      );
    }
    assert.equal(
      h.admissions.filter(
        (item) => item.draft.content === "steer one" || item.draft.content === "steer two",
      ).length,
      2,
    );
  },
);

nodeTest(
  "stopping an explicit replacement before dispatch adopts inherited Intercom keeps",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2))["status"],
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3))["status"],
      "sent",
    );
    const keeps = h.admissions.filter(
      (item) =>
        item.conversationId === child &&
        (item.draft.content === "Intercom from 1: keep one" ||
          item.draft.content === "Intercom from 1: keep two"),
    );
    assert.equal(keeps.length, 2);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const moved = records((await h.runs("inspect", replacementId))["secondary"]);
    assert.deepEqual(
      moved.map((entry) => numberValue(entry["submissionId"])),
      keeps.map((item) => item.id),
    );
    assert.ok(moved.every((entry) => entry["keep"] === true && entry["inherited"] === true));
    assert.equal((await h.runs("stop", replacementId, {}, 31))["status"], "stopping");
    assert.equal((await h.step(numberValue(replacement["reporterId"])))["status"], "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted["status"], "aborted");
    const successor = await h.runs("inspect", numberValue(aborted["successor"]));
    assert.equal(successor["status"], "pending");
    const inherited = records(successor["secondary"]);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry["submissionId"])),
      keeps.map((item) => item.id),
    );
    assert.ok(inherited.every((entry) => entry["keep"] === true && entry["inherited"] === true));
    assert.ok(keeps.every((keep) => h.inbox(child).items.some((item) => item.id === keep.id)));
    h.failures.continuePlacesInbox = true;
    assert.equal((await h.step(numberValue(successor["reporterId"])))["status"], "sleeping");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(numberValue(keeps[0]?.id)), true);
  },
);

nodeTest(
  "stopping a replacement before dispatch does not adopt an already-placed inherited keep",
  async () => {
    const h = memory();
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
      { prompt: "replacement" },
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
    assert.equal((await h.runs("stop", replacementId, {}, 31))["status"], "stopping");
    const stopped = await h.step(replacementReporter);
    assert.equal(stopped["status"], "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted["status"], "aborted");
    assert.equal(aborted["successor"], undefined);
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
  },
);

nodeTest(
  "IMP-032: reporter abort in drainBefore, watch, and dispatch adopts queued kept before (including legacy) but not placed or settled before",
  async () => {
    // 1) drainBefore with queued kept before -> abort adopts it onto a tracked successor
    {
      const h = memory();
      const first = await h.call("delegate", { task: "original" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 2))[
          "status"
        ],
        "queued",
      );
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "finished");
      const next = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "next", readOnly: true },
        3,
      );
      const nextId = numberValue(next["runId"]);
      const nextReporter = numberValue(next["reporterId"]);
      await h.hostAdmit(child, "host live");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
      );
      assert.ok(before);
      assert.equal(h.submissions.get(before.id)?.status, "queued");
      assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
      h.settleRun(child, { reason: "model_error" });
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "drainBefore");
      // Make legacy keep: undefined to verify legacy kept handling too.
      const stored = h.tasks.get(nextReporter);
      assert.ok(stored);
      delete record(record(record(stored.state)["checkpoint"])["before"])["keep"];

      assert.equal((await h.step(nextReporter, true))["status"], "terminal");
      const abortedRun = await h.runs("inspect", nextId);
      assert.equal(abortedRun["status"], "aborted");
      assert.ok(typeof abortedRun["successor"] === "number", "expected adopted successor");
      const adopted = await h.runs("inspect", abortedRun["successor"]);
      assert.equal(adopted["status"], "pending");
      assert.ok(
        records(adopted["secondary"]).some((entry) => entry["submissionId"] === before.id),
        "adopted successor should inherit queued before submission",
      );
    }

    // 2) drainBefore with already-placed before -> abort does NOT adopt it
    {
      const h = memory();
      const first = await h.call("delegate", { task: "original" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "before placed" }, 2))[
          "status"
        ],
        "queued",
      );
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "finished");
      const next = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "next", readOnly: true },
        3,
      );
      const nextId = numberValue(next["runId"]);
      const nextReporter = numberValue(next["reporterId"]);
      await h.step(nextReporter); // before placed directly (child idle)
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child && item.draft.content === "Intercom from 1: before placed",
      );
      assert.ok(before);
      assert.equal(h.submissions.get(before.id)?.status, "placed");
      assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "drainBefore");

      assert.equal((await h.step(nextReporter, true))["status"], "terminal");
      const abortedRun = await h.runs("inspect", nextId);
      assert.equal(abortedRun["status"], "aborted");
      assert.equal(abortedRun["successor"], undefined);
    }

    // 3) watch (non-draining) with queued kept before -> abort adopts it without ReadAfterWrite
    {
      const h = memory();
      const first = await h.call("delegate", { task: "original" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "watch before keep" }, 2))[
          "status"
        ],
        "queued",
      );
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "finished");
      const next = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "next", readOnly: true },
        3,
      );
      const nextId = numberValue(next["runId"]);
      const nextReporter = numberValue(next["reporterId"]);
      await h.hostAdmit(child, "host live");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child &&
          item.draft.content === "Intercom from 1: watch before keep",
      );
      assert.ok(before);
      assert.equal(h.submissions.get(before.id)?.status, "queued");

      assert.equal((await h.step(nextReporter, true))["status"], "terminal");
      const failedRun = await h.runs("inspect", nextId);
      assert.equal(failedRun["status"], "failed");
      assert.ok(typeof failedRun["successor"] === "number");
      const adopted = await h.runs("inspect", failedRun["successor"]);
      assert.ok(records(adopted["secondary"]).some((entry) => entry["submissionId"] === before.id));
    }

    // 4) dispatch with queued kept before -> abort adopts it; dispatch with placed before -> does not
    {
      const h = memory();
      const first = await h.call("delegate", { task: "original" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "dispatch keep" }, 2))[
          "status"
        ],
        "queued",
      );
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "finished");
      const next = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "next", readOnly: true },
        3,
      );
      const nextId = numberValue(next["runId"]);
      const nextReporter = numberValue(next["reporterId"]);
      await h.hostAdmit(child, "host live");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child && item.draft.content === "Intercom from 1: dispatch keep",
      );
      assert.ok(before);
      h.settleRun(child, { reason: "model_error" });
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
      assert.equal(h.submissions.get(before.id)?.status, "queued");

      assert.equal((await h.step(nextReporter, true))["status"], "terminal");
      const failedRun = await h.runs("inspect", nextId);
      assert.equal(failedRun["status"], "failed");
      assert.ok(typeof failedRun["successor"] === "number");
      const adopted = await h.runs("inspect", failedRun["successor"]);
      assert.ok(records(adopted["secondary"]).some((entry) => entry["submissionId"] === before.id));
    }

    // 5) watch with draining: true and queued kept before -> abort adopts without overwriting aborted status
    {
      const h = memory();
      const first = await h.call("delegate", { task: "original" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter = numberValue(first["reporterId"]);
      assert.equal(
        (
          await h.call("intercom", { action: "send", to: child, message: "draining watch keep" }, 2)
        )["status"],
        "queued",
      );
      await h.step(reporter);
      h.settle(numberValue(h.admissions[0]?.id), "finished");
      const next = await h.runs(
        "continue",
        numberValue(first["runId"]),
        { prompt: "next", readOnly: true },
        3,
      );
      const nextId = numberValue(next["runId"]);
      const nextReporter = numberValue(next["reporterId"]);
      await h.hostAdmit(child, "host live");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child &&
          item.draft.content === "Intercom from 1: draining watch keep",
      );
      assert.ok(before);
      assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
      assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
      const draining = await h.step(nextReporter);
      assert.equal(record(draining["checkpoint"])["phase"], "watch");
      assert.equal(record(draining["checkpoint"])["draining"], true);

      assert.equal((await h.step(nextReporter, true))["status"], "terminal");
      const abortedRun = await h.runs("inspect", nextId);
      assert.equal(abortedRun["status"], "aborted");
      assert.ok(typeof abortedRun["successor"] === "number");
      const adopted = await h.runs("inspect", abortedRun["successor"]);
      assert.ok(records(adopted["secondary"]).some((entry) => entry["submissionId"] === before.id));
    }
  },
);
