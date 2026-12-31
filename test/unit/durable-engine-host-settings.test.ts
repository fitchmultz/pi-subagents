import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import { agentSettings } from "../../src/durable/state.ts";
import { numberValue, record } from "../support/assertions.ts";
import { memory } from "../support/durable-engine-memory.ts";

nodeTest("read-only settings exclude namespaced mutations and keep user-pruned tools", () => {
  const member: Parameters<typeof agentSettings>[0] = {
    parentId: 1,
    latestRunId: 1,
    name: "child",
    readOnly: false,
    tools: ["read", "write", "other__edit", "notes", "deferred"],
    modelTools: ["read", "other__edit", "deferred"],
  };
  const on = agentSettings(
    member,
    { readOnly: true },
    {
      tools: ["read", "write", "deferred", "runtime__edit"],
      modelTools: { remove: ["other__edit"] },
    },
  );
  assert.deepEqual(
    on.tools?.map((tool) => tool.name),
    ["read", "deferred"],
  );
  assert.deepEqual(
    on.modelTools?.map((tool) => tool.name),
    ["read", "deferred"],
  );
  const off = agentSettings(
    member,
    { readOnly: false },
    { tools: ["read", "deferred"], modelTools: { remove: ["other__edit"] } },
  );
  assert.deepEqual(
    off.tools?.map((tool) => tool.name),
    ["read", "write", "deferred", "runtime__edit"],
  );
  assert.deepEqual(
    off.modelTools?.map((tool) => tool.name),
    ["read", "deferred"],
  );
});

nodeTest("legacy read-only children restore editing tools but not pruned notes", () => {
  const change = agentSettings(
    {
      parentId: 1,
      latestRunId: 1,
      name: "legacy",
      readOnly: true,
      tools: ["read", "write", "edit", "notes", "apply_patch", "pruned"],
      modelTools: ["read", "write", "notes"],
    },
    { readOnly: false },
    { tools: ["read"], modelTools: ["read"] },
  );
  assert.deepEqual(
    change.tools?.map((tool) => tool.name),
    ["read", "write", "edit", "apply_patch"],
  );
  assert.deepEqual(
    change.modelTools?.map((tool) => tool.name),
    ["read", "write"],
  );
});

nodeTest(
  "delegate registers created children and continue synchronizes immediate and deferred model updates",
  async () => {
    const registrations: unknown[] = [];
    const modelSyncs: unknown[] = [];
    const h = memory(
      {
        locationPolicy: "host-adapter",
        hostLocation: {
          prepare: async ({ cwd }) => ({ machine: "m1", folder: cwd }),
          apply: async ({ target }) => {
            const folder = record(target)["folder"];
            return typeof folder === "string" ? folder : undefined;
          },
        },
        registerChild: async (child) => {
          registrations.push(child);
        },
        syncChildModel: async (change) => {
          modelSyncs.push(change);
        },
      },
      {
        parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "medium" },
      },
    );
    h.entries.push({ id: 5, conversationId: 1, kind: "pi.user" });
    const fresh = await h.call(
      "delegate",
      {
        name: "recon",
        task: "Inspect codebase",
        model: "vendor/child:high",
        cwd: "/work/a",
        readOnly: true,
      },
      10,
    );
    const freshId = numberValue(fresh["conversationId"]);
    assert.deepEqual(registrations, [
      {
        runId: 10,
        conversationId: freshId,
        name: "recon",
        label: "recon",
        model: { provider: "vendor", modelId: "child" },
        thinking: "high",
        tools: ["intercom", "read", "private", "nested", "deferred"],
        location: { machine: "m1", folder: "/work/a" },
      },
    ]);
    // Replaying the same delegate taskId idempotently re-invokes registerChild
    // so a crash between commit and host registration self-heals on retry.
    await h.call(
      "delegate",
      {
        name: "recon",
        task: "Inspect codebase",
        model: "vendor/child:high",
        cwd: "/work/a",
        readOnly: true,
      },
      10,
    );
    assert.equal(registrations.length, 2);
    assert.deepEqual(registrations[1], registrations[0]);

    // Forked child includes forkedAt, writable tools, and inherits parent model/thinking/persistence.
    Object.assign(h.doc(h.agentDoc, 1), {
      persistence: "persistent",
      renewPersistentDeadline: true,
    });
    const forked = await h.call(
      "delegate",
      { name: "forked-child", task: "Continue analysis", context: "fork", forkEntryId: 5 },
      11,
    );
    assert.deepEqual(registrations[2], {
      runId: 11,
      conversationId: numberValue(forked["conversationId"]),
      name: "forked-child",
      label: "forked-child",
      model: { provider: "vendor", modelId: "parent" },
      thinking: "medium",
      persistence: "persistent",
      renewPersistentDeadline: true,
      tools: ["intercom", "read", "write", "edit", "private", "apply_patch", "nested", "deferred"],
      forkedAt: 5,
    });

    // Settle the fresh child before testing immediate and deferred syncs on continue.
    const reporter1 = numberValue(fresh["reporterId"]);
    await h.step(reporter1); // move -> dispatch
    await h.step(reporter1); // dispatch -> watch
    h.settle(numberValue(h.admissions.at(-1)?.id), "done 1");
    await h.step(reporter1); // watch -> terminal
    assert.equal(modelSyncs.length, 0);

    // Immediate continue (no cwd): syncs model AND readOnly tool change right after commit.
    const cont1 = await h.runs(
      "continue",
      10,
      {
        prompt: "switch model and unlock edits",
        model: "vendor/other",
        thinking: "low",
        readOnly: false,
      },
      12,
    );
    assert.deepEqual(modelSyncs, [
      {
        conversationId: freshId,
        model: { provider: "vendor", modelId: "other" },
        thinking: "low",
        tools: [
          "intercom",
          "read",
          "write",
          "edit",
          "private",
          "apply_patch",
          "nested",
          "deferred",
        ],
      },
    ]);
    // Replaying the same continue taskId idempotently re-invokes syncChildModel.
    await h.runs(
      "continue",
      10,
      {
        prompt: "switch model and unlock edits",
        model: "vendor/other",
        thinking: "low",
        readOnly: false,
      },
      12,
    );
    assert.equal(modelSyncs.length, 2);
    assert.deepEqual(modelSyncs[1], modelSyncs[0]);

    const reporter2 = numberValue(cont1["reporterId"]);
    await h.step(reporter2);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done 2");
    await h.step(reporter2);

    // Same-model continue with explicit model preserves persistence/renewPersistentDeadline on initial run AND replay.
    Object.assign(h.doc(h.agentDoc, freshId), {
      persistence: "persistent",
      renewPersistentDeadline: false,
    });
    const contSameModel = await h.runs(
      "continue",
      12,
      { prompt: "raise effort", model: "vendor/other", thinking: "high" },
      14,
    );
    const expectedSameModelSync = {
      conversationId: freshId,
      model: { provider: "vendor", modelId: "other" },
      thinking: "high",
      persistence: "persistent",
      renewPersistentDeadline: false,
    };
    assert.deepEqual(modelSyncs[2], expectedSameModelSync);
    await h.runs(
      "continue",
      12,
      { prompt: "raise effort", model: "vendor/other", thinking: "high" },
      14,
    );
    assert.deepEqual(modelSyncs[3], expectedSameModelSync);
    const reporterSame = numberValue(contSameModel["reporterId"]);
    await h.step(reporterSame);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done same");
    await h.step(reporterSame);

    // Deferred continue (cwd + model + readOnly): move checkpoints hostSync into phase: "dispatch",
    // and dispatch runs syncChildModel before admitting the prompt (even after recovery at phase: "dispatch").
    const cont2 = await h.runs(
      "continue",
      14,
      {
        prompt: "move and switch",
        cwd: "/work/b",
        model: "vendor/child",
        thinking: "xhigh",
        readOnly: true,
      },
      13,
    );
    assert.equal(modelSyncs.length, 4);
    const reporter3 = numberValue(cont2["reporterId"]);
    await h.step(reporter3); // move (intent + place + applyPlacementSettings) -> checkpoints dispatch with hostSync
    const expectedDeferredSync = {
      conversationId: freshId,
      model: { provider: "vendor", modelId: "child" },
      thinking: "xhigh",
      tools: ["intercom", "read", "private", "nested", "deferred"],
    };
    assert.equal(modelSyncs.length, 4);
    const admissionsBeforeDispatch = h.admissions.length;
    await h.step(reporter3); // dispatch runs checkpointed hostSync before admitting prompt
    assert.deepEqual(modelSyncs[4], expectedDeferredSync);
    assert.equal(h.admissions.length, admissionsBeforeDispatch + 1);
  },
);

nodeTest(
  "delegate replay respects { remove, add } tool filters with readOnly and skips widening when member is absent",
  async () => {
    const registrations: unknown[] = [];
    const h = memory(
      {
        registerChild: async (child) => {
          registrations.push(child);
        },
      },
      {
        parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "medium" },
      },
    );
    Object.assign(h.doc(h.agentDoc, 1), {
      persistence: "persistent",
      renewPersistentDeadline: true,
    });
    const delegated = await h.call(
      "delegate",
      {
        name: "filtered",
        task: "Inspect with filter",
        model: "vendor/parent",
        readOnly: true,
      },
      20,
    );
    const childId = numberValue(delegated["conversationId"]);
    assert.equal(registrations.length, 1);

    // Replace AgentDoc.tools with a { remove, add } filter (removing "read" and attempting to add "edit" + "grep").
    // Replaying the delegate task must NOT restore "read", must still enforce readOnly (excluding "edit"/"write"/"apply_patch"),
    // and must still preserve parent persistence on an explicit same-model delegate retry.
    h.doc(h.agentDoc, childId)["tools"] = { remove: ["read"], add: ["grep", "edit"] };
    await h.call(
      "delegate",
      {
        name: "filtered",
        task: "Inspect with filter",
        model: "vendor/parent",
        readOnly: true,
      },
      20,
    );
    assert.deepEqual(registrations[1], {
      runId: 20,
      conversationId: childId,
      name: "filtered",
      label: "filtered",
      model: { provider: "vendor", modelId: "parent" },
      thinking: "medium",
      persistence: "persistent",
      renewPersistentDeadline: true,
      tools: ["intercom", "private", "nested", "deferred", "grep"],
    });

    // If member state is missing and AgentDoc.tools is a non-array filter, skip registration rather than widening.
    const memberDoc = h.doc(
      { definition: { kind: "fitchmultz.subagents.member", initial: () => ({}) } },
      childId,
    );
    delete memberDoc["child"];
    await h.call(
      "delegate",
      {
        name: "filtered",
        task: "Inspect with filter",
        model: "vendor/parent",
        readOnly: true,
      },
      20,
    );
    assert.equal(registrations.length, 2);
  },
);

nodeTest(
  "deferred continue recovers checkpointed hostSync at phase: dispatch after a worker failure before sync completes",
  async () => {
    const events: string[] = [];
    let failFirstSync = true;
    const h = memory(
      {
        locationPolicy: "host-adapter",
        hostLocation: {
          prepare: async ({ cwd }) => ({ machine: "m1", folder: cwd }),
          apply: async ({ target }) => {
            const folder = record(target)["folder"];
            return typeof folder === "string" ? folder : undefined;
          },
        },
        syncChildModel: async (change) => {
          events.push(`sync:${change.model?.modelId ?? "none"}:${String(change.tools?.length)}`);
          if (failFirstSync) {
            failFirstSync = false;
            throw new Error("worker stopped before sync completed");
          }
        },
      },
      {
        parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "medium" },
      },
    );
    const created = await h.call("delegate", { name: "mover", task: "Initial" }, 30);
    const reporter1 = numberValue(created["reporterId"]);
    await h.step(reporter1);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter1);

    const moved = await h.runs(
      "continue",
      30,
      { prompt: "Move and switch", cwd: "/work/c", model: "vendor/child:high", readOnly: true },
      31,
    );
    const reporter2 = numberValue(moved["reporterId"]);
    await h.step(reporter2); // move (intent + place) -> checkpoints dispatch with hostSync
    const admissionsBefore = h.admissions.length;

    // First dispatch attempt fails during syncChildModel before admitting the prompt.
    await assert.rejects(() => h.step(reporter2), /worker stopped before sync completed/);
    assert.equal(h.admissions.length, admissionsBefore);
    assert.equal(record(h.tasks.get(reporter2)?.state["checkpoint"])["phase"], "dispatch");
    assert.ok(record(h.tasks.get(reporter2)?.state["checkpoint"])["hostSync"] !== undefined);

    // Recovery re-runs dispatch: syncChildModel succeeds before admitting the prompt, then prompt is admitted.
    await h.step(reporter2);
    assert.deepEqual(events, ["sync:child:5", "sync:child:5"]);
    assert.equal(h.admissions.length, admissionsBefore + 1);
  },
);

nodeTest(
  "replaying a superseded continuation or delegate does not push stale host settings to Roam",
  async () => {
    const registrations: Array<{ runId: number; tools?: readonly string[] | undefined }> = [];
    const syncs: Array<{ conversationId: number; tools?: readonly string[] | undefined }> = [];
    const h = memory(
      {
        registerChild: async (reg) => {
          registrations.push({ runId: reg.runId, tools: reg.tools });
        },
        syncChildModel: async (change) => {
          syncs.push({ conversationId: change.conversationId, tools: change.tools });
        },
      },
      {
        parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "medium" },
      },
    );
    const created = await h.call("delegate", { name: "runner", task: "One", readOnly: true }, 40);
    const reporter1 = numberValue(created["reporterId"]);
    await h.step(reporter1);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter1);

    const cont1 = await h.runs("continue", 40, { prompt: "Writable", readOnly: false }, 41);
    const reporter2 = numberValue(cont1["reporterId"]);
    await h.step(reporter2);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter2);

    const cont2 = await h.runs("continue", 41, { prompt: "Read-only again", readOnly: true }, 42);
    const reporter3 = numberValue(cont2["reporterId"]);
    await h.step(reporter3);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter3);

    const regsBefore = registrations.length;
    const syncsBefore = syncs.length;
    // Replaying the superseded delegate (40) or superseded continuation (41) returns historical receipts without pushing stale host settings.
    const replayedDelegate = await h.call(
      "delegate",
      { name: "runner", task: "One", readOnly: true },
      40,
    );
    assert.equal(replayedDelegate["runId"], 40);
    const replayedCont1 = await h.runs("continue", 40, { prompt: "Writable", readOnly: false }, 41);
    assert.equal(replayedCont1["runId"], 41);
    assert.equal(registrations.length, regsBefore);
    assert.equal(syncs.length, syncsBefore);

    // Replaying the latest continuation (42) still syncs idempotently.
    await h.runs("continue", 41, { prompt: "Read-only again", readOnly: true }, 42);
    assert.equal(syncs.length, syncsBefore + 1);
  },
);
