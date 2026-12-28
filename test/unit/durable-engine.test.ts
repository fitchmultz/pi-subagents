import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import { compile, type Schema } from "@earendil-works/pi-schema";
import {
  createSubagentsDurableExtension,
  loadSubagentsDurableExtension,
  negotiateSubagentsComposition,
  SUBAGENTS_PEER_PROTOCOL,
  validateSubagentsPeerCapabilities,
  type AgentChange,
  type ConversationOptions,
  type Doc,
  type DurableExtension,
  type Entry,
  type EntryQuery,
  type Json,
  type SignalResult,
  type Submission,
  type SubmissionDraft,
  type SubagentsDurableOptions,
  type SubagentsHostAdapters,
  type TaskOptions,
  type TaskToken,
} from "../../src/durable/index.ts";
import { roamStringOptions } from "../../src/durable/peer-contract.ts";
import { agentSettings, mutatingTool } from "../../src/durable/state.ts";
import { json, numberValue, record, records, text, textAt } from "../support/assertions.ts";

const protocol = SUBAGENTS_PEER_PROTOCOL;
nodeTest("Roam string schemas preserve both length and pattern constraints", () => {
  assert.deepEqual(roamStringOptions({ minLength: 1, pattern: "^a" }), { min: 1, pattern: "^a" });
});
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
  for (const file of [...files, "../shared/utf16-page.js"]) {
    const source = readFileSync(resolve(folder, file), "utf8");
    assert.doesNotMatch(
      source,
      /node:|@earendil-works\/(?:pi-coding-agent|pi-roam|chord)|(?:from|import)\s*[("'\s]+@earendil-works\/pi-durable/,
    );
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
      assert.notEqual(file, "../shared/utf16-page.js", "shared paging must stay dependency-free");
      if (specifier === "../shared/utf16-page.js") {
        assert.equal(file, "state.js");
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

// The registry erases task input/checkpoint types. Dispatch by the stored phase,
// just as a reopened host does, without importing an optional host in this suite.
function callable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}
function invoke(value: unknown, ...args: unknown[]) {
  assert.ok(callable(value));
  return value(...args);
}
function signal(name: string) {
  return { name, version: 1, key: (key: string) => ({ key, signal: name }) };
}
function named(name: string) {
  return { name };
}
type Stored = {
  definition: Record<string, unknown>;
  input: unknown;
  conversationId: number;
  state: Record<string, unknown>;
};
function memory(options: SubagentsDurableOptions = {}) {
  let next = 100;
  let inside = false;
  let written = false;
  const docs = new Map<string, Record<string, unknown>>();
  const tasks = new Map<number, Stored>();
  const owners = new Map<number, ConversationOptions["ownership"]>();
  const entries: Entry[] = [];
  function addEntry(value: Omit<Entry, "id">): number {
    const id = ++next;
    entries.push({ ...value, id });
    return id;
  }
  const config = new Map<number, AgentChange>();
  type InputDraft = Extract<SubmissionDraft, { readonly type: "input" }>;
  const admissions: { conversationId: number; draft: InputDraft; id: number }[] = [];
  const submissions = new Map<number, Submission>();
  const aborted: number[] = [];
  const tokens = new Set<object>();
  const signals = new Map<string, unknown>();
  const memos = new Map<string, unknown>();
  const forks: number[] = [];
  const failures: { result?: SignalResult; taskId?: number; deferAbort?: boolean } = {};
  const live = { definition: { kind: "pi.live", initial: () => ({}) } };
  const primitives = {
    LiveDoc: live,
    AgentDoc: { definition: { kind: "pi.agent", initial: () => ({}) } },
    ToolTask: { definition: { name: "pi.tool" } },
    GenerationTask: { definition: { name: "pi.generation" } },
    AssistantEntry: { kind: "pi.assistant" },
    ToolResultEntry: { kind: "pi.tool-result" },
    SubmissionSettled: signal("pi.submission-settled"),
    defineTool: (tool: object) => tool,
    defineExtension: (extension: DurableExtension) => extension,
    defineTask: (definition: object) => ({ definition }),
    defineDoc: (definition: Record<string, unknown>) => {
      assert.deepEqual(
        [definition.scope, definition.history, definition.fork, definition.version],
        ["conversation", "latest", "initial", 1],
      );
      return { definition };
    },
    defineSignal: ({ name }: { name: string }) => {
      const token = signal(name);
      tokens.add(token);
      return token;
    },
    configure: (_tx: object, id: number, change: AgentChange) => {
      config.set(id, change);
    },
    section: (key: string, render: object, opts: object) => ({ key, render, ...opts }),
    hook: (task: TaskToken, handlers: object) => ({ task: task.definition.name, handlers }),
    hookTask: (task: TaskToken, input: Json) => ({ task, input }),
  };
  const extension = createSubagentsDurableExtension(primitives, options);
  function doc(token: Doc<object>, id: number) {
    const key = `${token.definition.kind}:${id}`;
    const value = docs.get(key) ?? record(token.definition.initial());
    docs.set(key, value);
    return value;
  }
  function createConversation({ ownership }: ConversationOptions) {
    written = true;
    const id = ++next;
    owners.set(id, ownership);
    return { id };
  }
  function spawn(task: unknown, input: unknown, conversationId: number) {
    const definition = record(record(task).definition);
    const taskId = ++next;
    tasks.set(taskId, {
      definition,
      input,
      conversationId,
      state: { checkpoint: invoke(definition.initial, input) },
    });
    return taskId;
  }
  function readable() {
    assert.equal(written, false, "ReadAfterWrite");
  }
  function entry(token: { kind: string }, id: number) {
    return entries.find((item) => item.id === id && item.kind === token.kind);
  }
  function scan(query: EntryQuery, limit: number, cursor = { offset: 0 }) {
    const matches = entries
      .filter(
        (e) =>
          e.conversationId === query.conversationId &&
          e.id >= (query.minEntryId ?? 0) &&
          e.id <= (query.maxEntryId ?? Infinity),
      )
      .reverse();
    const end = cursor.offset + limit;
    return {
      items: matches.slice(cursor.offset, end),
      ...(end < matches.length ? { next: { offset: end } } : {}),
    };
  }
  const tx = {
    doc,
    conversation: (id: number) => {
      readable();
      return { id, owner: owners.get(id) };
    },
    createConversation,
    forkConversation: (_parent: number, at: number, opts: ConversationOptions) => {
      forks.push(at);
      return createConversation(opts);
    },
    createTask: (task: TaskToken, input: unknown, opts: TaskOptions) => {
      assert.equal(opts.background, true);
      assert.equal(opts.ownership.kind, "conversation");
      written = true;
      return spawn(task, input, opts.conversationId);
    },
    entry: (token: { kind: string }, id: number) => {
      readable();
      return entry(token, id);
    },
    scanEntries: (query: EntryQuery, limit: number, cursor?: { offset: number }) => {
      readable();
      return scan(query, limit, cursor);
    },
    submission: (id: number) => {
      readable();
      return submissions.get(id);
    },
    signal: (taskId: number, token: object, key: string, value: unknown) => {
      readable();
      assert.ok(tokens.has(token));
      return Promise.resolve().then((): SignalResult => {
        if (failures.result !== undefined && (failures.taskId ?? taskId) === taskId) {
          return failures.result;
        }
        const address = `${taskId}:${key}`;
        if (signals.has(address)) {
          return "duplicate";
        }
        written = true;
        signals.set(address, value);
        return "delivered";
      });
    },
  };
  async function commit(change: unknown) {
    assert.equal(inside, false, "nested transaction");
    inside = true;
    written = false;
    try {
      return await invoke(change, tx);
    } finally {
      inside = false;
    }
  }
  function settle(id: number, answer?: string, reason = "aborted", detail?: string) {
    const submission = submissions.get(id);
    assert.ok(submission);
    const { conversationId } = submission;
    delete doc(live, conversationId).run;
    if (answer === undefined) {
      submissions.set(id, {
        ...submission,
        status: "unanswered",
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
      return;
    }
    const entryId = ++next;
    entries.push({
      id: entryId,
      conversationId,
      kind: "pi.assistant",
      model: [{ role: "assistant", content: [{ type: "text", text: answer }] }],
    });
    submissions.set(id, { ...submission, status: "done", answer: entryId });
  }
  function conversation(conversationId: number) {
    assert.equal(inside, false, "handle acquired in commit");
    return {
      id: conversationId,
      admit: (_tx: object, draft: SubmissionDraft) => {
        assert.ok(inside);
        readable();
        written = true;
        const state = doc(live, conversationId);
        if (draft.type === "input" && draft.whenIdle === "reject") {
          assert.notEqual(state.run, undefined, "conversation idle");
        }
        if (draft.type === "continue") {
          assert.equal(state.run, undefined, "conversation busy");
          const id = ++next;
          state.run = { first: id, inputs: [id] };
          submissions.set(id, { conversationId, id, type: "continue", status: "placed" });
          return id;
        }
        const id = ++next;
        const status = state.run === undefined ? "placed" : "queued";
        state.run ??= { first: id, inputs: [id] };
        admissions.push({ conversationId, draft, id });
        submissions.set(id, { conversationId, id, type: draft.type, status });
        return id;
      },
      abort: () => {
        assert.equal(inside, false);
        aborted.push(conversationId);
        if (failures.deferAbort === true) {
          return;
        }
        for (const item of admissions) {
          if (item.conversationId !== conversationId) {
            continue;
          }
          const status = submissions.get(item.id)?.status;
          if (status === "placed" || (status === "queued" && item.draft.onAbort !== "keep")) {
            settle(item.id);
          }
        }
        delete doc(live, conversationId).run;
      },
    };
  }
  const agent = {
    cwd: "/parent",
    extensions: [named("base"), named(extension.name)],
    thinkingLevel: "off",
    tools: [...extension.tools, "read", "write", "edit", "ask_question", "private"].map((tool) =>
      typeof tool === "string" ? named(tool) : tool,
    ),
    callable: [named("apply_patch"), named("nested")],
    deferred: [named("deferred"), { name: "host_main_only", scope: "main" }],
  };
  function api(taskId: number, conversationId: number) {
    return {
      taskId,
      conversationId,
      callId: "same-provider-id",
      conversation,
      commit,
      agent: () => agent,
      snapshot: doc,
      entry,
      entries: (
        query: Omit<EntryQuery, "conversationId">,
        limit: number,
        cursor?: { offset: number },
      ) => scan({ ...query, conversationId }, limit, cursor),
      memo: (name: string, ...args: unknown[]) => {
        const key = `${taskId}:${name}`;
        if (args.length === 2 && !memos.has(key)) {
          memos.set(key, args[0]);
        }
        return memos.get(key);
      },
      readSignal: (_token: object, key: string) => {
        const value = signals.get(`${taskId}:${key}`);
        return value === undefined ? undefined : { kind: "value", value };
      },
    };
  }
  async function step(taskId: number, cancel = false, context: object = {}) {
    const task = tasks.get(taskId);
    assert.ok(task);
    const { definition, state, conversationId } = task;
    const previous = structuredClone(record(state.checkpoint));
    const phase = text(previous.phase);
    const handler = cancel ? definition.abort : record(definition.phases)[phase];
    const runtime = {
      ...api(taskId, conversationId),
      commit: async (change: unknown) => {
        task.state = record(await commit(change));
      },
    };
    await invoke(handler, task, runtime, context);
    if (task.state.status === "running") {
      assert.notDeepEqual(
        task.state.checkpoint,
        previous,
        `${phase} returned without durable progress`,
      );
    }
    return task.state;
  }
  async function wake(taskId: number) {
    const task = tasks.get(taskId);
    assert.ok(task);
    assert.equal(task.state.status, "sleeping", `Task ${taskId} is not sleeping`);
    const keys = records(task.state.signals).map((item) => item.key);
    assert.ok(
      keys.some((key) => typeof key === "string" && signals.has(`${taskId}:${key}`)),
      `Task ${taskId} has no delivered wake signal`,
    );
    return step(taskId);
  }
  async function execution(name: string, args: object, taskId = ++next, conversationId = 1) {
    const tool = extension.tools.find((item) => item.name === name);
    assert.ok(tool);
    const schema: Schema = tool.parameters;
    assert.ok(compile(schema).check(args), `Invalid ${name} input`);
    const result = record(await invoke(tool.execute, args, api(taskId, conversationId), {}));
    const output = json(textAt(result.output));
    return {
      output,
      isError: result.isError,
      details: record(result.details),
      subject: () => record(invoke(tool.subject, args, result)),
    };
  }
  async function call(name: string, args: object, taskId?: number, conversationId?: number) {
    return (await execution(name, args, taskId, conversationId)).output;
  }
  const runs = (action: string, runId: number, params: object = {}, taskId?: number) =>
    call("agent_runs", { action, runId, ...params }, taskId);
  const hook = (name: string) => extension.hooks.find((item) => item.task === name)?.handlers;
  function round(conversationId: number, ...errors: boolean[]) {
    const assistant = ++next;
    entries.push({ id: assistant, conversationId, kind: "pi.assistant" });
    const results = errors.map((isError) => {
      const id = ++next;
      entries.push({
        id,
        conversationId,
        kind: "pi.tool-result",
        model: [{ role: "toolResult", content: "", isError }],
      });
      return id;
    });
    // Calls can finish out of order. The hook receives call order, not entry order.
    return invoke(
      hook("pi.generation")?.afterTools,
      assistant,
      results.reverse(),
      api(42, conversationId),
      {},
    );
  }
  return {
    inCommit: () => inside,
    member: (id: number) => record(docs.get(`fitchmultz.subagents.member:${id}`)?.child),
    call,
    execution,
    round,
    runs,
    step,
    wake,
    api,
    doc,
    live,
    tasks,
    admissions,
    submissions,
    settle,
    aborted,
    entries,
    addEntry,
    owners,
    forks,
    config,
    extension,
    hook,
    spawn,
    failures,
    memos,
    signals,
  };
}

nodeTest(
  "presentation follows the original run through replay and continuation without changing JSON",
  async () => {
    const h = memory();
    const args = { task: "\n  Review   docs \nprivate context", readOnly: true };
    const first = await h.execution("delegate", args, 1);
    const child = numberValue(first.output.conversationId);
    const identity = { conversation: String(child), label: "Review docs" };
    assert.equal(first.output.name, `agent-${child}`);
    const ids = ["runId", "conversationId", "anchorId", "reporterId", "name"];
    assert.deepEqual(Object.keys(first.output), [...ids, "status", "readOnly", "handled"]);
    const replayed = await h.execution("delegate", args, 1);
    assert.deepEqual(Object.keys(replayed.output), [...ids, "readOnly", "status", "handled"]);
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
    const reporter = numberValue(first.output.reporterId);
    await h.step(reporter);
    const steer = await manage("continue", 2, { prompt: "private" });
    assert.equal(steer.details.decision, "steered");
    const stop = await manage("stop", 3);
    await h.step(reporter);
    const handled = await manage("handled", 4);
    const next = await manage("continue", 5, { prompt: "new task" });
    assert.equal(next.details.decision, "continued");
    assert.deepEqual((await h.execution("agent_runs", { action: "inspect", runId: 5 })).details, {
      action: "inspect",
      ...identity,
      status: "pending",
      awaitingReview: false,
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
      assert.equal(replay.details.label, identity.label);
      assert.equal(replay.details.conversation, identity.conversation);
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
    assert.equal(subject.action, "delegate");
    assert.equal(subject.conversation, String(first.output.conversationId));
    assert.equal(first.details.label, name);
    assert.equal(subject.label, undefined);
    assert.equal(subject.model, undefined);
    assert.ok(JSON.stringify(subject).length <= 1024);
    assert.doesNotMatch(JSON.stringify(subject), /secret/);
    const reporter = numberValue(first.output.reporterId);
    await h.step(reporter);
    h.settle(numberValue(h.admissions[0]?.id), "private answer");
    await h.step(reporter);
    const inspect = await h.execution("agent_runs", { action: "inspect", runId: 1 });
    assert.equal(inspect.details.text, "private answer");
    assert.doesNotMatch(JSON.stringify(inspect.subject()), /private answer/);
    const peers = await h.execution("intercom", { action: "list", to: "Not a recipient" });
    assert.deepEqual(peers.details, { action: "list", status: "listed", count: 2 });
    assert.deepEqual(peers.subject(), { action: "list", status: "listed", count: 2 });

    const derived = await h.execution("delegate", { task: `\n  ${"🪴".repeat(2000)}\nsecret` });
    assert.equal(derived.details.label, `${"🪴".repeat(95)}…`);
    assert.equal(derived.subject().label, derived.details.label);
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
    assert.equal(project(`${label}x`).label, undefined);
  },
);

nodeTest(
  "input adapter separates drawn checkpoint data from protocol text and authors reports",
  async () => {
    const h = memory({
      toolErrorStreak: 2,
      inputDraft: ({ text: body, ...notice }) => ({
        content: [{ type: "text", text: body }],
        entry: { kind: notice.kind, data: notice },
      }),
    });
    const first = await h.call("delegate", { task: "Review", name: "Editor" }, 1);
    const child = numberValue(first.conversationId);
    const reporter = numberValue(first.reporterId);
    await h.step(reporter);
    assert.equal(await h.round(child, true), undefined);
    const request = checkpointRequest(await h.round(child, true));
    const checkpointId = h.spawn(request.task, request.input, child);
    await h.step(checkpointId);
    const pause = h.admissions.at(-1)?.draft;
    assert.ok(pause);
    assert.equal(pause.onAbort, "keep");
    assert.equal(pause.whenBusy, "followUp");
    assert.match(textAt(pause.content), new RegExp(`runId 1, checkpointId ${checkpointId}`));
    assert.deepEqual(pause.entry?.data, {
      kind: "checkpoint",
      label: "Editor",
      reason: "2 consecutive turns reported tool errors.",
    });
    const approve = () =>
      h.execution("agent_runs", { action: "continue", runId: 1, checkpointId }, 2);
    const approval = await approve();
    assert.equal(approval.details.decision, "approved");
    await h.step(checkpointId);
    assert.deepEqual((await approve()).subject(), approval.details);
    assert.equal(approval.details.label, "Editor");
    assert.equal(approval.details.conversation, String(child));
    h.settle(numberValue(h.admissions[0]?.id), "**Done**");
    await h.step(reporter);
    const report = h.admissions.at(-1)?.draft;
    assert.deepEqual(report?.entry?.data, {
      kind: "report",
      label: "Editor",
      conversation: String(child),
      outcome: "answered",
      body: "**Done**",
    });
    assert.equal(textAt(report.content), "Subagent Editor (runId 1) answered: **Done**");
    const next = await h.runs("continue", 1, { prompt: "Review the rest" }, 3);
    const secondReporter = numberValue(next.reporterId);
    await h.step(secondReporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "x".repeat(32_769));
    await h.step(secondReporter);
    const truncated = h.admissions.at(-1)?.draft;
    assert.match(textAt(truncated?.content), /agent_runs inspect runId=3 offset=32768/);
    assert.equal(record(truncated?.entry?.data).body, `${"x".repeat(32_768)}…`);
    let previous = numberValue(next.runId);
    for (const [reason, detail] of [
      ["model_error", "The provider stopped responding."],
      ["turn_limit", undefined],
    ] as const) {
      const retry = await h.runs("continue", previous, { prompt: "Try again" });
      const retryReporter = numberValue(retry.reporterId);
      await h.step(retryReporter);
      h.settle(numberValue(h.admissions.at(-1)?.id), undefined, reason, detail);
      await h.step(retryReporter);
      const failure = record(h.admissions.at(-1)?.draft.entry?.data);
      assert.equal(failure.outcome, "failed");
      assert.equal(failure.body, "");
      assert.deepEqual(failure.failure, detail === undefined ? { reason } : { reason, detail });
      previous = numberValue(retry.runId);
      assert.equal(
        (await h.runs("inspect", previous)).reason,
        detail === undefined ? reason : `${reason}: ${detail}`,
      );
    }
  },
);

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
    assert.notEqual(first.conversationId, second.conversationId);
    assert.deepEqual(h.forks, [5, 2]);
    assert.equal(h.tasks.size, 4);
    assert.equal(h.admissions.length, 0);
    const child = numberValue(first.conversationId);
    assert.equal(h.owners.get(child)?.taskId, first.anchorId);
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
          ).block !== undefined,
        );
      }
    }
    assert.equal(
      await invoke(gate, { name: "notes", arguments: { op: "list" } }, h.api(15, child), {}),
      undefined,
    );
    assert.equal((await h.step(numberValue(first.anchorId))).status, "terminal");
    const reporter = numberValue(first.reporterId);
    const waiting = await h.step(reporter);
    assert.equal(waiting.status, "sleeping");
    assert.deepEqual(
      records(waiting.signals).map((s) => s.key),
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
    assert.equal(notice.whenBusy, "followUp");
    assert.equal(notice.onAbort, "keep");
    assert.equal(notice.content, "Subagent main (run 12) answered: a🪴b");
    const page = await h.runs("inspect", 12, { offset: 1, endOffset: 5 });
    assert.equal(page.text, "🪴");
    assert.equal(page.length, 6);
    const tiny = await h.runs("inspect", 12, { offset: 1, length: 1 });
    assert.deepEqual([tiny.text, tiny.offset, tiny.endOffset, tiny.length], ["🪴", 1, 5, 6]);
    assert.equal((await h.runs("inspect", 12, { offset: tiny.endOffset, length: 1 })).text, "b");
    assert.equal(records((await h.runs("unhandled", 12)).runs).length, 1);
    const resumed = await h.runs("continue", 12, { prompt: "fix", readOnly: false }, 16);
    assert.equal(resumed.conversationId, child);
    assert.equal(resumed.predecessor, 12);
    assert.equal((await h.runs("inspect", 12)).successor, 16);
    assert.deepEqual((await h.runs("unhandled", 12)).runs, []);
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
  const reporter = numberValue(run.reporterId);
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
  assert.equal(preview + text(rest.text), answer);
});

nodeTest("list and unhandled page matching runs without gaps or duplicates", async () => {
  const h = memory();
  const ids = Array.from({ length: 54 }, (_, index) => index + 1);
  for (const id of ids) {
    const run = await h.call("delegate", { task: "report" }, id);
    if (id === 2) {
      continue;
    }
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "done");
    await h.step(reporter);
  }
  await h.runs("handled", 1);
  for (const action of ["list", "unhandled"]) {
    const expected =
      action === "list" ? [2, ...ids.filter((id) => id !== 2).reverse()] : ids.slice(2).reverse();
    const first = await h.call("agent_runs", { action });
    assert.equal(first.offset, 0);
    assert.equal(first.total, expected.length);
    assert.equal(first.nextOffset, 50);
    assert.deepEqual(
      records(first.runs).map((run) => run.runId),
      expected.slice(0, 50),
    );
    const second = await h.call("agent_runs", { action, offset: first.nextOffset, length: 1 });
    assert.equal(second.offset, 50);
    assert.equal(second.nextOffset, 51);
    assert.deepEqual(
      records(second.runs).map((run) => run.runId),
      expected.slice(50, 51),
    );
    const last = await h.call("agent_runs", { action, offset: second.nextOffset, length: 4 });
    assert.equal(last.offset, 51);
    assert.equal(last.total, expected.length);
    assert.equal("nextOffset" in last, false);
    assert.deepEqual(
      records(last.runs).map((run) => run.runId),
      expected.slice(51),
    );
  }
});

nodeTest(
  "continue queues before dispatch, steers while busy, and restarts before the reporter catches up",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "first", readOnly: true }, 1);
    const reporter = numberValue(run.reporterId);
    const pending = await h.execution(
      "agent_runs",
      { action: "continue", runId: 1, prompt: "second" },
      2,
    );
    assert.equal(pending.details.decision, "queued");
    assert.equal(pending.output.status, "queued");
    assert.deepEqual(await h.runs("continue", 1, { prompt: "second" }, 2), pending.output);
    assert.equal(h.admissions.length, 0);
    await h.step(reporter);
    assert.equal(h.admissions[0]?.draft.content, "first");
    await h.step(reporter);
    assert.equal(h.admissions.at(-1)?.draft.content, "second");
    assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
    const steer = await h.runs("continue", 1, { prompt: "third" }, 3);
    assert.equal(steer.status, "steered");
    assert.equal(h.admissions.at(-1)?.draft.whenIdle, "reject");
    await assert.rejects(h.runs("continue", 1, { prompt: "next", readOnly: false }), /settled/);
    for (const item of h.admissions) {
      if (item.conversationId === run.conversationId) {
        h.settle(item.id, "answer");
      }
    }
    const next = await h.runs("continue", 1, { prompt: "next", readOnly: false }, 4);
    assert.equal(next.status, "pending");
    assert.equal(next.conversationId, run.conversationId);
    assert.equal(next.readOnly, false);
    assert.equal(next.predecessor, 1);
    await h.step(numberValue(next.reporterId));
    assert.equal(h.admissions.at(-1)?.draft.content, "next");
    await assert.rejects(h.runs("stop", 1), /superseded/);
    // Replay an old, already-durable stop after the successor starts.
    h.signals.set(`${reporter}:stop`, { runId: 1 });
    await h.step(reporter);
    assert.deepEqual(h.aborted, []);
    const prior = await h.runs("inspect", 1);
    assert.equal(prior.text, "answer");
    assert.equal(prior.handled, true);
    assert.equal(prior.successor, 4);
  },
);
nodeTest("aborting a superseded reporter leaves the successor's input running", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "first" }, 1);
  const reporter = numberValue(first.reporterId);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "done");
  const next = await h.runs("continue", 1, { prompt: "second" }, 2);
  await h.step(numberValue(next.reporterId));
  const input = numberValue(h.admissions.at(-1)?.id);
  await h.step(reporter, true);
  assert.deepEqual(h.aborted, []);
  assert.equal(h.submissions.get(input)?.status, "placed");
  h.settle(input, "still running");
  await h.step(numberValue(next.reporterId));
  assert.equal((await h.runs("inspect", 2)).text, "still running");
});

nodeTest("yield failures release the review fence before further guidance", async () => {
  for (const stage of ["evidence", "review"]) {
    const fail = () => {
      throw new Error(stage);
    };
    const h = memory({ review: stage === "review" ? fail : () => undefined });
    const run = await h.call("delegate", { task: "review" }, 1);
    await h.step(numberValue(run.reporterId));
    const api = h.api(42, numberValue(run.conversationId));
    if (stage === "evidence") {
      api.entries = fail;
    }
    const review = h.hook("pi.generation")?.onYield;
    await assert.rejects(async () => invoke(review, { content: [] }, api, {}), new RegExp(stage));
    assert.equal((await h.runs("continue", 1, { prompt: "next" })).status, "steered");
  }
});

nodeTest("review parks only when requested and decisions are fenced across retries", async () => {
  const h = memory({
    review: ({ answer }) => (answer === "pause" ? { prompt: "check" } : undefined),
  });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const review = h.hook("pi.generation")?.onYield;
  assert.ok(review);
  const ask = (value: string) =>
    invoke(review, { content: [{ type: "text", text: value }] }, h.api(42, child), {});
  assert.equal(await ask("okay"), undefined);
  async function park() {
    const request = records(record(await ask("pause")).tasks)[0];
    assert.ok(request);
    const id = h.spawn(request.task, request.input, child);
    const parked = await h.step(id);
    assert.equal(parked.status, "sleeping");
    assert.ok(!("until" in parked));
    assert.deepEqual(
      records(parked.signals).map((item) => item.key),
      [`review:1:${id}`, "stop"],
    );
    const fence = record((await h.runs("inspect", 1)).checkpoint);
    assert.equal(fence.checkpointId, id);
    assert.equal(fence.runId, 1);
    return fence;
  }
  const first = await park();
  const checkpointId = numberValue(first.checkpointId);
  for (const result of ["invalid", "not_found", "duplicate"] as const) {
    h.failures.result = result;
    await assert.rejects(h.runs("continue", 1, { checkpointId }), new RegExp(result));
  }
  delete h.failures.result;
  const correction = { checkpointId, prompt: "change" };
  const receipt = await h.execution(
    "agent_runs",
    { action: "continue", runId: 1, ...correction },
    30,
  );
  assert.equal(receipt.details.decision, "corrected");
  assert.equal(receipt.output.status, "corrected");
  assert.deepEqual(await h.runs("continue", 1, correction, 30), receipt.output);
  await assert.rejects(h.runs("continue", 1, correction), /duplicate/);
  assert.deepEqual(record((await h.step(checkpointId)).outcome).result, { continue: "change" });
  const second = await park();
  assert.notEqual(second.key, first.key);
  await assert.rejects(h.runs("continue", 1, correction), /Stale/);
  await h.runs("continue", 1, { checkpointId: second.checkpointId });
  assert.deepEqual(record((await h.step(numberValue(second.checkpointId))).outcome).result, {});
  const third = await park();
  await h.step(numberValue(third.checkpointId), true);
  assert.equal((await h.runs("inspect", 1)).checkpoint, undefined);
});

function checkpointRequest(result: unknown) {
  const requests = records(record(result).tasks);
  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.ok(request);
  return { task: request.task, input: record(request.input) };
}

nodeTest("Overseer resets on tool success, approval, or correction", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "retry" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  assert.equal(await h.round(child, true, true, true), undefined);
  assert.equal(await h.round(child, true), undefined);
  assert.equal(await h.round(child, false), undefined);
  for (const decision of ["approved", "corrected", "aborted"]) {
    assert.equal(await h.round(child, true), undefined);
    assert.equal(await h.round(child, true, false), undefined);
    const request = checkpointRequest(await h.round(child, true, false));
    const afterEntryId = numberValue(h.entries.at(-1)?.id);
    assert.deepEqual(request.input, {
      stage: "afterTools",
      parentId: 1,
      runId: 1,
      prompt: "3 consecutive turns reported tool errors.",
      afterEntryId,
    });
    const checkpointId = h.spawn(request.task, request.input, child);
    assert.equal((await h.step(checkpointId)).status, "sleeping");
    const before = (await h.runs("inspect", 1)).lastErrorCheckpointEntryId;
    if (decision === "aborted") {
      await h.step(checkpointId, true);
      assert.equal((await h.runs("inspect", 1)).lastErrorCheckpointEntryId, before);
      break;
    }
    const correction = decision === "corrected" ? { prompt: "try again" } : {};
    const receipt = await h.runs("continue", 1, { checkpointId, ...correction });
    assert.equal(receipt.status, decision);
    assert.equal((await h.runs("inspect", 1)).lastErrorCheckpointEntryId, before);
    await h.step(checkpointId);
    assert.equal((await h.runs("inspect", 1)).lastErrorCheckpointEntryId, afterEntryId);
  }
});

nodeTest("a continuation counts only its own turns, even across transcript pages", async () => {
  const h = memory({ toolErrorStreak: 2 });
  const run = await h.call("delegate", { task: "start" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  assert.equal(await h.round(child, true), undefined);
  h.settle(numberValue(h.admissions[0]?.id), "stopped");
  await h.step(numberValue(run.reporterId));
  const next = await h.runs("continue", 1, { prompt: "resume" });
  await h.step(numberValue(next.reporterId));
  assert.equal(await h.round(child, true, ...Array.from({ length: 70 }, () => false)), undefined);
  assert.equal(checkpointRequest(await h.round(child, true)).input.runId, next.runId);
});

nodeTest("disabling the streak still lets an explicit tool reviewer pause", async () => {
  assert.equal(memory({ toolErrorStreak: false }).hook("pi.generation")?.afterTools, undefined);
  const h = memory({
    toolErrorStreak: false,
    reviewAfterTools: ({ toolErrors }) =>
      toolErrors.length === 0 ? { prompt: "review" } : undefined,
  });
  const run = await h.call("delegate", { task: "retry" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  for (let turn = 0; turn < 3; turn++) {
    assert.equal(await h.round(child, true), undefined);
  }
  assert.equal(checkpointRequest(await h.round(child, false)).input.prompt, "review");
});

nodeTest("an explicit review takes priority over the configured threshold", async () => {
  const h = memory({
    toolErrorStreak: 1,
    reviewAfterTools: ({ toolErrors }) =>
      toolErrors.length > 1 ? { prompt: "custom" } : undefined,
  });
  const run = await h.call("delegate", { task: "retry" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  assert.equal(
    checkpointRequest(await h.round(child, true)).input.prompt,
    "1 consecutive turns reported tool errors.",
  );
  assert.equal(checkpointRequest(await h.round(child, true, true)).input.prompt, "custom");
});

nodeTest("Durable rejects invalid tool error thresholds at setup", () => {
  for (const toolErrorStreak of [0, -1, 1.5, NaN, Infinity, true, null, "3"]) {
    assert.throws(() => invoke(memory, { toolErrorStreak }), /toolErrorStreak.*positive integer/);
  }
});

nodeTest(
  "Intercom waits for settlement instead of preempting a checkpoint correction",
  async () => {
    for (const stage of ["yield", "afterTools"]) {
      const review = () => ({ prompt: "check" });
      const h = memory({ review, reviewAfterTools: review });
      const run = await h.call("delegate", { task: "review" }, 1);
      const to = numberValue(run.conversationId);
      const reporter = numberValue(run.reporterId);
      const send = (message: string) => h.call("intercom", { action: "send", to, message });
      // A review can also park while an existing flush is runnable.
      if (stage === "afterTools") {
        await send("earlier");
      }
      await h.step(reporter);
      const hooks = h.hook("pi.generation");
      const api = h.api(42, to);
      const result =
        stage === "yield"
          ? await invoke(hooks?.onYield, { content: [] }, api, {})
          : await invoke(hooks?.afterTools, 1, [], api, {});
      const request = records(record(result).tasks)[0];
      assert.ok(request);
      const checkpointId = h.spawn(request.task, request.input, to);
      assert.equal((await h.step(checkpointId)).status, "sleeping");
      assert.equal((await send("during")).status, "queued");
      if (stage === "afterTools") {
        assert.equal((await h.step(reporter)).status, "sleeping");
      }
      const inputs = () =>
        h.admissions.filter((item) => item.conversationId === to).map((item) => item.draft.content);
      assert.deepEqual(inputs(), ["review"]);
      await h.runs("continue", 1, { checkpointId, prompt: "change" });
      const decision = record((await h.step(checkpointId)).outcome).result;
      assert.deepEqual(decision, stage === "yield" ? { continue: "change" } : {});
      const corrected = stage === "yield" ? ["review"] : ["review", "change"];
      assert.deepEqual(inputs(), corrected);
      h.settle(numberValue(h.admissions[0]?.id), "revised");
      if (stage === "afterTools") {
        h.settle(numberValue(h.admissions.at(-1)?.id), "change");
      }
      await h.step(reporter);
      const prior = await h.runs("inspect", 1);
      const successor = await h.runs("inspect", numberValue(prior.successor));
      const followup = numberValue(successor.reporterId);
      await h.step(followup);
      if (stage === "afterTools") {
        await h.step(followup);
        corrected.push("Intercom from 1: earlier");
      }
      assert.deepEqual(inputs(), [...corrected, "Intercom from 1: during"]);
    }
  },
);

nodeTest(
  "stop before dispatch hands kept messages to one tracked successor without the abandoned task or steers",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "abandoned" }, 1);
    const child = numberValue(first.conversationId);
    const send = { action: "send", to: child, message: "keep one" };
    const receipt = await h.call("intercom", send, 2);
    await h.runs("continue", 1, { prompt: "withdraw me" }, 3);
    await h.call("intercom", { ...send, message: "keep two" }, 4);
    await h.runs("stop", 1, {}, 5);
    await h.step(numberValue(first.reporterId));
    assert.deepEqual(
      h.admissions.map((item) => item.conversationId),
      [1],
    );
    const prior = await h.runs("inspect", 1);
    assert.equal(prior.status, "aborted");
    const successor = await h.runs("inspect", numberValue(prior.successor));
    assert.equal(successor.predecessor, 1);
    assert.equal(successor.status, "pending");
    assert.equal(successor.conversationId, child);
    assert.equal(successor.anchorId, first.anchorId);
    assert.deepEqual(await h.call("intercom", send, 2), receipt);
    assert.equal(h.tasks.size, 3);
    // A second stop cannot lose the wake message that is now the primary input.
    await h.runs("stop", numberValue(successor.runId), {}, 6);
    await h.step(numberValue(successor.reporterId));
    const again = await h.runs("inspect", numberValue(successor.runId));
    const final = await h.runs("inspect", numberValue(again.successor));
    await h.step(numberValue(final.reporterId));
    const sent = h.admissions.find((item) => item.conversationId === child);
    assert.ok(sent);
    assert.equal(sent.conversationId, child);
    assert.equal(sent.draft.content, "Intercom from 1: keep one");
    assert.equal(sent.draft.onAbort, "withdraw");
    assert.equal(sent.draft.notify?.taskId, final.reporterId);
    await h.step(numberValue(final.reporterId));
    assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: keep two");
    h.settle(sent.id, "received");
    h.settle(numberValue(h.admissions.at(-1)?.id), "received");
    await h.step(numberValue(final.reporterId));
    assert.equal((await h.runs("inspect", numberValue(final.runId))).text, "received");
  },
);

nodeTest(
  "dispatch and flush use separate transactions and retain only unsent Intercom messages across stop",
  async () => {
    for (const stopped of [false, true]) {
      const h = memory();
      const first = await h.call("delegate", { task: "primary" }, 1);
      const reporter = numberValue(first.reporterId);
      const to = numberValue(first.conversationId);
      await h.call("intercom", { action: "send", to, message: "first" }, 2);
      await h.runs("continue", 1, { prompt: "steer" }, 3);
      await h.call("intercom", { action: "send", to, message: "second" }, 4);
      const dispatch = await h.step(reporter);
      assert.equal(record(dispatch.checkpoint).phase, "flush");
      assert.equal(h.admissions.length, 1);
      const primary = h.admissions.at(0);
      assert.ok(primary);
      assert.equal(primary.draft.content, "primary");
      assert.equal(primary.draft.onAbort, "withdraw");
      const next = await h.step(reporter);
      assert.equal(record(next.checkpoint).phase, "flush");
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: first");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:send:2");
      if (stopped) {
        await h.runs("stop", 1, {}, 5);
        await h.step(reporter);
        assert.equal(h.admissions.length, 2);
        await h.step(reporter);
        assert.deepEqual(h.aborted, [to]);
        const old = await h.runs("inspect", 1);
        assert.equal(old.status, "aborted");
        const followup = await h.runs("inspect", numberValue(old.successor));
        await h.step(numberValue(followup.reporterId));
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
        await h.step(numberValue(followup.reporterId));
      } else {
        const steering = await h.step(reporter);
        assert.equal(record(steering.checkpoint).phase, "flush");
        assert.equal(h.admissions.at(-1)?.draft.content, "steer");
        assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
        assert.equal(h.admissions.at(-1)?.draft.requestId, "fitchmultz.subagents:steer:3");
        const waiting = await h.step(reporter);
        assert.equal(waiting.status, "sleeping");
        assert.deepEqual(
          records(waiting.signals).map((item) => item.key),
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
  "a continuation racing settlement admits older messages and corrections first in acceptance order",
  async () => {
    const reviews: number[] = [];
    const review = ({ runId }: { runId: number }) => {
      reviews.push(runId);
      return { prompt: "review" };
    };
    const h = memory({ review, reviewAfterTools: review });
    const run = await h.call("delegate", { task: "first" }, 1);
    const to = numberValue(run.conversationId);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to, message }, id);
    await send("before one", 2);
    await h.runs("continue", 1, { prompt: "before correction" }, 6);
    await send("before two", 3);
    await h.step(numberValue(run.reporterId));
    h.settle(numberValue(h.admissions.at(0)?.id), "finished");
    const next = await h.runs("continue", 1, { prompt: "next", readOnly: true }, 4);
    const reporter = numberValue(next.reporterId);
    await send("after", 5);
    const hooks = h.hook("pi.generation");
    const yieldReview = () => invoke(hooks?.onYield, { content: [] }, h.api(42, to), {});
    const roundReview = () => invoke(hooks?.afterTools, 1, [], h.api(42, to), {});
    const expected = [
      { id: 2, content: "Intercom from 1: before one", onAbort: "keep", kind: "send" },
      { id: 6, content: "before correction", onAbort: "withdraw", kind: "steer" },
      { id: 3, content: "Intercom from 1: before two", onAbort: "keep", kind: "send" },
    ];
    for (const [index, message] of expected.entries()) {
      const waiting = await h.step(reporter);
      const key = `before:${message.id}`;
      assert.equal(waiting.status, "sleeping");
      assert.deepEqual(
        records(waiting.signals).map((item) => item.key),
        [key, "stop"],
      );
      assert.equal(h.admissions.length, index + 2);
      const earlier = h.admissions.at(-1);
      assert.ok(earlier);
      const { draft } = earlier;
      assert.equal(draft.content, message.content);
      assert.equal(draft.onAbort, message.onAbort);
      assert.equal(draft.requestId, `fitchmultz.subagents:${message.kind}:${message.id}`);
      assert.equal(draft.whenBusy, "followUp");
      assert.deepEqual(draft.notify, { taskId: reporter, key });
      assert.equal(await yieldReview(), undefined);
      assert.equal(await roundReview(), undefined);
      h.settle(earlier.id, "earlier answer");
    }
    await h.step(reporter);
    const prompt = h.admissions.at(-1)?.draft;
    assert.ok(prompt);
    assert.equal(prompt.content, "next");
    assert.equal(prompt.onAbort, "withdraw");
    assert.equal(prompt.whenBusy, "followUp");
    assert.deepEqual(prompt.notify, { taskId: reporter, key: "settled" });
    assert.deepEqual(reviews, []);
    const yieldTask = await yieldReview();
    assert.notEqual(yieldTask, undefined);
    assert.notEqual(await roundReview(), undefined);
    assert.deepEqual(reviews, [4, 4]);
    const yieldRequest = records(record(yieldTask).tasks)[0];
    assert.ok(yieldRequest);
    const checkpoint = h.spawn(yieldRequest.task, yieldRequest.input, to);
    await h.step(checkpoint);
    assert.equal((await h.step(reporter)).status, "sleeping");
    const childInput = () =>
      h.admissions.findLast((item) => item.conversationId === to)?.draft.content;
    assert.equal(childInput(), "next");
    await h.step(checkpoint, true);
    assert.equal((await h.step(reporter)).status, "sleeping");
    assert.equal(childInput(), "next");
    const queued = await h.runs("continue", 4, { prompt: "now active" }, 8);
    assert.equal(queued.status, "queued");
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
    const successor = await h.runs("inspect", numberValue(finished.successor));
    const followup = numberValue(successor.reporterId);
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
    const to = numberValue(run.conversationId);
    await h.call("intercom", { action: "send", to, message: "in flight" }, 2);
    await h.call("intercom", { action: "send", to, message: "later" }, 3);
    await h.step(numberValue(run.reporterId));
    h.settle(numberValue(h.admissions.at(0)?.id), "done");
    const next = await h.runs("continue", 1, { prompt: "cancelled", readOnly: true }, 4);
    const reporter = numberValue(next.reporterId);
    const wait = await h.step(reporter);
    const earlier = h.admissions.at(-1);
    assert.ok(earlier);
    assert.equal(earlier.draft.content, "Intercom from 1: in flight");
    await h.runs("stop", 4, {}, 5);
    assert.deepEqual(
      records(wait.signals).map((item) => item.key),
      ["before:2", "stop"],
    );
    const drain = await h.step(reporter);
    assert.equal(drain.status, "sleeping");
    assert.equal(record(drain.checkpoint).phase, "drainBefore");
    assert.equal(record(drain.checkpoint).abortedNotified, true);
    assert.deepEqual(drain.signals, [{ signal: "pi.submission-settled", key: "before:2" }]);
    const stopped = await h.runs("inspect", 4);
    assert.equal(stopped.status, "aborted");
    assert.equal(stopped.successor, undefined);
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
    assert.equal(stopped.drainingBefore, true);
    const queued = await h.call("intercom", { action: "send", to, message: "during drain" }, 7);
    assert.equal(queued.status, "queued");
    assert.equal((await h.runs("continue", 4, { prompt: "new prompt" }, 8)).status, "queued");
    assert.equal(h.tasks.size, taskCount);
    assert.equal((await h.runs("inspect", 4)).successor, undefined);
    h.settle(earlier.id, "delivered");
    const done = await h.step(reporter);
    assert.deepEqual(record(done.outcome).result, { status: "aborted" });
    assert.equal(reports().length, 1);
    const drained = await h.runs("inspect", 4);
    assert.equal(drained.drainingBefore, undefined);
    assert.equal(h.tasks.size, taskCount + 1);
    const successor = await h.runs("inspect", numberValue(drained.successor));
    assert.equal(successor.readOnly, true);
    await h.step(numberValue(successor.reporterId));
    await h.step(numberValue(successor.reporterId));
    await h.step(numberValue(successor.reporterId));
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

nodeTest("a queued correction cannot bypass messages while the reporter catches up", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 4);
  const send = (message: string, id: number) =>
    h.call("intercom", { action: "send", to: run.conversationId, message }, id);
  const reporter = numberValue(run.reporterId);
  await send("after", 5);
  await h.step(reporter);
  const primary = h.admissions.at(0);
  assert.ok(primary);
  assert.equal((await send("after flush", 6)).status, "queued");
  assert.equal((await h.runs("continue", 4, { prompt: "correction" }, 7)).status, "queued");
  assert.equal(h.admissions.length, 1);
  h.settle(primary.id, "answered");
  assert.equal((await h.step(reporter)).status, "sleeping");
  await h.step(reporter);
  const settled = await h.runs("inspect", 4);
  const successor = await h.runs("inspect", numberValue(settled.successor));
  const followup = numberValue(successor.reporterId);
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: after");
  assert.deepEqual(h.admissions.at(-1)?.draft.notify, { taskId: followup, key: "settled" });
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: after flush");
  await h.step(followup);
  assert.equal(h.admissions.at(-1)?.draft.content, "correction");
  assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
});

nodeTest(
  "flush makes durable progress through three queued sends and a fourth arriving mid-flush",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const reporter = numberValue(run.reporterId);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to: run.conversationId, message }, id);
    await send("first", 2);
    await send("second", 3);
    await send("third", 4);
    await h.step(reporter);
    await h.step(reporter);
    assert.equal((await send("fourth", 5)).status, "queued");
    assert.equal(h.admissions.length, 2);
    await h.step(reporter);
    await h.step(reporter);
    assert.equal((await h.step(reporter)).status, "sleeping");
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
    assert.equal((await h.step(reporter)).status, "terminal");
  },
);

nodeTest("reporters wait only for outstanding submission and stop signals", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 1);
  const reporter = numberValue(run.reporterId);
  await h.runs("continue", 1, { prompt: "second" }, 2);
  await h.runs("continue", 1, { prompt: "third" }, 3);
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
  const keys = (state: Record<string, unknown>) => records(state.signals).map((item) => item.key);
  assert.deepEqual(keys(await settle(1)), ["settled", "stop", "secondary:3"]);
  assert.deepEqual(keys(await settle(0)), ["stop", "secondary:3"]);
  h.failures.deferAbort = true;
  await h.runs("stop", 1);
  assert.deepEqual(keys(await h.wake(reporter)), ["secondary:3"]);
  assert.equal((await settle(2)).status, "terminal");
  assert.deepEqual(h.aborted, [run.conversationId]);
});

nodeTest("stopping a tracked Intercom follow-up withdraws its queued primary", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "original" }, 1);
  const reporter = numberValue(run.reporterId);
  const to = numberValue(run.conversationId);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "answered");
  await h.step(reporter);
  const wake = await h.call("intercom", { action: "send", to, message: "wake" }, 2);
  // Another input took the conversation before the wake reporter dispatched.
  h.doc(h.live, to).run = { first: 7, inputs: [7] };
  const followup = numberValue(wake.reporterId);
  await h.step(followup);
  const input = h.admissions.at(-1);
  assert.ok(input);
  assert.equal(input.draft.whenBusy, "followUp");
  assert.equal(h.submissions.get(input.id)?.status, "queued");
  await h.runs("stop", 2);
  assert.equal((await h.step(followup)).status, "terminal");
  assert.equal((await h.runs("inspect", 2)).status, "aborted");
  assert.equal(h.submissions.get(input.id)?.status, "unanswered");
  assert.match(text(h.admissions.at(-1)?.draft.content), /aborted/);
});

nodeTest("stop before dispatch, live abort, and answer winning the race", async () => {
  for (const stage of ["pending", "running", "answered"]) {
    const h = memory();
    const run = await h.call("delegate", { task: "go" }, 1);
    const reporter = numberValue(run.reporterId);
    if (stage !== "pending") {
      await h.step(reporter);
    }
    const request = await h.runs("stop", 1, {}, 2);
    assert.equal(request.status, "stopping");
    assert.deepEqual(await h.runs("stop", 1, {}, 2), request);
    if (stage === "answered") {
      h.settle(numberValue(h.admissions[0]?.id), "finished");
    }
    await h.step(reporter);
    const result = await h.runs("inspect", 1);
    assert.equal(result.status, stage === "answered" ? "answered" : "aborted");
    if (stage === "pending") {
      assert.equal(h.admissions.length, 1);
      const notice = h.admissions.at(0);
      assert.ok(notice);
      assert.equal(notice.conversationId, 1);
      assert.match(text(notice.draft.content), /aborted/);
      assert.equal(notice.draft.requestId, `fitchmultz.subagents:report:${reporter}`);
      assert.equal(notice.draft.whenBusy, "followUp");
      assert.equal(notice.draft.onAbort, "keep");
    } else {
      assert.deepEqual(h.aborted, [run.conversationId]);
    }
    if (stage === "answered") {
      assert.equal(result.text, "finished");
    }
  }
});

nodeTest(
  "Intercom scopes peers and tracks idle wake even if the earlier reporter has not run",
  async () => {
    for (const lag of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
      const child = numberValue(run.conversationId);
      const reporter = numberValue(run.reporterId);
      await h.step(reporter);
      await assert.rejects(
        h.call("intercom", { action: "send", to: child, message: "no" }, 6, 2),
        /Unknown recipient/,
      );
      await h.call("intercom", { action: "claim", workingOn: "paper" }, 7, child);
      assert.equal(
        records((await h.call("intercom", { action: "list" })).peers).at(-1)?.workingOn,
        "paper",
      );
      h.settle(numberValue(h.admissions[0]?.id), "x🪴y");
      if (!lag) {
        await h.step(reporter);
      }
      assert.equal(
        (await h.call("intercom", { action: "last", to: "one", offset: 1, limit: 2 })).text,
        "🪴",
      );
      const empty = await h.execution("intercom", { action: "last", to: child, offset: 4 });
      assert.equal(empty.output.text, "");
      assert.deepEqual(empty.details, {
        action: "last",
        targetLabel: "one",
        status: "read",
        offset: 4,
        endOffset: 4,
        length: 4,
        truncated: false,
      });
      const args = { action: "send", to: "one", message: "again" };
      const wake = await h.call("intercom", args, 8);
      assert.equal(wake.conversationId, child);
      assert.equal(wake.runId, 8);
      assert.equal(wake.predecessor, 1);
      assert.deepEqual(await h.call("intercom", args, 8), wake);
      if (lag) {
        await h.step(reporter);
      }
      const pending = { ...args, message: "queued before dispatch" };
      const queued = await h.call("intercom", pending, 12);
      assert.deepEqual(queued, { conversationId: child, runId: 8, status: "queued" });
      assert.deepEqual(await h.call("intercom", pending, 12), queued);
      await h.step(numberValue(wake.reporterId));
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: again");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "withdraw");
      assert.equal(h.admissions.at(-1)?.draft.whenBusy, "followUp");
      await h.step(numberValue(wake.reporterId));
      assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: queued before dispatch");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      const steer = await h.call("intercom", args, 9);
      assert.equal(steer.status, "sent");
      assert.equal(h.admissions.at(-1)?.draft.whenBusy, "steer");
      await h.call("delegate", { task: "hi", name: "one" }, 10);
      await assert.rejects(h.call("intercom", args, 11), /Ambiguous/);
      const count = h.admissions.length;
      assert.deepEqual(await h.call("intercom", args, 9), steer);
      assert.deepEqual(await h.call("intercom", args, 8), wake);
      assert.deepEqual(await h.call("intercom", pending, 12), queued);
      assert.equal(h.admissions.length, count);
    }
  },
);

nodeTest(
  "external Intercom routes discovery, reads, presence, and replayable rich sends",
  async () => {
    const calls: unknown[] = [];
    const h = memory({
      externalTransport: {
        send: async () => assert.fail("legacy send used"),
        list: async (input) => {
          calls.push(input);
          return { peers: ["away"] };
        },
        last: async (input) => {
          calls.push(input);
          return { text: "ok" };
        },
        status: async (_context, input) => {
          assert.deepEqual(input, { scope: "project" });
          return { connected: true };
        },
        claim: async (input) => {
          calls.push(input);
          return { ok: true };
        },
        sendMessage: async (input) => {
          assert.ok(h.memos.has("6:external.intent"));
          calls.push(input);
          return { accepted: true, delivered: false, queued: true };
        },
      },
    });
    const call = (action: string, args: Json, id: number) =>
      h.call("intercom", { external: true, action, ...record(args) }, id);
    assert.deepEqual(await call("list", { to: "away", scope: "project", children: true }, 1), {
      peers: ["away"],
    });
    const page = { to: "away", device: "desk", offset: 0, limit: 2, entryId: "entry" };
    assert.deepEqual(await call("last", page, 2), { text: "ok" });
    assert.deepEqual(await call("status", { scope: "project" }, 3), { connected: true });
    const claim = (message: string, id: number) =>
      h.execution("intercom", { external: true, action: "claim", message }, id);
    assert.equal((await claim("docs", 4)).details.status, "updated");
    assert.equal(
      (await h.execution("intercom", { external: true, action: "claim", workingOn: "" }, 5)).details
        .status,
      "cleared",
    );
    const send = {
      to: "away",
      device: "desk",
      exact: true,
      message: "see",
      attachments: [{ type: "snippet", name: "sample", content: "abc", language: "ts" }],
    };
    const receipt = await call("send", send, 6);
    assert.equal(receipt.queued, true);
    assert.deepEqual(await call("send", send, 6), receipt);
    assert.deepEqual(calls, [
      { resolveTarget: "away", scope: "project", children: true },
      page,
      { workingOn: "docs" },
      { workingOn: "" },
      { ...send, operationId: 6, conversationId: 1 },
    ]);
  },
);
nodeTest(
  "bridge options cannot silently route locally and refused legacy sends replay as errors",
  async () => {
    const sent: unknown[] = [];
    const h = memory({
      externalTransport: {
        send: async (input) => {
          sent.push(input);
          return { ok: false };
        },
      },
    });
    const send = { action: "send", to: "main", message: "only remote" };
    for (const option of [
      { device: "away" },
      { scope: "project" },
      { children: false },
      { entryId: "entry" },
      { exact: false },
      { attachments: [] },
    ]) {
      await assert.rejects(h.call("intercom", { ...send, ...option }), /external: true/);
    }
    assert.equal(h.admissions.length, 0);
    for (const option of [{ scope: "project" }, { children: true }]) {
      await assert.rejects(
        h.call("intercom", { external: true, action: "list", device: "all", ...option }),
        /Omit scope/,
      );
    }
    for (let replay = 0; replay < 2; replay++) {
      const result = await h.execution("intercom", { ...send, external: true, exact: false }, 10);
      assert.equal(result.isError, true);
      assert.equal(result.details.status, "failed");
    }
    assert.deepEqual(sent, [
      { to: "main", message: "only remote", conversationId: 1, operationId: 10 },
    ]);
  },
);
nodeTest(
  "external intent precedes the side effect; replay returns a receipt or uncertainty",
  async () => {
    let sends = 0;
    const h = memory({
      externalTransport: {
        send: async ({ operationId }) => {
          assert.ok(h.memos.has(`${operationId}:external.intent`));
          sends++;
          if (operationId === 2) {
            throw new Error("interrupted");
          }
          return { receipt: "ok" };
        },
      },
    });
    const args = { action: "send", external: true, to: "away", message: "hi" };
    for (const result of [
      await h.execution("intercom", args, 1),
      await h.execution("intercom", args, 1),
    ]) {
      assert.deepEqual(result.output, { receipt: "ok" });
      assert.deepEqual(result.subject(), { action: "send", status: "sent", targetLabel: "away" });
    }
    const uncertain = await h.execution("intercom", args, 2);
    assert.equal(uncertain.isError, true);
    assert.equal(uncertain.output.status, "uncertain");
    assert.match(text(uncertain.output.guidance), /Do not retry automatically/);
    assert.equal(uncertain.details.status, "uncertain");
    assert.equal(uncertain.details.targetLabel, "away");
    assert.match(text(uncertain.details.guidance), /Do not retry automatically/);
    assert.equal(sends, 2);
  },
);
nodeTest(
  "live bridge receipts and uncertain intents survive unload without resending",
  async () => {
    let live: SubagentsHostAdapters | undefined;
    const h = memory({ hostAdapters: () => live });
    const status = async () => (await h.call("intercom", { action: "status" })).externalTransport;
    const send = (id: number) =>
      h.execution("intercom", { action: "send", external: true, to: "Editor", message: "Hi" }, id);
    assert.equal(await status(), false);
    const sends: number[] = [];
    live = {
      externalTransport: {
        async send({ operationId }) {
          sends.push(operationId);
          if (operationId === 3) {
            throw new Error("interrupted");
          }
          return operationId === 1
            ? { accepted: false, delivered: false, reason: "offline" }
            : { accepted: true, delivered: false, queued: true };
        },
      },
    };
    assert.equal(await status(), true);
    const checkReceipts = async () => {
      const failed = await send(1);
      assert.equal(failed.isError, true);
      assert.equal(failed.output.reason, "offline");
      assert.equal(failed.details.status, "failed");
      assert.match(text(failed.details.guidance), /Check the refusal reason/);
      const queued = await send(2);
      assert.equal(queued.isError, undefined);
      assert.deepEqual(queued.details, { action: "send", targetLabel: "Editor", status: "queued" });
    };
    await checkReceipts();
    assert.equal((await send(3)).details.status, "uncertain");
    live = undefined;
    assert.equal(await status(), false);
    await checkReceipts();
    const uncertain = await send(3);
    assert.equal(uncertain.isError, true);
    assert.equal(uncertain.details.status, "uncertain");
    await assert.rejects(send(4), /transport is not available/);
    assert.deepEqual(sends, [1, 2, 3]);
  },
);

nodeTest("Overseer picks up live reviewers and streak changes between tool turns", async () => {
  let live: SubagentsHostAdapters | undefined;
  const h = memory({ hostAdapters: () => live });
  const run = await h.call("delegate", { task: "retry" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const fail = () => h.round(child, true);
  assert.equal(await fail(), undefined);
  live = { toolErrorStreak: 0 };
  assert.equal(await fail(), undefined);
  assert.equal(
    checkpointRequest(await fail()).input.prompt,
    "3 consecutive turns reported tool errors.",
  );
  live = { toolErrorStreak: false };
  assert.equal(await fail(), undefined);
  live = { toolErrorStreak: 1 };
  assert.equal(
    checkpointRequest(await fail()).input.prompt,
    "1 consecutive turns reported tool errors.",
  );
  live = { toolErrorStreak: false };
  assert.equal(await fail(), undefined);
  const yieldReview = () =>
    invoke(h.hook("pi.generation")?.onYield, { content: [] }, h.api(42, child), {});
  assert.equal(await yieldReview(), undefined);
  live = { review: () => ({ prompt: "yield" }), reviewAfterTools: () => ({ prompt: "after" }) };
  assert.equal(checkpointRequest(await yieldReview()).input.prompt, "yield");
  assert.equal(checkpointRequest(await fail()).input.prompt, "after");
  live = undefined;
  assert.equal(await yieldReview(), undefined);
});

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
  const to = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  await h.call("intercom", { action: "send", to, message: "earlier" });
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "finished");
  const options = {
    cwd,
    readOnly: true,
    model: "new/large",
    thinking: "high",
    prompt: "next",
  };
  const run = await h.runs("continue", 1, options, 2);
  assert.equal(run.readOnly, true);
  assert.equal(h.member(to).readOnly, false);
  const replay = async () => {
    const receipt = await h.runs("continue", 1, options, 2);
    assert.equal(receipt.readOnly, true);
    assert.deepEqual(receipt, run);
  };
  await replay();
  await h.step(reporter);
  await h.step(reporter);
  const childInputs = () => h.admissions.filter((a) => a.conversationId === to).slice(1);
  return { ...fixture, to, childInputs, replay, reporterId: numberValue(run.reporterId) };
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
    placed.resolve(undefined);
    assert.deepEqual((await moving).checkpoint, { phase: "dispatch" });
    await replay();
    assert.equal((await h.runs("inspect", 2)).readOnly, true);
    assert.equal(h.member(to).readOnly, true);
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
  assert.equal((await moving).status, "terminal");
  assert.equal(h.tasks.size, count);
  assert.deepEqual(childInputs(), []);
  assert.equal(h.config.get(to)?.thinkingLevel, "low");
  assert.deepEqual(h.config.get(to)?.model, { provider: "base", modelId: "small" });
  assert.equal((await h.runs("inspect", 2)).readOnly, false);
  assert.equal(h.member(to).readOnly, false);
  assert.equal(notices.length, 2);
  assert.deepEqual(record(notices[1]).failure, { reason: "failed", detail: "missing folder" });
  const retry = await h.runs("continue", 2, { prompt: "retry" });
  assert.equal(retry.readOnly, false);
  assert.equal(
    h.config.get(to)?.tools?.some(({ name }) => name === "edit"),
    true,
  );
  await h.step(numberValue(retry.reporterId));
  assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
});

nodeTest("a failed fresh move reports once and retires the unplaced child", async () => {
  const { h, placed, started, notices, prepared } = placementFixture();
  const args = { task: "first", cwd: "/gone" };
  const run = await h.call("delegate", args, 1);
  await h.call("delegate", args, 1);
  assert.deepEqual(prepared, ["/gone"]);
  const send = () =>
    h.call("intercom", { action: "send", to: run.conversationId, message: "hello" });
  assert.equal((await send()).status, "queued");
  const moving = h.step(numberValue(run.reporterId));
  await started.promise;
  placed.reject(new Error("not found"));
  assert.equal((await moving).status, "terminal");
  assert.equal((await h.runs("inspect", 1)).status, "failed");
  assert.equal(notices.length, 1);
  assert.deepEqual(record(notices[0]).failure, { reason: "failed", detail: "not found" });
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
  assert.equal((await h.step(numberValue(run.reporterId))).status, "terminal");
  assert.deepEqual(moves, []);
  assert.equal((await h.runs("inspect", 1)).status, "aborted");
  await assert.rejects(
    h.call("intercom", { action: "send", to: run.conversationId, message: "hello" }),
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
      const wake = await h.call("intercom", { action: "send", to, message: "hello" });
      const reporter = numberValue(wake.reporterId);
      await h.step(reporter);
      assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
      h.settle(numberValue(childInputs()[0]?.id), "done");
      await h.step(reporter);
      assert.equal(childInputs()[1]?.draft.content, "Intercom from 1: hello");
      assert.equal(h.member(to).readOnly, false);
    },
  );
}

async function verifyPlacementFence(fixture: Awaited<ReturnType<typeof queuedContinuation>>) {
  const { h, moves, to, childInputs } = fixture;
  const send = () => h.call("intercom", { action: "send", to, message: "hello" });
  assert.deepEqual(childInputs(), []);
  assert.equal(h.config.get(to)?.thinkingLevel, "low");
  assert.equal(h.member(to).readOnly, false);
  const count = h.tasks.size;
  await assert.rejects(send(), /continue.*cwd/);
  await assert.rejects(h.runs("continue", 2, { prompt: "unsafe" }), /continue.*cwd/);
  assert.equal(h.tasks.size, count);

  const attempts = moves.length;
  const retry = await h.runs("continue", 2, { cwd: "/B", readOnly: true, prompt: "retry" });
  await assert.rejects(send(), /continue.*cwd/);
  const reporter = numberValue(retry.reporterId);
  await h.step(reporter);
  assert.equal(moves.length, attempts + 1);
  for (const move of moves) {
    assert.deepEqual(move, { conversationId: to, target: { machine: "local", folder: "/B" } });
  }
  assert.equal(h.member(to).readOnly, true);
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
  assert.equal((await send()).status, "sent");
  assert.equal(childInputs()[2]?.draft.content, "Intercom from 1: hello");
}

nodeTest("stop after the host moves fences implicit wakes until re-placement commits", async () => {
  const fixture = await queuedContinuation("/B");
  const { h, placed, started, moves, reporterId } = fixture;
  const moving = h.step(reporterId);
  await started.promise;
  await h.runs("stop", 2);
  placed.resolve(undefined);
  assert.equal((await moving).status, "terminal");
  assert.equal((await h.runs("inspect", 2)).status, "aborted");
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
  assert.deepEqual(h.tasks.get(reporterId)?.state.checkpoint, attempted);
  abort.abort(new Error("worker restart"));
  placed.resolve(undefined);
  await assert.rejects(moving, /worker restart/);
  assert.deepEqual(h.tasks.get(reporterId)?.state.checkpoint, attempted);
  return fixture;
}

nodeTest("stop before replay cannot forget a cancelled continuation's move attempt", async () => {
  const fixture = await interruptedContinuation();
  const { h, reporterId, moves } = fixture;
  await h.runs("stop", 2);
  assert.equal((await h.step(reporterId)).status, "terminal");
  assert.equal((await h.runs("inspect", 2)).status, "aborted");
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
  assert.equal((await moving).status, "terminal");
  assert.equal((await h.runs("inspect", 2)).status, "failed");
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
  const moving = h.step(numberValue(retry.reporterId));
  await started.promise;
  placed.reject(new Error("missing folder"));
  await moving;
  await assert.rejects(send(), /continue.*cwd/);
  assert.deepEqual(childInputs(), []);
});

nodeTest("worker cancellation resumes the saved move before dispatch", async () => {
  const { h, placed, started, moves, notices } = placementFixture();
  const run = await h.call("delegate", { task: "start", cwd: "/next" }, 1);
  const reporter = numberValue(run.reporterId);
  const abort = new AbortController();
  const moving = h.step(reporter, false, { abortSignal: abort.signal });
  await started.promise;
  abort.abort(new Error("worker restart"));
  placed.resolve(undefined);
  await assert.rejects(moving, /worker restart/);
  assert.deepEqual(h.tasks.get(reporter)?.state.checkpoint, { phase: "move", attempted: true });
  assert.deepEqual(notices, []);
  assert.equal((await h.runs("inspect", 1)).status, "pending");
  assert.deepEqual((await h.step(reporter)).checkpoint, { phase: "dispatch" });
  assert.equal(moves.length, 2);
  assert.deepEqual(moves[0], moves[1]);
  await h.step(reporter);
  assert.equal(h.admissions[0]?.draft.content, "start");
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
  const change = roam.config.get(numberValue(started.conversationId));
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
  const child = numberValue(run.conversationId);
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

nodeTest("intercom claim reads message and last pins visible assistant entries", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "hi", name: "one" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  assert.deepEqual(
    await h.call("intercom", { action: "claim", message: "  reviewing  docs " }, undefined, child),
    { workingOn: "reviewing docs" },
  );
  assert.equal(
    records((await h.call("intercom", { action: "list" })).peers).at(-1)?.workingOn,
    "reviewing docs",
  );
  assert.deepEqual(
    await h.call(
      "intercom",
      { action: "claim", workingOn: "", message: "ignored" },
      undefined,
      child,
    ),
    { workingOn: "" },
  );
  const clearedPeer = records((await h.call("intercom", { action: "list" })).peers).at(-1);
  assert.ok(clearedPeer);
  assert.equal("workingOn" in clearedPeer, false);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "x🪴y");
  await h.step(reporter);
  const answerId = numberValue(
    h.entries.find((entry) => entry.kind === "pi.assistant" && entry.conversationId === child)?.id,
  );
  const toolOnlyId = Math.max(...h.entries.map((entry) => entry.id)) + 1;
  h.entries.push({
    id: toolOnlyId,
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "toolCall" }] }],
  });
  assert.equal((await h.call("intercom", { action: "last", to: "one" })).text, "x🪴y");
  const pinned = await h.execution("intercom", {
    action: "last",
    to: child,
    entryId: answerId,
    limit: 1,
  });
  assert.equal(pinned.output.text, "x");
  assert.equal(pinned.details.truncated, true);
  assert.equal(pinned.details.nextOffset, 1);
  assert.match(
    text(pinned.details.guidance),
    new RegExp(`last to=${child} entryId=${answerId} offset=1`),
  );
  const otherId = Math.max(...h.entries.map((entry) => entry.id)) + 1;
  h.entries.push({
    id: otherId,
    conversationId: 1,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "elsewhere" }] }],
  });
  await assert.rejects(
    h.execution("intercom", { action: "last", to: "one", entryId: otherId }),
    /not found/,
  );
});

nodeTest("inspect reports truncation metadata and continuation guidance", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "report" }, 1);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  h.settle(numberValue(h.admissions[0]?.id), "abcdef");
  await h.step(reporter);
  const page = await h.runs("inspect", 1, { length: 2 });
  assert.equal(page.text, "ab");
  assert.equal(page.truncated, true);
  assert.equal(page.nextOffset, 2);
  assert.match(text(page.guidance), /inspect runId=1 offset=2/);
  const full = await h.runs("inspect", 1);
  assert.equal(full.truncated, false);
  assert.equal("guidance" in full, false);
});

nodeTest("continue without checkpointId queues guidance behind review", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const hooks = h.hook("pi.generation");
  const result = await invoke(hooks?.onYield, { content: [] }, h.api(42, child), {});
  const request = records(record(result).tasks)[0];
  assert.ok(request);
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  const guide = await h.execution("agent_runs", {
    action: "continue",
    runId: 1,
    prompt: "more",
  });
  assert.equal(guide.output.status, "queued");
  assert.equal(guide.details.awaitingReview, true);
  assert.equal(guide.details.checkpointId, checkpointId);
  assert.match(text(guide.output.guidance), new RegExp(`checkpointId ${checkpointId}`));
  const approval = await h.execution("agent_runs", {
    action: "continue",
    runId: 1,
    checkpointId,
  });
  assert.equal(approval.details.decision, "approved");
  await h.step(checkpointId);
  assert.equal((await h.runs("inspect", 1)).checkpoint, undefined);
});

nodeTest("stop clears an active checkpoint and stops its parked task", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const hooks = h.hook("pi.generation");
  const result = await invoke(hooks?.onYield, { content: [] }, h.api(42, child), {});
  const request = records(record(result).tasks)[0];
  assert.ok(request);
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  const stopped = await h.runs("stop", 1, {}, 7);
  assert.equal(stopped.status, "stopping");
  const inspected = await h.execution("agent_runs", { action: "inspect", runId: 1 });
  assert.equal(inspected.details.awaitingReview, false);
  assert.equal(record(inspected.output).checkpoint, undefined);
  assert.deepEqual(h.signals.get(`${checkpointId}:stop`), { runId: 1 });
  assert.deepEqual(record((await h.wake(checkpointId)).outcome), { status: "aborted" });
});

nodeTest("closed checkpoint leaves abort and failure reporting to its live reporter", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const request = checkpointRequest(
    await invoke(h.hook("pi.generation")?.onYield, { content: [] }, h.api(42, child), {}),
  );
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  h.failures.taskId = checkpointId;
  h.failures.result = "closed";
  await assert.rejects(h.runs("continue", 1, { checkpointId }), /closed/);
  assert.deepEqual(h.signals.get(`${reporter}:stop`), { runId: 1 });
  assert.deepEqual(h.aborted, []);
  assert.equal((await h.runs("stop", 1)).status, "stopping");
  // An older worker could have committed the fence without signaling the reporter.
  h.signals.delete(`${reporter}:stop`);
  assert.equal((await h.runs("stop", 1)).status, "stopping");
  await h.wake(reporter);
  assert.deepEqual(h.aborted, [child]);
  assert.equal((await h.runs("inspect", 1)).status, "failed");
  const reports = h.admissions.filter((item) =>
    item.draft.requestId.endsWith(`:report:${reporter}`),
  );
  assert.equal(reports.length, 1);
  assert.match(text(reports[0]?.draft.content), /Checkpoint task closed/);
});

nodeTest("stop reconciles a stopping run when its reporter is already closed", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "crash" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const stopping = await h.runs("stop", 1);
  assert.equal(stopping.status, "stopping");
  h.failures.result = "closed";
  await assert.rejects(h.runs("stop", 1), /closed/);
  delete h.failures.result;
  const inspected = await h.runs("inspect", 1);
  assert.equal(inspected.status, "failed");
  assert.match(text(inspected.reason), /closed/);
  assert.deepEqual(h.aborted, [child]);
  assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
  await h.step(numberValue(run.reporterId), true);
  assert.deepEqual(await h.runs("inspect", 1), inspected);
  assert.deepEqual(h.aborted, [child]);
});

nodeTest("stop reconciles a closed reporter and active checkpoint", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const hooks = h.hook("pi.generation");
  const result = await invoke(hooks?.onYield, { content: [] }, h.api(42, child), {});
  const request = records(record(result).tasks)[0];
  assert.ok(request);
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  await h.call("intercom", { action: "send", to: child, message: "keep" });
  await h.runs("continue", 1, { prompt: "withdraw" });
  h.failures.taskId = numberValue(run.reporterId);
  h.failures.result = "closed";
  const api = h.api(7, 1);
  const control = h.extension.tools.find((tool) => tool.name === "agent_runs");
  assert.ok(control);
  // Observe each commit as a restart would. A failure must never be visible on its own.
  const commit = async (change: unknown) => {
    const committed = await api.commit(change);
    const current = await h.runs("inspect", 1);
    if (current.status === "failed") {
      assert.equal(h.member(child).latestRunId, current.successor);
      assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
    }
    return committed;
  };
  await assert.rejects(
    async () => invoke(control.execute, { action: "stop", runId: 1 }, { ...api, commit }, {}),
    /closed/,
  );
  delete h.failures.result;
  const inspected = await h.runs("inspect", 1);
  assert.equal(inspected.status, "failed");
  assert.match(text(inspected.reason), /closed/);
  assert.equal(inspected.checkpoint, undefined);
  assert.deepEqual(h.aborted, [child]);
  assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
  assert.deepEqual(h.signals.get(`${checkpointId}:stop`), { runId: 1 });
  const successor = await h.runs("inspect", numberValue(inspected.successor));
  const dispatch = await h.step(numberValue(successor.reporterId));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: keep");
  assert.equal(dispatch.status, "sleeping", "the withdrawn prompt was not handed off");
});

nodeTest(
  "reporter abort notifies, aborts child, stops checkpoint, and hands off kept messages",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const hooks = h.hook("pi.generation");
    const result = await invoke(hooks?.onYield, { content: [] }, h.api(42, child), {});
    const request = records(record(result).tasks)[0];
    assert.ok(request);
    const checkpointId = h.spawn(request.task, request.input, child);
    await h.step(checkpointId);
    const send = await h.call("intercom", { action: "send", to: child, message: "keep" });
    assert.equal(send.status, "queued");
    const aborted = await h.step(reporter, true);
    assert.equal(aborted.status, "terminal");
    assert.deepEqual(record(aborted.outcome), { status: "aborted" });
    assert.deepEqual(h.aborted, [child]);
    const inspected = await h.runs("inspect", 1);
    assert.equal(inspected.status, "failed");
    assert.equal(inspected.reason, "Reporter aborted");
    assert.equal(inspected.checkpoint, undefined);
    assert.match(text(h.admissions.at(-1)?.draft.content), /failed: Reporter aborted/);
    assert.notEqual(inspected.successor, undefined);
    assert.deepEqual(h.signals.get(`${checkpointId}:stop`), { runId: 1 });
    assert.deepEqual(record((await h.wake(checkpointId)).outcome), { status: "aborted" });
  },
);

nodeTest("a completed answer ends a tool-error streak while retries stay in it", async () => {
  const h = memory({ toolErrorStreak: 2 });
  const run = await h.call("delegate", { task: "retry" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  assert.equal(await h.round(child, true), undefined);
  h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: "answer" }] }],
  });
  assert.equal(await h.round(child, true), undefined);
  h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [
      {
        role: "assistant",
        isError: true,
        stopReason: "error",
        content: [{ type: "toolCall" }],
      },
    ],
  });
  const request = checkpointRequest(await h.round(child, true));
  assert.equal(request.input.prompt, "2 consecutive turns reported tool errors.");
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
