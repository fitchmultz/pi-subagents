import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { test as nodeTest } from "node:test";
import type { Doc } from "../../src/durable/index.ts";
import { modelRef } from "../../src/durable/state.ts";
import { INSPECT_MAX_BYTES } from "../../src/shared/inspect-limit.ts";
import { json, numberValue, record, records, text, textAt } from "../support/assertions.ts";
import { invoke, memory } from "../support/durable-engine-memory.ts";

nodeTest(
  "atomic fork and task identity, child authority, UTF-8 paging, and settled continuation",
  async () => {
    const h = memory({ mainOnlyTools: ["private"] });
    h.doc(h.live, 1).run = { first: 7, inputs: [] };
    for (const id of [2, 5, 7, 9]) {
      h.entries.push({ id, conversationId: 1, kind: "pi.user" });
    }
    const args = {
      task: "inspect",
      name: "main",
      context: "fork",
      model: "vendor/family/name",
      thinking: "high",
      readOnly: true,
      cwd: "/work",
    };
    const first = await h.call("delegate", args, 12);
    assert.deepEqual(await h.call("delegate", args, 12), first);
    const second = await h.call("delegate", { ...args, forkEntryId: 2 }, 13);
    assert.notEqual(first["conversationId"], second["conversationId"]);
    assert.deepEqual(h.forks, [5, 2]);
    assert.equal(h.tasks.size, 4);
    assert.equal(h.admissions.length, 0);
    const child = numberValue(first["conversationId"]);
    assert.equal(h.owners.get(child)?.taskId, first["anchorId"]);
    const change = h.config.get(child);
    assert.ok(change);
    assert.deepEqual(change.model, { provider: "vendor", modelId: "family/name" });
    assert.equal(change.thinkingLevel, "high");
    assert.equal(change.cwd, "/work");
    assert.deepEqual(
      change.extensions?.map((t) => t.name),
      ["base", "fitchmultz.subagents"],
    );
    assert.deepEqual(
      change.tools?.map((t) => t.name),
      ["intercom", "read", "nested", "deferred"],
    );
    assert.deepEqual(
      change.modelTools?.map((t) => t.name),
      ["intercom", "read"],
    );
    await assert.rejects(h.call("delegate", args, 14, child), /main conversation/);
    const gate = h.hook("pi.tool")?.beforeTool;
    assert.ok(gate);
    for (const name of [
      "edit",
      "write",
      "replace_text",
      "write_files",
      "apply_patch",
      "delegate",
      "agent_runs",
      "notes",
    ]) {
      for (const parent of [undefined, { taskId: 17, callId: "nested" }]) {
        assert.ok(
          record(
            await invoke(gate, { name, arguments: { op: "append" }, parent }, h.api(15, child), {}),
          )["block"] !== undefined,
        );
      }
    }
    assert.equal(
      await invoke(gate, { name: "notes", arguments: { op: "list" } }, h.api(15, child), {}),
      undefined,
    );
    assert.equal((await h.step(numberValue(first["anchorId"])))["status"], "terminal");
    const reporter = numberValue(first["reporterId"]);
    const waiting = await h.step(reporter);
    assert.equal(waiting["status"], "sleeping");
    assert.deepEqual(
      records(waiting["signals"]).map((s) => s["key"]),
      ["settled", "stop"],
    );
    const input = h.admissions.at(0);
    assert.ok(input);
    assert.equal(input.draft.requestId, `fitchmultz.subagents:input:${reporter}`);
    assert.deepEqual(input.draft.notify, { taskId: reporter, key: "settled" });
    h.settle(input.id, "a🪴b");
    await h.step(reporter);
    const notice = h.admissions.at(-1)?.draft;
    assert.ok(notice);
    assert.equal(notice.requestId, `fitchmultz.subagents:report:${reporter}`);
    assert.equal(notice.whenBusy, "steer");
    assert.equal(notice.onAbort, "keep");
    assert.equal(notice.content, "Subagent main (run 12) answered: a🪴b");
    const page = await h.runs("inspect", 12, { offset: 1, endOffset: 5 });
    assert.equal(page["text"], "🪴");
    assert.equal(page["length"], 6);
    const tiny = await h.runs("inspect", 12, { offset: 1, length: 1 });
    assert.deepEqual(
      [tiny["text"], tiny["offset"], tiny["endOffset"], tiny["length"]],
      ["🪴", 1, 5, 6],
    );
    assert.equal(
      (await h.runs("inspect", 12, { offset: tiny["endOffset"], length: 1 }))["text"],
      "b",
    );
    assert.equal(records((await h.runs("unhandled", 12))["runs"]).length, 1);
    const resumed = await h.runs("continue", 12, { prompt: "fix", readOnly: false }, 16);
    assert.equal(resumed["conversationId"], child);
    assert.equal(resumed["predecessor"], 12);
    assert.equal((await h.runs("inspect", 12))["successor"], 16);
    assert.deepEqual((await h.runs("unhandled", 12))["runs"], []);
    assert.deepEqual(
      h.config.get(child)?.tools?.map((t) => t.name),
      ["intercom", "read", "write", "edit", "apply_patch", "nested", "deferred"],
    );
    assert.deepEqual(
      h.config.get(child)?.modelTools?.map((t) => t.name),
      ["intercom", "read", "write", "edit"],
    );
  },
);

nodeTest("completion previews stop at a UTF-8 boundary and inspect reads the rest", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "report", name: "writer" }, 7);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const prefix = `${"x".repeat(32_765)}é`;
  const answer = `${prefix}🪴done`;
  h.settle(numberValue(h.admissions[0]?.id), answer);
  await h.step(reporter);
  const notice = text(h.admissions.at(-1)?.draft.content);
  const header = "Subagent writer (run 7) answered: ";
  assert.equal(
    notice,
    `${header}${prefix}\n[Truncated: bytes 0-32766 of 32775; continue with agent_runs inspect runId=7 offset=32767]`,
  );
  const preview = notice.slice(header.length, notice.indexOf("\n"));
  const rest = await h.runs("inspect", 7, { offset: 32_767 });
  assert.equal(preview + text(rest["text"]), answer);
});

nodeTest("delegation and continuation select effort for the actual target model", async () => {
  let adapterPresent = true;
  const h = memory(
    {
      modelThinkingLevel: (_provider, model) =>
        model === "target" || model === "shared-default" ? "high" : undefined,
      hostAdapters: () =>
        adapterPresent
          ? {
              modelThinkingLevel: (_provider, model) => (model === "target" ? "low" : undefined),
            }
          : undefined,
    },
    {
      parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "xhigh" },
      models: {
        getModel: (_provider, model) =>
          ["parent", "target", "chat", "other", "shared-default", "literal:high"].includes(model)
            ? { reasoning: model !== "chat" }
            : undefined,
      },
    },
  );
  let first: Record<string, unknown> | undefined;
  for (const [spec, thinking, expectedModel, expectedThinking] of [
    [undefined, undefined, "parent", "xhigh"],
    ["vendor/parent", undefined, "parent", "xhigh"],
    ["vendor/target", undefined, "target", "low"],
    ["vendor/target:max", undefined, "target", "max"],
    ["vendor/parent:off", undefined, "parent", "off"],
    ["vendor/target", "high", "target", "high"],
    ["vendor/other", undefined, "other", "medium"],
    ["vendor/shared-default", undefined, "shared-default", "high"],
    ["vendor/chat", undefined, "chat", "off"],
    ["vendor/literal:high", undefined, "literal:high", "medium"],
  ] as const) {
    const run = await h.call("delegate", {
      task: "Review",
      ...(spec === undefined ? {} : { model: spec }),
      ...(thinking === undefined ? {} : { thinking }),
    });
    first ??= run;
    const change = h.config.get(numberValue(run["conversationId"]));
    assert.deepEqual(change?.model, { provider: "vendor", modelId: expectedModel });
    assert.equal(change.thinkingLevel, expectedThinking);
  }
  await assert.rejects(
    h.call("delegate", { task: "Review", model: "vendor/target:high", thinking: "low" }),
    /thinking conflicts with the model's thinking suffix/u,
  );
  assert.ok(first);
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  await h.step(reporter);
  h.settle(numberValue(h.admissions.at(-1)?.id), "Done");
  await h.step(reporter);
  const next = await h.runs("continue", numberValue(first["runId"]), {
    prompt: "Review again",
    model: "vendor/target",
  });
  assert.deepEqual(h.config.get(child)?.model, { provider: "vendor", modelId: "target" });
  assert.equal(h.config.get(child)?.thinkingLevel, "low");
  assert.equal((await h.runs("inspect", numberValue(next["runId"])))["rootId"], first["runId"]);
  adapterPresent = false;
  const fallback = await h.call("delegate", { task: "Review", model: "vendor/target" });
  assert.equal(h.config.get(numberValue(fallback["conversationId"]))?.thinkingLevel, "high");
});

nodeTest(
  "host model admission finishes before delegate and continue configure the child",
  async () => {
    const loaded = new Set<string>();
    const attempts: string[] = [];
    const inherited: Array<number | undefined> = [];
    const provider = "01a2c343-26c5-7510-9e5b-954d010a969f";
    let blocked = false;
    const h = memory(
      {
        async resolveModel(requested) {
          attempts.push(`${requested.provider}/${requested.modelId}`);
          await Promise.resolve();
          if (blocked) {
            throw new Error("Provider does not grant Use");
          }
          const modelId = requested.modelId === "first:low" ? "first" : requested.modelId;
          const model = { provider, modelId };
          loaded.add(modelId);
          return {
            model,
            ...(requested.modelId === "first:low" ? { suffix: "low" } : {}),
            target: { reasoning: true },
          };
        },
        prepareModels(id) {
          inherited.push(id);
          return Promise.resolve();
        },
      },
      {
        models: {
          getModel: (owner, id) =>
            owner === provider && loaded.has(id) ? { reasoning: true } : undefined,
        },
      },
    );
    const input = { task: "Review", model: "google/first:low" };
    const first = await h.call("delegate", input, 1);
    const child = numberValue(first["conversationId"]);
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "first" });
    assert.equal(h.config.get(child)?.thinkingLevel, "low");
    assert.deepEqual([...loaded], ["first"]);

    blocked = true;
    const replay = await h.call("delegate", input, 1);
    assert.equal(replay["runId"], first["runId"]);
    assert.deepEqual(attempts, ["google/first:low"]);
    await assert.rejects(
      h.call("delegate", { task: "Refused", model: "google/not-offered" }),
      /does not grant Use/u,
    );
    assert.deepEqual(
      [...h.config.keys()].filter((id) => id !== 1),
      [child],
    );

    const reporter = numberValue(first["reporterId"]);
    await h.step(reporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "Done");
    await h.step(reporter);
    await assert.rejects(
      h.runs("continue", numberValue(first["runId"]), {
        prompt: "Try again",
        model: "google/second",
      }),
      /does not grant Use/u,
    );
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "first" });

    blocked = false;
    const second = await h.runs("continue", numberValue(first["runId"]), {
      prompt: "Try again",
      model: `${provider}/second`,
    });
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "second" });
    assert.deepEqual([...loaded], ["first", "second"]);
    const nextReporter = numberValue(second["reporterId"]);
    await h.step(nextReporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "Done again");
    await h.step(nextReporter);
    await h.runs("continue", numberValue(second["runId"]), { prompt: "Keep the model" });
    assert.deepEqual(inherited, [undefined, undefined, child]);
  },
);

nodeTest("active and settled run snapshots use the harness clock and owned entries", async () => {
  const h = memory(
    {},
    {
      parent: { model: { provider: "vendor", modelId: "parent" }, thinkingLevel: "high" },
    },
  );
  const run = await h.call("delegate", { task: "Review", cwd: "/work" }, 1);
  const child = numberValue(run["conversationId"]);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const submissionId = numberValue(h.admissions.at(-1)?.id);
  const submission = h.submissions.get(submissionId);
  assert.ok(submission);
  submission.entry = h.addEntry({ conversationId: child, kind: "pi.user" });
  h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "toolCall" }] }],
  });
  h.addEntry({ conversationId: child, kind: "pi.compaction" });
  h.advanceClock(240);
  const active = await h.runs("inspect", 1);
  assert.equal(active["elapsedMs"], 240);
  assert.equal(active["cwd"], "/work");
  assert.equal(active["model"], "vendor/parent");
  assert.equal(active["thinking"], "high");
  assert.equal(active["context"], "fresh");
  assert.equal(active["rootId"], 1);
  assert.equal(active["turns"], 1);
  assert.equal(active["compactions"], 1);
  assert.equal(
    records((await h.call("agent_runs", { action: "list" }))["runs"])[0]?.["elapsedMs"],
    240,
  );
  h.advanceClock(130);
  h.settle(submissionId, "Done");
  await h.step(reporter);
  h.advanceClock(750);
  const settled = await h.runs("inspect", 1);
  assert.equal(settled["elapsedMs"], 370);
  assert.equal(settled["turns"], 2);
  assert.equal(settled["compactions"], 1);
});

nodeTest("inspect caps the model reply at 50 KiB and resumes at a UTF-8 boundary", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "Review" }, 1);
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const answer = '\u0000🌱"'.repeat(6_000);
  h.settle(numberValue(h.admissions.at(-1)?.id), answer);
  await h.step(reporter);
  let offset = 0;
  let reconstructed = "";
  while (offset < Buffer.byteLength(answer)) {
    const { output, rawOutput } = await h.execution("agent_runs", {
      action: "inspect",
      id: "1",
      offset,
      length: 100_000,
    });
    assert.ok(Buffer.byteLength(rawOutput) <= 50 * 1024);
    assert.equal(output["offset"], offset);
    reconstructed += text(output["text"]);
    const end = numberValue(output["endOffset"]);
    assert.ok(end > offset);
    const truncated = end < Buffer.byteLength(answer);
    assert.equal(output["truncated"], truncated);
    if (truncated) {
      assert.equal(output["nextOffset"], end);
      assert.match(
        text(output["guidance"]),
        new RegExp(`agent_runs inspect runId=1 offset=${end}\\b`),
      );
    } else {
      assert.equal("nextOffset" in output, false);
      assert.equal("guidance" in output, false);
    }
    offset = end;
  }
  assert.equal(reconstructed, answer);
});

nodeTest("run pages stay compact and omit retired saved metadata", async () => {
  const h = memory();
  const run = await h.call(
    "delegate",
    {
      task: "Review",
      name: "Editor",
      model: "vendor/editor:low",
      cwd: "/work",
      readOnly: true,
    },
    1,
  );
  const reporter = numberValue(run["reporterId"]);
  await h.step(reporter);
  const primary = numberValue(h.admissions.at(-1)?.id);
  const group = h.doc(
    { definition: { kind: "fitchmultz.subagents.group", initial: () => ({}) } },
    1,
  );
  const saved = record(record(group["runs"])["1"]);
  saved["changedFiles"] = Array.from(
    { length: 900 },
    (_, index) =>
      `packages/agent-runtime/src/features/generated-configuration/schema-variants/model-${index}.ts`,
  );
  const retired = {
    checkpoint: { stage: "retired" },
    importedMetadata: { privateBody: "Old extension data" },
  };
  Object.assign(saved, retired);
  h.advanceClock(75);

  async function compactRow(action: "list" | "unhandled") {
    const page = await h.execution("agent_runs", { action });
    const bytes = Buffer.byteLength(page.rawOutput);
    assert.ok(bytes < 1024, `${action} returned ${bytes} bytes for one run`);
    assert.deepEqual(page.subject(), { action, total: 1 });
    const [row] = records(page.output["runs"]);
    assert.ok(row);
    for (const key of ["changedFiles", ...Object.keys(retired)]) {
      assert.equal(key in row, false);
    }
    assert.equal(row["runId"], 1);
    assert.equal(row["model"], "vendor/editor");
    assert.equal(row["cwd"], "/work");
    assert.equal(row["handled"], false);
    assert.equal(row["changedFileCount"], 900);
    return row;
  }
  const running = await compactRow("list");
  assert.equal(running["status"], "running");
  assert.equal(running["elapsedMs"], 75);

  const { output, rawOutput } = await h.execution("agent_runs", { action: "inspect", runId: 1 });
  assert.ok(Buffer.byteLength(rawOutput) <= 50 * 1024);
  assert.equal(output["metadataTruncated"], true);
  assert.equal(output["changedFiles"], undefined);
  for (const key of Object.keys(retired)) {
    assert.equal(key in output, false);
  }
  assert.deepEqual(
    [
      output["name"],
      output["model"],
      output["cwd"],
      output["thinking"],
      output["elapsedMs"],
      output["readOnly"],
      output["handled"],
      output["rootId"],
      output["context"],
      output["anchorId"],
      output["reporterId"],
    ],
    [
      "Editor",
      "vendor/editor",
      "/work",
      "low",
      75,
      true,
      false,
      1,
      "fresh",
      run["anchorId"],
      run["reporterId"],
    ],
  );

  h.settle(primary, "Done");
  await h.step(reporter);
  const settled = await compactRow("unhandled");
  assert.equal(settled["status"], "answered");
});

nodeTest("inspect works in a Durable host without Node's Buffer global", async () => {
  const h = memory();
  await h.call("delegate", { task: "Review" }, 1);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
  assert.ok(descriptor);
  assert.equal(Reflect.deleteProperty(globalThis, "Buffer"), true);
  try {
    assert.equal((await h.runs("inspect", 1))["runId"], 1);
  } finally {
    Object.defineProperty(globalThis, "Buffer", descriptor);
  }
});

nodeTest(
  "handled batches validate every run, deduplicate IDs, and replay the receipt",
  async () => {
    const h = memory();
    for (const id of [1, 2, 3]) {
      const run = await h.call("delegate", { task: `Task ${id}` }, id);
      if (id === 3) {
        continue;
      }
      const reporter = numberValue(run["reporterId"]);
      await h.step(reporter);
      h.settle(numberValue(h.admissions.at(-1)?.id), "done");
      await h.step(reporter);
    }
    const handle = (ids: string[], taskId?: number) =>
      h.call("agent_runs", { action: "handled", ids }, taskId);
    await assert.rejects(handle(["1", "3"]), /Run 3 has not settled/u);
    assert.equal((await h.runs("inspect", 1))["handled"], false);
    await assert.rejects(handle([]), /non-empty ids/u);
    await assert.rejects(
      h.call("agent_runs", { action: "handled", runId: 1, ids: ["2"] }),
      /Pass runId, id, or/u,
    );
    const ids = ["2", "1", "2"];
    const receipt = { ids: ["2", "1"], handled: true };
    assert.deepEqual(await handle(ids, 20), receipt);
    assert.deepEqual(await handle(ids, 20), receipt);
    assert.deepEqual(
      (await h.call("agent_runs", { action: "unhandled", length: 100_000 }))["runs"],
      [],
    );
    assert.deepEqual(await h.call("agent_runs", { action: "handled", id: "1" }), {
      runId: 1,
      handled: true,
    });
  },
);

nodeTest("list and unhandled page matching runs without gaps or duplicates", async () => {
  const h = memory();
  const ids = Array.from({ length: 54 }, (_, index) => index + 1);
  for (const id of ids) {
    const run = await h.call("delegate", { task: "report" }, id);
    if (id === 2) {
      continue;
    }
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter);
  }
  await h.runs("handled", 1);
  for (const action of ["list", "unhandled"]) {
    const expected =
      action === "list" ? [2, ...ids.filter((id) => id !== 2).reverse()] : ids.slice(2).reverse();
    const first = await h.call("agent_runs", { action });
    assert.equal(first["offset"], 0);
    assert.equal(first["total"], expected.length);
    assert.equal(first["nextOffset"], 50);
    assert.deepEqual(
      records(first["runs"]).map((run) => run["runId"]),
      expected.slice(0, 50),
    );
    const second = await h.call("agent_runs", { action, offset: first["nextOffset"], length: 1 });
    assert.equal(second["offset"], 50);
    assert.equal(second["nextOffset"], 51);
    assert.deepEqual(
      records(second["runs"]).map((run) => run["runId"]),
      expected.slice(50, 51),
    );
    const last = await h.call("agent_runs", { action, offset: second["nextOffset"], length: 4 });
    assert.equal(last["offset"], 51);
    assert.equal(last["total"], expected.length);
    assert.equal("nextOffset" in last, false);
    assert.deepEqual(
      records(last["runs"]).map((run) => run["runId"]),
      expected.slice(51),
    );
  }
});

nodeTest(
  "IMP-037: invalid delegate and continue calls reject before side-effectful resolveModel, prepareModels, and hostLocation.prepare",
  async () => {
    const calls: string[] = [];
    const h = memory({
      locationPolicy: "host-adapter",
      resolveModel: async (ref) => {
        calls.push(`resolveModel:${ref.provider}/${ref.modelId}`);
        return { model: ref };
      },
      prepareModels: async () => {
        calls.push("prepareModels");
      },
      hostLocation: {
        prepare: async ({ cwd }) => {
          calls.push(`prepare:${cwd}`);
          return { cwd };
        },
        apply: async () => undefined,
      },
    });

    const first = await h.call("delegate", { task: "run 1", name: "worker" }, 1);
    await h.step(numberValue(first["reporterId"]));
    h.settle(numberValue(h.admissions[0]?.id), "done");
    await h.step(numberValue(first["reporterId"]));
    const second = await h.runs("continue", 1, { prompt: "run 2" }, 2);
    calls.length = 0;

    // 1) Continue without runId
    await assert.rejects(
      h.call("agent_runs", { action: "continue", prompt: "hi", model: "a/b", cwd: "/tmp" }, 3),
      /runId is required/,
    );
    // 2) Continue without prompt
    await assert.rejects(
      h.call("agent_runs", { action: "continue", runId: 2, model: "a/b", cwd: "/tmp" }, 4),
      /Continue requires a prompt/,
    );
    // 3) Continue with unknown runId
    await assert.rejects(
      h.call(
        "agent_runs",
        { action: "continue", runId: 999, prompt: "hi", model: "a/b", cwd: "/tmp" },
        5,
      ),
      /Unknown runId 999/,
    );
    // 4) Continue on superseded runId
    await assert.rejects(
      h.call(
        "agent_runs",
        { action: "continue", runId: 1, prompt: "hi", model: "a/b", cwd: "/tmp" },
        6,
      ),
      /superseded by run 2/,
    );
    // 5) Delegate with forkEntryId + context: "fresh"
    await assert.rejects(
      h.call(
        "delegate",
        { task: "bad", context: "fresh", forkEntryId: 1, model: "a/b", cwd: "/tmp" },
        7,
      ),
      /forkEntryId needs fork context/,
    );
    assert.deepEqual(calls, []);

    // 6) Replay of the already-committed continue (taskId 2, where prior.successor === 2) still succeeds without side effects
    const replayed = await h.runs("continue", 1, { prompt: "run 2" }, 2);
    assert.equal(replayed["runId"], second["runId"]);
    assert.deepEqual(calls, []);

    // 7) inherit-only host rejects cwd before resolveModel/prepareModels
    const inheritCalls: string[] = [];
    const inherit = memory({
      locationPolicy: "inherit-only",
      resolveModel: async (ref) => {
        inheritCalls.push(`resolveModel:${ref.provider}/${ref.modelId}`);
        return { model: ref };
      },
      prepareModels: async () => {
        inheritCalls.push("prepareModels");
      },
    });
    await assert.rejects(
      inherit.call("delegate", { task: "bad", cwd: "/elsewhere", model: "a/b" }, 1),
      /inherits its location/,
    );
    assert.deepEqual(inheritCalls, []);
  },
);

nodeTest(
  "IMP-039 & IMP-040: inspect formats outside commit with tight upper bound, status skips commit, and modelRef avoids duplicate getModel",
  async () => {
    // 1) Inspect preserves exact byte bounds on escaped payload and short remaining tail, including remaining === 0 with huge metadata
    const h = memory();
    const run = await h.call("delegate", { task: "heavy", name: "inspector" }, 1);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    const bigText = '"'.repeat(40_000);
    h.settle(numberValue(h.admissions[0]?.id), bigText);
    await h.step(reporter);

    const firstPage = await h.execution("agent_runs", { action: "inspect", runId: 1 });
    assert.ok(new TextEncoder().encode(firstPage.rawOutput).length <= INSPECT_MAX_BYTES);
    assert.equal(firstPage.output["truncated"], true);
    const nextOffset = numberValue(firstPage.output["nextOffset"]);
    assert.ok(nextOffset > 0 && nextOffset < bigText.length);

    // Inspect a tiny tail slice where remaining < length
    const tail = await h.execution("agent_runs", {
      action: "inspect",
      runId: 1,
      offset: bigText.length - 10,
    });
    assert.equal(tail.output["text"], '"'.repeat(10));
    assert.equal(tail.output["truncated"], false);
    assert.ok(new TextEncoder().encode(tail.rawOutput).length <= INSPECT_MAX_BYTES);

    // Inspect validates/pages outside api.commit (commit resolves before Invalid byte range throws)
    const runsTool = h.extension.tools.find((item) => item.name === "agent_runs");
    assert.ok(runsTool);
    const baseRunsApi = h.api(90, 1);
    let inspectCommitCompleted = false;
    await assert.rejects(
      async () =>
        invoke(
          runsTool.execute,
          { action: "inspect", runId: 1, offset: bigText.length + 10 },
          {
            ...baseRunsApi,
            commit: async (change: unknown) => {
              const value = await baseRunsApi.commit(change);
              inspectCommitCompleted = true;
              return value;
            },
          },
          {},
        ),
      /Invalid byte range/,
    );
    assert.equal(inspectCommitCompleted, true);

    // 2) Local intercom status skips api.commit and group snapshot completely
    const intercomTool = h.extension.tools.find((item) => item.name === "intercom");
    assert.ok(intercomTool);
    const baseIntercomApi = h.api(91, 1);
    const snapshottedKinds: string[] = [];
    const statusResult = record(
      await invoke(
        intercomTool.execute,
        { action: "status" },
        {
          ...baseIntercomApi,
          snapshot: (token: Doc<object>, id: number) => {
            snapshottedKinds.push(token.definition.kind);
            return baseIntercomApi.snapshot(token, id);
          },
          commit: async () => {
            throw new Error("commit should not run for local status");
          },
        },
        {},
      ),
    );
    assert.deepEqual(json(textAt(statusResult["output"])), {
      conversationId: 1,
      parentId: 1,
      externalTransport: false,
    });
    assert.equal(record(statusResult["details"])["status"], "local");
    assert.deepEqual(snapshottedKinds, ["fitchmultz.subagents.member"]);

    // 3) modelRef calls catalog.getModel only once when suffix is absent and model is missing
    let getModelCalls = 0;
    const resolved = modelRef(
      { provider: "openai", modelId: "unknown-model" },
      {
        getModel: () => {
          getModelCalls += 1;
          return;
        },
      },
    );
    assert.deepEqual(resolved, {
      model: { provider: "openai", modelId: "unknown-model" },
      suffix: undefined,
      target: undefined,
    });
    assert.equal(getModelCalls, 1);
  },
);

nodeTest("B7a-08: controls and intercom reject misplaced action-specific arguments", async () => {
  const h = memory({
    externalTransport: {
      send: async () => ({ ok: true }),
      list: async () => ({ peers: [] }),
      claim: async () => ({ ok: true }),
    },
  });
  for (const extra of [
    { prompt: "hi" },
    { model: "a/b" },
    { thinking: "high" },
    { readOnly: true },
    { cwd: "/tmp" },
  ]) {
    await assert.rejects(
      h.call("agent_runs", { action: "list", ...extra }),
      /only supported with action: "continue"/,
    );
  }

  await assert.rejects(
    h.call("intercom", { action: "claim", to: "main", workingOn: "x" }),
    /not valid for claim/,
  );
  await assert.rejects(
    h.call("intercom", {
      action: "claim",
      external: true,
      attachments: [],
      workingOn: "x",
    }),
    /not valid for claim/,
  );
  await assert.rejects(
    h.call("intercom", { action: "list", external: true, exact: true }),
    /only valid for send/,
  );
  await assert.rejects(
    h.call("intercom", { action: "list", external: true, attachments: [] }),
    /only valid for send/,
  );
  await assert.rejects(h.call("intercom", { action: "list", offset: 0 }), /only valid for last/);
  await assert.rejects(
    h.call("intercom", { action: "send", to: "main", message: "hi", limit: 10 }),
    /only valid for last/,
  );
  await assert.rejects(
    h.call("intercom", { action: "send", to: "main", message: "hi", entryId: 1 }),
    /only valid for last/,
  );
});

nodeTest(
  "B7a-09: controlRunId and markHandled reject unsafe integers above MAX_SAFE_INTEGER",
  async () => {
    const h = memory();
    const unsafeStr = "9007199254740993";
    await assert.rejects(
      h.call("agent_runs", { action: "inspect", id: unsafeStr }),
      /exceeds safe integer range/,
    );
    await assert.rejects(
      h.call("agent_runs", { action: "handled", ids: [unsafeStr] }),
      /exceeds safe integer range/,
    );
    const runsTool = h.extension.tools.find((item) => item.name === "agent_runs");
    assert.ok(runsTool);
    await assert.rejects(
      async () =>
        invoke(
          runsTool.execute,
          { action: "inspect", runId: Number.MAX_SAFE_INTEGER + 1 },
          h.api(50, 1),
          {},
        ),
      /safe positive integer/,
    );
  },
);

nodeTest(
  "B7a-12: inspect truncation guidance preserves caller endOffset when not reached",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "emit" }, 1);
    const reporter = numberValue(run["reporterId"]);
    await h.step(reporter);
    h.settle(numberValue(h.admissions[0]?.id), "abcdefghij");
    await h.step(reporter);

    const partial = await h.execution("agent_runs", {
      action: "inspect",
      runId: 1,
      offset: 0,
      endOffset: 8,
      length: 3,
    });
    assert.equal(partial.output["endOffset"], 3);
    assert.match(text(partial.details["guidance"]), /offset=3 endOffset=8\./);

    const atEnd = await h.execution("agent_runs", {
      action: "inspect",
      runId: 1,
      offset: 0,
      endOffset: 3,
      length: 5,
    });
    assert.equal(atEnd.output["endOffset"], 3);
    assert.doesNotMatch(text(atEnd.details["guidance"]), /endOffset=/);
  },
);
