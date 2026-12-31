import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { numberValue, record, records, text } from "../support/assertions.ts";
import {
  memory,
  parkYield,
  resolvesWithin,
  stepThroughInboxWatch,
} from "../support/durable-engine-memory.ts";

nodeTest(
  "older inherited keeps drained before replacement dispatch never override the replacement answer",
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
    const replacementReporter = numberValue(replacement["reporterId"]);
    assert.equal(records((await h.runs("inspect", replacementId))["secondary"]).length, 2);
    // An independent host input drains the inherited keeps before the replacement dispatches.
    h.inbox(child).items = [];
    for (const [index, keep] of keeps.entries()) {
      const keepRecord = h.submissions.get(keep.id);
      assert.ok(keepRecord);
      const answer = h.addEntry({
        conversationId: child,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [{ type: "text", text: `${index === 0 ? "first" : "second"} keep answer` }],
          },
        ],
      });
      h.submissions.set(keep.id, { ...keepRecord, status: "done", answer });
    }
    assert.equal((await h.step(replacementReporter))["status"], "sleeping");
    const primaryInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(primaryInput);
    assert.equal(h.submissions.get(primaryInput.id)?.status, "placed");
    h.settle(primaryInput.id, "replacement answer");
    await h.step(replacementReporter);
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "replacement answer");
    const reportText = text(
      h.admissions.find(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${replacementReporter}`,
      )?.draft.content,
    );
    assert.match(reportText, /replacement answer/);
    assert.doesNotMatch(reportText, /second keep answer/);
  },
);

nodeTest(
  "older inherited keeps drained before replacement dispatch never override a failed replacement",
  async () => {
    for (const reason of ["model_error", "aborted"] as const) {
      const h = memory();
      const run = await h.call("delegate", { task: "primary" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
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
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(run["runId"]),
        { prompt: "replacement" },
        30,
      );
      const replacementId = numberValue(replacement["runId"]);
      const replacementReporter = numberValue(replacement["reporterId"]);
      h.inbox(child).items = [];
      const keepRecord = h.submissions.get(keep.id);
      assert.ok(keepRecord);
      const keepAnswer = h.addEntry({
        conversationId: child,
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "older keep answer" }] }],
      });
      h.submissions.set(keep.id, { ...keepRecord, status: "done", answer: keepAnswer, entry: 1 });
      assert.equal((await h.step(replacementReporter))["status"], "sleeping");
      const primaryInput = h.admissions.findLast(
        (item) => item.conversationId === child && item.draft.content === "replacement",
      );
      assert.ok(primaryInput);
      const primaryRecord = h.submissions.get(primaryInput.id);
      assert.ok(primaryRecord);
      h.submissions.set(primaryInput.id, { ...primaryRecord, entry: 2 });
      h.settle(primaryInput.id, undefined, reason);
      await h.step(replacementReporter);
      const finished = await h.runs("inspect", replacementId);
      assert.equal(finished["status"], reason === "aborted" ? "aborted" : "failed");
      assert.notEqual(finished["text"], "older keep answer");
      const reportText = text(
        h.admissions.find(
          (item) => item.draft.requestId === `fitchmultz.subagents:report:${replacementReporter}`,
        )?.draft.content,
      );
      assert.doesNotMatch(reportText, /older keep answer/);
    }
  },
);

nodeTest(
  "beforePrimary keep answers and transferred steers settling early never override the successor primary",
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
    const steer = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "steer one",
    );
    assert.ok(steer);
    parkYield(h, child, "draft");
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 3))[
        "status"
      ],
      "queued",
    );
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement", readOnly: true },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    const inherited = records((await h.runs("inspect", replacementId))["secondary"]);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry["submissionId"])),
      [steer.id],
    );
    assert.ok(inherited.every((entry) => entry["inherited"] === true && entry["keep"] === false));
    // The transferred steer settled before the successor primary.
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== steer.id);
    const steerRecord = h.submissions.get(steer.id);
    assert.ok(steerRecord);
    const steerAnswer = h.addEntry({
      conversationId: child,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [{ type: "text", text: "older steer answer" }] }],
    });
    h.submissions.set(steer.id, { ...steerRecord, status: "done", answer: steerAnswer });
    assert.equal((await h.step(replacementReporter))["status"], "sleeping");
    const before = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
    );
    assert.ok(before);
    h.settle(before.id, "before keep answer");
    await h.step(replacementReporter);
    const primaryInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(primaryInput);
    assert.equal(h.submissions.get(primaryInput.id)?.status, "placed");
    h.settle(primaryInput.id, "replacement answer");
    await h.step(replacementReporter);
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "replacement answer");
    const reportText = text(
      h.admissions.find(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${replacementReporter}`,
      )?.draft.content,
    );
    assert.match(reportText, /replacement answer/);
    assert.doesNotMatch(reportText, /older steer answer/);
  },
);

nodeTest(
  "a queued beforePrimary keep watch resumes the inbox after host failure under keep",
  async () => {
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
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first["runId"]),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextReporter = numberValue(next["reporterId"]);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const watching = await h.step(nextReporter);
    assert.equal(watching["status"], "running");
    assert.equal(record(watching["checkpoint"])["phase"], "watch");
    const before = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.deepEqual(h.inbox(child).items, [{ id: before.id, mode: "steer", onAbort: "keep" }]);
    h.settleRun(child, { reason: "model_error" });
    const woke = await h.step(nextReporter);
    assert.equal(woke["status"], "running");
    assert.equal(record(woke["checkpoint"])["phase"], "dispatch");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(nextReporter);
    assert.equal(resumed["status"], "sleeping");
    assert.equal(record(resumed["checkpoint"])["phase"], "dispatch");
    assert.deepEqual(
      records(resumed["signals"]).map((item) => item["key"]),
      ["before:2", "stop"],
    );
    assert.equal(h.submissions.get(before.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
    h.settleRun(child, { answer: "before answer" });
    const admitted = await h.step(nextReporter);
    assert.equal(admitted["status"], "sleeping");
    assert.equal(record(admitted["checkpoint"])["phase"], "settled");
    const nextPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "next",
    );
    assert.ok(nextPrimary);
    assert.equal(h.submissions.get(nextPrimary.id)?.status, "placed");
  },
);

nodeTest(
  "drainBefore watches a queued kept before and resumes it after host failure under keep",
  async () => {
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
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first["runId"]),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextId = numberValue(next["runId"]);
    const nextReporter = numberValue(next["reporterId"]);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
    const before = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
    const stoppedDispatch = await h.step(nextReporter);
    assert.equal(stoppedDispatch["status"], "running");
    assert.equal(record(stoppedDispatch["checkpoint"])["phase"], "dispatch");
    const draining = await h.step(nextReporter);
    assert.equal(draining["status"], "running");
    assert.equal(record(draining["checkpoint"])["phase"], "watch");
    assert.equal(record(draining["checkpoint"])["draining"], true);
    h.settleRun(child, { reason: "model_error" });
    const woke = await h.step(nextReporter);
    assert.equal(woke["status"], "running");
    assert.equal(record(woke["checkpoint"])["phase"], "drainBefore");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(nextReporter);
    assert.equal(resumed["status"], "sleeping");
    assert.equal(record(resumed["checkpoint"])["phase"], "drainBefore");
    assert.equal(h.submissions.get(before.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
    h.settleRun(child, { answer: "delivered" });
    const done = await h.step(nextReporter);
    assert.equal(done["status"], "terminal");
    const finished = await h.runs("inspect", nextId);
    assert.equal(finished["status"], "aborted");
  },
);

nodeTest("legacy before checkpoints without keep default to kept through drainBefore", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  assert.equal(
    (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 2))["status"],
    "queued",
  );
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first["runId"]),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextReporter = numberValue(next["reporterId"]);
  const hostId = await h.hostAdmit(child, "host live");
  assert.equal(h.submissions.get(hostId)?.status, "placed");
  assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
  const before = h.admissions.findLast(
    (item) =>
      item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
  );
  assert.ok(before);
  const stored = h.tasks.get(nextReporter);
  assert.ok(stored);
  const legacyBefore = record(record(record(stored.state)["checkpoint"])["before"]);
  delete legacyBefore["keep"];
  assert.equal(legacyBefore["keep"], undefined);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  assert.equal((await h.runs("stop", numberValue(next["runId"]), {}, 4))["status"], "stopping");
  assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
  const draining = await h.step(nextReporter);
  assert.equal(draining["status"], "running");
  assert.equal(record(draining["checkpoint"])["phase"], "watch");
  assert.equal(record(draining["checkpoint"])["draining"], true);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  assert.ok(h.inbox(child).items.some((item) => item.id === before.id));
  h.settleRun(child, { reason: "model_error" });
  assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "drainBefore");
  h.failures.continuePlacesInbox = true;
  assert.equal((await h.step(nextReporter))["status"], "sleeping");
  assert.equal(h.submissions.get(before.id)?.status, "placed");
  h.settleRun(child, { answer: "delivered" });
  assert.equal((await h.step(nextReporter))["status"], "terminal");
});

nodeTest("stopBeforeDispatch withdraws a queued unkept beforePrimary submission", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  assert.equal(
    (await h.runs("continue", numberValue(first["runId"]), { prompt: "before steer" }, 2))[
      "status"
    ],
    "queued",
  );
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first["runId"]),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextId = numberValue(next["runId"]);
  const nextReporter = numberValue(next["reporterId"]);
  const hostLive = await h.hostAdmit(child, "host live");
  const hostFollowup = await h.hostAdmit(child, "host follow-up", { whenBusy: "followUp" });
  const watching = await h.step(nextReporter);
  assert.equal(record(watching["checkpoint"])["phase"], "watch");
  const before = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "before steer",
  );
  assert.ok(before);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  const followUp = { id: hostFollowup, mode: "followUp" };
  assert.deepEqual(h.inbox(child).items, [followUp, { id: before.id, mode: "steer" }]);
  assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
  assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
  const stopped = await h.step(nextReporter);
  assert.equal(stopped["status"], "terminal");
  assert.equal(h.submissions.get(before.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(before.id))["reason"], "aborted");
  assert.deepEqual(h.inbox(child).items, [followUp]);
  assert.deepEqual(h.doc(h.live, child).run?.inputs, [hostLive]);
  assert.deepEqual(h.aborted, []);
  const aborted = await h.runs("inspect", nextId);
  assert.equal(aborted["status"], "aborted");
  assert.equal(aborted["successor"], undefined);
  assert.equal(aborted["drainingBefore"], undefined);
});

nodeTest("stopBeforeDispatch aborts a placed unkept beforePrimary submission", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  assert.equal(
    (await h.runs("continue", numberValue(first["runId"]), { prompt: "before steer" }, 2))[
      "status"
    ],
    "queued",
  );
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first["runId"]),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextId = numberValue(next["runId"]);
  const nextReporter = numberValue(next["reporterId"]);
  const waiting = await h.step(nextReporter);
  assert.equal(waiting["status"], "sleeping");
  assert.equal(record(waiting["checkpoint"])["phase"], "dispatch");
  const before = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "before steer",
  );
  assert.ok(before);
  assert.equal(h.submissions.get(before.id)?.status, "placed");
  assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
  assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
  const stopped = await h.step(nextReporter);
  assert.equal(stopped["status"], "terminal");
  assert.equal(h.aborted.includes(child), true);
  assert.equal(h.submissions.get(before.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(before.id))["reason"], "aborted");
  assert.equal(h.doc(h.live, child).run, undefined);
  const aborted = await h.runs("inspect", nextId);
  assert.equal(aborted["status"], "aborted");
  assert.equal(aborted["successor"], undefined);
  assert.equal(aborted["drainingBefore"], undefined);
});

for (const outcome of ["placed", "accepted", "restored"] as const) {
  nodeTest(`stopBeforeDispatch reconciles a racing unkept beforePrimary: ${outcome}`, async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "original" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter = numberValue(first["reporterId"]);
    assert.equal(
      (await h.runs("continue", numberValue(first["runId"]), { prompt: "before steer" }, 2))[
        "status"
      ],
      "queued",
    );
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first["runId"]),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextId = numberValue(next["runId"]);
    const nextReporter = numberValue(next["reporterId"]);
    const hostLive = await h.hostAdmit(child, "host live");
    assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "watch");
    const before = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "before steer",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.equal((await h.runs("stop", nextId, {}, 4))["status"], "stopping");
    assert.equal(record((await h.step(nextReporter))["checkpoint"])["phase"], "dispatch");
    const offer: { value?: ReturnType<typeof h.reserveHostSteer> } = {};
    h.failures.beforeCommit = async () => {
      if (outcome !== "placed") {
        offer.value = h.reserveHostSteer(child, before.id);
        return;
      }
      h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== before.id);
      const beforeRecord = h.submissions.get(before.id);
      assert.ok(beforeRecord);
      h.submissions.set(before.id, { ...beforeRecord, status: "placed" });
      h.doc(h.live, child).run = { first: before.id, inputs: [before.id], taskId: 44 };
    };
    const raced = await h.step(nextReporter);
    assert.equal(raced["status"], "running");
    assert.equal(record(raced["checkpoint"])["phase"], "dispatch");
    assert.equal(record(raced["checkpoint"])["abortBefore"], true);
    const stopped = await (async () => {
      const reservation = offer.value;
      if (reservation === undefined) {
        return h.step(nextReporter);
      }
      const { next: stopping } = await stepThroughInboxWatch(h, nextReporter);
      assert.equal(h.submissions.get(before.id)?.status, "queued");
      assert.deepEqual(h.inbox(child).items, [{ id: before.id, mode: "steer", reserved: true }]);
      if (outcome === "accepted") {
        reservation.accept();
      } else {
        reservation.restore();
      }
      return resolvesWithin(stopping, "beforePrimary stop missed the steering decision");
    })();
    assert.equal(stopped["status"], "terminal");
    assert.equal(h.aborted.includes(child), outcome === "placed");
    assert.equal(h.submissions.get(before.id)?.status, "unanswered");
    assert.equal(record(h.submissions.get(before.id))["reason"], "aborted");
    if (outcome === "placed") {
      assert.equal(h.doc(h.live, child).run, undefined);
    } else {
      assert.deepEqual(
        h.doc(h.live, child).run?.inputs,
        outcome === "accepted" ? [hostLive, before.id] : [hostLive],
      );
      assert.deepEqual(h.inbox(child).items, []);
    }
    const aborted = await h.runs("inspect", nextId);
    assert.equal(aborted["status"], "aborted");
    assert.equal(aborted["successor"], undefined);
    assert.equal(aborted["drainingBefore"], undefined);
  });
}

nodeTest(
  "B7a-02: stopBeforeDispatch only aborts placed unkept before when present in LiveDoc.run.inputs",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const primary1 = h.admissions[0];
    assert.ok(primary1);
    parkYield(h, child, "draft");
    // Queue an unkept steer (continue without settings change)
    assert.equal((await h.runs("continue", 1, { prompt: "unkept steer" }, 2))["status"], "queued");
    h.settle(primary1.id, undefined, "model_error");
    const second = await h.runs("continue", 1, { prompt: "replacement", readOnly: true }, 3);
    const reporter2 = numberValue(second["reporterId"]);
    // Dispatches beforePrimary (unkept steer) as placed
    const sleeping = await h.step(reporter2);
    assert.equal(sleeping["status"], "sleeping");
    const beforeSub = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "unkept steer",
    );
    assert.ok(beforeSub);
    assert.equal(h.submissions.get(beforeSub.id)?.status, "placed");

    // Clear LiveDoc so beforeSub is no longer in live.inputs while still "placed"
    delete h.doc(h.live, child).run;
    await h.runs("stop", 3, {}, 4);

    // Must NOT spin on { phase: "dispatch", abortBefore: true }; falls through to drainBefore
    const next = await h.step(reporter2);
    assert.equal(next["status"], "sleeping");
    assert.equal(record(next["checkpoint"])["phase"], "drainBefore");
  },
);
