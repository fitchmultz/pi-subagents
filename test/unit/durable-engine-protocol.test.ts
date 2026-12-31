import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { isHost } from "../../src/durable/core.ts";
import {
  loadSubagentsDurableExtension,
  negotiateSubagentsComposition,
  SUBAGENTS_PEER_PROTOCOL,
  validateSubagentsPeerCapabilities,
} from "../../src/durable/index.ts";
import { noticeDraft } from "../../src/durable/reporter.ts";
import { agentSettings, mutatingTool, type Run } from "../../src/durable/state.ts";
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
  const folder = resolve(dist, "durable");
  const files = readdirSync(folder).filter((name) => name.endsWith(".js"));
  assert.ok(files.includes("index.js"));
  const shared = new Set([
    "../shared/intercom-text.js",
    "../shared/utf16-page.js",
    "../shared/inspect-limit.js",
  ]);
  for (const file of [...files, ...shared]) {
    const source = readFileSync(resolve(folder, file), "utf8");
    assert.doesNotMatch(
      source,
      /node:|@earendil-works\/(?:pi-coding-agent|pi-roam|chord)|(?:from|import)\s*[("'\s]+@earendil-works\/pi-durable/,
    );
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
      assert.equal(shared.has(file), false, "shared helpers must stay dependency-free");
      if (specifier === "../shared/utf16-page.js" || specifier === "../shared/intercom-text.js") {
        assert.equal(file, "state.js");
      } else if (specifier === "../shared/inspect-limit.js") {
        assert.equal(file, "tool-core.js");
      } else {
        assert.match(text(specifier), /^(?:\.\/[^/]+\.js|@earendil-works\/pi-schema)$/);
      }
    }
  }
  const queue = [resolve(dist, "intercom-client.js")];
  const seen = new Set<string>();
  for (const path of queue) {
    if (seen.has(path)) {
      continue;
    }
    seen.add(path);
    const source = readFileSync(path, "utf8");
    assert.doesNotMatch(source, /@earendil-works\/|["'][^"']*\/durable\//);
    for (const [, target] of source.matchAll(/(?:from|import)\s*\(?["'](\.[^"']+)["']/g)) {
      queue.push(resolve(dirname(path), text(target)));
    }
  }
  assert.ok(seen.size > 1);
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
  h.settle(numberValue(h.admissions[0]?.id), "**Done**");
  await h.step(reporter);
  const report = h.admissions.at(-1)?.draft;
  assert.deepEqual(report?.entry?.data, {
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

nodeTest("read-only settings exclude namespaced mutations and keep user-pruned tools", () => {
  assert.equal(mutatingTool("edit"), true);
  assert.equal(mutatingTool("tools__write_files"), true);
  assert.equal(mutatingTool("other__notes", "append"), true);
  assert.equal(mutatingTool("other__notes", "delete"), true);
  assert.equal(mutatingTool("other__notes", "list"), false);
  assert.equal(mutatingTool("other__notes", "read"), false);
  assert.equal(mutatingTool("other__notes", "search"), false);
  assert.equal(mutatingTool("other__read", "write"), false);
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
  assert.deepEqual(member.readOnlyExcluded, ["write", "runtime__edit"]);
  assert.deepEqual(member.readOnlyExcludedModelTools, []);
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
  assert.equal(member.readOnlyExcluded, undefined);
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

nodeTest("B7a-11: isHost requires AgentDoc", () => {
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
  assert.equal(isHost(host), false);
  assert.equal(isHost({ ...host, AgentDoc: {} }), true);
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
    const dispatchTask = h.tasks.get(reporter3);
    assert.deepEqual(dispatchTask?.state["checkpoint"], {
      phase: "dispatch",
      hostSync: expectedDeferredSync,
    });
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
