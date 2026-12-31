import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { Doc } from "../../src/durable/index.ts";
import { groupDefinition } from "../../src/durable/state.ts";
import { watchReporterChange } from "../../src/durable/watch.ts";
import { numberValue, record, records, text } from "../support/assertions.ts";
import {
  invoke,
  memory,
  type MemoryHarness,
  parkYield,
  resolvesWithin,
  stepThroughInboxWatch,
} from "../support/durable-engine-memory.ts";

nodeTest(
  "continue queues before dispatch, steers while busy, and restarts before the reporter catches up",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "first", readOnly: true }, 1);
    const reporter = numberValue(run["reporterId"]);
    const pending = await h.execution(
      "agent_runs",
      { action: "continue", runId: 1, prompt: "second" },
      2,
    );
    assert.equal(pending.details["status"], "queued");
    assert.equal(pending.output["status"], "queued");
    assert.deepEqual(await h.runs("continue", 1, { prompt: "second" }, 2), pending.output);
    assert.equal(h.admissions.length, 0);
    await h.step(reporter);
    assert.equal(h.admissions[0]?.draft.content, "first");
    await h.step(reporter);
    assert.equal(h.admissions.at(-1)?.draft.content, "second");
    assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
    const steer = await h.runs("continue", 1, { prompt: "third" }, 3);
    assert.equal(steer["status"], "steered");
    assert.equal(h.admissions.at(-1)?.draft.whenIdle, "reject");
    await assert.rejects(h.runs("continue", 1, { prompt: "next", readOnly: false }), /settled/);
    for (const item of h.admissions) {
      if (item.conversationId === run["conversationId"]) {
        h.settle(item.id, "answer");
      }
    }
    const next = await h.runs("continue", 1, { prompt: "next", readOnly: false }, 4);
    assert.equal(next["status"], "pending");
    assert.equal(next["conversationId"], run["conversationId"]);
    assert.equal(next["readOnly"], false);
    assert.equal(next["predecessor"], 1);
    await h.step(numberValue(next["reporterId"]));
    assert.equal(h.admissions.at(-1)?.draft.content, "next");
    await assert.rejects(h.runs("stop", 1), /superseded/);
    // Replay an old, already-durable stop after the successor starts.
    h.signals.set(`${reporter}:stop`, { runId: 1 });
    await h.step(reporter);
    assert.deepEqual(h.aborted, []);
    const prior = await h.runs("inspect", 1);
    assert.equal(prior["text"], "answer");
    assert.equal(prior["handled"], true);
    assert.equal(prior["successor"], 4);
  },
);
nodeTest("aborting a superseded reporter leaves the successor's input running", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "first" }, 1);
  const reporter = numberValue(first["reporterId"]);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "done");
  const next = await h.runs("continue", 1, { prompt: "second" }, 2);
  await h.step(numberValue(next["reporterId"]));
  const input = numberValue(h.admissions.at(-1)?.id);
  await h.step(reporter, true);
  assert.deepEqual(h.aborted, []);
  assert.equal(h.submissions.get(input)?.status, "placed");
  h.settle(input, "still running");
  await h.step(numberValue(next["reporterId"]));
  assert.equal((await h.runs("inspect", 2))["text"], "still running");
});

nodeTest("reporters wait only for outstanding submission and stop signals", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 1);
  const reporter = numberValue(run["reporterId"]);
  await h.runs("continue", 1, { prompt: "second" }, 2);
  await h.runs("continue", 1, { prompt: "third" }, 3);
  await h.step(reporter);
  await h.step(reporter);
  await h.step(reporter);
  await h.step(reporter);
  async function settle(index: number) {
    const item = h.admissions[index];
    assert.ok(item?.draft.notify);
    h.settle(item.id, "done");
    h.signals.set(`${reporter}:${item.draft.notify.key}`, h.submissions.get(item.id));
    return h.wake(reporter);
  }
  const keys = (state: Record<string, unknown>) =>
    records(state["signals"]).map((item) => item["key"]);
  assert.deepEqual(keys(await settle(1)), ["settled", "stop", "secondary:3"]);
  assert.deepEqual(keys(await settle(0)), ["stop", "secondary:3"]);
  h.failures.deferAbort = true;
  await h.runs("stop", 1);
  assert.deepEqual(keys(await h.wake(reporter)), ["secondary:3"]);
  assert.equal((await settle(2))["status"], "terminal");
  assert.deepEqual(h.aborted, [run["conversationId"]]);
});

async function trackedWakeBehindHost() {
  const h = memory();
  const run = await h.call("delegate", { task: "original" }, 1);
  const reporter = numberValue(run["reporterId"]);
  const to = numberValue(run["conversationId"]);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "answered");
  await h.step(reporter);
  const wake = await h.call("intercom", { action: "send", to, message: "wake" }, 2);
  // An unrelated host run and follow-up arrived before the wake reporter dispatched.
  const hostLive = await h.hostAdmit(to, "host live");
  const hostFollowup = await h.hostAdmit(to, "host follow-up", { whenBusy: "followUp" });
  const wakeReporter = numberValue(wake["reporterId"]);
  assert.equal(record((await h.step(wakeReporter))["checkpoint"])["phase"], "watch");
  const input = h.admissions.at(-1);
  assert.ok(input);
  assert.equal(input.draft.content, "Intercom from 1: wake");
  assert.equal(h.submissions.get(input.id)?.status, "queued");
  const followUp = { id: hostFollowup, mode: "followUp" };
  assert.deepEqual(h.inbox(to).items, [followUp, { id: input.id, mode: "steer" }]);
  return { h, to, wakeReporter, input, hostLive, hostFollowup, followUp };
}

for (const outcome of ["tool boundary", "queued stop", "accept", "restore"] as const) {
  nodeTest(`a tracked Intercom wake racing a host run: ${outcome}`, async () => {
    const { h, to, wakeReporter, input, hostLive, hostFollowup, followUp } =
      await trackedWakeBehindHost();
    if (outcome !== "tool boundary") {
      const reservation = outcome === "queued stop" ? undefined : h.reserveHostSteer(to, input.id);
      await h.runs("stop", 2);
      assert.equal(record((await h.step(wakeReporter))["checkpoint"])["phase"], "settled");
      if (reservation === undefined) {
        assert.equal((await h.step(wakeReporter))["status"], "terminal");
      } else {
        const { next: stopped } = await stepThroughInboxWatch(h, wakeReporter);
        assert.equal(h.submissions.get(input.id)?.status, "queued");
        assert.deepEqual(h.inbox(to).items, [
          followUp,
          { id: input.id, mode: "steer", reserved: true },
        ]);
        assert.deepEqual(h.doc(h.live, to).run?.inputs, [hostLive]);
        assert.deepEqual(h.aborted, []);
        if (outcome === "accept") {
          reservation.accept();
        } else {
          reservation.restore();
        }
        assert.equal(
          (await resolvesWithin(stopped, "stop missed the steering decision"))["status"],
          "terminal",
        );
      }
      assert.equal((await h.runs("inspect", 2))["status"], "aborted");
      assert.equal(h.submissions.get(input.id)?.status, "unanswered");
      assert.match(text(h.admissions.at(-1)?.draft.content), /aborted/);
      assert.deepEqual(
        h.doc(h.live, to).run?.inputs,
        outcome === "accept" ? [hostLive, input.id] : [hostLive],
      );
      assert.deepEqual(h.inbox(to).items, [followUp]);
      assert.deepEqual(h.aborted, []);
      h.settleRun(to, { answer: "host answered" });
      assert.equal(h.submissions.get(hostLive)?.status, "done");
      assert.equal(h.submissions.get(hostFollowup)?.status, "placed");
      assert.equal(h.submissions.get(input.id)?.status, "unanswered");
    } else {
      const first = { action: "send", to, message: "first later wake" };
      const second = { ...first, message: "second later wake" };
      const receipt = await h.call("intercom", first, 10);
      assert.equal(receipt["status"], "queued");
      assert.equal((await h.call("intercom", second, 11))["status"], "queued");
      const pendingWatch = h.step(wakeReporter);
      h.hostToolBoundary(to);
      const woke = await resolvesWithin(pendingWatch, "wake reporter missed tool boundary");
      assert.equal(record(woke["checkpoint"])["phase"], "settled");
      const ready = await h.step(wakeReporter);
      assert.equal(record(ready["checkpoint"])["phase"], "flush");
      assert.deepEqual(h.doc(h.live, to).run?.inputs, [hostLive, input.id]);
      assert.equal(h.submissions.get(input.id)?.status, "placed");
      assert.equal(h.submissions.get(hostLive)?.status, "placed");
      assert.equal(h.submissions.get(hostFollowup)?.status, "queued");
      assert.deepEqual(h.inbox(to).items, [followUp]);
      await h.step(wakeReporter);
      await h.step(wakeReporter);
      assert.equal((await h.step(wakeReporter))["status"], "sleeping");
      const sent = h.admissions.slice(-2);
      assert.deepEqual(
        sent.map(({ draft }) => draft.content),
        [first, second].map(({ message }) => `Intercom from 1: ${message}`),
      );
      assert.deepEqual(await h.call("intercom", first, 10), receipt);
      assert.deepEqual(h.inbox(to).items, [
        followUp,
        ...sent.map(({ id }) => ({ id, mode: "steer", onAbort: "keep" })),
      ]);
      h.hostToolBoundary(to);
      h.hostToolBoundary(to);
      assert.deepEqual(h.doc(h.live, to).run?.inputs, [
        hostLive,
        input.id,
        ...sent.map(({ id }) => id),
      ]);
      assert.deepEqual(h.inbox(to).items, [followUp]);
      h.settleRun(to, { answer: "wake answer" });
      assert.equal((await h.step(wakeReporter))["status"], "terminal");
      assert.equal((await h.runs("inspect", 2))["text"], "wake answer");
    }
  });
}

nodeTest(
  "stopping a run queued behind an unrelated host generation withdraws only its own submissions",
  async () => {
    for (const lateStop of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "tracked" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      const hostLive = await h.hostAdmit(child, "host live");
      const hostFollowup = await h.hostAdmit(child, "host follow up", { whenBusy: "followUp" });
      assert.equal(h.submissions.get(hostLive)?.status, "placed");
      assert.equal(h.submissions.get(hostFollowup)?.status, "queued");
      assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "watch");
      const primary = h.admissions.find(
        (item) => item.conversationId === child && item.draft.content === "tracked",
      );
      assert.ok(primary);
      assert.equal(h.submissions.get(primary.id)?.status, "queued");
      const followUp = { id: hostFollowup, mode: "followUp" };
      assert.deepEqual(h.inbox(child).items, [followUp, { id: primary.id, mode: "steer" }]);
      assert.equal((await h.runs("stop", numberValue(run["runId"]), {}, 2))["status"], "stopping");
      if (lateStop) {
        h.signals.delete(`${reporter}:stop`);
      }
      assert.equal(
        record((await h.step(reporter))["checkpoint"])["phase"],
        "settled",
        "watch commits the stopping change before settlement",
      );
      const stopped = await h.step(reporter);
      assert.equal(stopped["status"], "terminal");
      assert.deepEqual(h.aborted, []);
      assert.equal((await h.runs("inspect", numberValue(run["runId"])))["status"], "aborted");
      assert.equal(h.submissions.get(primary.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(primary.id))["reason"], "aborted");
      assert.deepEqual(h.inbox(child).items, [followUp]);
      assert.equal(h.submissions.get(hostLive)?.status, "placed");
      assert.equal(h.submissions.get(hostFollowup)?.status, "queued");
      assert.deepEqual(h.doc(h.live, child).run?.inputs, [hostLive]);
    }
  },
);

nodeTest("stopping an answered run leaves a live host follow-up generation untouched", async () => {
  for (const lateStop of [false, true]) {
    const h = memory();
    const run = await h.call("delegate", { task: "tracked" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const primary = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "tracked",
    );
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const hostLive = await h.hostAdmit(child, "host follow up");
    assert.equal(h.submissions.get(hostLive)?.status, "placed");
    assert.equal((await h.runs("stop", numberValue(run["runId"]), {}, 2))["status"], "stopping");
    if (lateStop) {
      h.signals.delete(`${reporter}:stop`);
    }
    const stopped = await h.step(reporter);
    assert.equal(stopped["status"], "terminal");
    const inspected = await h.runs("inspect", numberValue(run["runId"]));
    assert.equal(inspected["status"], "answered");
    assert.equal(inspected["text"], "finished");
    assert.deepEqual(h.aborted, []);
    assert.deepEqual(h.doc(h.live, child).run?.inputs, [hostLive]);
    assert.equal(h.submissions.get(hostLive)?.status, "placed");
  }
});

function finishHostWork(h: MemoryHarness, child: number, host: number, followUp: number) {
  assert.deepEqual(h.aborted, []);
  assert.deepEqual(h.doc(h.live, child).run?.inputs, [host]);
  assert.deepEqual(h.inbox(child).items, [{ id: followUp, mode: "followUp" }]);
  assert.equal(h.submissions.get(host)?.status, "placed");
  assert.equal(h.submissions.get(followUp)?.status, "queued");
  h.settleRun(child, { answer: "host answer" });
  h.settleRun(child, { answer: "follow-up answer" });
  assert.equal(h.submissions.get(host)?.status, "done");
  assert.equal(h.submissions.get(followUp)?.status, "done");
}

nodeTest(
  "a Stop delayed after ownership commits spares the next host task and its queue",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "tracked" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const generation = numberValue(h.doc(h.live, child).run?.taskId);
    const host = await h.hostAdmit(child, "host", { whenBusy: "followUp" });
    const followUp = await h.hostAdmit(child, "later", { whenBusy: "followUp" });
    await h.runs("stop", 1);
    h.failures.afterCommit = () => {
      h.settleRun(child, { answer: "finished" });
      assert.notEqual(h.doc(h.live, child).run?.taskId, generation);
    };
    assert.equal((await h.step(reporter))["status"], "terminal");
    assert.equal((await h.runs("inspect", 1))["text"], "finished");
    finishHostWork(h, child, host, followUp);
  },
);

nodeTest("a reporter closed before dispatch leaves host work untouched", async (t) => {
  const h = memory();
  const run = await h.call("delegate", { task: "never admitted" }, 1);
  const child = numberValue(run["conversationId"]);
  const host = await h.hostAdmit(child, "host");
  const followUp = await h.hostAdmit(child, "later", { whenBusy: "followUp" });
  h.failures.taskId = numberValue(run["reporterId"]);
  h.failures.result = "closed";
  const reads = t.mock.method(h.submissions, "get");
  await assert.rejects(h.runs("stop", 1), /closed/);
  assert.equal(reads.mock.callCount(), 0);
  assert.equal((await h.runs("inspect", 1))["status"], "failed");
  finishHostWork(h, child, host, followUp);
});

for (const mode of ["closed queued", "closed placed", "unbound placed"]) {
  nodeTest(`Stop during guidance before the primary prompt: ${mode}`, async (t) => {
    const h = memory(mode === "unbound placed" ? { harness: () => undefined } : {});
    const first = await h.call("delegate", { task: "original" }, 1);
    const child = numberValue(first["conversationId"]);
    await h.runs("continue", 1, { prompt: "earlier guidance" }, 2);
    await h.step(numberValue(first["reporterId"]));
    h.settleRun(child, { answer: "finished" });
    const next = await h.runs("continue", 1, { prompt: "next", readOnly: true }, 3);
    const reporter = numberValue(next["reporterId"]);
    const host = mode === "closed queued" ? await h.hostAdmit(child, "host") : undefined;
    await h.step(reporter);
    const before = h.admissions.at(-1);
    assert.ok(before);
    assert.equal(before.draft.content, "earlier guidance");
    const { id } = before;
    assert.equal(h.submissions.get(id)?.status, host === undefined ? "placed" : "queued");
    const followUp = await h.hostAdmit(child, "later", { whenBusy: "followUp" });

    if (mode === "unbound placed") {
      await assert.rejects(h.runs("stop", 3), /Harness/);
      assert.equal((await h.runs("inspect", 3))["status"], "pending");
      assert.equal(h.signals.has(`${reporter}:stop`), false);
      assert.equal(h.submissions.get(id)?.status, "placed");
      assert.deepEqual(h.doc(h.live, child).run?.inputs, [id]);
      return;
    }
    h.failures.taskId = reporter;
    h.failures.result = "closed";
    const reads = t.mock.method(h.submissions, "get");
    await assert.rejects(h.runs("stop", 3), /closed/);
    for (const call of reads.mock.calls) {
      assert.equal(call.arguments[0], id, "Stop read an unrelated submission");
    }
    assert.equal((await h.runs("inspect", 3))["status"], "failed");
    assert.equal(h.submissions.get(id)?.status, "unanswered");
    assert.equal(record(h.submissions.get(id))["reason"], "aborted");
    if (host !== undefined) {
      finishHostWork(h, child, host, followUp);
    } else {
      assert.deepEqual(h.aborted, [child]);
      assert.equal(h.doc(h.live, child).run, undefined);
      assert.deepEqual(h.inbox(child).items, [{ id: followUp, mode: "followUp" }]);
      assert.equal(h.submissions.get(followUp)?.status, "queued");
    }
  });
}

for (const handoff of [false, true]) {
  nodeTest(
    `Stop cancels only the owned task and preserves host input (handoff: ${handoff})`,
    async () => {
      const h = memory();
      const run = await h.call("delegate", { task: "tracked" }, 1);
      const child = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      await h.step(reporter);
      const owned = numberValue(h.admissions[0]?.id);
      const followUp = await h.hostAdmit(child, "later", { whenBusy: "followUp" });
      await h.runs("stop", 1);
      if (handoff) {
        const generation = numberValue(h.doc(h.live, child).run?.taskId);
        h.failures.afterCommit = () => {
          h.hostToolBoundary(child);
          assert.notEqual(h.doc(h.live, child).run?.taskId, generation);
        };
      }
      assert.equal((await h.step(reporter))["status"], "terminal");
      assert.equal((await h.runs("inspect", 1))["status"], "aborted");
      assert.deepEqual(h.aborted, [child]);
      assert.equal(h.submissions.get(owned)?.status, "unanswered");
      assert.equal(h.doc(h.live, child).run, undefined);
      assert.equal(h.submissions.get(followUp)?.status, "queued");
      assert.deepEqual(h.inbox(child).items, [{ id: followUp, mode: "followUp" }]);
    },
  );
}

nodeTest(
  "without a Harness, Stop remains usable before admission and rejects live work cleanly",
  async () => {
    const h = memory({ harness: () => undefined });
    const pending = await h.call("delegate", { task: "pending" }, 1);
    assert.equal((await h.runs("stop", 1))["status"], "stopping");
    await h.step(numberValue(pending["reporterId"]));
    assert.equal((await h.runs("inspect", 1))["status"], "aborted");
    const run = await h.call("delegate", { task: "live" }, 2);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    await assert.rejects(h.runs("stop", 2), /Harness/);
    assert.equal((await h.runs("inspect", 2))["status"], "running");
    assert.equal(h.signals.has(`${reporter}:stop`), false);
    h.settleRun(numberValue(run["conversationId"]), { answer: "still running" });
    await h.step(reporter);
    assert.equal((await h.runs("inspect", 2))["text"], "still running");
  },
);

nodeTest("a failed watch setup stops earlier document watches", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.hostAdmit(child, "host live");
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "watch");
  h.failures.watchDoc = (call) => {
    if (call === 2) {
      throw new Error("watch setup failed");
    }
  };
  await assert.rejects(async () => h.step(reporter), /watch setup failed/);
  assert.equal(h.createdWatches.length, 1);
  assert.ok(h.createdWatches.every((watch) => watch.stopped));
});

nodeTest("a watch that fails and closes still commits the reporter watch change", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.hostAdmit(child, "host live");
  assert.equal(record((await h.step(reporter))["checkpoint"])["phase"], "watch");
  h.failures.failWatchStart = { kind: "pi.live", conversationId: child };
  const state = await h.step(reporter);
  assert.equal(state["status"], "running");
  assert.equal(record(state["checkpoint"])["phase"], "settled");
  assert.ok(h.createdWatches.length >= 3);
  assert.ok(h.createdWatches.every((watch) => watch.stopped));
});

nodeTest("stop before dispatch, live abort, and answer winning the race", async () => {
  for (const stage of ["pending", "running", "answered"]) {
    const h = memory();
    const run = await h.call("delegate", { task: "go" }, 1);
    const reporter = numberValue(run["reporterId"]);
    if (stage !== "pending") {
      await h.step(reporter);
    }
    const request = await h.runs("stop", 1, {}, 2);
    assert.equal(request["status"], "stopping");
    assert.deepEqual(await h.runs("stop", 1, {}, 2), request);
    if (stage === "answered") {
      h.settle(numberValue(h.admissions[0]?.id), "finished");
    }
    await h.step(reporter);
    const result = await h.runs("inspect", 1);
    assert.equal(result["status"], stage === "answered" ? "answered" : "aborted");
    if (stage === "pending") {
      assert.equal(h.admissions.length, 1);
      const notice = h.admissions.at(0);
      assert.ok(notice);
      assert.equal(notice.conversationId, 1);
      assert.match(text(notice.draft.content), /aborted/);
      assert.equal(notice.draft.requestId, `fitchmultz.subagents:report:${reporter}`);
      assert.equal(notice.draft.whenBusy, "steer");
      assert.equal(notice.draft.onAbort, "keep");
    } else if (stage === "running") {
      assert.deepEqual(h.aborted, [run["conversationId"]]);
    } else {
      assert.deepEqual(h.aborted, []);
    }
    if (stage === "answered") {
      assert.equal(result["text"], "finished");
    }
  }
});

nodeTest("stopping a parked yield never reports the draft as answered", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "Inspect" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  parkYield(h, child, "unfinished draft");
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("stop", 1, {}, 7))["status"], "stopping");
  h.failures.deferAbort = true;
  const waiting = await h.step(reporter);
  assert.equal(waiting["status"], "sleeping");
  assert.equal(record(waiting["checkpoint"])["phase"], "settled");
  assert.equal(record(waiting["checkpoint"])["stopping"], true);
  assert.equal(record(waiting["checkpoint"])["abortedYield"], true);
  h.settle(primary.id, "unfinished draft");
  await h.step(reporter);
  const result = await h.runs("inspect", 1);
  assert.equal(result["status"], "aborted");
  assert.equal(result["text"], "");
  const notice = h.admissions.at(-1);
  assert.ok(notice);
  assert.match(text(notice.draft.content), /aborted/);
  assert.doesNotMatch(text(notice.draft.content), /unfinished draft/);
});

nodeTest("a completed non-parked answer wins a stop race", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "race" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("stop", 1, {}, 2))["status"], "stopping");
  h.failures.deferAbort = true;
  const waiting = await h.step(reporter);
  assert.equal(waiting["status"], "sleeping");
  assert.equal(record(waiting["checkpoint"])["phase"], "settled");
  assert.equal(record(waiting["checkpoint"])["stopping"], true);
  assert.equal(record(waiting["checkpoint"])["abortedYield"], undefined);
  // The generation finished before the deferred abort took effect.
  h.settle(primary.id, "completed before abort");
  await h.step(reporter);
  const result = await h.runs("inspect", 1);
  const notice = h.admissions.at(-1);
  assert.ok(notice);
  assert.equal(result["status"], "answered");
  assert.equal(result["text"], "completed before abort");
  assert.match(text(notice.draft.content), /answered/);
  assert.match(text(notice.draft.content), /completed before abort/);
});

nodeTest("stop reconciles a stopping run when its reporter is already closed", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "crash" }, 1);
  const child = numberValue(run["conversationId"]);
  await h.step(numberValue(run["reporterId"]));
  const stopping = await h.runs("stop", 1);
  assert.equal(stopping["status"], "stopping");
  h.failures.result = "closed";
  await assert.rejects(h.runs("stop", 1), /closed/);
  delete h.failures.result;
  const inspected = await h.runs("inspect", 1);
  assert.equal(inspected["status"], "failed");
  assert.match(text(inspected["reason"]), /closed/);
  assert.deepEqual(h.aborted, [child]);
  assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
  await h.step(numberValue(run["reporterId"]), true);
  assert.deepEqual(await h.runs("inspect", 1), inspected);
  assert.deepEqual(h.aborted, [child]);
});

nodeTest("stop reconciles a closed reporter while the child is parked", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "Inspect" }, 1);
  const child = numberValue(run["conversationId"]);
  await h.step(numberValue(run["reporterId"]));
  parkYield(h, child, "Draft answer");
  await h.call("intercom", { action: "send", to: child, message: "keep" });
  await h.runs("continue", 1, { prompt: "withdraw" });
  h.failures.taskId = numberValue(run["reporterId"]);
  h.failures.result = "closed";
  h.advanceClock(75);
  const api = h.api(7, 1);
  const control = h.extension.tools.find((tool) => tool.name === "agent_runs");
  assert.ok(control);
  // Observe each commit as a restart would. A failure must never be visible on its own.
  const commit = async (change: unknown) => {
    const committed = await api.commit(change);
    const current = await h.runs("inspect", 1);
    if (current["status"] === "failed") {
      assert.equal(h.member(child)["latestRunId"], current["successor"]);
      assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
    }
    return committed;
  };
  await assert.rejects(
    async () => invoke(control.execute, { action: "stop", runId: 1 }, { ...api, commit }, {}),
    /closed/,
  );
  delete h.failures.result;
  h.advanceClock(250);
  const inspected = await h.runs("inspect", 1);
  assert.equal(inspected["status"], "failed");
  assert.equal(inspected["elapsedMs"], 75);
  assert.match(text(inspected["reason"]), /closed/);
  assert.deepEqual(h.aborted, [child]);
  assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
  const successor = await h.runs("inspect", numberValue(inspected["successor"]));
  const dispatch = await h.step(numberValue(successor["reporterId"]));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: keep");
  assert.equal(dispatch["status"], "sleeping", "the withdrawn prompt was not handed off");
  // A saved failure without a recorded end must not age like an active run.
  const group = h.doc(
    { definition: { kind: "fitchmultz.subagents.group", initial: () => ({}) } },
    1,
  );
  const saved = record(record(group["runs"])["1"]);
  assert.equal(saved["endedAt"], 1075);
  delete saved["endedAt"];
  assert.equal((await h.runs("inspect", 1))["elapsedMs"], undefined);
});

nodeTest(
  "reporter abort notifies, aborts a parked child, and hands off kept messages",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "Inspect" }, 1);
    const child = numberValue(run["conversationId"]);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    parkYield(h, child, "Draft answer");
    const send = await h.call("intercom", { action: "send", to: child, message: "keep" });
    assert.equal(send["status"], "queued");
    const aborted = await h.step(reporter, true);
    assert.equal(aborted["status"], "terminal");
    assert.deepEqual(record(aborted["outcome"]), { status: "aborted" });
    assert.deepEqual(h.aborted, [child]);
    const inspected = await h.runs("inspect", 1);
    assert.equal(inspected["status"], "failed");
    assert.equal(inspected["reason"], "Reporter aborted");
    assert.match(text(h.admissions.at(-1)?.draft.content), /failed: Reporter aborted/);
    assert.notEqual(inspected["successor"], undefined);
  },
);

nodeTest(
  "IMP-035: watchReporterChange honors pre-aborted signals, rejected closed promises, and start() throws",
  async () => {
    const liveToken = {
      definition: {
        kind: "pi.live",
        initial: () => ({ run: { taskId: 1, inputs: [10] } }),
      },
    };
    const inboxToken = {
      definition: { kind: "pi.inbox", initial: () => ({ items: [{ id: 10, mode: "followUp" }] }) },
    };
    const groupToken = {
      definition: {
        kind: "fitchmultz.subagents.group",
        initial: () => ({
          runs: {
            1: {
              runId: 1,
              conversationId: 2,
              name: "worker",
              anchorId: 3,
              reporterId: 4,
              status: "running" as const,
              readOnly: false,
              handled: false,
            },
          },
          children: {},
          claims: {},
          pendingMessages: {},
          receipts: {},
        }),
      },
    };
    const baseline = {
      live: { taskId: 1, inputs: [10], yieldTaskCount: 0 },
      status: "running" as const,
      inbox: [10],
    };

    // 1) Pre-aborted runtime.signal and context.abortSignal return false without calling watchDoc
    let watchDocCalls = 0;
    const preAborted = new AbortController();
    preAborted.abort();
    assert.equal(
      await watchReporterChange(
        { LiveDoc: liveToken, InboxDoc: inboxToken },
        groupToken,
        {
          signal: preAborted.signal,
          watchDoc: async () => {
            watchDocCalls += 1;
            return;
          },
        },
        2,
        1,
        1,
        baseline,
        {},
      ),
      false,
    );
    assert.equal(
      await watchReporterChange(
        { LiveDoc: liveToken, InboxDoc: inboxToken },
        groupToken,
        {
          watchDoc: async () => {
            watchDocCalls += 1;
            return;
          },
        },
        2,
        1,
        1,
        baseline,
        { abortSignal: preAborted.signal },
      ),
      false,
    );
    assert.equal(watchDocCalls, 0);

    // 2) Rejected watch.closed wakes cleanly, returns false, and leaks no unhandled rejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const closedResolvers: PromiseWithResolvers<unknown>[] = [];
      let stoppedCount = 0;
      const watchResult = watchReporterChange(
        { LiveDoc: liveToken, InboxDoc: inboxToken },
        groupToken,
        {
          watchDoc: async <T extends object>(token: Doc<T>) => {
            const deferred = Promise.withResolvers<unknown>();
            closedResolvers.push(deferred);
            return {
              value: token.definition.initial(),
              start() {},
              async stop() {
                stoppedCount += 1;
                deferred.resolve(undefined);
              },
              closed: deferred.promise,
            };
          },
        },
        2,
        1,
        1,
        baseline,
        {},
      );
      await Promise.resolve();
      await Promise.resolve();
      closedResolvers[0]?.reject(new Error("transport closed"));
      assert.equal(await watchResult, false);
      assert.equal(stoppedCount, 3);
      await new Promise<void>((done) => {
        setTimeout(done, 10);
      });
      assert.deepEqual(unhandled, []);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    // 3) Synchronous throw from watch.start() stops all acquired watches cleanly
    let startedStops = 0;
    let startCall = 0;
    await assert.rejects(
      watchReporterChange(
        { LiveDoc: liveToken, InboxDoc: inboxToken },
        groupToken,
        {
          watchDoc: async <T extends object>(token: Doc<T>) => {
            const deferred = Promise.withResolvers<unknown>();
            return {
              value: token.definition.initial(),
              start() {
                startCall += 1;
                if (startCall === 2) {
                  throw new Error("boom in start");
                }
              },
              async stop() {
                startedStops += 1;
                deferred.resolve(undefined);
              },
              closed: deferred.promise,
            };
          },
        },
        2,
        1,
        1,
        baseline,
        {},
      ),
      /boom in start/,
    );
    assert.equal(startedStops, 3);

    // 4) Rejection of watchLive.closed while GroupDoc watch acquisition is pending leaks no unhandled rejection
    const acquisitionUnhandled: unknown[] = [];
    const onAcquisitionUnhandled = (reason: unknown) => {
      acquisitionUnhandled.push(reason);
    };
    process.on("unhandledRejection", onAcquisitionUnhandled);
    try {
      const liveClosed = Promise.withResolvers<unknown>();
      const groupGate = Promise.withResolvers<undefined>();
      let stops = 0;
      let starts = 0;
      const pendingWatch = watchReporterChange(
        { LiveDoc: liveToken, InboxDoc: inboxToken },
        groupToken,
        {
          watchDoc: async <T extends object>(token: Doc<T>) => {
            if (token.definition.kind === "fitchmultz.subagents.group") {
              await groupGate.promise;
            }
            const deferred =
              token.definition.kind === "pi.live" ? liveClosed : Promise.withResolvers<unknown>();
            return {
              value: token.definition.initial(),
              start() {
                starts += 1;
              },
              async stop() {
                stops += 1;
                deferred.resolve(undefined);
              },
              closed: deferred.promise,
            };
          },
        },
        2,
        1,
        1,
        baseline,
        {},
      );
      await Promise.resolve();
      liveClosed.reject(new Error("live closed during acquisition"));
      await new Promise<void>((done) => {
        setTimeout(done, 10);
      });
      assert.deepEqual(acquisitionUnhandled, []);
      groupGate.resolve(undefined);
      assert.equal(await pendingWatch, false);
      assert.equal(starts, 0);
      assert.equal(stops, 3);
      assert.deepEqual(acquisitionUnhandled, []);
    } finally {
      process.off("unhandledRejection", onAcquisitionUnhandled);
    }
  },
);

nodeTest(
  "B7a-03: stopRace requires stopping + isLatest + reporter identity before marking yieldAborted",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const primary1 = h.admissions[0];
    assert.ok(primary1);
    parkYield(h, child, "yielded draft");

    // Plant a stop signal while run 1 is superseded so isLatest is false even with status "stopping"
    h.signals.set(`${reporter1}:stop`, { runId: 1 });
    const group = h.doc({ definition: groupDefinition }, 1);
    const run1 = record(record(group["runs"])["1"]);
    run1["status"] = "stopping";
    run1["successor"] = 99;
    // Step reporter1: stopRace must ignore the stale/superseded run (no yieldAborted, no child.abort)
    await h.step(reporter1);
    assert.equal(run1["yieldAborted"], undefined);
    assert.deepEqual(h.aborted, []);

    // Unrelated host follow-up parked in LiveDoc.yield must not override a completed answer on stopRace or lateStop
    for (const lateStop of [false, true]) {
      const h2 = memory();
      const run = await h2.call("delegate", { task: "work" }, 1);
      const child2 = numberValue(run["conversationId"]);
      const reporter = numberValue(run["reporterId"]);
      await h2.step(reporter);
      const primary = h2.admissions[0];
      assert.ok(primary);
      h2.settle(primary.id, "completed answer");

      // Unrelated host follow-up starts and parks in LiveDoc.yield before reporter settles
      const hostId = await h2.hostAdmit(child2, "host follow-up");
      parkYield(h2, child2, "host draft");
      assert.deepEqual(h2.doc(h2.live, child2).run?.inputs, [hostId]);

      assert.equal((await h2.runs("stop", 1, {}, 2))["status"], "stopping");
      if (lateStop) {
        h2.signals.delete(`${reporter}:stop`);
      }
      const step = await h2.step(reporter);
      assert.equal(step["status"], "terminal");
      const inspected = await h2.runs("inspect", 1);
      assert.equal(inspected["status"], "answered");
      assert.equal(inspected["text"], "completed answer");
      assert.equal(inspected["yieldAborted"], undefined);
      assert.deepEqual(h2.aborted, []);
      assert.notEqual(h2.doc(h2.live, child2).run?.yield, undefined);
    }
  },
);

nodeTest(
  "B7a-10: watchReporterChange returns false and stops acquired watches on abort during watchDoc",
  async () => {
    const liveToken = { definition: { kind: "pi.live", initial: () => ({}) } };
    const inboxToken = { definition: { kind: "pi.inbox", initial: () => ({ items: [] }) } };
    const groupToken = {
      definition: {
        kind: "fitchmultz.subagents.group",
        initial: () => ({
          runs: {
            1: {
              runId: 1,
              conversationId: 2,
              name: "worker",
              anchorId: 3,
              reporterId: 4,
              status: "running" as const,
              readOnly: false,
              handled: false,
            },
          },
          children: {},
          claims: {},
          pendingMessages: {},
          receipts: {},
        }),
      },
    };
    const abort = new AbortController();
    let stopped = 0;
    let calls = 0;
    const result = await watchReporterChange(
      { LiveDoc: liveToken, InboxDoc: inboxToken },
      groupToken,
      {
        watchDoc: async <T extends object>(token: Doc<T>) => {
          calls++;
          if (calls === 1) {
            return {
              value: token.definition.initial(),
              start: () => undefined,
              stop: async () => {
                stopped++;
              },
              closed: Promise.resolve(),
            };
          }
          abort.abort();
          return;
        },
      },
      2,
      1,
      1,
      { live: { taskId: 1, inputs: [10], yieldTaskCount: 0 }, status: "running", inbox: [10] },
      { abortSignal: abort.signal },
    );
    assert.equal(result, false);
    assert.equal(stopped, 1);
  },
);
