import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { groupDefinition } from "../../src/durable/state.ts";
import { numberValue, record, records, text } from "../support/assertions.ts";
import { memory, parkYield, resolvesWithin } from "../support/durable-engine-memory.ts";

nodeTest(
  "dispatch and flush use separate transactions and retain only unsent Intercom messages across stop",
  async () => {
    for (const stopped of [false, true]) {
      const h = memory();
      const first = await h.call("delegate", { task: "primary" }, 1);
      const reporter = numberValue(first["reporterId"]);
      const to = numberValue(first["conversationId"]);
      await h.call("intercom", { action: "send", to, message: "first" }, 2);
      await h.runs("continue", 1, { prompt: "steer" }, 3);
      await h.call("intercom", { action: "send", to, message: "second" }, 4);
      const dispatch = await h.step(reporter);
      assert.equal(record(dispatch["checkpoint"])["phase"], "flush");
      assert.equal(h.admissions.length, 1);
      const primary = h.admissions.at(0);
      assert.ok(primary);
      assert.equal(primary.draft.content, "primary");
      assert.equal(primary.draft.onAbort, "withdraw");
      const next = await h.step(reporter);
      assert.equal(record(next["checkpoint"])["phase"], "flush");
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: first");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:send:2");
      const receipts = record(h.doc({ definition: groupDefinition }, 1)["receipts"]);
      assert.equal(record(receipts["2"])["submissionId"], h.admissions.at(-1)?.id);
      if (stopped) {
        await h.runs("stop", 1, {}, 5);
        await h.step(reporter);
        assert.equal(h.admissions.length, 2);
        await h.step(reporter);
        assert.deepEqual(h.aborted, [to]);
        const old = await h.runs("inspect", 1);
        assert.equal(old["status"], "aborted");
        const followup = await h.runs("inspect", numberValue(old["successor"]));
        await h.step(numberValue(followup["reporterId"]));
        assert.equal(
          h.admissions.some((item) => item.draft.content === "steer"),
          false,
        );
        assert.ok(
          [...h.submissions.values()].some(
            (submission) =>
              submission.conversationId === to &&
              submission.type === "continue" &&
              submission.status === "placed",
          ),
        );
        await h.step(numberValue(followup["reporterId"]));
      } else {
        const steering = await h.step(reporter);
        assert.equal(record(steering["checkpoint"])["phase"], "flush");
        assert.equal(h.admissions.at(-1)?.draft.content, "steer");
        assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
        assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:steer:3");
        await h.step(reporter);
        const waiting = await h.step(reporter);
        assert.equal(waiting["status"], "sleeping");
        assert.deepEqual(
          records(waiting["signals"]).map((item) => item["key"]),
          ["settled", "stop", "secondary:2", "secondary:3", "secondary:4"],
        );
        assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:send:4");
      }
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: second");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      assert.equal(
        h.admissions.filter((item) => item.draft.content === "Intercom from 1: first").length,
        1,
      );
    }
  },
);

nodeTest(
  "resuming a yielded run flushes backlog without rearming a consumed settlement",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const reporter = numberValue(run["reporterId"]);
    const child = numberValue(run["conversationId"]);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to: child, message }, id);
    assert.equal((await send("first", 2))["status"], "queued");
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "settled");
    const sleeping = await h.step(reporter);
    assert.equal(sleeping["status"], "sleeping");
    assert.deepEqual(
      records(sleeping["signals"]).map((item) => item["key"]),
      ["settled", "stop", "secondary:2"],
    );
    const first = h.admissions.at(-1);
    assert.equal(first?.draft.content, "Intercom from 1: first");
    parkYield(h, child, "waiting");
    assert.equal((await send("later", 3))["status"], "queued");
    const queued = h.submissions.get(first.id);
    assert.equal(queued?.status, "queued");
    // Cancel the queued steer without settling the live primary, then continue the yield.
    h.inbox(child).items = [];
    h.submissions.set(first.id, { ...queued, status: "unanswered", reason: "aborted" });
    h.signals.set(`${reporter}:secondary:2`, { status: "unanswered", reason: "aborted" });
    const live = h.doc(h.live, child).run;
    assert.ok(live);
    delete live.yield;
    assert.equal(record((await h.wake(reporter))["checkpoint"])["phase"], "flush");
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "settled");
    const waiting = await h.step(reporter);
    assert.equal(waiting["status"], "sleeping");
    assert.deepEqual(
      records(waiting["signals"]).map((item) => item["key"]),
      ["settled", "stop", "secondary:3"],
    );
    assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: later");
    h.hostToolBoundary(child);
    h.settleRun(child, { answer: "done" });
    assert.equal((await h.step(reporter))["status"], "terminal");
    assert.equal((await h.runs("inspect", 1))["status"], "answered");
  },
);

nodeTest(
  "a continuation racing settlement admits older messages and guidance first in acceptance order",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "first" }, 1);
    const to = numberValue(run["conversationId"]);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to, message }, id);
    await send("before one", 2);
    await h.runs("continue", 1, { prompt: "early guidance" }, 6);
    await send("before two", 3);
    await h.step(numberValue(run["reporterId"]));
    h.settle(numberValue(h.admissions.at(0)?.id), "finished");
    const next = await h.runs("continue", 1, { prompt: "next", readOnly: true }, 4);
    const reporter = numberValue(next["reporterId"]);
    await send("after", 5);
    const expected = [
      { id: 2, content: "Intercom from 1: before one", onAbort: "keep", kind: "send" },
      { id: 6, content: "early guidance", onAbort: "withdraw", kind: "steer" },
      { id: 3, content: "Intercom from 1: before two", onAbort: "keep", kind: "send" },
    ];
    for (const [index, message] of expected.entries()) {
      const waiting = await h.step(reporter);
      const key = `before:${message.id}`;
      assert.equal(waiting["status"], "sleeping");
      assert.deepEqual(
        records(waiting["signals"]).map((item) => item["key"]),
        [key, "stop"],
      );
      assert.equal(h.admissions.length, index + 2);
      const earlier = h.admissions.at(-1);
      assert.ok(earlier);
      const { draft } = earlier;
      assert.equal(draft.content, message.content);
      assert.equal(draft.onAbort, message.onAbort);
      assert.equal(draft.requestId, `fitchmultz.subagents:${message.kind}:${message.id}`);
      assert.equal(draft.whenBusy, "steer");
      assert.equal(h.submissions.get(earlier.id)?.status, "placed");
      assert.deepEqual(draft.notify, { taskId: reporter, key });
      const receipts = record(h.doc({ definition: groupDefinition }, 1)["receipts"]);
      assert.equal(
        record(receipts[String(message.id)])["submissionId"],
        message.kind === "send" ? earlier.id : undefined,
      );
      h.settle(earlier.id, "earlier answer");
    }
    await h.step(reporter);
    const primary = h.admissions.at(-1);
    assert.ok(primary);
    const { draft: prompt } = primary;
    assert.equal(prompt.content, "next");
    assert.equal(prompt.onAbort, "withdraw");
    assert.equal(prompt.whenBusy, "steer");
    assert.equal(h.submissions.get(primary.id)?.status, "placed");
    assert.deepEqual(prompt.notify, { taskId: reporter, key: "settled" });
    parkYield(h, to, "Draft answer");
    await h.step(reporter);
    assert.equal((await h.step(reporter))["status"], "sleeping");
    const childInput = () =>
      h.admissions.findLast((item) => item.conversationId === to)?.draft.content;
    assert.equal(childInput(), "next");
    const queued = await h.runs("continue", 4, { prompt: "now active" }, 8);
    assert.equal(queued["status"], "queued");
    assert.equal(
      h.admissions.some((item) => item.draft.content === "Intercom from 1: after"),
      false,
    );
    const nextInput = h.admissions
      .filter((item) => item.conversationId === to)
      .findLast((item) => item.draft.content === "next");
    assert.ok(nextInput);
    h.settle(nextInput.id, "next answer");
    await h.step(reporter);
    const finished = await h.runs("inspect", 4);
    const successor = await h.runs("inspect", numberValue(finished["successor"]));
    const followup = numberValue(successor["reporterId"]);
    await h.step(followup);
    assert.equal(childInput(), "Intercom from 1: after");
    await h.step(followup);
    assert.equal(childInput(), "now active");
    assert.equal(h.admissions.at(-1)?.draft.whenBusy, "steer");
  },
);

nodeTest(
  "stop immediately reports an aborted primary and drains the in-flight backlog before handoff",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "first" }, 1);
    const to = numberValue(run["conversationId"]);
    await h.call("intercom", { action: "send", to, message: "in flight" }, 2);
    await h.call("intercom", { action: "send", to, message: "later" }, 3);
    await h.step(numberValue(run["reporterId"]));
    h.settle(numberValue(h.admissions.at(0)?.id), "done");
    const next = await h.runs("continue", 1, { prompt: "cancelled", readOnly: true }, 4);
    const reporter = numberValue(next["reporterId"]);
    const wait = await h.step(reporter);
    const earlier = h.admissions.at(-1);
    assert.ok(earlier);
    assert.equal(earlier.draft.content, "Intercom from 1: in flight");
    await h.runs("stop", 4, {}, 5);
    assert.deepEqual(
      records(wait["signals"]).map((item) => item["key"]),
      ["before:2", "stop"],
    );
    const drain = await h.step(reporter);
    assert.equal(drain["status"], "sleeping");
    assert.equal(record(drain["checkpoint"])["phase"], "drainBefore");
    assert.equal(record(drain["checkpoint"])["abortedNotified"], true);
    assert.deepEqual(drain["signals"], [{ signal: "pi.submission-settled", key: "before:2" }]);
    const stopped = await h.runs("inspect", 4);
    assert.equal(stopped["status"], "aborted");
    assert.equal(stopped["successor"], undefined);
    const reports = () =>
      h.admissions.filter(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
      );
    assert.equal(reports().length, 1);
    assert.match(text(reports().at(0)?.draft.content), /aborted/);
    const taskCount = h.tasks.size;
    await assert.rejects(
      h.runs("continue", 4, { prompt: "unsafe", readOnly: false }, 6),
      /settled/,
    );
    assert.equal(stopped["drainingBefore"], true);
    const queued = await h.call("intercom", { action: "send", to, message: "during drain" }, 7);
    assert.equal(queued["status"], "queued");
    assert.equal((await h.runs("continue", 4, { prompt: "new prompt" }, 8))["status"], "queued");
    assert.equal(h.tasks.size, taskCount);
    assert.equal((await h.runs("inspect", 4))["successor"], undefined);
    h.settle(earlier.id, "delivered");
    const done = await h.step(reporter);
    assert.deepEqual(record(done["outcome"])["result"], { status: "aborted" });
    assert.equal(reports().length, 1);
    const drained = await h.runs("inspect", 4);
    assert.equal(drained["drainingBefore"], undefined);
    assert.equal(h.tasks.size, taskCount + 1);
    const successor = await h.runs("inspect", numberValue(drained["successor"]));
    assert.equal(successor["readOnly"], true);
    await h.step(numberValue(successor["reporterId"]));
    await h.step(numberValue(successor["reporterId"]));
    await h.step(numberValue(successor["reporterId"]));
    assert.deepEqual(
      h.admissions.filter((item) => item.conversationId === to).map((item) => item.draft.content),
      [
        "first",
        "Intercom from 1: in flight",
        "Intercom from 1: later",
        "Intercom from 1: during drain",
        "new prompt",
      ],
    );
  },
);

nodeTest("queued guidance cannot bypass messages while the reporter catches up", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 4);
  const send = (message: string, id: number) =>
    h.call("intercom", { action: "send", to: run["conversationId"], message }, id);
  const reporter = numberValue(run["reporterId"]);
  await send("after", 5);
  await h.step(reporter);
  const primary = h.admissions.at(0);
  assert.ok(primary);
  assert.equal((await send("after flush", 6))["status"], "queued");
  assert.equal((await h.runs("continue", 4, { prompt: "guidance" }, 7))["status"], "queued");
  assert.equal(h.admissions.length, 1);
  h.settle(primary.id, "answered");
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "settled");
  assert.equal((await h.step(reporter))["status"], "terminal");
  const settled = await h.runs("inspect", 4);
  const successor = await h.runs("inspect", numberValue(settled["successor"]));
  const followup = numberValue(successor["reporterId"]);
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: after");
  assert.deepEqual(h.admissions.at(-1)?.draft.notify, { taskId: followup, key: "settled" });
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: after flush");
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "guidance");
  assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
});

nodeTest(
  "flush makes durable progress through three queued sends and a fourth arriving mid-flush",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const reporter = numberValue(run["reporterId"]);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to: run["conversationId"], message }, id);
    await send("first", 2);
    await send("second", 3);
    await send("third", 4);
    await h.step(reporter);
    await h.step(reporter);
    assert.equal((await send("fourth", 5))["status"], "queued");
    assert.equal(h.admissions.length, 2);
    await h.step(reporter);
    await h.step(reporter);
    await h.step(reporter);
    assert.equal((await h.step(reporter))["status"], "sleeping");
    assert.deepEqual(
      h.admissions.map((item) => item.draft.content),
      [
        "primary",
        "Intercom from 1: first",
        "Intercom from 1: second",
        "Intercom from 1: third",
        "Intercom from 1: fourth",
      ],
    );
    for (const item of h.admissions) {
      h.settle(item.id, "done");
    }
    assert.equal((await h.step(reporter))["status"], "terminal");
  },
);

nodeTest(
  "afterFailedRun keep reports failure and hands off remaining queued secondary",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.call("intercom", { action: "send", to: child, message: "first keep" }, 2);
    await h.call("intercom", { action: "send", to: child, message: "second keep" }, 3);
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "flush");
    await h.step(reporter);
    assert.equal((await h.step(reporter))["status"], "sleeping");
    const primary = h.admissions[0];
    const firstKeep = h.admissions[1];
    const secondKeep = h.admissions[2];
    assert.ok(primary);
    assert.ok(firstKeep);
    assert.ok(secondKeep);
    assert.equal(firstKeep.draft.content, "Intercom from 1: first keep");
    assert.equal(secondKeep.draft.content, "Intercom from 1: second keep");
    assert.equal(h.submissions.get(firstKeep.id)?.status, "queued");
    assert.equal(h.submissions.get(secondKeep.id)?.status, "queued");
    h.settle(primary.id, "primary answer");
    assert.equal(h.submissions.get(firstKeep.id)?.status, "placed");
    const beforeFailure = await h.step(reporter);
    assert.equal(beforeFailure["status"], "sleeping");
    assert.equal(record(beforeFailure["checkpoint"])["phase"], "settled");
    h.settle(firstKeep.id, undefined, "model_error", "boom");
    const afterFailure = await h.step(reporter);
    assert.notEqual(afterFailure["status"], "sleeping");
    const failed = await h.runs("inspect", 1);
    assert.equal(failed["status"], "failed");
    assert.match(text(failed["reason"]), /model_error/);
    const report = h.admissions.at(-1);
    assert.ok(report);
    assert.equal(report.conversationId, 1);
    assert.match(text(report.draft.content), /failed/);
    assert.match(text(report.draft.content), /model_error/);
    const successor = await h.runs("inspect", numberValue(failed["successor"]));
    assert.equal(successor["status"], "pending");
    assert.equal(successor["predecessor"], 1);
    const successorReporter = numberValue(successor["reporterId"]);
    await h.step(successorReporter);
    assert.equal(
      h.admissions.filter((item) => item.draft.content === "Intercom from 1: second keep").length,
      1,
    );
    const continues = [...h.submissions.values()].filter(
      (submission) => submission.conversationId === child && submission.type === "continue",
    );
    assert.equal(continues.length, 1);
    assert.equal(continues[0]?.status, "placed");
  },
);

nodeTest(
  "a queued primary watch rearms after a second host input and resumes after host failure under keep",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const watching = await h.step(replacementReporter);
    assert.equal(watching["status"], "running");
    assert.equal(record(watching["checkpoint"])["phase"], "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.deepEqual(h.inbox(child).items, [{ id: queuedPrimary.id, mode: "steer" }]);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    const pendingWatch = h.step(replacementReporter);
    const secondHost = await h.hostAdmit(child, "host second");
    assert.equal(h.submissions.get(secondHost)?.status, "queued");
    const woke = await resolvesWithin(
      pendingWatch,
      "queued primary watch missed second host input",
    );
    assert.equal(woke["status"], "running");
    assert.equal(record(woke["checkpoint"])["phase"], "settled");
    const rearmed = await h.step(replacementReporter);
    assert.equal(rearmed["status"], "running");
    assert.equal(record(rearmed["checkpoint"])["phase"], "watch");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(hostId), true);
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.ok(h.inbox(child).items.some((item) => item.id === queuedPrimary.id));
    const afterWatch = await h.step(replacementReporter);
    assert.equal(afterWatch["status"], "running");
    assert.equal(record(afterWatch["checkpoint"])["phase"], "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed["status"], "sleeping");
    assert.equal(record(resumed["checkpoint"])["phase"], "settled");
    const continues = [...h.submissions.values()].filter(
      (submission) =>
        submission.conversationId === child &&
        submission.type === "continue" &&
        submission.status === "placed",
    );
    assert.equal(continues.length, 1);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(queuedPrimary.id), true);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter))["status"], "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "replacement answer");
  },
);

nodeTest(
  "a queued primary keeps watching a live inherited keep generation until failure releases it",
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
    const keep = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep one",
    );
    assert.ok(keep);
    assert.equal(h.submissions.get(keep.id)?.status, "queued");
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    assert.deepEqual(
      records((await h.runs("inspect", replacementId))["secondary"]).map((entry) =>
        numberValue(entry["submissionId"]),
      ),
      [keep.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keep.id);
    const keepRecord = h.submissions.get(keep.id);
    assert.ok(keepRecord);
    h.submissions.set(keep.id, { ...keepRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keep.id, inputs: [keep.id], taskId: 43 };
    assert.equal(record((await h.step(replacementReporter))["checkpoint"])["phase"], "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    const pendingWatch = h.step(replacementReporter);
    await h.hostAdmit(child, "host second");
    const woke = await resolvesWithin(pendingWatch, "queued primary watch missed host input");
    assert.equal(record(woke["checkpoint"])["phase"], "settled");
    const settled = await h.step(replacementReporter);
    assert.equal(settled["status"], "running");
    assert.equal(record(settled["checkpoint"])["phase"], "watch");
    h.settle(keep.id, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.equal(record((await h.step(replacementReporter))["checkpoint"])["phase"], "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed["status"], "sleeping");
    assert.equal(record(resumed["checkpoint"])["phase"], "settled");
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(queuedPrimary.id), true);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter))["status"], "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "replacement answer");
  },
);

nodeTest(
  "flush resumes a queued replacement primary after the host generation fails before flush",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    assert.equal(
      (
        await h.call(
          "intercom",
          { action: "send", to: child, message: "queued before dispatch" },
          2,
        )
      )["status"],
      "queued",
    );
    const dispatch = await h.step(replacementReporter);
    assert.equal(dispatch["status"], "running");
    assert.equal(record(dispatch["checkpoint"])["phase"], "flush");
    const replacementInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(replacementInput);
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.ok(h.inbox(child).items.some((item) => item.id === replacementInput.id));
    const flush = await h.step(replacementReporter);
    assert.equal(flush["status"], "running");
    assert.equal(record(flush["checkpoint"])["phase"], "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed["status"], "running");
    assert.equal(record(resumed["checkpoint"])["phase"], "flush");
    assert.equal(h.submissions.get(replacementInput.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(replacementInput.id), true);
    await h.step(replacementReporter);
    assert.equal((await h.step(replacementReporter))["status"], "sleeping");
    const message = h.admissions.at(-1);
    assert.ok(message);
    assert.equal(message.draft.content, "Intercom from 1: queued before dispatch");
    assert.deepEqual(h.inbox(child).items, [{ id: message.id, mode: "steer", onAbort: "keep" }]);
    h.hostToolBoundary(child);
    assert.equal(h.doc(h.live, child).run?.inputs.includes(message.id), true);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter))["status"], "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "replacement answer");
    assert.equal(h.submissions.get(message.id)?.status, "done");
    assert.equal(finished["successor"], undefined);
  },
);

nodeTest(
  "superseding a queued replacement primary settles it as aborted without stalling its successor",
  async () => {
    for (const stopNewer of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "primary" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      await h.step(reporter);
      const primary = h.admissions.find((item) => item.conversationId === child);
      assert.ok(primary);
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(run["runId"]),
        { prompt: "replacement" },
        30,
      );
      const replacementId = numberValue(replacement["runId"]);
      const replacementReporter = numberValue(replacement["reporterId"]);
      await h.hostAdmit(child, "host live");
      const watching = await h.step(replacementReporter);
      assert.equal(record(watching["checkpoint"])["phase"], "watch");
      const queuedPrimary = h.admissions.findLast(
        (item) => item.conversationId === child && item.draft.content === "replacement",
      );
      assert.ok(queuedPrimary);
      assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
      h.settleRun(child, { reason: "model_error" });
      const newer = await h.runs(
        "continue",
        replacementId,
        { prompt: "newer", readOnly: true },
        31,
      );
      const newerId = numberValue(newer["runId"]);
      const newerReporter = numberValue(newer["reporterId"]);
      assert.equal(newer["status"], "pending");
      assert.equal(h.submissions.get(queuedPrimary.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(queuedPrimary.id))["reason"], "aborted");
      assert.equal(
        h.inbox(child).items.some((item) => item.id === queuedPrimary.id),
        false,
      );
      if (stopNewer) {
        assert.equal((await h.runs("stop", newerId, {}, 32))["status"], "stopping");
        assert.equal((await h.step(newerReporter))["status"], "terminal");
        const stopped = await h.runs("inspect", newerId);
        assert.equal(stopped["status"], "aborted");
        assert.equal(stopped["successor"], undefined);
      }
      const woke = await h.step(replacementReporter);
      assert.equal(record(woke["checkpoint"])["phase"], "settled");
      const done = await h.step(replacementReporter);
      assert.equal(done["status"], "terminal");
      const superseded = await h.runs("inspect", replacementId);
      assert.equal(superseded["status"], "aborted");
      const report = h.admissions.find(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${replacementReporter}`,
      );
      assert.ok(report);
      assert.match(text(report.draft.content), /aborted/);
      if (!stopNewer) {
        assert.equal((await h.step(newerReporter))["status"], "sleeping");
        const replacementAdmissions = h.admissions.filter(
          (item) => item.conversationId === child && item.draft.content === "replacement",
        );
        assert.equal(replacementAdmissions.length, 1);
        assert.equal(h.submissions.get(replacementAdmissions[0]?.id ?? -1)?.status, "unanswered");
        const newerAdmission = h.admissions.findLast(
          (item) => item.conversationId === child && item.draft.content === "newer",
        );
        assert.ok(newerAdmission);
        assert.equal(h.submissions.get(newerAdmission.id)?.status, "placed");
      }
    }
  },
);

nodeTest(
  "an adopted successor waits for a placed inherited keep generation before admitting continue",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(first["conversationId"]);
    const firstReporter = numberValue(first["reporterId"]);
    await h.step(firstReporter);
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
    const keepOne = keeps[0];
    const keepTwo = keeps[1];
    assert.ok(keepOne);
    assert.ok(keepTwo);
    await h.runs("stop", numberValue(first["runId"]), {}, 4);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", numberValue(first["runId"]));
    const adopted = await h.runs("inspect", numberValue(prior["successor"]));
    const adoptedId = numberValue(adopted["runId"]);
    const adoptedReporter = numberValue(adopted["reporterId"]);
    assert.deepEqual(
      records(adopted["secondary"]).map((entry) => numberValue(entry["submissionId"])),
      [keepOne.id, keepTwo.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 43 };
    assert.equal((await h.runs("stop", adoptedId, {}, 5))["status"], "stopping");
    assert.equal((await h.step(adoptedReporter))["status"], "terminal");
    const aborted = await h.runs("inspect", adoptedId);
    const successor = await h.runs("inspect", numberValue(aborted["successor"]));
    const successorId = numberValue(successor["runId"]);
    const successorReporter = numberValue(successor["reporterId"]);
    assert.deepEqual(
      records(successor["secondary"]).map((entry) => numberValue(entry["submissionId"])),
      [keepTwo.id],
    );
    assert.equal(h.submissions.get(keepTwo.id)?.status, "queued");
    const dispatch = await h.step(successorReporter);
    assert.equal(dispatch["status"], "running");
    assert.equal(record(dispatch["checkpoint"])["phase"], "watch");
    assert.equal(record(dispatch["checkpoint"])["adopt"], true);
    h.settleRun(child, { answer: "keep one answer" });
    assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keepTwo.id), true);
    const rewatched = await h.step(successorReporter);
    assert.equal(record(rewatched["checkpoint"])["phase"], "dispatch");
    const watchingAgain = await h.step(successorReporter);
    assert.equal(watchingAgain["status"], "running");
    assert.equal(record(watchingAgain["checkpoint"])["phase"], "watch");
    h.settleRun(child, { answer: "keep two answer" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "dispatch");
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "settled");
    assert.equal((await h.step(successorReporter))["status"], "terminal");
    const finished = await h.runs("inspect", successorId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "keep two answer");
    assert.equal(
      [...h.submissions.values()].filter(
        (submission) => submission.conversationId === child && submission.type === "continue",
      ).length,
      0,
    );
  },
);

nodeTest(
  "an adopted successor watches a placed inherited keep then resumes the remaining queued keep",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(first["conversationId"]);
    const firstReporter = numberValue(first["reporterId"]);
    await h.step(firstReporter);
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
    const keepOne = keeps[0];
    const keepTwo = keeps[1];
    assert.ok(keepOne);
    assert.ok(keepTwo);
    await h.runs("stop", numberValue(first["runId"]), {}, 4);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", numberValue(first["runId"]));
    const adopted = await h.runs("inspect", numberValue(prior["successor"]));
    const adoptedId = numberValue(adopted["runId"]);
    const adoptedReporter = numberValue(adopted["reporterId"]);
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 43 };
    assert.equal((await h.runs("stop", adoptedId, {}, 5))["status"], "stopping");
    assert.equal((await h.step(adoptedReporter))["status"], "terminal");
    const aborted = await h.runs("inspect", adoptedId);
    const successor = await h.runs("inspect", numberValue(aborted["successor"]));
    const successorId = numberValue(successor["runId"]);
    const successorReporter = numberValue(successor["reporterId"]);
    const dispatch = await h.step(successorReporter);
    assert.equal(dispatch["status"], "running");
    assert.equal(record(dispatch["checkpoint"])["phase"], "watch");
    h.settle(keepOne.id, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(keepTwo.id)?.status, "queued");
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "dispatch");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(successorReporter);
    assert.equal(resumed["status"], "sleeping");
    assert.equal(record(resumed["checkpoint"])["phase"], "settled");
    assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keepTwo.id), true);
    h.settleRun(child, { answer: "keep two answer" });
    assert.equal((await h.step(successorReporter))["status"], "terminal");
    const finished = await h.runs("inspect", successorId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["text"], "keep two answer");
    assert.equal(
      h.admissions.filter((item) => item.draft.content === "Intercom from 1: keep two").length,
      1,
    );
  },
);

nodeTest(
  "flush watches a queued replacement primary and delivers the queued message after host failure",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run["runId"]),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement["runId"]);
    const replacementReporter = numberValue(replacement["reporterId"]);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const queued = await h.call(
      "intercom",
      { action: "send", to: child, message: "queued before dispatch" },
      2,
    );
    assert.equal(queued["status"], "queued");
    const dispatch = await h.step(replacementReporter);
    assert.equal(dispatch["status"], "running");
    assert.equal(record(dispatch["checkpoint"])["phase"], "flush");
    const replacementInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(replacementInput);
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    const flush = await h.step(replacementReporter);
    assert.equal(flush["status"], "running");
    assert.equal(record(flush["checkpoint"])["phase"], "watch");
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    const afterWatch = await h.step(replacementReporter);
    assert.equal(record(afterWatch["checkpoint"])["phase"], "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed["status"], "running");
    assert.equal(record(resumed["checkpoint"])["phase"], "flush");
    assert.equal(h.submissions.get(replacementInput.id)?.status, "placed");
    await h.step(replacementReporter);
    assert.equal((await h.step(replacementReporter))["status"], "sleeping");
    const message = h.admissions.at(-1);
    assert.ok(message);
    assert.equal(message.draft.content, "Intercom from 1: queued before dispatch");
    assert.deepEqual(h.inbox(child).items, [{ id: message.id, mode: "steer", onAbort: "keep" }]);
    h.hostToolBoundary(child);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter))["status"], "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished["status"], "answered");
    assert.equal(finished["successor"], undefined);
    assert.equal(h.submissions.get(message.id)?.status, "done");
  },
);

nodeTest(
  "an adopted successor with a queued Intercom message publishes its drained inherited keep instead of admitting an empty continue",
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
    const keepOne = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep one",
    );
    const keepTwo = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep two",
    );
    assert.ok(keepOne && keepTwo);
    h.settle(primary.id, undefined, "model_error");
    assert.equal((await h.step(reporter))["status"], "terminal");
    const adoptedId = numberValue(
      (await h.runs("inspect", numberValue(run["runId"])))["successor"],
    );
    const adoptedReporter = numberValue((await h.runs("inspect", adoptedId))["reporterId"]);
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 50 };
    assert.equal((await h.runs("stop", adoptedId, {}, 4))["status"], "stopping");
    assert.equal((await h.step(adoptedReporter))["status"], "terminal");
    const successorId = numberValue((await h.runs("inspect", adoptedId))["successor"]);
    const successorReporter = numberValue((await h.runs("inspect", successorId))["reporterId"]);
    assert.equal(record((await h.step(successorReporter))["checkpoint"])["phase"], "watch");
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "queued follow-up" }, 5))[
        "status"
      ],
      "queued",
    );
    h.settleRun(child, { answer: "keep one answer" });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepTwo.id);
    h.settle(keepTwo.id, "keep two answer");
    const woke = await h.step(successorReporter);
    assert.equal(record(woke["checkpoint"])["phase"], "dispatch");
    const settled = await h.step(successorReporter);
    assert.equal(record(settled["checkpoint"])["phase"], "settled");
    const finished = await h.step(successorReporter);
    assert.equal(finished["status"], "terminal");
    const successorState = await h.runs("inspect", successorId);
    assert.equal(successorState["status"], "answered");
    const report = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${successorReporter}`,
    );
    assert.ok(report);
    assert.match(text(report.draft.content), /keep two answer/);
    assert.doesNotMatch(text(report.draft.content), /nothing_to_answer/);
    const followupId = numberValue(successorState["successor"]);
    const followupReporter = numberValue((await h.runs("inspect", followupId))["reporterId"]);
    await h.step(followupReporter);
    const followupInput = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: queued follow-up",
    );
    assert.ok(followupInput);
    h.settle(followupInput.id, "follow-up answer");
    assert.equal((await h.step(followupReporter))["status"], "terminal");
    const followupReport = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${followupReporter}`,
    );
    assert.ok(followupReport);
    assert.match(text(followupReport.draft.content), /follow-up answer/);
  },
);
