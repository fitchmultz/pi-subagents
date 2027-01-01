import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve, sep } from "node:path";
import { test as nodeTest } from "node:test";
import {
  createSubagentsDurableExtension,
  loadSubagentsDurableExtension,
  negotiateSubagentsComposition,
  SUBAGENTS_PEER_PROTOCOL,
  validateSubagentsPeerCapabilities,
} from "../../src/durable/index.ts";
import { noticeDraft } from "../../src/durable/reporter.ts";
import type { Run } from "../../src/durable/state.ts";
import { numberValue, record, text, textAt } from "../support/assertions.ts";
import { invoke, memory } from "../support/durable-engine-memory.ts";

const protocol = SUBAGENTS_PEER_PROTOCOL;
nodeTest("Roam cannot load a standalone Durable instance", async () => {
  await assert.rejects(async () => {
    await invoke(loadSubagentsDurableExtension, { host: "roam" });
  }, /inject.*worker/i);
});
nodeTest("Durable stays host-injected and separate from the Node Intercom client", () => {
  const dist = resolve(import.meta.dirname, "../../dist");
  for (const [entry, durable, forbidden] of [
    ["durable/index.js", true, ["intercom-client.js", "pi-intercom"]],
    ["intercom-client.js", false, ["durable"]],
  ] as const) {
    const queue = [resolve(dist, entry)];
    const seen = new Set<string>();
    for (const path of queue) {
      if (seen.has(path)) {
        continue;
      }
      seen.add(path);
      const source = readFileSync(path, "utf8");
      for (const [, imported] of source.matchAll(
        /\b(?:from\s+|import\s*\(?\s*)["']([^"']+)["']/g,
      )) {
        const target = text(imported);
        if (target.startsWith(".")) {
          const dependency = resolve(dirname(path), target);
          for (const from of forbidden) {
            const boundary = resolve(dist, from);
            assert.ok(
              dependency !== boundary && !dependency.startsWith(`${boundary}${sep}`),
              `${path} imports ${target}`,
            );
          }
          queue.push(dependency);
        } else if (durable) {
          assert.equal(target, "@earendil-works/pi-schema", `${path} imports ${target}`);
        } else {
          assert.doesNotMatch(target, /^@earendil-works\//, `${path} imports ${target}`);
        }
      }
    }
  }
});
nodeTest("peers explicitly negotiate host, tool-only mode, names, and location", () => {
  const base = negotiateSubagentsComposition({
    protocol,
    host: "coding-agent",
    toolHostOnly: true,
  });
  assert.equal(base.toolHostOnly, true);
  assert.deepEqual(base.toolNames, {
    delegate: "delegate",
    agentRuns: "agent_runs",
    intercom: "intercom",
  });
  const durable = negotiateSubagentsComposition({
    protocol,
    host: "durable",
    externalTransport: true,
  });
  assert.equal(durable.locationPolicy, "agent-cwd");
  assert.equal(durable.externalTransport, true);
  const roam = negotiateSubagentsComposition({ protocol, host: "roam", direct: false });
  assert.equal(roam.locationPolicy, "inherit-only");
  assert.equal(roam.direct, false);
  assert.equal(roam.mainToolScope, "main");
  assert.equal(roam.namespace?.name, "fitchmultz__subagents__tools");
  assert.deepEqual(roam.toolNames, {
    delegate: "fitchmultz__subagents__tools__delegate",
    agentRuns: "fitchmultz__subagents__tools__agent_runs",
    intercom: "fitchmultz__subagents__tools__intercom",
  });
  const namespace = { name: "other__agents", description: "Other agents" };
  const custom = negotiateSubagentsComposition({
    protocol,
    host: "roam",
    namespace,
    toolNames: { delegate: "other__agents__launch" },
  });
  assert.deepEqual(custom.toolNames, {
    delegate: "other__agents__launch",
    agentRuns: "other__agents__agent_runs",
    intercom: "other__agents__intercom",
  });
  const hyphenated = { ...namespace, name: "other-agents" };
  assert.throws(
    () => negotiateSubagentsComposition({ protocol, host: "roam", namespace: hyphenated }),
    TypeError,
  );
  for (const tool of ["delegate", "agentRuns", "intercom"]) {
    const toolNames = { [tool]: "other__agents__send-message" };
    assert.throws(
      () => negotiateSubagentsComposition({ protocol, host: "roam", namespace, toolNames }),
      TypeError,
    );
  }
  assert.equal(
    negotiateSubagentsComposition({
      protocol,
      host: "durable",
      toolNames: { intercom: "send-message" },
    }).toolNames.intercom,
    "send-message",
  );
  for (const name of ["pi", "earendil", "mcp", "pi__tools", "earendil__tools", "mcp__tools"]) {
    assert.throws(
      () =>
        negotiateSubagentsComposition({
          protocol,
          host: "roam",
          namespace: { ...namespace, name },
        }),
      /Reserved Roam/,
    );
  }
  for (const toolNames of [
    { delegate: "delegate" },
    { agentRuns: "agent_runs" },
    { intercom: "intercom" },
    { delegate: "other__agents__" },
    { intercom: "unrelated__intercom" },
  ]) {
    assert.throws(
      () => negotiateSubagentsComposition({ protocol, host: "roam", namespace, toolNames }),
      /namespace/,
    );
  }
  for (const invalid of [
    { host: "other" },
    { protocol: "v0" },
    { host: "roam", locationPolicy: "agent-cwd" },
    { toolNames: { delegate: "bad.name" } },
    { host: "roam", toolNames: { delegate: "pi__subagents__tools__list" } },
  ]) {
    assert.throws(() =>
      validateSubagentsPeerCapabilities({ protocol, host: "durable", ...invalid }),
    );
  }
  assert.throws(
    () =>
      negotiateSubagentsComposition({
        protocol,
        host: "durable",
        toolNames: { delegate: "intercom" },
      }),
    /Duplicate/,
  );
});

nodeTest(
  "presentation follows the original run through replay and continuation without changing JSON",
  async () => {
    const h = memory();
    const args = { task: "\n  Review   docs \nprivate context", readOnly: true };
    const first = await h.execution("delegate", args, 1);
    const child = numberValue(first.output["conversationId"]);
    const identity = { conversation: String(child), label: "Review docs" };
    assert.equal(first.output["name"], `agent-${child}`);
    assert.deepEqual(Object.keys(first.output).sort(), [
      "anchorId",
      "conversationId",
      "handled",
      "name",
      "readOnly",
      "reporterId",
      "runId",
      "status",
    ]);
    const replayed = await h.execution("delegate", args, 1);
    assert.deepEqual(replayed.output, first.output);
    assert.deepEqual(replayed.details, first.details);
    assert.deepEqual(first.details, {
      action: "delegate",
      ...identity,
      forked: false,
      readOnly: true,
    });
    assert.deepEqual(first.subject(), first.details);
    const manage = (action: string, taskId: number, extra: object = {}) =>
      h.execution("agent_runs", { action, runId: 1, ...extra }, taskId);
    const reporter = numberValue(first.output["reporterId"]);
    await h.step(reporter);
    const steer = await manage("continue", 2, { prompt: "private" });
    assert.equal(steer.details["status"], "steered");
    const stop = await manage("stop", 3);
    await h.step(reporter);
    const handled = await manage("handled", 4);
    const next = await manage("continue", 5, { prompt: "new task" });
    assert.equal(next.details["status"], "pending");
    assert.deepEqual((await h.execution("agent_runs", { action: "inspect", runId: 5 })).details, {
      action: "inspect",
      ...identity,
      status: "pending",
      offset: 0,
      endOffset: 0,
      length: 0,
      truncated: false,
    });
    for (const [action, id, original, params] of [
      ["continue", 2, steer, { prompt: "private" }],
      ["stop", 3, stop, {}],
      ["handled", 4, handled, {}],
    ] as const) {
      const replay = await manage(action, id, params);
      assert.deepEqual(replay.output, original.output);
      assert.deepEqual(replay.subject(), original.details);
      assert.equal(replay.details["label"], identity.label);
      assert.equal(replay.details["conversation"], identity.conversation);
    }
    const blank = await h.execution("delegate", { task: " \n " });
    assert.ok(!("label" in blank.details));
  },
);

nodeTest(
  "subjects keep identity within the escaped JSON budget and exclude private inputs and results",
  async () => {
    const h = memory();
    const name = '🪴"\\\u0001'.repeat(800);
    const first = await h.execution(
      "delegate",
      { task: "secret", name, model: `vendor/${name}` },
      1,
    );
    const subject = first.subject();
    assert.equal(subject["action"], "delegate");
    assert.equal(subject["conversation"], String(first.output["conversationId"]));
    assert.equal(first.details["label"], name);
    assert.equal(subject["label"], undefined);
    assert.equal(subject["model"], undefined);
    assert.ok(JSON.stringify(subject).length <= 1024);
    assert.doesNotMatch(JSON.stringify(subject), /secret/);
    const reporter = numberValue(first.output["reporterId"]);
    await h.step(reporter);
    h.settle(numberValue(h.admissions[0]?.id), "private answer");
    await h.step(reporter);
    const inspect = await h.execution("agent_runs", { action: "inspect", runId: 1 });
    assert.equal(inspect.details["text"], "private answer");
    assert.doesNotMatch(JSON.stringify(inspect.subject()), /private answer/);
    const peers = await h.execution("intercom", { action: "list", to: "Not a recipient" });
    assert.deepEqual(peers.details, { action: "list", status: "listed", count: 2 });
    assert.deepEqual(peers.subject(), { action: "list", status: "listed", count: 2 });

    const derived = await h.execution("delegate", { task: `\n  ${"🪴".repeat(2000)}\nsecret` });
    assert.equal(derived.details["label"], `${"🪴".repeat(95)}…`);
    assert.equal(derived.subject()["label"], derived.details["label"]);
    const tool = h.extension.tools.find(({ name: id }) => id === "delegate");
    const identity = { action: "delegate", conversation: "17", label: '🪴"\\' };
    const label = identity.label + "x".repeat(1024 - JSON.stringify(identity).length);
    const project = (value: string) =>
      record(
        invoke(
          tool?.subject,
          { task: "secret" },
          {
            details: { ...identity, label: value, model: "vendor/model" },
          },
        ),
      );
    const exact = project(label);
    assert.equal(JSON.stringify(exact).length, 1024);
    assert.deepEqual(exact, { ...identity, label });
    assert.equal(project(`${label}x`)["label"], undefined);
  },
);

nodeTest("input adapter separates drawn reports from protocol text", async () => {
  const h = memory({
    inputDraft: ({ text: body, ...notice }) => ({
      content: [{ type: "text", text: body }],
      entry: { kind: notice.kind, data: notice },
    }),
  });
  const first = await h.call(
    "delegate",
    { task: "Review", name: "Editor", model: "vendor/child" },
    1,
  );
  const child = numberValue(first["conversationId"]);
  const reporter = numberValue(first["reporterId"]);
  await h.step(reporter);
  const [initial] = h.admissions;
  assert.ok(initial);
  assert.deepEqual(initial.draft.entry, {
    kind: "pi.user",
    origin: { kind: "parent", name: "1" },
  });
  h.settle(numberValue(h.admissions[0]?.id), "**Done**");
  await h.step(reporter);
  const report = h.admissions.at(-1)?.draft;
  assert.ok(report);
  assert.deepEqual(report.entry?.origin, { kind: "agent", name: "Editor" });
  assert.deepEqual(report.entry.data, {
    kind: "report",
    label: "Editor",
    conversation: String(child),
    outcome: "answered",
    body: "**Done**",
    cwd: "/parent",
    model: "vendor/child",
  });
  assert.equal(report.onAbort, "keep");
  assert.equal(report.whenBusy, "steer");
  assert.equal(textAt(report.content), "Subagent Editor (runId 1) answered: **Done**");
  const next = await h.runs("continue", 1, { prompt: "Review the rest" }, 3);
  const secondReporter = numberValue(next["reporterId"]);
  await h.step(secondReporter);
  h.settle(numberValue(h.admissions.at(-1)?.id), "x".repeat(32_769));
  await h.step(secondReporter);
  const truncated = h.admissions.at(-1)?.draft;
  assert.match(textAt(truncated?.content), /agent_runs inspect runId=3 offset=32768/);
  assert.equal(record(truncated?.entry?.data)["body"], `${"x".repeat(32_768)}…`);
  let previous = numberValue(next["runId"]);
  for (const [reason, detail] of [
    ["model_error", "The provider stopped responding."],
    ["turn_limit", undefined],
  ] as const) {
    const retry = await h.runs("continue", previous, { prompt: "Try again" });
    const retryReporter = numberValue(retry["reporterId"]);
    await h.step(retryReporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), undefined, reason, detail);
    await h.step(retryReporter);
    const failure = record(h.admissions.at(-1)?.draft.entry?.data);
    assert.equal(failure["outcome"], "failed");
    assert.equal(failure["body"], "");
    assert.deepEqual(failure["failure"], detail === undefined ? { reason } : { reason, detail });
    previous = numberValue(retry["runId"]);
    assert.equal(
      (await h.runs("inspect", previous))["reason"],
      detail === undefined ? reason : `${reason}: ${detail}`,
    );
  }
});

nodeTest("Roam scope, explicit location adapters, and swapped tool names", async () => {
  const roam = memory({ host: "roam" });
  assert.deepEqual(
    roam.extension.tools.map(({ name, scope, direct }) => [name, scope, direct]),
    [
      ["fitchmultz__subagents__tools__delegate", "main", true],
      ["fitchmultz__subagents__tools__agent_runs", "main", true],
      ["fitchmultz__subagents__tools__intercom", undefined, true],
    ],
  );
  const started = await roam.call("fitchmultz__subagents__tools__delegate", { task: "go" });
  const change = roam.config.get(numberValue(started["conversationId"]));
  assert.ok(change);
  assert.equal("cwd" in change, false);
  assert.deepEqual(
    change.tools?.map((tool) => tool.name),
    [
      "fitchmultz__subagents__tools__intercom",
      "read",
      "write",
      "edit",
      "private",
      "apply_patch",
      "nested",
      "deferred",
    ],
  );
  await assert.rejects(
    roam.call("fitchmultz__subagents__tools__delegate", { task: "go", cwd: "/elsewhere" }),
    /inherits its location/,
  );
  const moved: string[] = [];
  const h = memory({
    locationPolicy: "host-adapter",
    moveLocation: (_tx, _id, cwd) => {
      moved.push(cwd);
    },
    toolNames: { delegate: "launch", agentRuns: "manage", intercom: "delegate" },
  });
  const run = await h.call("launch", { task: "hi", cwd: "/elsewhere" });
  assert.deepEqual(moved, ["/elsewhere"]);
  const child = numberValue(run["conversationId"]);
  assert.ok(h.config.get(child)?.tools?.some((t) => t.name === "delegate") === true);
  assert.equal(h.config.get(child)?.cwd, undefined);
  const before = h.hook("pi.tool")?.beforeTool;
  assert.equal(
    await invoke(before, { name: "delegate", arguments: {} }, h.api(3, child), {}),
    undefined,
  );
  assert.notEqual(
    await invoke(before, { name: "launch", arguments: {} }, h.api(3, child), {}),
    undefined,
  );
});

nodeTest("explicit undefined tool names are treated as absent", () => {
  const peer = validateSubagentsPeerCapabilities({
    protocol,
    host: "durable",
    toolNames: { delegate: undefined, intercom: "message" },
  });
  assert.deepEqual(peer.toolNames, { intercom: "message" });
  assert.deepEqual(negotiateSubagentsComposition(peer).toolNames, {
    delegate: "delegate",
    agentRuns: "agent_runs",
    intercom: "message",
  });
});

nodeTest("subjects derive labels from validated arguments when details are absent", () => {
  const h = memory();
  const delegateTool = h.extension.tools.find((tool) => tool.name === "delegate");
  assert.ok(delegateTool);
  assert.deepEqual(
    record(invoke(delegateTool.subject, { task: "secret\nmore", readOnly: true, model: "v/m" })),
    {
      action: "delegate",
      label: "secret",
      forked: false,
      readOnly: true,
      model: "v/m",
    },
  );
  const intercomTool = h.extension.tools.find((tool) => tool.name === "intercom");
  assert.ok(intercomTool);
  assert.deepEqual(
    record(invoke(intercomTool.subject, { action: "send", to: "Editor", message: "private" })),
    {
      action: "send",
      targetLabel: "Editor",
    },
  );
});

nodeTest("the factory rejects a worker namespace missing AgentDoc", () => {
  const noop = () => undefined;
  const host = {
    defineDoc: noop,
    defineExtension: noop,
    defineSignal: noop,
    defineTask: noop,
    defineTool: noop,
    configure: noop,
    section: noop,
    hook: noop,
    LiveDoc: {},
    InboxDoc: {},
    AssistantEntry: {},
    ToolTask: {},
    GenerationTask: {},
    SubmissionSettled: {},
  };
  assert.throws(() => invoke(createSubagentsDurableExtension, host), /Expected a Pi Durable host/);
});

nodeTest(
  "B7a-16: noticeDraft truncates oversized non-answered previews and failure.detail at UTF-8 boundaries",
  () => {
    const run: Run = {
      runId: 7,
      conversationId: 2,
      name: "worker",
      anchorId: 1,
      reporterId: 9,
      status: "failed",
      readOnly: false,
      handled: false,
    };
    const encoder = new TextEncoder();
    // Small detail preserved byte-identically
    const smallNotices: Record<string, unknown>[] = [];
    const smallDetail = "brief failure detail";
    const smallFallback = noticeDraft(
      run,
      "failed",
      smallDetail,
      { reason: "model_error", detail: smallDetail },
      "agent_runs",
      undefined,
    );
    noticeDraft(
      run,
      "failed",
      smallDetail,
      { reason: "model_error", detail: smallDetail },
      "agent_runs",
      (notice) => {
        smallNotices.push(notice);
        return { content: notice.text };
      },
    );
    assert.equal(record(smallNotices[0]?.["failure"])["detail"], smallDetail);
    assert.equal(smallFallback.type, "input");
    assert.equal(smallFallback.content, `Subagent worker (run 7) failed: ${smallDetail}`);

    // Oversized multi-byte UTF-8 preview & failure.detail truncated cleanly on UTF-8 boundary
    const huge = "🔥".repeat(10_000); // 40,000 UTF-8 bytes
    const bigNotices: Record<string, unknown>[] = [];
    const bigFallback = noticeDraft(
      run,
      "failed",
      huge,
      { reason: "model_error", detail: huge },
      "agent_runs",
      undefined,
    );
    noticeDraft(
      run,
      "failed",
      huge,
      { reason: "model_error", detail: huge },
      "agent_runs",
      (notice) => {
        bigNotices.push(notice);
        return { content: notice.text };
      },
    );
    const clippedDetail = text(record(bigNotices[0]?.["failure"])["detail"]);
    assert.ok(clippedDetail.endsWith("…"));
    assert.ok(clippedDetail.isWellFormed());
    assert.ok(encoder.encode(clippedDetail).length <= 32_768 + 3);
    assert.equal(bigFallback.type, "input");
    const fallbackText = text(bigFallback.content);
    assert.ok(fallbackText.endsWith("…"));
    assert.ok(encoder.encode(fallbackText).length <= 32_768 + 64);
  },
);
