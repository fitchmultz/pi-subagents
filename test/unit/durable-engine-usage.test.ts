import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { InputNotice } from "../../src/durable/index.ts";
import { numberValue, record } from "../support/assertions.ts";
import { memory, parkYield } from "../support/durable-engine-memory.ts";

function usageHarness() {
  const reports: InputNotice[] = [];
  const h = memory(
    {
      inputDraft(notice) {
        reports.push(notice);
        return { content: notice.text };
      },
    },
    { withUsageDoc: true },
  );
  return { h, reports };
}

function recordModelSpend(
  usage: Record<string, unknown>,
  input: number,
  output: number,
  cost: number,
): void {
  usage["models"] = {
    "openai/gpt-6.3-astra": {
      input,
      output,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: input + output,
      cost: { total: cost },
    },
  };
}

nodeTest(
  "Durable completion notices report per-run UsageDoc spend (models + tools) and omit usage for upgraded tasks without usageStart",
  async () => {
    const h = memory({}, { withUsageDoc: true });
    const first = await h.call("delegate", { task: "analyze", name: "worker" }, 10);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const input1 = h.admissions.at(0);
    assert.ok(input1 !== undefined);

    // Record spend across BOTH models and tools buckets during run 1.
    const usageState = h.doc(h.usageDoc, child);
    recordModelSpend(usageState, 800_000, 200_000, 0.35);
    usageState["tools"] = {
      codemode: {
        input: 150_000,
        output: 50_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 200_000,
        cost: { total: 0.1 },
      },
    };
    h.settle(input1.id, "first answer");
    await h.step(reporter1);
    assert.equal(
      h.admissions.at(-1)?.draft.content,
      "Subagent worker (run 10) answered [$0.45, 1.2M tokens]: first answer",
    );

    // Continuation run 2 adds incremental spend; notice reports ONLY run 2's delta!
    const second = await h.runs("continue", 10, { prompt: "follow up" }, 20);
    const reporter2 = numberValue(second["reporterId"]);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);
    recordModelSpend(usageState, 850_000, 200_000, 0.4);
    h.settle(input2.id, "second answer");
    await h.step(reporter2);
    assert.equal(
      h.admissions.at(-1)?.draft.content,
      "Subagent worker (run 20) answered [$0.05, 50.0K tokens]: second answer",
    );

    // Upgraded in-flight task without usageStart omits usage instead of misreporting cumulative spend!
    const third = await h.runs("continue", 20, { prompt: "upgraded" }, 30);
    const reporter3 = numberValue(third["reporterId"]);
    await h.step(reporter3);
    const input3 = h.admissions.at(-1);
    assert.ok(input3 !== undefined);
    const storedTask = h.tasks.get(reporter3);
    assert.ok(storedTask !== undefined);
    const checkpoint = record(storedTask.state["checkpoint"]);
    delete checkpoint["usageStart"];
    h.settle(input3.id, "third answer");
    await h.step(reporter3);
    assert.equal(
      h.admissions.at(-1)?.draft.content,
      "Subagent worker (run 30) answered: third answer",
    );
  },
);

nodeTest(
  "delayed Durable reporter freezes predecessor usageEnd before successor bills and passes usage to inputDraft",
  async () => {
    const { h, reports } = usageHarness();
    const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const input1 = h.admissions.at(-1);
    assert.ok(input1 !== undefined);

    // Run 1 incurs $1.00 / 100K tokens and settles, BEFORE reporter 1 runs settled.
    const usageState = h.doc(h.usageDoc, child);
    recordModelSpend(usageState, 80_000, 20_000, 1);
    h.settle(input1.id, "run 1 done");

    // Continuation run 2 starts immediately, incurs $2.00 / 200K tokens (total $3.00 / 300K),
    // and settles BEFORE reporter 1 ever runs!
    const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
    const reporter2 = numberValue(second["reporterId"]);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);
    recordModelSpend(usageState, 240_000, 60_000, 3);
    h.settle(input2.id, "run 2 done");

    // Now reporter 1 wakes up late — it MUST report $1.00 (not $3.00), and reporter 2 reports $2.00!
    await h.step(reporter1);
    await h.step(reporter2);

    assert.equal(reports.length, 2);
    const [firstReport, secondReport] = reports;
    assert.ok(firstReport !== undefined && secondReport !== undefined);
    assert.equal(firstReport["usage"], "$1.00, 100.0K tokens");
    assert.match(firstReport["text"], /runId 10\) answered \[\$1\.00, 100\.0K tokens\]/);
    assert.equal(secondReport["usage"], "$2.00, 200.0K tokens");
    assert.match(secondReport["text"], /runId 20\) answered \[\$2\.00, 200\.0K tokens\]/);
  },
);

nodeTest(
  "overlapped follow-up dispatched while predecessor is still placed omits usage on both runs instead of reporting combined spend",
  async () => {
    const { h, reports } = usageHarness();
    const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
    const child = numberValue(first["conversationId"]);
    const reporter1 = numberValue(first["reporterId"]);
    await h.step(reporter1);
    const input1 = h.admissions.at(-1);
    assert.ok(input1 !== undefined);

    // Simulate a follow-up continuation dispatched while submission 1 is still "placed"
    // (LiveDoc cleared before submission 1 transitions out of "placed").
    delete h.doc(h.live, child).run;
    const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
    const reporter2 = numberValue(second["reporterId"]);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);

    // Now run 1 finishes ($1) and run 2 finishes ($2 -> total $3).
    const usageState = h.doc(h.usageDoc, child);
    recordModelSpend(usageState, 80_000, 20_000, 1);
    h.settle(input1.id, "run 1 done");
    recordModelSpend(usageState, 240_000, 60_000, 3);
    h.settle(input2.id, "run 2 done");

    await h.step(reporter1);
    await h.step(reporter2);

    assert.equal(reports.length, 2);
    const [firstReport, secondReport] = reports;
    assert.ok(firstReport !== undefined && secondReport !== undefined);
    // Neither notice lies by claiming combined $3 spend or run 1's unbilled remainder.
    assert.equal(firstReport["usage"], undefined);
    assert.equal(firstReport["text"], "Subagent worker (runId 10) answered: run 1 done");
    assert.equal(secondReport["usage"], undefined);
    assert.equal(secondReport["text"], "Subagent worker (runId 20) answered: run 2 done");

    // Conversely, if predecessor is still "placed" at restart() time but settles BEFORE
    // successor dispatch runs, dispatch captures the exact boundary cleanly for both runs!
    const third = await h.call("delegate", { task: "run 3", name: "worker2" }, 30);
    const child2 = numberValue(third["conversationId"]);
    const reporter3 = numberValue(third["reporterId"]);
    await h.step(reporter3);
    const input3 = h.admissions.at(-1);
    assert.ok(input3 !== undefined);
    delete h.doc(h.live, child2).run;
    const fourth = await h.runs("continue", 30, { prompt: "run 4" }, 40);
    const reporter4 = numberValue(fourth["reporterId"]);

    // Predecessor settles BEFORE run 4 dispatches!
    const usageState2 = h.doc(h.usageDoc, child2);
    recordModelSpend(usageState2, 80_000, 20_000, 1);
    h.settle(input3.id, "run 3 done");

    await h.step(reporter4);
    const input4 = h.admissions.at(-1);
    assert.ok(input4 !== undefined);
    recordModelSpend(usageState2, 240_000, 60_000, 3);
    h.settle(input4.id, "run 4 done");
    await h.step(reporter3);
    await h.step(reporter4);

    assert.equal(reports.length, 4);
    assert.equal(reports[2]?.["usage"], "$1.00, 100.0K tokens");
    assert.equal(reports[3]?.["usage"], "$2.00, 200.0K tokens");
  },
);

nodeTest(
  "IMP-034: freezePredecessorUsage checks placed secondary (not queued) and preserves usageOverlapped",
  async () => {
    // 1) Placed secondary on predecessor (even after primary is done) marks overlap and omits usage
    {
      const { h, reports } = usageHarness();
      const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
      const child = numberValue(first["conversationId"]);
      const reporter1 = numberValue(first["reporterId"]);
      await h.step(reporter1);
      const primary1 = h.admissions[0];
      assert.ok(primary1);

      const sent = await h.call(
        "intercom",
        { action: "send", to: child, message: "secondary work" },
        11,
      );
      const secondaryId = numberValue(sent["submissionId"]);
      // Primary settles while secondary is actively placed (running), and LiveDoc clears.
      h.settle(primary1.id, "primary done");
      const secondarySub = h.submissions.get(secondaryId);
      assert.ok(secondarySub);
      h.submissions.set(secondaryId, { ...secondarySub, status: "placed" });
      delete h.doc(h.live, child).run;

      const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
      const reporter2 = numberValue(second["reporterId"]);
      await h.step(reporter2);
      const primary2 = h.admissions.at(-1);
      assert.ok(primary2);

      const usageState = h.doc(h.usageDoc, child);
      recordModelSpend(usageState, 100_000, 0, 1.5);
      h.settle(secondaryId, "secondary done");
      h.settle(primary2.id, "run 2 done");

      await h.step(reporter1);
      await h.step(reporter2);
      assert.equal(reports.length, 2);
      assert.equal(reports[0]?.["usage"], undefined);
      assert.equal(reports[1]?.["usage"], undefined);
    }

    // 2) Queued secondary during restart() does NOT mark overlap when primary is settled
    {
      const { h, reports } = usageHarness();
      const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
      const child = numberValue(first["conversationId"]);
      const reporter1 = numberValue(first["reporterId"]);
      await h.step(reporter1);
      const primary1 = h.admissions[0];
      assert.ok(primary1);

      const sent = await h.call(
        "intercom",
        { action: "send", to: child, message: "queued keep" },
        11,
      );
      const keepId = numberValue(sent["submissionId"]);
      const usageState = h.doc(h.usageDoc, child);
      recordModelSpend(usageState, 80_000, 20_000, 1);
      h.settle(primary1.id, undefined, "model_error");
      assert.equal(h.submissions.get(keepId)?.status, "queued");

      const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
      const reporter2 = numberValue(second["reporterId"]);
      await h.step(reporter2);
      const primary2 = h.admissions.at(-1);
      assert.ok(primary2);

      recordModelSpend(usageState, 240_000, 60_000, 3);
      h.settle(keepId, "keep done");
      h.settle(primary2.id, "run 2 done");

      await h.step(reporter1);
      await h.step(reporter2);
      assert.equal(reports.length, 2);
      assert.equal(reports[0]?.["usage"], "$1.00, 100.0K tokens");
      assert.equal(reports[1]?.["usage"], "$2.00, 200.0K tokens");
    }

    // 3) Predecessor already marked usageOverlapped via beforePrimary does not freeze usageEnd or bill successor
    {
      const { h, reports } = usageHarness();
      const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
      const child = numberValue(first["conversationId"]);
      const reporter1 = numberValue(first["reporterId"]);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "earlier" }, 11))["status"],
        "queued",
      );
      await h.step(reporter1); // enters flush, primary1 placed
      const primary1 = h.admissions[0];
      assert.ok(primary1);

      // Force LiveDoc cleared while primary1 is still placed, so continue restarts with pending beforePrimary.
      delete h.doc(h.live, child).run;
      const second = await h.runs("continue", 10, { prompt: "run 2", readOnly: true }, 20);
      const reporter2 = numberValue(second["reporterId"]);

      // Step reporter2: dispatches beforePrimary while primary1 is still placed -> marks run1.usageOverlapped = true!
      await h.step(reporter2);
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child && item.draft.content === "Intercom from 1: earlier",
      );
      assert.ok(before);

      const usageState = h.doc(h.usageDoc, child);
      recordModelSpend(usageState, 100_000, 0, 1);
      // Both primary1 and before settle BEFORE run 2 dispatches its own primary!
      h.settle(primary1.id, "run 1 done");
      h.settle(before.id, "before done");

      await h.step(reporter2);
      const primary2 = h.admissions.at(-1);
      assert.ok(primary2);
      recordModelSpend(usageState, 200_000, 0, 2);
      h.settle(primary2.id, "run 2 done");

      assert.equal((await h.runs("inspect", 10))["usageEnd"], undefined);
      assert.equal((await h.runs("inspect", 10))["usageOverlapped"], true);

      await h.step(reporter1);
      await h.step(reporter1);
      await h.step(reporter2);
      assert.equal(reports.length, 2);
      assert.equal(reports[0]?.["usage"], undefined);
      assert.equal(reports[1]?.["usage"], undefined);
    }
  },
);

nodeTest(
  "B7a-13: usageStart persists across beforePrimary and watchAdoptNext checkpoints",
  async () => {
    // 1) beforePrimary spend is included in the continuation run's usage
    {
      const { h, reports } = usageHarness();
      const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
      const child = numberValue(first["conversationId"]);
      const reporter1 = numberValue(first["reporterId"]);
      await h.step(reporter1);
      const primary1 = h.admissions[0];
      assert.ok(primary1);

      parkYield(h, child, "draft");
      await h.call("intercom", { action: "send", to: child, message: "earlier keep" }, 11);
      const usageState = h.doc(h.usageDoc, child);
      recordModelSpend(usageState, 100_000, 0, 1);
      h.settle(primary1.id, undefined, "model_error");

      const second = await h.runs("continue", 10, { prompt: "run 2", readOnly: true }, 20);
      const reporter2 = numberValue(second["reporterId"]);
      // Dispatches beforePrimary and captures usageStart = $1.00 / 100K
      await h.step(reporter2);
      const before = h.admissions.findLast(
        (item) =>
          item.conversationId === child && item.draft.content === "Intercom from 1: earlier keep",
      );
      assert.ok(before);
      // beforePrimary spends $0.50 / 50K
      recordModelSpend(usageState, 150_000, 0, 1.5);
      h.settle(before.id, "before done");

      // Dispatches primary2 (must reuse persisted usageStart = $1.00 / 100K)
      await h.step(reporter2);
      const primary2 = h.admissions.at(-1);
      assert.ok(primary2);
      recordModelSpend(usageState, 300_000, 0, 3);
      h.settle(primary2.id, "run 2 done");
      await h.step(reporter2);
      assert.equal(reports.at(-1)?.["usage"], "$2.00, 200.0K tokens");
    }

    // 2) watchAdoptNext -> watch -> dispatch preserves persisted usageStart across watch spend
    {
      const { h, reports } = usageHarness();
      const first = await h.call("delegate", { task: "run 1", name: "worker" }, 1);
      const child = numberValue(first["conversationId"]);
      const reporter1 = numberValue(first["reporterId"]);
      await h.step(reporter1);
      const primary1 = h.admissions[0];
      assert.ok(primary1);
      const sent = await h.call("intercom", { action: "send", to: child, message: "kept" }, 2);
      const keepId = numberValue(sent["submissionId"]);
      const usageState = h.doc(h.usageDoc, child);
      recordModelSpend(usageState, 100_000, 0, 1);
      // Stop run 1 so it hands off an adopted run 2 for keepId
      await h.runs("stop", 1, {}, 3);
      h.settle(primary1.id, undefined, "aborted");
      await h.step(reporter1);
      const run1 = await h.runs("inspect", 1);
      const adoptId = numberValue(run1["successor"]);
      const adoptReporter = numberValue((await h.runs("inspect", adoptId))["reporterId"]);

      // An unrelated live host run is active when adoptReporter first dispatches -> watchAdoptNext
      const hostId = await h.hostAdmit(child, "host live");
      const watching = await h.step(adoptReporter);
      assert.equal(record(watching["checkpoint"])["phase"], "watch");
      assert.equal(record(watching["checkpoint"])["adopt"], true);
      // Host run spends $0.50 / 50K before ending
      recordModelSpend(usageState, 150_000, 0, 1.5);
      h.settle(hostId, "host done");
      // Watch returns to dispatch carrying usageStart = $1.00 / 100K
      const backToDispatch = await h.step(adoptReporter);
      assert.equal(record(backToDispatch["checkpoint"])["phase"], "dispatch");
      assert.deepEqual(record(backToDispatch["checkpoint"])["usageStart"], {
        costUsd: 1.0,
        totalTokens: 100_000,
      });
      h.failures.continuePlacesInbox = true;
      await h.step(adoptReporter);
      recordModelSpend(usageState, 250_000, 0, 2.5);
      h.settleRun(child, { answer: "adopted answer" });
      await h.step(adoptReporter);
      assert.equal(reports.at(-1)?.["usage"], "$1.50, 150.0K tokens");
      assert.equal(h.submissions.get(keepId)?.status, "done");
    }
  },
);
