import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test as nodeTest } from "node:test";
import * as builders from "@earendil-works/pi-schema";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createSubagentsDurableRuntime } from "../../src/durable/core.ts";
import {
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
  type LiveRun,
  type SignalResult,
  type Submission,
  type SubmissionDraft,
  type SubagentsDurableOptions,
  type SubagentsHostAdapters,
  type ToolExecutionApi,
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
  const shared = new Set(["../shared/utf16-page.js", "../shared/inspect-limit.js"]);
  for (const file of [...files, ...shared]) {
    const source = readFileSync(resolve(folder, file), "utf8");
    assert.doesNotMatch(
      source,
      /node:|@earendil-works\/(?:pi-coding-agent|pi-roam|chord)|(?:from|import)\s*[("'\s]+@earendil-works\/pi-durable/,
    );
    for (const [, specifier] of source.matchAll(/(?:from|import)\s*["']([^"']+)["']/g)) {
      assert.equal(shared.has(file), false, "shared paging must stay dependency-free");
      if (specifier === "../shared/utf16-page.js") {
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
function memory(
  options: SubagentsDurableOptions = {},
  {
    withUsageDoc = false,
    parent = {},
    models,
  }: {
    readonly withUsageDoc?: boolean;
    readonly parent?: Pick<AgentChange, "model" | "thinkingLevel">;
    readonly models?: ToolExecutionApi["models"];
  } = {},
) {
  let next = 100;
  let now = 1000;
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
  const requestIds = new Map<string, number>();
  const aborted: number[] = [];
  const tokens = new Set<object>();
  const signals = new Map<string, unknown>();
  const memos = new Map<string, Json>();
  type FakeWatch = {
    readonly id: number;
    readonly key: string;
    readonly valueHolder: { value: unknown };
    started: boolean;
    stopped: boolean;
    listener?: (
      call: { kind: "value"; value: unknown } | { kind: "failed"; error: unknown },
    ) => Promise<void>;
    readonly closed: Promise<unknown>;
    resolveClosed: (value: unknown) => void;
  };
  const watches = new Map<string, Set<FakeWatch>>();
  const createdWatches: FakeWatch[] = [];
  let watchCalls = 0;
  const forks: number[] = [];
  const failures: {
    result?: SignalResult;
    taskId?: number;
    deferAbort?: boolean;
    entries?: () => never;
    beforeCommit?: () => Promise<void>;
    queueWithoutRun?: boolean;
    continuePlacesInbox?: boolean;
    watchDoc?: (call: number, kind: string) => void;
    failWatchStart?: { readonly kind: string; readonly conversationId: number };
  } = {};
  type FakeInboxItem = { id: number; mode: string; onAbort?: string };
  type FakeInboxState = { items: FakeInboxItem[] };
  type FakeLiveState = { run?: LiveRun };
  const live = { definition: { kind: "pi.live", initial: (): FakeLiveState => ({}) } };
  const usageDoc = {
    definition: { kind: "pi.usage", initial: () => ({ models: {}, tools: {} }) },
  };
  const inboxToken = {
    definition: { kind: "pi.inbox", initial: (): FakeInboxState => ({ items: [] }) },
  };
  const agentToken = { definition: { kind: "pi.agent", initial: () => ({}) } };
  const primitives = {
    LiveDoc: live,
    ...(withUsageDoc ? { UsageDoc: usageDoc } : {}),
    InboxDoc: inboxToken,
    AgentDoc: agentToken,
    ToolTask: { definition: { name: "pi.tool" } },
    GenerationTask: { definition: { name: "pi.generation" } },
    AssistantEntry: { kind: "pi.assistant" },
    CompactionEntry: { kind: "pi.compaction" },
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
      const { tools, modelTools, ...rest } = change;
      Object.assign(doc(agentToken, id), rest, {
        ...(tools === undefined ? {} : { tools: tools.map((tool) => tool.name) }),
        ...(modelTools === undefined ? {} : { modelTools: modelTools.map((tool) => tool.name) }),
      });
      config.set(id, change);
    },
    section: (key: string, render: object, opts: object) => ({ key, render, ...opts }),
    hook: (task: TaskToken, handlers: object) => ({ task: task.definition.name, handlers }),
    hookTask: (task: TaskToken, input: Json) => ({ task, input }),
  };
  const { extension, checkpoint } = createSubagentsDurableRuntime(
    primitives,
    {
      ...builders,
      checkValue(shape, value) {
        const result = compile(shape).validate(value);
        return result.ok
          ? undefined
          : result.errors.map((error) => `${error.path}: ${error.message}`).join("; ");
      },
    },
    options,
  );
  function doc(token: typeof live, id: number): FakeLiveState;
  function doc(token: typeof inboxToken, id: number): FakeInboxState;
  function doc(token: Doc<Record<string, unknown>>, id: number): Record<string, unknown>;
  function doc(token: Doc<Record<string, unknown>>, id: number): Record<string, unknown> {
    const key = `${token.definition.kind}:${id}`;
    const existing = docs.get(key);
    if (existing !== undefined) {
      return existing;
    }
    const value = token.definition.initial();
    docs.set(key, value);
    return value;
  }
  const liveState = (conversationId: number) => doc(live, conversationId);
  const inboxState = (conversationId: number) => doc(inboxToken, conversationId);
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
    task: (id: number) => {
      readable();
      const found: Record<string, Json> = {};
      let present = false;
      const prefix = `${id}:`;
      for (const [key, value] of memos) {
        if (key.startsWith(prefix)) {
          found[key.slice(prefix.length)] = value;
          present = true;
        }
      }
      return present ? { memos: found } : undefined;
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
    settleSubmission: (
      id: number,
      value:
        | { readonly status: "done"; readonly answer: number }
        | { readonly status: "unanswered"; readonly reason: string; readonly detail?: Json },
    ) => {
      const existing = submissions.get(id);
      if (
        existing === undefined ||
        (existing.status !== "queued" && existing.status !== "placed")
      ) {
        return;
      }
      written = true;
      submissions.set(id, { ...existing, ...value });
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
      const result = await invoke(change, tx);
      notifyWatchers();
      return result;
    } finally {
      inside = false;
    }
  }
  function clearMemos(taskId: number) {
    const prefix = `${taskId}:`;
    for (const key of memos.keys()) {
      if (key.startsWith(prefix)) {
        memos.delete(key);
      }
    }
  }
  function notifyWatchers() {
    for (const [key, set] of watches) {
      const current = docs.get(key);
      if (current === undefined) {
        continue;
      }
      for (const watch of set) {
        if (!watch.started || watch.stopped) {
          continue;
        }
        const value = structuredClone(current);
        watch.valueHolder.value = structuredClone(value);
        queueMicrotask(() => {
          const listener = watch.listener;
          if (!watch.stopped && listener !== undefined) {
            void listener({ kind: "value", value }).catch((error: unknown) => {
              queueMicrotask(() => {
                throw error;
              });
            });
          }
        });
      }
    }
  }
  function settle(id: number, answer?: string, reason = "aborted", detail?: string) {
    const submission = submissions.get(id);
    assert.ok(submission);
    const { conversationId } = submission;
    const placed = submission.status === "placed";
    const state = liveState(conversationId);
    if (state.run?.taskId !== undefined) {
      clearMemos(numberValue(state.run.taskId));
    }
    delete state.run;
    const inbox = inboxState(conversationId);
    const index = inbox.items.findIndex((item) => item.id === id);
    if (index >= 0) {
      inbox.items.splice(index, 1);
    }
    if (answer !== undefined && placed) {
      const nextIndex = inbox.items.findIndex(
        (item) => item.mode === "steer" || item.mode === "followUp",
      );
      const nextItem = nextIndex >= 0 ? inbox.items.splice(nextIndex, 1)[0] : undefined;
      const nextSubmission = nextItem === undefined ? undefined : submissions.get(nextItem.id);
      if (nextItem !== undefined && nextSubmission?.status === "queued") {
        submissions.set(nextItem.id, { ...nextSubmission, status: "placed" });
        state.run = { first: nextItem.id, inputs: [nextItem.id], taskId: 42 };
      }
    }
    if (answer === undefined) {
      submissions.set(id, {
        ...submission,
        status: "unanswered",
        reason,
        ...(detail === undefined ? {} : { detail }),
      });
      notifyWatchers();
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
    notifyWatchers();
  }
  function settleRun(
    conversationId: number,
    outcome: { answer: string } | { reason?: string; detail?: string },
  ) {
    const state = liveState(conversationId);
    const run = state.run;
    assert.ok(run, "Missing live run");
    const ids = [...run.inputs];
    if (run.taskId !== undefined) {
      clearMemos(numberValue(run.taskId));
    }
    delete state.run;
    const inbox = inboxState(conversationId);
    inbox.items = inbox.items.filter((item) => !ids.includes(item.id));
    if ("answer" in outcome) {
      const entryId = ++next;
      entries.push({
        id: entryId,
        conversationId,
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: outcome.answer }] }],
      });
      for (const id of ids) {
        const submission = submissions.get(id);
        assert.ok(submission);
        submissions.set(id, { ...submission, status: "done", answer: entryId });
      }
      const modes = new Set<string>();
      const selected: FakeInboxItem[] = [];
      for (const item of inbox.items) {
        if (item.mode === "write" || modes.has(item.mode)) {
          continue;
        }
        modes.add(item.mode);
        selected.push(item);
      }
      if (selected.length > 0) {
        inbox.items = inbox.items.filter((item) => !selected.includes(item));
        for (const item of selected) {
          const queued = submissions.get(item.id);
          if (queued?.status === "queued") {
            submissions.set(item.id, { ...queued, status: "placed" });
          }
        }
        const first = selected[0];
        assert.ok(first);
        state.run = {
          first: first.id,
          inputs: selected.map((item) => item.id),
          taskId: 42,
        };
      }
    } else {
      const reason = outcome.reason ?? "aborted";
      for (const id of ids) {
        const submission = submissions.get(id);
        assert.ok(submission);
        submissions.set(id, {
          ...submission,
          status: "unanswered",
          reason,
          ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
        });
      }
    }
    notifyWatchers();
  }
  function watchDoc(token: Doc<object>, id: number) {
    failures.watchDoc?.(++watchCalls, token.definition.kind);
    const key = `${token.definition.kind}:${id}`;
    const value = structuredClone(docs.get(key) ?? record(token.definition.initial()));
    const valueHolder = { value };
    let resolveClosed: (value: unknown) => void = () => {};
    const closed = new Promise<unknown>((done) => {
      resolveClosed = done;
    });
    const watch: FakeWatch = {
      id,
      key,
      valueHolder,
      started: false,
      stopped: false,
      closed,
      resolveClosed,
    };
    createdWatches.push(watch);
    const handle = {
      get value() {
        return valueHolder.value;
      },
      start(
        listener: (
          call: { kind: "value"; value: unknown } | { kind: "failed"; error: unknown },
        ) => Promise<void>,
      ) {
        watch.started = true;
        watch.listener = listener;
        let set = watches.get(key);
        if (set === undefined) {
          set = new Set();
          watches.set(key, set);
        }
        set.add(watch);
        if (
          failures.failWatchStart?.kind === token.definition.kind &&
          failures.failWatchStart.conversationId === id
        ) {
          delete failures.failWatchStart;
          watch.stopped = true;
          set.delete(watch);
          void listener({ kind: "failed", error: new Error("watch failed") }).catch(
            (error: unknown) => {
              queueMicrotask(() => {
                throw error;
              });
            },
          );
          resolveClosed({ kind: "failed" });
          return;
        }
        const latest = docs.get(key);
        if (latest !== undefined && JSON.stringify(latest) !== JSON.stringify(valueHolder.value)) {
          notifyWatchers();
        }
      },
      stop() {
        if (!watch.stopped) {
          watch.stopped = true;
          watches.get(key)?.delete(watch);
          resolveClosed({ kind: "stopped" });
        }
        return closed;
      },
      closed,
    };
    return handle;
  }
  function conversation(conversationId: number) {
    assert.equal(inside, false, "handle acquired in commit");
    function dedupedSubmissionId(draft: SubmissionDraft): number | undefined {
      const { requestId } = draft;
      if (requestId === undefined) {
        return undefined;
      }
      const existingId = requestIds.get(`${conversationId}:${requestId}`);
      if (existingId === undefined) {
        return undefined;
      }
      const existing = submissions.get(existingId);
      assert.ok(existing);
      if (existing.type !== draft.type) {
        throw new Error(
          `Request ${requestId} already identifies a submission of type ${existing.type}`,
        );
      }
      return existingId;
    }
    function rememberRequestId(draft: SubmissionDraft, id: number) {
      if (draft.requestId !== undefined) {
        requestIds.set(`${conversationId}:${draft.requestId}`, id);
      }
    }
    function placeContinueInbox(): number[] {
      const inbox = inboxState(conversationId);
      const writes = inbox.items.filter((item) => item.mode === "write");
      const modes = new Set<string>();
      const selected: FakeInboxItem[] = [];
      for (const item of inbox.items) {
        if (item.mode === "write" || modes.has(item.mode)) {
          continue;
        }
        modes.add(item.mode);
        selected.push(item);
      }
      const removed = new Set([...writes, ...selected]);
      inbox.items = inbox.items.filter((item) => !removed.has(item));
      const placed: number[] = [];
      for (const item of selected) {
        const queued = submissions.get(item.id);
        if (queued !== undefined && queued.status === "queued") {
          submissions.set(item.id, { ...queued, status: "placed" });
        }
        placed.push(item.id);
      }
      return placed;
    }
    return {
      id: conversationId,
      admit: (_tx: object, draft: SubmissionDraft) => {
        assert.ok(inside);
        readable();
        const existingId = dedupedSubmissionId(draft);
        if (existingId !== undefined) {
          return existingId;
        }
        written = true;
        const state = liveState(conversationId);
        if (draft.type === "input" && draft.whenIdle === "reject") {
          assert.notEqual(state.run, undefined, "conversation idle");
        }
        if (draft.type === "continue") {
          assert.equal(state.run, undefined, "conversation busy");
          const id = ++next;
          const placed = failures.continuePlacesInbox === true ? placeContinueInbox() : [];
          state.run = { first: placed[0] ?? id, inputs: [...placed, id], taskId: 42 };
          submissions.set(id, { conversationId, id, type: "continue", status: "placed" });
          rememberRequestId(draft, id);
          return id;
        }
        const id = ++next;
        const inbox = inboxState(conversationId);
        const status = state.run === undefined && inbox.items.length === 0 ? "placed" : "queued";
        if (status === "queued") {
          inbox.items.push({
            id,
            mode: draft.whenBusy === "steer" ? "steer" : "followUp",
            ...(draft.onAbort === "keep" ? { onAbort: "keep" } : {}),
          });
        }
        if (failures.queueWithoutRun !== true || status === "placed") {
          state.run ??= { first: id, inputs: [id], taskId: 42 };
        }
        admissions.push({ conversationId, draft, id });
        submissions.set(id, { conversationId, id, type: draft.type, status });
        rememberRequestId(draft, id);
        return id;
      },
      abort: () => {
        assert.equal(inside, false);
        aborted.push(conversationId);
        if (failures.deferAbort === true) {
          return;
        }
        const state = liveState(conversationId);
        const inbox = inboxState(conversationId);
        for (const submission of submissions.values()) {
          if (submission.conversationId !== conversationId) {
            continue;
          }
          const status = submission.status;
          if (status !== "placed" && status !== "queued") {
            continue;
          }
          const queuedIndex = inbox.items.findIndex((item) => item.id === submission.id);
          const kept = queuedIndex >= 0 && inbox.items[queuedIndex]?.onAbort === "keep";
          if (status === "queued" && kept) {
            continue;
          }
          if (queuedIndex >= 0) {
            inbox.items.splice(queuedIndex, 1);
          }
          if (state.run?.taskId !== undefined) {
            clearMemos(numberValue(state.run.taskId));
          }
          settle(submission.id);
        }
        delete state.run;
        notifyWatchers();
      },
    };
  }
  const agent = {
    cwd: "/parent",
    extensions: [named("base"), named(extension.name)],
    thinkingLevel: "off",
    ...parent,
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
      now: () => now,
      callId: "same-provider-id",
      models,
      conversation,
      commit,
      agent: () => agent,
      snapshot: doc,
      entry,
      entries: (
        query: Omit<EntryQuery, "conversationId">,
        limit: number,
        cursor?: { offset: number },
      ) => {
        if (failures.entries !== undefined) {
          failures.entries();
        }
        return scan({ ...query, conversationId }, limit, cursor);
      },
      memo: (name: string, ...args: [Json, object] | [object]) => {
        const key = `${taskId}:${name}`;
        if (args.length === 2 && !memos.has(key)) {
          const [value] = args;
          memos.set(key, structuredClone(value));
        }
        return memos.get(key);
      },
      watchDoc,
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
        const before = failures.beforeCommit;
        if (before !== undefined) {
          delete failures.beforeCommit;
          await before();
        }
        const committed = await commit(change);
        if (committed !== undefined) {
          task.state = record(committed);
        }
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
      rawOutput: textAt(result.output),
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
  function hostAdmit(
    conversationId: number,
    content: string,
    onAbort: "keep" | "withdraw" = "withdraw",
  ) {
    const handle = conversation(conversationId);
    return commit(async (txObj: object) =>
      handle.admit(txObj, {
        type: "input",
        content,
        whenBusy: "steer",
        onAbort,
        requestId: `host:${content}`,
      }),
    ).then((id) => numberValue(id));
  }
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
    advanceClock: (ms: number) => {
      now += ms;
    },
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
    usageDoc,
    inbox: inboxState,
    tasks,
    createdWatches,
    admissions,
    submissions,
    settle,
    settleRun,
    aborted,
    entries,
    addEntry,
    owners,
    forks,
    config,
    extension,
    checkpoint,
    hook,
    spawn,
    hostAdmit,
    failures,
    memos,
    signals,
  };
}

function spawnYieldResult(
  h: ReturnType<typeof memory>,
  child: number,
  answer: string,
  result: unknown,
) {
  if (result === undefined) {
    return;
  }
  const entryId = h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: answer }] }],
  });
  record(h.doc(h.live, child).run).yield = { answer: entryId, tasks: [] };
  const request = checkpointRequest(result);
  return { request, id: h.spawn(request.task, request.input, child) };
}
async function resolvesWithin<T>(promise: Promise<T>, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 1_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
async function invokeYieldTask(h: ReturnType<typeof memory>, child: number, answer: string) {
  const result = await invoke(
    h.hook("pi.generation")?.onYield,
    { content: [{ type: "text", text: answer }] },
    h.api(42, child),
    {},
  );
  return spawnYieldResult(h, child, answer, result);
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
    const first = await h.call(
      "delegate",
      { task: "Review", name: "Editor", model: "vendor/child" },
      1,
    );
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
      runId: 1,
      checkpointId,
      childModel: "vendor/child",
      toolErrorTurns: 2,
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
      cwd: "/parent",
      model: "vendor/child",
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

nodeTest("structured Overseer evidence survives publication and child completion", async () => {
  const evidence = {
    model: "vendor/reviewer",
    changedFiles: ["parser.ts"],
    findings: [{ kind: "bug", file: "parser.ts", excerpt: "+return;", why: "Drops empty input" }],
    diffCommand: "git diff",
    diffExcerpt: "+return;",
    judgeUnavailable: "Fallback reviewer timed out",
    overseerNotes: ["Check blank lines"],
  };
  const h = memory({
    reviewAfterTools: () => ({ prompt: "Review the fallback.", evidence }),
    inputDraft: ({ text: content, ...notice }) => ({
      content,
      entry: { kind: notice.kind, data: notice },
    }),
  });
  const run = await h.call("delegate", { task: "Review", model: "vendor/child" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const request = checkpointRequest(await h.round(child, false));
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  assert.deepEqual(h.admissions.at(-1)?.draft.entry?.data, {
    ...evidence,
    kind: "checkpoint",
    label: "Review",
    reason: "Review the fallback.",
    runId: 1,
    checkpointId,
    childModel: "vendor/child",
  });
  const paused = await h.runs("inspect", 1);
  assert.equal(paused.model, "vendor/child");
  assert.deepEqual(paused.changedFiles, evidence.changedFiles);
  assert.deepEqual(paused.judgeCheckpoints, [
    { checkpointId, stage: "afterTools", model: "vendor/reviewer" },
  ]);
  assert.equal(paused.judgeUnavailable, evidence.judgeUnavailable);
  assert.deepEqual(paused.overseerNotes, evidence.overseerNotes);
  await h.runs("continue", 1, { checkpointId });
  await h.step(checkpointId);
  h.settle(numberValue(h.admissions[0]?.id), "Done");
  await h.step(reporter);
  const report = record(h.admissions.at(-1)?.draft.entry?.data);
  assert.deepEqual(report.changedFiles, ["parser.ts"]);
  assert.equal(report.model, "vendor/child");
});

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
    const change = h.config.get(numberValue(run.conversationId));
    assert.deepEqual(change?.model, { provider: "vendor", modelId: expectedModel });
    assert.equal(change.thinkingLevel, expectedThinking);
  }
  await assert.rejects(
    h.call("delegate", { task: "Review", model: "vendor/target:high", thinking: "low" }),
    /thinking conflicts with the model's thinking suffix/u,
  );
  assert.ok(first);
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  await h.step(reporter);
  h.settle(numberValue(h.admissions.at(-1)?.id), "Done");
  await h.step(reporter);
  const next = await h.runs("continue", numberValue(first.runId), {
    prompt: "Review again",
    model: "vendor/target",
  });
  assert.deepEqual(h.config.get(child)?.model, { provider: "vendor", modelId: "target" });
  assert.equal(h.config.get(child)?.thinkingLevel, "low");
  assert.equal((await h.runs("inspect", numberValue(next.runId))).rootId, first.runId);
  adapterPresent = false;
  const fallback = await h.call("delegate", { task: "Review", model: "vendor/target" });
  assert.equal(h.config.get(numberValue(fallback.conversationId))?.thinkingLevel, "high");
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
    const child = numberValue(first.conversationId);
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "first" });
    assert.equal(h.config.get(child)?.thinkingLevel, "low");
    assert.deepEqual([...loaded], ["first"]);

    blocked = true;
    const replay = await h.call("delegate", input, 1);
    assert.equal(replay.runId, first.runId);
    assert.deepEqual(attempts, ["google/first:low"]);
    await assert.rejects(
      h.call("delegate", { task: "Refused", model: "google/not-offered" }),
      /does not grant Use/u,
    );
    assert.deepEqual(
      [...h.config.keys()].filter((id) => id !== 1),
      [child],
    );

    const reporter = numberValue(first.reporterId);
    await h.step(reporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "Done");
    await h.step(reporter);
    await assert.rejects(
      h.runs("continue", numberValue(first.runId), { prompt: "Try again", model: "google/second" }),
      /does not grant Use/u,
    );
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "first" });

    blocked = false;
    const second = await h.runs("continue", numberValue(first.runId), {
      prompt: "Try again",
      model: `${provider}/second`,
    });
    assert.deepEqual(h.config.get(child)?.model, { provider, modelId: "second" });
    assert.deepEqual([...loaded], ["first", "second"]);
    const nextReporter = numberValue(second.reporterId);
    await h.step(nextReporter);
    h.settle(numberValue(h.admissions.at(-1)?.id), "Done again");
    await h.step(nextReporter);
    await h.runs("continue", numberValue(second.runId), { prompt: "Keep the model" });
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
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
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
  assert.equal(active.elapsedMs, 240);
  assert.equal(active.cwd, "/work");
  assert.equal(active.model, "vendor/parent");
  assert.equal(active.thinking, "high");
  assert.equal(active.context, "fresh");
  assert.equal(active.rootId, 1);
  assert.equal(active.turns, 1);
  assert.equal(active.compactions, 1);
  assert.equal(records((await h.call("agent_runs", { action: "list" })).runs)[0]?.elapsedMs, 240);
  h.advanceClock(130);
  h.settle(submissionId, "Done");
  await h.step(reporter);
  h.advanceClock(750);
  const settled = await h.runs("inspect", 1);
  assert.equal(settled.elapsedMs, 370);
  assert.equal(settled.turns, 2);
  assert.equal(settled.compactions, 1);
});

nodeTest("inspect caps the model reply at 50 KiB and resumes at a UTF-8 boundary", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "Review" }, 1);
  const reporter = numberValue(run.reporterId);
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
    assert.equal(output.offset, offset);
    reconstructed += text(output.text);
    const end = numberValue(output.endOffset);
    assert.ok(end > offset);
    assert.equal(output.nextOffset, output.truncated === true ? end : undefined);
    offset = end;
  }
  assert.equal(reconstructed, answer);
});

nodeTest("run pages summarize bulky review evidence", async () => {
  const h = memory({
    reviewAfterTools: () => ({
      prompt: "Review the cross-project change.",
      evidence: {
        changedFiles: Array.from(
          { length: 900 },
          (_, index) =>
            `packages/agent-runtime/src/features/generated-configuration/schema-variants/model-${index}.ts`,
        ),
        overseerNotes: ["Check compatibility with the old schema."],
      },
    }),
  });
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
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = numberValue(h.admissions.at(-1)?.id);
  const request = checkpointRequest(await h.round(child, false));
  const checkpointId = h.spawn(request.task, request.input, child);
  await h.step(checkpointId);
  h.advanceClock(75);

  async function compactRow(action: "list" | "unhandled") {
    const page = await h.execution("agent_runs", { action });
    const bytes = Buffer.byteLength(page.rawOutput);
    assert.ok(bytes < 1024, `${action} returned ${bytes} bytes for one run`);
    assert.deepEqual(page.subject(), { action, total: 1 });
    const [row] = records(page.output.runs);
    assert.ok(row);
    for (const key of ["changedFiles", "overseerNotes", "judgeCheckpoints"]) {
      assert.equal(key in row, false);
    }
    assert.equal(row.runId, 1);
    assert.equal(row.model, "vendor/editor");
    assert.equal(row.cwd, "/work");
    assert.equal(row.handled, false);
    assert.equal(row.changedFileCount, 900);
    assert.equal(row.judgeCheckpointCount, 1);
    assert.equal(row.overseerNoteCount, 1);
    return row;
  }
  const paused = await compactRow("list");
  assert.equal(paused.status, "running");
  assert.equal(paused.elapsedMs, 75);
  assert.deepEqual(paused.checkpoint, { runId: 1, checkpointId, stage: "afterTools" });

  const { output, rawOutput } = await h.execution("agent_runs", { action: "inspect", runId: 1 });
  assert.ok(Buffer.byteLength(rawOutput) <= 50 * 1024);
  assert.equal(output.metadataTruncated, true);
  assert.equal(output.changedFiles, undefined);
  assert.deepEqual(output.overseerNotes, ["Check compatibility with the old schema."]);
  assert.equal(record(output.checkpoint).checkpointId, checkpointId);
  assert.deepEqual(
    [
      output.name,
      output.model,
      output.cwd,
      output.thinking,
      output.elapsedMs,
      output.readOnly,
      output.handled,
      output.rootId,
      output.context,
      output.anchorId,
      output.reporterId,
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
      run.anchorId,
      run.reporterId,
    ],
  );

  await h.runs("continue", 1, { checkpointId });
  await h.wake(checkpointId);
  h.settle(primary, "Done");
  await h.step(reporter);
  const settled = await compactRow("unhandled");
  assert.equal(settled.status, "answered");
  assert.equal(settled.checkpoint, undefined);
});

nodeTest("inspect works in a Durable host without Node's Buffer global", async () => {
  const h = memory();
  await h.call("delegate", { task: "Review" }, 1);
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "Buffer");
  assert.ok(descriptor);
  assert.equal(Reflect.deleteProperty(globalThis, "Buffer"), true);
  try {
    assert.equal((await h.runs("inspect", 1)).runId, 1);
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
      const reporter = numberValue(run.reporterId);
      await h.step(reporter);
      h.settle(numberValue(h.admissions.at(-1)?.id), "done");
      await h.step(reporter);
    }
    const handle = (ids: string[], taskId?: number) =>
      h.call("agent_runs", { action: "handled", ids }, taskId);
    await assert.rejects(handle(["1", "3"]), /Run 3 has not settled/u);
    assert.equal((await h.runs("inspect", 1)).handled, false);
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
      (await h.call("agent_runs", { action: "unhandled", length: 100_000 })).runs,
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

nodeTest("yield reviewer failures leave settlement and later guidance usable", async () => {
  for (const stage of ["evidence", "review"]) {
    const fail = () => {
      throw new Error(stage);
    };
    const h = memory({ review: stage === "review" ? fail : () => undefined });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    if (stage === "evidence") {
      h.failures.entries = fail;
    }
    await assert.rejects(
      async () =>
        invoke(
          h.hook("pi.generation")?.onYield,
          { content: [{ type: "text", text: "answer" }] },
          h.api(42, child),
          {},
        ),
      new RegExp(stage),
    );
    delete h.failures.entries;
    // The host reports hook failures and still commits the answer. The failed
    // review must not leave guidance stuck behind a fence.
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, "answer");
    await h.step(reporter);
    const settled = await h.runs("inspect", 1);
    assert.equal(settled.status, "answered");
    assert.equal(settled.text, "answer");
    const next = await h.runs("continue", 1, { prompt: `after ${stage}` }, 20);
    assert.equal(next.status, "pending");
    const nextReporter = numberValue(next.reporterId);
    await h.step(nextReporter);
    const nextInput = h.admissions.at(-1);
    assert.ok(nextInput);
    assert.equal(nextInput.conversationId, child);
    assert.equal(nextInput.draft.content, `after ${stage}`);
    h.settle(nextInput.id, "recovered");
    await h.step(nextReporter);
    const recovered = await h.runs("inspect", numberValue(next.runId));
    assert.equal(recovered.status, "answered");
    assert.equal(recovered.text, "recovered");
  }
});

nodeTest("review parks only when requested and decisions are fenced across retries", async () => {
  let reviews = 0;
  const h = memory({
    review: ({ answer }) => {
      reviews += 1;
      return answer === "pause" ? { prompt: "check" } : undefined;
    },
  });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const okay = await invokeYieldTask(h, child, "okay");
  assert.equal(okay, undefined);
  assert.equal(reviews, 1);
  assert.equal((await h.runs("inspect", 1)).checkpoint, undefined);
  async function park() {
    const task = await invokeYieldTask(h, child, "pause");
    assert.ok(task);
    const parked = await h.step(task.id);
    assert.equal(parked.status, "sleeping");
    assert.ok(!("until" in parked));
    assert.deepEqual(
      records(parked.signals).map((item) => item.key),
      [`review:1:${task.id}`, "stop"],
    );
    const fence = record((await h.runs("inspect", 1)).checkpoint);
    assert.equal(fence.checkpointId, task.id);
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

nodeTest("inline checkpoint review waits for the child model and cannot race a stop", async () => {
  const loading = Promise.withResolvers<undefined>();
  const loaded = Promise.withResolvers<undefined>();
  let recovery: "refuse" | "ready" | "loading" = "refuse";
  const hydrated: number[] = [];
  const h = memory({
    review: () => ({ prompt: "Review the draft" }),
    async prepareModels(id): Promise<void> {
      if (id === undefined || id === 1) {
        return;
      }
      assert.equal(h.inCommit(), false);
      hydrated.push(id);
      if (recovery === "refuse") {
        throw new Error("Provider is still unavailable");
      }
      if (recovery === "loading") {
        loading.resolve(undefined);
        await loaded.promise;
      }
    },
  });
  const run = await h.call("delegate", { task: "Review" }, 1);
  const child = numberValue(run.conversationId);
  await h.step(numberValue(run.reporterId));
  const api = h.api(0, 1);
  const control = (request: Parameters<typeof h.checkpoint>[0]) =>
    Promise.resolve(invoke(h.checkpoint, request, api, {}));
  async function pause() {
    const checkpoint = await invokeYieldTask(h, child, "Draft");
    assert.ok(checkpoint);
    assert.equal((await h.step(checkpoint.id)).status, "sleeping");
    return { runId: 1, checkpointId: checkpoint.id };
  }
  const approve = await pause();
  await assert.rejects(
    control({ ...approve, action: "continue" }),
    /Provider is still unavailable/u,
  );
  assert.equal(record((await h.runs("inspect", 1)).checkpoint).checkpointId, approve.checkpointId);
  recovery = "ready";
  await control({ ...approve, action: "continue" });
  assert.deepEqual(record((await h.step(approve.checkpointId)).outcome).result, {});

  const steer = await pause();
  await control({ ...steer, action: "continue", prompt: "Check the fallback" });
  assert.deepEqual(record((await h.step(steer.checkpointId)).outcome).result, {
    continue: "Check the fallback",
  });

  const stop = await pause();
  recovery = "loading";
  const approving = control({ ...stop, action: "continue" });
  await loading.promise;
  await control({ ...stop, action: "stop" });
  assert.deepEqual(hydrated, [child, child, child, child]);
  loaded.resolve(undefined);
  await assert.rejects(approving, /checkpoint is no longer active/u);
  assert.equal((await h.runs("inspect", 1)).status, "stopping");
});

nodeTest("pending guidance queues while yield review is in progress", async () => {
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<{ prompt: string }>();
  let reviews = 0;
  const h = memory({
    review: async () => {
      reviews += 1;
      entered.resolve(undefined);
      return release.promise;
    },
  });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const reviewing = invoke(
    h.hook("pi.generation")?.onYield,
    { content: [{ type: "text", text: "draft" }] },
    h.api(42, child),
    {},
  );
  await entered.promise;
  assert.equal(
    (await h.call("intercom", { action: "send", to: child, message: "late" })).status,
    "queued",
  );
  assert.equal((await h.runs("continue", 1, { prompt: "guide" })).status, "queued");
  const childInputs = () =>
    h.admissions.filter((item) => item.conversationId === child).map((item) => item.draft.content);
  assert.deepEqual(childInputs(), ["review"]);
  release.resolve({ prompt: "check" });
  const task = spawnYieldResult(h, child, "draft", await reviewing);
  assert.ok(task);
  assert.equal((await h.step(task.id)).status, "sleeping");
  assert.equal(reviews, 1);
  await h.runs("continue", 1, { checkpointId: task.id, prompt: "change" });
  assert.deepEqual(record((await h.step(task.id)).outcome).result, { continue: "change" });
  assert.deepEqual(childInputs(), ["review"]);
  h.settle(numberValue(h.admissions[0]?.id), "revised");
  await h.step(reporter);
  const prior = await h.runs("inspect", 1);
  const successor = await h.runs("inspect", numberValue(prior.successor));
  const followup = numberValue(successor.reporterId);
  await h.step(followup);
  await h.step(followup);
  assert.deepEqual(childInputs(), ["review", "Intercom from 1: late", "guide"]);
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
      evidence: { toolErrorTurns: 3 },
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
      let checkpointId: number;
      if (stage === "yield") {
        const task = await invokeYieldTask(h, to, "");
        assert.ok(task);
        checkpointId = task.id;
      } else {
        const result = await invoke(hooks?.afterTools, 1, [], api, {});
        const request = records(record(result).tasks)[0];
        assert.ok(request);
        checkpointId = h.spawn(request.task, request.input, to);
      }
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

nodeTest("yield corrections are admitted behind earlier queued steer", async () => {
  const h = memory({
    review: ({ answer }) => (answer === "pause" ? { prompt: "check" } : undefined),
  });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const earlier = await h.runs("continue", 1, { prompt: "earlier" }, 20);
  assert.equal(earlier.status, "steered");
  const earlierInput = h.admissions.at(-1);
  assert.ok(earlierInput);
  assert.equal(earlierInput.draft.content, "earlier");
  const task = await invokeYieldTask(h, child, "pause");
  assert.ok(task);
  assert.equal((await h.step(task.id)).status, "sleeping");
  assert.equal(record((await h.runs("inspect", 1)).checkpoint).checkpointId, task.id);
  const corrected = await h.runs(
    "continue",
    1,
    { checkpointId: task.id, prompt: "correction" },
    21,
  );
  assert.equal(corrected.status, "corrected");
  assert.deepEqual(record((await h.step(task.id)).outcome).result, {});
  const correction = h.admissions.at(-1);
  assert.ok(correction);
  assert.equal(correction.conversationId, child);
  assert.equal(correction.draft.content, "correction");
  assert.equal(correction.draft.whenBusy, "steer");
  assert.equal(correction.draft.whenIdle, "reject");
  assert.deepEqual(correction.draft.notify, {
    taskId: reporter,
    key: `correction:${task.id}`,
  });
  // The host's final boundary places the earlier steer first, then the correction.
  h.settle(primary.id, "draft answer");
  const watching = await h.step(reporter);
  assert.equal(watching.status, "running");
  assert.equal(record(watching.checkpoint).phase, "watch");
  h.settle(earlierInput.id, "earlier answer");
  const settling = await h.step(reporter);
  assert.equal(settling.status, "running");
  assert.equal(record(settling.checkpoint).phase, "settled");
  h.settle(correction.id, "corrected answer");
  await h.step(reporter);
  const settled = await h.runs("inspect", 1);
  assert.equal(settled.status, "answered");
  assert.equal(settled.text, "corrected answer");
  const report = h.admissions.at(-1);
  assert.ok(report);
  assert.equal(report.conversationId, 1);
  assert.match(text(report.draft.content), /corrected answer/);
  assert.deepEqual(
    h.admissions.filter((item) => item.conversationId === child).map((item) => item.draft.content),
    ["review", "earlier", "correction"],
  );
});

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
  "stopping an adopted continuation again before dispatch preserves adoption without a blank input",
  async () => {
    for (const pendingFollowup of [false, true]) {
      const h = memory();
      const first = await h.call("delegate", { task: "keep-wake" }, 1);
      const child = numberValue(first.conversationId);
      const reporter = numberValue(first.reporterId);
      await h.step(reporter);
      const wake = await h.call("intercom", { action: "send", to: child, message: "keep wake" }, 2);
      assert.equal(wake.status, "sent");
      assert.equal(h.admissions.at(-1)?.draft.onAbort, "keep");
      const stop = await h.runs("stop", 1, {}, 3);
      assert.equal(stop.status, "stopping");
      await h.step(reporter);
      const prior = await h.runs("inspect", 1);
      assert.equal(prior.status, "aborted");
      const adopted = await h.runs("inspect", numberValue(prior.successor));
      assert.equal(adopted.predecessor, 1);
      assert.equal(adopted.status, "pending");
      assert.equal(adopted.conversationId, child);
      if (pendingFollowup) {
        const queued = await h.call(
          "intercom",
          { action: "send", to: child, message: "keep follow" },
          4,
        );
        assert.equal(queued.status, "queued");
      }
      assert.equal((await h.runs("stop", numberValue(adopted.runId), {}, 5)).status, "stopping");
      await h.step(numberValue(adopted.reporterId));
      const again = await h.runs("inspect", numberValue(adopted.runId));
      assert.equal(again.status, "aborted");
      const retained = await h.runs("inspect", numberValue(again.successor));
      assert.equal(retained.predecessor, adopted.runId);
      assert.equal(retained.status, "pending");
      const childDrafts = () =>
        h.admissions.filter((item) => item.conversationId === child).map((item) => item.draft);
      assert.deepEqual(
        childDrafts().map((draft) => draft.content),
        ["keep-wake", "Intercom from 1: keep wake"],
      );
      await h.step(numberValue(retained.reporterId));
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
        await h.step(numberValue(retained.reporterId));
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
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  await h.step(reporter);
  const send = (message: string, id: number) =>
    h.call("intercom", { action: "send", to: child, message }, id);
  assert.equal((await send("keep one", 2)).status, "sent");
  assert.equal((await send("keep two", 3)).status, "sent");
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
  assert.equal(prior.status, "aborted");
  const adopted = await h.runs("inspect", numberValue(prior.successor));
  const adoptedId = numberValue(adopted.runId);
  const adoptedReporter = numberValue(adopted.reporterId);
  assert.equal((await h.step(adoptedReporter)).status, "sleeping");
  assert.equal((await h.runs("inspect", adoptedId)).status, "running");
  await h.runs("stop", adoptedId, {}, 5);
  await h.step(adoptedReporter);
  const again = await h.runs("inspect", adoptedId);
  assert.equal(again.status, "aborted");
  const retained = await h.runs("inspect", numberValue(again.successor));
  const retainedId = numberValue(retained.runId);
  const retainedReporter = numberValue(retained.reporterId);
  assert.equal(retained.predecessor, adoptedId);
  assert.equal(retained.status, "pending");
  assert.equal((await h.step(retainedReporter)).status, "sleeping");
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
    assert.equal(watchState.status, "running");
    assert.equal(record(watchState.checkpoint).phase, "watch");
    const watching = h.step(retainedReporter);
    await new Promise((done) => {
      setImmediate(done);
    });
    h.settle(keepTwo.id, "second adopted answer");
    const afterWatch = await watching;
    assert.equal(afterWatch.status, "running");
    assert.equal(record(afterWatch.checkpoint).phase, "settled");
    await h.step(retainedReporter);
    const final = await h.runs("inspect", retainedId);
    assert.equal(final.status, "answered");
    assert.equal(final.text, "second adopted answer");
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
    assert.equal(watchState.status, "running");
    assert.equal(record(watchState.checkpoint).phase, "watch");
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
    assert.equal(afterWatch.status, "running");
    assert.equal(record(afterWatch.checkpoint).phase, "settled");
    await h.step(retainedReporter);
    const final = await h.runs("inspect", retainedId);
    assert.equal(final.status, "answered");
    assert.equal(final.text, "raced adopted answer");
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
  const settled = record(record(stored.state).checkpoint);
  const submissionId = numberValue(settled.submissionId);
  stored.state = {
    status: "running",
    checkpoint: { phase: "watch", submissionId, stopping: true, abortedYield: true },
  };
  const legacy = await h.step(retainedReporter);
  assert.deepEqual(record(legacy.checkpoint), {
    phase: "settled",
    submissionId,
    stopping: true,
    abortedYield: true,
  });
  stored.state = { status: "running", checkpoint: { phase: "watch", submissionId } };
  const rechecked = await h.step(retainedReporter);
  assert.deepEqual(record(rechecked.checkpoint), { phase: "settled", submissionId });
  const watching = await h.step(retainedReporter);
  const watchCheckpoint = record(watching.checkpoint);
  assert.equal(watchCheckpoint.phase, "watch");
  assert.deepEqual(watchCheckpoint.baseline, {
    live: { inputs: [keepTwo.id], taskId: 42, yieldTaskCount: 0 },
    status: "running",
    inbox: [],
  });
});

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
    const yieldReview = () => invokeYieldTask(h, to, "");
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
    assert.ok(yieldTask);
    assert.deepEqual(reviews, [4]);
    assert.notEqual(await roundReview(), undefined);
    assert.deepEqual(reviews, [4, 4]);
    const checkpoint = yieldTask.id;
    await h.step(checkpoint);
    assert.deepEqual(reviews, [4, 4]);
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

nodeTest(
  "afterFailedRun keep reports failure and hands off remaining queued secondary",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.call("intercom", { action: "send", to: child, message: "first keep" }, 2);
    await h.call("intercom", { action: "send", to: child, message: "second keep" }, 3);
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
    assert.equal((await h.step(reporter)).status, "sleeping");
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
    assert.equal(beforeFailure.status, "sleeping");
    assert.equal(record(beforeFailure.checkpoint).phase, "settled");
    h.settle(firstKeep.id, undefined, "model_error", "boom");
    const afterFailure = await h.step(reporter);
    assert.notEqual(afterFailure.status, "sleeping");
    const failed = await h.runs("inspect", 1);
    assert.equal(failed.status, "failed");
    assert.match(text(failed.reason), /model_error/);
    const report = h.admissions.at(-1);
    assert.ok(report);
    assert.equal(report.conversationId, 1);
    assert.match(text(report.draft.content), /failed/);
    assert.match(text(report.draft.content), /model_error/);
    const successor = await h.runs("inspect", numberValue(failed.successor));
    assert.equal(successor.status, "pending");
    assert.equal(successor.predecessor, 1);
    const successorReporter = numberValue(successor.reporterId);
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
  assert.equal(record((await h.step(followup)).checkpoint).phase, "settled");
  assert.equal((await h.step(followup)).status, "terminal");
  assert.equal((await h.runs("inspect", 2)).status, "aborted");
  assert.equal(h.submissions.get(input.id)?.status, "unanswered");
  assert.match(text(h.admissions.at(-1)?.draft.content), /aborted/);
});

nodeTest(
  "stopping a run queued behind an unrelated host generation withdraws only its own submissions",
  async () => {
    for (const lateStop of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "tracked" }, 1);
      const child = numberValue(run.conversationId);
      const reporter = numberValue(run.reporterId);
      const hostLive = await h.hostAdmit(child, "host live");
      const hostFollowup = await h.hostAdmit(child, "host follow up");
      assert.equal(h.submissions.get(hostLive)?.status, "placed");
      assert.equal(h.submissions.get(hostFollowup)?.status, "queued");
      assert.equal(record((await h.step(reporter)).checkpoint).phase, "watch");
      const primary = h.admissions.find(
        (item) => item.conversationId === child && item.draft.content === "tracked",
      );
      assert.ok(primary);
      assert.equal(h.submissions.get(primary.id)?.status, "queued");
      assert.equal((await h.runs("stop", numberValue(run.runId), {}, 2)).status, "stopping");
      if (lateStop) {
        h.signals.delete(`${reporter}:stop`);
      }
      assert.equal(
        record((await h.step(reporter)).checkpoint).phase,
        "settled",
        "watch commits the stopping change before settlement",
      );
      const stopped = await h.step(reporter);
      assert.equal(stopped.status, "terminal");
      assert.deepEqual(h.aborted, []);
      assert.equal((await h.runs("inspect", numberValue(run.runId))).status, "aborted");
      assert.equal(h.submissions.get(primary.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(primary.id)).reason, "aborted");
      assert.equal(
        h.inbox(child).items.some((item) => item.id === primary.id),
        false,
      );
      assert.equal(h.submissions.get(hostLive)?.status, "placed");
      assert.equal(h.submissions.get(hostFollowup)?.status, "queued");
      assert.equal(
        h.inbox(child).items.some((item) => item.id === hostFollowup),
        true,
      );
      assert.deepEqual(h.doc(h.live, child).run?.inputs, [hostLive]);
    }
  },
);

nodeTest("stopping an answered run leaves a live host follow-up generation untouched", async () => {
  for (const lateStop of [false, true]) {
    const h = memory();
    const run = await h.call("delegate", { task: "tracked" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "tracked",
    );
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const hostLive = await h.hostAdmit(child, "host follow up");
    assert.equal(h.submissions.get(hostLive)?.status, "placed");
    assert.equal((await h.runs("stop", numberValue(run.runId), {}, 2)).status, "stopping");
    if (lateStop) {
      h.signals.delete(`${reporter}:stop`);
    }
    const stopped = await h.step(reporter);
    assert.equal(stopped.status, "terminal");
    const inspected = await h.runs("inspect", numberValue(run.runId));
    assert.equal(inspected.status, "answered");
    assert.equal(inspected.text, "finished");
    assert.deepEqual(h.aborted, []);
    assert.deepEqual(h.doc(h.live, child).run?.inputs, [hostLive]);
    assert.equal(h.submissions.get(hostLive)?.status, "placed");
  }
});

nodeTest("stopping a run preserves its live kept Intercom generation", async () => {
  const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
  const abortedBefore = [...h.aborted];
  const before = await h.runs("inspect", retainedId);
  assert.ok(
    records(before.secondary).some(
      (entry) => entry.keep === true && numberValue(entry.submissionId) === keepTwo.id,
    ),
  );
  assert.equal((await h.runs("stop", retainedId, {}, 60)).status, "stopping");
  let state = await h.step(retainedReporter);
  for (let step = 0; state.status !== "terminal" && step < 4; step++) {
    state = await h.step(retainedReporter);
  }
  assert.equal(state.status, "terminal");
  const result = await h.runs("inspect", retainedId);
  assert.equal(result.status, "answered");
  assert.equal(result.text, "first adopted answer");
  assert.deepEqual(h.aborted, abortedBefore);
  assert.deepEqual(h.doc(h.live, child).run?.inputs, [keepTwo.id]);
  assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
});

nodeTest("a failed watch setup stops earlier document watches", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.hostAdmit(child, "host live");
  assert.equal(record((await h.step(reporter)).checkpoint).phase, "watch");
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
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.hostAdmit(child, "host live");
  assert.equal(record((await h.step(reporter)).checkpoint).phase, "watch");
  h.failures.failWatchStart = { kind: "pi.live", conversationId: child };
  const state = await h.step(reporter);
  assert.equal(state.status, "running");
  assert.equal(record(state.checkpoint).phase, "settled");
  assert.ok(h.createdWatches.length >= 3);
  assert.ok(h.createdWatches.every((watch) => watch.stopped));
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
    } else if (stage === "running") {
      assert.deepEqual(h.aborted, [run.conversationId]);
    } else {
      assert.deepEqual(h.aborted, []);
    }
    if (stage === "answered") {
      assert.equal(result.text, "finished");
    }
  }
});

nodeTest("stopping a parked yield checkpoint never reports the draft as answered", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const task = await invokeYieldTask(h, child, "unapproved draft");
  assert.ok(task);
  await h.step(task.id);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("stop", 1, {}, 7)).status, "stopping");
  h.failures.deferAbort = true;
  const waiting = await h.step(reporter);
  assert.equal(waiting.status, "sleeping");
  assert.equal(record(waiting.checkpoint).phase, "settled");
  assert.equal(record(waiting.checkpoint).stopping, true);
  assert.equal(record(waiting.checkpoint).abortedYield, true);
  h.settle(primary.id, "unapproved draft");
  await h.step(reporter);
  const result = await h.runs("inspect", 1);
  assert.equal(result.status, "aborted");
  assert.equal(result.text, "");
  const notice = h.admissions.at(-1);
  assert.ok(notice);
  assert.match(text(notice.draft.content), /aborted/);
  assert.doesNotMatch(text(notice.draft.content), /unapproved draft/);
});

nodeTest("a completed non-parked answer wins a stop race", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "race" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("stop", 1, {}, 2)).status, "stopping");
  h.failures.deferAbort = true;
  const waiting = await h.step(reporter);
  assert.equal(waiting.status, "sleeping");
  assert.equal(record(waiting.checkpoint).phase, "settled");
  assert.equal(record(waiting.checkpoint).stopping, true);
  assert.equal(record(waiting.checkpoint).abortedYield, undefined);
  // The generation finished before the deferred abort took effect.
  h.settle(primary.id, "completed before abort");
  await h.step(reporter);
  const result = await h.runs("inspect", 1);
  const notice = h.admissions.at(-1);
  assert.ok(notice);
  assert.equal(result.status, "answered");
  assert.equal(result.text, "completed before abort");
  assert.match(text(notice.draft.content), /answered/);
  assert.match(text(notice.draft.content), /completed before abort/);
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

nodeTest("Intercom restores a settled child's model before waking it", async () => {
  const model = { provider: "alternate", modelId: "target" };
  let loaded = true;
  let loadingRefused = true;
  const attempts: number[] = [];
  const catalog = {
    getModel: () => (loaded ? { reasoning: true } : undefined),
  };
  const h = memory(
    {
      async prepareModels(id, _context, models) {
        if (id === undefined || id === 1) {
          return;
        }
        assert.equal(h.inCommit(), false);
        assert.equal(models, catalog);
        assert.deepEqual(h.config.get(id)?.model, model);
        attempts.push(id);
        if (loadingRefused) {
          throw new Error("Alternate provider cannot load");
        }
        await Promise.resolve();
        loaded = true;
      },
    },
    { models: catalog },
  );
  const first = await h.call("delegate", { task: "Review", model: "alternate/target" }, 1);
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  const send = { action: "send", to: child, message: "Take another look" };
  assert.equal(
    (await h.call("intercom", { ...send, message: "Guide the first run" }, 2)).status,
    "queued",
  );
  assert.deepEqual(attempts, []);
  await h.step(reporter);
  await h.step(reporter);
  for (const admission of h.admissions.filter(({ conversationId }) => conversationId === child)) {
    h.settle(admission.id, "Done");
  }
  await h.step(reporter);

  loaded = false;
  await assert.rejects(h.call("intercom", send, 3), /Alternate provider cannot load/u);
  assert.equal((await h.runs("inspect", 1)).status, "answered");
  loadingRefused = false;
  const wake = await h.call("intercom", send, 3);
  assert.equal(wake.predecessor, 1);
  assert.equal(wake.conversationId, child);
  assert.ok(loaded);
  assert.deepEqual(await h.call("intercom", send, 3), wake);
  assert.deepEqual(attempts, [child, child]);
  await h.step(numberValue(wake.reporterId));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: Take another look");
});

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
          assert.deepEqual(input, { scope: "project", conversationId: 64 });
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
    const call = (action: string, args: Json, id: number, conversationId?: number) =>
      h.call("intercom", { external: true, action, ...record(args) }, id, conversationId);
    assert.deepEqual(await call("list", { to: "away", scope: "project", children: true }, 1), {
      peers: ["away"],
    });
    const page = { to: "away", device: "desk", offset: 0, limit: 2, entryId: "entry" };
    assert.deepEqual(await call("last", page, 2, 64), { text: "ok" });
    assert.deepEqual(await call("status", { scope: "project" }, 3, 64), { connected: true });
    const claim = (message: string, id: number) =>
      h.execution("intercom", { external: true, action: "claim", message }, id, 64);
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
      { resolveTarget: "away", scope: "project", children: true, conversationId: 1 },
      { ...page, conversationId: 64 },
      { workingOn: "docs", conversationId: 64 },
      { workingOn: "", conversationId: 1 },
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

nodeTest(
  "a stopped parked yield stays aborted when the checkpoint finishes before the reporter snapshots live state",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const task = await invokeYieldTask(h, child, "unapproved draft");
    assert.ok(task);
    await h.step(task.id);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal((await h.runs("stop", 1, {}, 7)).status, "stopping");
    h.failures.deferAbort = true;
    assert.deepEqual(record((await h.wake(task.id)).outcome), { status: "aborted" });
    assert.equal((await h.runs("inspect", 1)).yieldAborted, true);
    // The parked draft's live generation ends before the reporter reads LiveDoc.
    delete h.doc(h.live, child).run;
    h.settle(primary.id, "unapproved draft");
    await h.step(reporter);
    const result = await h.runs("inspect", 1);
    assert.equal(result.status, "aborted");
    assert.equal(result.text, "");
    const notice = h.admissions.at(-1);
    assert.ok(notice);
    assert.match(text(notice.draft.content), /aborted/);
    assert.doesNotMatch(text(notice.draft.content), /unapproved draft/);
  },
);

nodeTest(
  "a stop accepted between readSignal and settlement never enters a stopping watch baseline",
  async () => {
    const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond();
    const abortedBefore = [...h.aborted];
    h.failures.beforeCommit = async () => {
      assert.equal((await h.runs("stop", retainedId, {}, 60)).status, "stopping");
    };
    const state = await h.step(retainedReporter);
    assert.equal(state.status, "terminal");
    const result = await h.runs("inspect", retainedId);
    assert.equal(result.status, "answered");
    assert.equal(result.text, "first adopted answer");
    assert.deepEqual(h.aborted, abortedBefore);
    assert.deepEqual(h.doc(h.live, child).run?.inputs, [keepTwo.id]);
  },
);

nodeTest("a superseded reporter settles cleanly without adopting a queued keep input", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "first" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const send = await h.call("intercom", { action: "send", to: child, message: "queued keep" }, 2);
  assert.equal(send.status, "sent");
  const keep = h.admissions.find(
    (item) =>
      item.conversationId === child && item.draft.content === "Intercom from 1: queued keep",
  );
  assert.ok(keep);
  assert.equal(h.submissions.get(keep.id)?.status, "queued");
  h.settle(primary.id, undefined, "model_error");
  const next = await h.runs("continue", 1, { prompt: "replacement" }, 3);
  assert.equal(next.status, "pending");
  const settled = await h.step(reporter);
  assert.equal(settled.status, "terminal");
  const failed = await h.runs("inspect", 1);
  assert.equal(failed.status, "failed");
  assert.match(text(failed.reason), /model_error/);
  assert.equal(failed.successor, next.runId);
  assert.equal(h.member(child).latestRunId, numberValue(next.runId));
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
    const child = numberValue(first.conversationId);
    const firstReporter = numberValue(first.reporterId);
    await h.step(firstReporter);
    const send = await h.call("intercom", { action: "send", to: child, message: "keep me" }, 2);
    assert.equal(send.status, "sent");
    const keep = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep me",
    );
    assert.ok(keep);
    assert.equal(h.submissions.get(keep.id)?.status, "queued");
    await h.runs("stop", 1, {}, 3);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", 1);
    assert.equal(prior.status, "aborted");
    const adopted = await h.runs("inspect", numberValue(prior.successor));
    const adoptedId = numberValue(adopted.runId);
    const adoptedReporter = numberValue(adopted.reporterId);
    assert.equal(adopted.status, "pending");
    const dispatched = await h.step(adoptedReporter);
    assert.equal(dispatched.status, "sleeping");
    const running = await h.runs("inspect", adoptedId);
    assert.equal(running.status, "running");
    assert.ok(typeof running.submissionId === "number");
    assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
    const aborted = await h.step(adoptedReporter, true);
    assert.equal(aborted.status, "terminal");
    const failed = await h.runs("inspect", adoptedId);
    assert.equal(failed.status, "failed");
    assert.equal(failed.reason, "Reporter aborted");
    const successor = await h.runs("inspect", numberValue(failed.successor));
    assert.equal(successor.predecessor, adoptedId);
    assert.equal(successor.status, "pending");
    assert.equal(h.member(child).latestRunId, numberValue(successor.runId));
    assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
    await h.step(numberValue(successor.reporterId));
    assert.equal((await h.runs("inspect", numberValue(successor.runId))).status, "running");
  },
);

nodeTest(
  "reporter watch wakes for inbox changes and handles a queued correction behind a failed host steer under afterFailedRun keep",
  async () => {
    const { h, child, retainedId, retainedReporter, keepTwo } = await adoptedKeepsAwaitingSecond({
      review: () => ({ prompt: "review" }),
    });
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    assert.equal((await h.step(yieldTask.id)).status, "sleeping");
    const watchState = await h.step(retainedReporter);
    assert.equal(record(watchState.checkpoint).phase, "watch");
    const watching = h.step(retainedReporter);
    const hostId = await h.hostAdmit(child, "host steer");
    const woke = await resolvesWithin(watching, "reporter watch missed inbox change");
    assert.equal(record(woke.checkpoint).phase, "settled");
    const rewatching = await h.step(retainedReporter);
    assert.equal(record(rewatching.checkpoint).phase, "watch");
    const watchingCorrection = h.step(retainedReporter);
    const correctionDecision = await h.runs(
      "continue",
      retainedId,
      { checkpointId: yieldTask.id, prompt: "correction" },
      50,
    );
    assert.equal(correctionDecision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {});
    const correction = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "correction",
    );
    assert.ok(correction);
    assert.equal(h.submissions.get(correction.id)?.status, "queued");
    assert.deepEqual(
      h.inbox(child).items.map((item) => item.id),
      [hostId, correction.id],
    );
    const wokeCorrection = await resolvesWithin(
      watchingCorrection,
      "reporter watch missed correction queue change",
    );
    assert.equal(record(wokeCorrection.checkpoint).phase, "settled");
    // An independent host steer is placed into the live run and fails under afterFailedRun: "keep".
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostId);
    const hostRecord = h.submissions.get(hostId);
    assert.ok(hostRecord);
    h.submissions.set(hostId, { ...hostRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepTwo.id, inputs: [keepTwo.id, hostId], taskId: 43 };
    const rewatchHost = await h.step(retainedReporter);
    assert.equal(record(rewatchHost.checkpoint).phase, "watch");
    const watchingHost = h.step(retainedReporter);
    h.settle(hostId, undefined, "model_error");
    h.settle(keepTwo.id, undefined, "model_error");
    const hostWatched = await resolvesWithin(
      watchingHost,
      "reporter watch missed failed host steer",
    );
    assert.equal(record(hostWatched.checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    const settled = await h.step(retainedReporter);
    assert.equal(settled.status, "sleeping");
    const running = await h.runs("inspect", retainedId);
    assert.equal(running.status, "running");
    assert.equal(running.successor, undefined);
    assert.equal(h.submissions.get(correction.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(correction.id), true);
    h.settle(correction.id, "corrected answer");
    const finalState = await h.step(retainedReporter);
    assert.equal(finalState.status, "terminal");
    const finished = await h.runs("inspect", retainedId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "corrected answer");
  },
);

nodeTest("an accepted correction starts its own yield and tool-error reviews", async () => {
  let reviews = 0;
  const h = memory({
    review: () => {
      reviews += 1;
      return { prompt: `review ${reviews}` };
    },
    toolErrorStreak: 1,
  });
  const run = await h.call("delegate", { task: "review" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const earlier = await h.runs("continue", 1, { prompt: "earlier" }, 20);
  assert.equal(earlier.status, "steered");
  const earlierInput = h.admissions.at(-1);
  assert.ok(earlierInput);
  assert.equal(earlierInput.draft.content, "earlier");
  const first = await invokeYieldTask(h, child, "draft");
  assert.ok(first);
  await h.step(first.id);
  const decision = await h.runs("continue", 1, { checkpointId: first.id, prompt: "fix" }, 21);
  assert.equal(decision.status, "corrected");
  assert.deepEqual(record((await h.step(first.id)).outcome).result, {});
  const correction = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "fix",
  );
  assert.ok(correction);
  assert.equal(h.submissions.get(correction.id)?.status, "queued");
  h.settle(primary.id, "draft");
  h.settle(earlierInput.id, "earlier answer");
  assert.deepEqual(h.doc(h.live, child).run?.inputs, [correction.id]);
  const second = await invokeYieldTask(h, child, "corrected draft");
  assert.ok(second);
  assert.equal(reviews, 2);
  assert.equal(numberValue(record(second.request.input).runId), 1);
  const round = await h.round(child, true);
  const request = checkpointRequest(round);
  assert.equal(request.input.stage, "afterTools");
  assert.equal(request.input.runId, 1);
});

nodeTest("a concurrent host input cannot discard an accepted yield correction", async () => {
  let reviews = 0;
  const h = memory({
    review: () => {
      reviews += 1;
      return { prompt: "check" };
    },
  });
  const run = await h.call("delegate", { task: "race" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const yieldTask = await invokeYieldTask(h, child, "draft");
  assert.ok(yieldTask);
  assert.equal(reviews, 1);
  await h.step(yieldTask.id);
  const correction = await h.runs(
    "continue",
    1,
    { checkpointId: yieldTask.id, prompt: "change" },
    30,
  );
  assert.equal(correction.status, "corrected");
  assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
    continue: "change",
  });
  const hostId = await h.hostAdmit(child, "host steer");
  assert.equal(h.submissions.get(hostId)?.status, "queued");
  const live = record(h.doc(h.live, child).run);
  const draftAnswer = numberValue(record(live.yield).answer);
  const primaryRecord = h.submissions.get(primary.id);
  assert.ok(primaryRecord);
  h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
  h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostId);
  const hostRecord = h.submissions.get(hostId);
  assert.ok(hostRecord);
  h.submissions.set(hostId, { ...hostRecord, status: "placed" });
  h.doc(h.live, child).run = { first: hostId, inputs: [hostId], taskId: 43 };
  const delivered = await h.step(reporter);
  assert.equal(delivered.status, "running");
  assert.equal(record(delivered.checkpoint).phase, "watch");
  const admitted = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "change",
  );
  assert.ok(admitted);
  assert.equal(admitted.draft.onAbort, "withdraw");
  assert.deepEqual(admitted.draft.notify, {
    taskId: reporter,
    key: `correction:${yieldTask.id}`,
  });
  assert.equal(h.submissions.get(admitted.id)?.status, "queued");
  h.settle(hostId, "host answer");
  const afterHost = await h.step(reporter);
  assert.equal(record(afterHost.checkpoint).phase, "settled");
  const waiting = await h.step(reporter);
  assert.equal(waiting.status, "sleeping");
  h.settle(admitted.id, "corrected answer");
  await h.step(reporter);
  const final = await h.runs("inspect", 1);
  assert.equal(final.status, "answered");
  assert.equal(final.text, "corrected answer");
  assert.match(text(h.admissions.at(-1)?.draft.content), /corrected answer/);
});

nodeTest(
  "a correction queued behind a failed host steer resumes and reports only the corrected answer",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const decision = await h.runs(
      "continue",
      1,
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
      continue: "change",
    });
    const hostId = await h.hostAdmit(child, "host steer");
    const live = record(h.doc(h.live, child).run);
    const draftAnswer = numberValue(record(live.yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostId);
    const hostRecord = h.submissions.get(hostId);
    assert.ok(hostRecord);
    h.submissions.set(hostId, { ...hostRecord, status: "placed" });
    h.doc(h.live, child).run = { first: hostId, inputs: [hostId], taskId: 43 };
    const delivered = await h.step(reporter);
    assert.equal(record(delivered.checkpoint).phase, "watch");
    const admitted = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "change",
    );
    assert.ok(admitted);
    assert.equal(h.submissions.get(admitted.id)?.status, "queued");
    // The host steer fails under afterFailedRun: "keep", pausing the correction in the inbox.
    h.settle(hostId, undefined, "model_error");
    h.failures.continuePlacesInbox = true;
    const woke = await h.step(reporter);
    assert.equal(record(woke.checkpoint).phase, "settled");
    const resumed = await h.step(reporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
    assert.deepEqual(
      records(resumed.signals).map((item) => item.key),
      ["stop", `correction:${yieldTask.id}`],
    );
    const reports = () =>
      h.admissions.filter(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
      );
    assert.equal(reports().length, 0);
    assert.equal(h.submissions.get(admitted.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(admitted.id), true);
    const continues = [...h.submissions.values()].filter(
      (submission) =>
        submission.conversationId === child &&
        submission.type === "continue" &&
        submission.status === "placed",
    );
    assert.equal(continues.length, 1);
    h.settle(admitted.id, "corrected answer");
    const settled = await h.step(reporter);
    assert.equal(settled.status, "terminal");
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "corrected answer");
    assert.equal(reports().length, 1);
    const reportText = text(reports()[0]?.draft.content);
    assert.match(reportText, /corrected answer/);
    assert.doesNotMatch(reportText, /draft/);
  },
);

nodeTest(
  "a preempted correction without a live generation resumes and reports only the corrected answer",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const decision = await h.runs(
      "continue",
      1,
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
      continue: "change",
    });
    const live = record(h.doc(h.live, child).run);
    const draftAnswer = numberValue(record(live.yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    // The preempting host input already failed under keep: no live generation remains.
    delete h.doc(h.live, child).run;
    h.inbox(child).items.push({ id: 999_999, mode: "write" });
    h.failures.queueWithoutRun = true;
    h.failures.continuePlacesInbox = true;
    const active = await h.step(reporter);
    assert.equal(active.status, "sleeping");
    assert.equal(record(active.checkpoint).phase, "settled");
    assert.deepEqual(
      records(active.signals).map((item) => item.key),
      ["stop", `correction:${yieldTask.id}`],
    );
    const running = await h.runs("inspect", 1);
    assert.equal(running.status, "running");
    const reports = () =>
      h.admissions.filter(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
      );
    assert.equal(reports().length, 0);
    const admitted = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "change",
    );
    assert.ok(admitted);
    assert.equal(h.submissions.get(admitted.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(admitted.id), true);
    const trigger = [...h.submissions.values()].find(
      (submission) =>
        submission.conversationId === child &&
        submission.type === "continue" &&
        submission.status === "placed",
    );
    assert.ok(trigger);
    h.settle(admitted.id, "corrected answer");
    const settled = await h.step(reporter);
    assert.equal(settled.status, "terminal");
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "corrected answer");
    assert.equal(finished.successor, undefined);
    assert.equal(reports().length, 1);
    const reportText = text(reports()[0]?.draft.content);
    assert.match(reportText, /corrected answer/);
    assert.doesNotMatch(reportText, /draft/);
  },
);

nodeTest(
  "a stop before a preempted correction is admitted suppresses the rejected draft",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const decision = await h.runs(
      "continue",
      1,
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
      continue: "change",
    });
    const live = record(h.doc(h.live, child).run);
    const draftAnswer = numberValue(record(live.yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    delete h.doc(h.live, child).run;
    assert.equal((await h.runs("stop", 1, {}, 31)).status, "stopping");
    const state = await h.step(reporter);
    assert.equal(state.status, "terminal");
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "aborted");
    assert.equal(finished.yieldAborted, true);
    assert.equal(finished.text, "");
    assert.equal(
      h.admissions.some((item) => item.conversationId === child && item.draft.content === "change"),
      false,
    );
    const notice = h.admissions.at(-1);
    assert.ok(notice);
    assert.match(text(notice.draft.content), /aborted/);
    assert.doesNotMatch(text(notice.draft.content), /draft/);
  },
);

nodeTest(
  "a stop accepted after fallback correction admission never resumes or reports the draft",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const decision = await h.runs(
      "continue",
      1,
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
      continue: "change",
    });
    const live = record(h.doc(h.live, child).run);
    const draftAnswer = numberValue(record(live.yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    delete h.doc(h.live, child).run;
    h.inbox(child).items.push({ id: 999_999, mode: "write" });
    h.failures.queueWithoutRun = true;
    h.failures.continuePlacesInbox = true;
    let commits = 0;
    h.failures.beforeCommit = async () => {
      commits += 1;
      if (commits === 1) {
        h.failures.beforeCommit = async () => {
          await h.runs("stop", 1, {}, 31);
        };
      }
    };
    const state = await h.step(reporter);
    assert.equal(state.status, "terminal");
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "aborted");
    assert.equal(finished.successor, undefined);
    const continues = [...h.submissions.values()].filter(
      (submission) =>
        submission.conversationId === child &&
        submission.type === "continue" &&
        submission.status === "placed",
    );
    assert.equal(continues.length, 0);
    const reports = h.admissions.filter(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
    );
    assert.equal(reports.length, 1);
    const reportText = text(reports[0]?.draft.content);
    assert.match(reportText, /aborted/);
    assert.doesNotMatch(reportText, /draft/);
  },
);

nodeTest(
  "a preempted correction continuation compares the corrected turn's own submission",
  async () => {
    let reviews = 0;
    const h = memory({
      review: () => {
        reviews += 1;
        return { prompt: `review ${reviews}` };
      },
    });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const earlier = await h.runs("continue", 1, { prompt: "earlier" }, 20);
    assert.equal(earlier.status, "steered");
    const earlierInput = h.admissions.at(-1);
    assert.ok(earlierInput);
    const firstYield = await invokeYieldTask(h, child, "draft one");
    assert.ok(firstYield);
    await h.step(firstYield.id);
    const firstDecision = await h.runs(
      "continue",
      1,
      { checkpointId: firstYield.id, prompt: "fix one" },
      21,
    );
    assert.equal(firstDecision.status, "corrected");
    assert.deepEqual(record((await h.step(firstYield.id)).outcome).result, {});
    const firstCorrection = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "fix one",
    );
    assert.ok(firstCorrection);
    h.settle(primary.id, "draft one");
    h.settle(earlierInput.id, "earlier answer");
    assert.deepEqual(h.doc(h.live, child).run?.inputs, [firstCorrection.id]);
    const secondYield = await invokeYieldTask(h, child, "draft two");
    assert.ok(secondYield);
    await h.step(secondYield.id);
    const secondDecision = await h.runs(
      "continue",
      1,
      { checkpointId: secondYield.id, prompt: "fix two" },
      22,
    );
    assert.equal(secondDecision.status, "corrected");
    assert.deepEqual(record((await h.step(secondYield.id)).outcome).result, {
      continue: "fix two",
    });
    const draftTwo = numberValue(record(record(h.doc(h.live, child).run).yield).answer);
    const hostId = await h.hostAdmit(child, "host steal");
    const correctionRecord = h.submissions.get(firstCorrection.id);
    assert.ok(correctionRecord);
    h.submissions.set(firstCorrection.id, {
      ...correctionRecord,
      status: "done",
      answer: draftTwo,
    });
    const hostRecord = h.submissions.get(hostId);
    assert.ok(hostRecord);
    h.submissions.set(hostId, { ...hostRecord, status: "placed" });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostId);
    h.doc(h.live, child).run = { first: hostId, inputs: [hostId], taskId: 44 };
    const delivered = await h.step(reporter);
    assert.equal(delivered.status, "running");
    const admitted = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "fix two",
    );
    assert.ok(admitted);
    assert.deepEqual(admitted.draft.notify, {
      taskId: reporter,
      key: `correction:${secondYield.id}`,
    });
    h.settle(hostId, "host answer");
    await h.step(reporter);
    const waiting = await h.step(reporter);
    assert.equal(waiting.status, "sleeping");
    h.settle(admitted.id, "fixed twice");
    await h.step(reporter);
    const final = await h.runs("inspect", 1);
    assert.equal(final.status, "answered");
    assert.equal(final.text, "fixed twice");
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
  const yieldReview = () => invokeYieldTask(h, child, "");
  assert.equal(await yieldReview(), undefined);
  live = { review: () => ({ prompt: "yield" }), reviewAfterTools: () => ({ prompt: "after" }) };
  const yieldTask = await yieldReview();
  assert.ok(yieldTask);
  assert.equal((await h.step(yieldTask.id)).status, "sleeping");
  const notice = h.admissions.find(
    (item) => item.draft.requestId === `fitchmultz.subagents:review:${yieldTask.id}`,
  );
  assert.match(text(notice?.draft.content), /yield/);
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
    model: "new/large:high",
    prompt: "next",
  };
  const { output: run, details } = await h.execution(
    "agent_runs",
    {
      action: "continue",
      runId: 1,
      ...options,
    },
    2,
  );
  assert.equal(run.readOnly, true);
  assert.equal(run.model, "new/large");
  assert.equal(details.model, "new/large");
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
    assert.equal((await h.runs("inspect", 2)).model, "base/small");
    placed.resolve(undefined);
    assert.deepEqual((await moving).checkpoint, { phase: "dispatch" });
    await replay();
    assert.equal((await h.runs("inspect", 2)).readOnly, true);
    assert.equal((await h.runs("inspect", 2)).model, "new/large");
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
      if (action === "stop") {
        const aborted = await h.runs("inspect", 2);
        assert.equal(aborted.status, "aborted");
        const successorId = numberValue(aborted.successor);
        const successor = await h.runs("inspect", successorId);
        assert.equal(successor.status, "pending");
        const successorReporter = numberValue(successor.reporterId);
        assert.equal((await h.step(successorReporter)).status, "sleeping");
        assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
        const wake = await h.call("intercom", { action: "send", to, message: "hello" });
        assert.equal(wake.status, "sent");
        assert.equal(childInputs()[1]?.draft.content, "Intercom from 1: hello");
      } else {
        const wake = await h.call("intercom", { action: "send", to, message: "hello" });
        const reporter = numberValue(wake.reporterId);
        await h.step(reporter);
        assert.equal(childInputs()[0]?.draft.content, "Intercom from 1: earlier");
        h.settle(numberValue(childInputs()[0]?.id), "done");
        await h.step(reporter);
        assert.equal(childInputs()[1]?.draft.content, "Intercom from 1: hello");
      }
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
  const task = await invokeYieldTask(h, child, "");
  assert.ok(task);
  const checkpointId = task.id;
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
  const task = await invokeYieldTask(h, child, "");
  assert.ok(task);
  const checkpointId = task.id;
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
  const task = await invokeYieldTask(h, child, "");
  assert.ok(task);
  const checkpointId = task.id;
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
  const task = await invokeYieldTask(h, child, "");
  assert.ok(task);
  const checkpointId = task.id;
  await h.step(checkpointId);
  await h.call("intercom", { action: "send", to: child, message: "keep" });
  await h.runs("continue", 1, { prompt: "withdraw" });
  h.failures.taskId = numberValue(run.reporterId);
  h.failures.result = "closed";
  h.advanceClock(75);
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
  h.advanceClock(250);
  const inspected = await h.runs("inspect", 1);
  assert.equal(inspected.status, "failed");
  assert.equal(inspected.elapsedMs, 75);
  assert.match(text(inspected.reason), /closed/);
  assert.equal(inspected.checkpoint, undefined);
  assert.deepEqual(h.aborted, [child]);
  assert.match(text(h.admissions.at(-1)?.draft.content), /failed/);
  assert.deepEqual(h.signals.get(`${checkpointId}:stop`), { runId: 1 });
  const successor = await h.runs("inspect", numberValue(inspected.successor));
  const dispatch = await h.step(numberValue(successor.reporterId));
  assert.equal(h.admissions.at(-1)?.draft.content, "Intercom from 1: keep");
  assert.equal(dispatch.status, "sleeping", "the withdrawn prompt was not handed off");
  // A saved failure without a recorded end must not age like an active run.
  const group = h.doc(
    { definition: { kind: "fitchmultz.subagents.group", initial: () => ({}) } },
    1,
  );
  const saved = record(record(group.runs)["1"]);
  assert.equal(saved.endedAt, 1075);
  delete saved.endedAt;
  assert.equal((await h.runs("inspect", 1)).elapsedMs, undefined);
});

nodeTest(
  "reporter abort notifies, aborts child, stops checkpoint, and hands off kept messages",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const task = await invokeYieldTask(h, child, "");
    assert.ok(task);
    const checkpointId = task.id;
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

nodeTest(
  "aborting a parked yield before its checkpoint fence suppresses the unapproved draft",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const task = await invokeYieldTask(h, child, "UNAPPROVED-DRAFT");
    assert.ok(task);
    assert.equal((await h.runs("inspect", 1)).checkpoint, undefined);
    // Native Durable aborts the checkpoint task before its fence, then ends the parked
    // generation with its draft answer.
    await h.step(task.id, true);
    h.settle(primary.id, "UNAPPROVED-DRAFT");
    await h.step(reporter);
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "aborted");
    assert.equal(finished.yieldAborted, true);
    assert.equal(finished.text, "");
    const notice = h.admissions.at(-1);
    assert.ok(notice);
    assert.match(text(notice.draft.content), /aborted/);
    assert.doesNotMatch(text(notice.draft.content), /UNAPPROVED-DRAFT/);
  },
);

nodeTest(
  "a checkpoint pause marks a yield aborted when its run stopped before the fence installed",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "review" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const task = await invokeYieldTask(h, child, "unapproved draft");
    assert.ok(task);
    assert.equal((await h.runs("stop", 1, {}, 7)).status, "stopping");
    h.failures.deferAbort = true;
    await h.step(reporter, true);
    assert.equal((await h.runs("inspect", 1)).status, "aborted");
    await h.step(task.id);
    assert.equal((await h.runs("inspect", 1)).yieldAborted, true);
  },
);

nodeTest(
  "a queued correction starts a fresh generation after each failed preempting steer",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const decision = await h.runs(
      "continue",
      1,
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
      continue: "change",
    });
    const hostOne = await h.hostAdmit(child, "host steer one");
    const hostTwo = await h.hostAdmit(child, "host steer two");
    const draftAnswer = numberValue(record(record(h.doc(h.live, child).run).yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostOne);
    const hostOneRecord = h.submissions.get(hostOne);
    assert.ok(hostOneRecord);
    h.submissions.set(hostOne, { ...hostOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: hostOne, inputs: [hostOne], taskId: 43 };
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "watch");
    const correction = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "change",
    );
    assert.ok(correction);
    assert.equal(h.submissions.get(correction.id)?.status, "queued");
    assert.deepEqual(
      h.inbox(child).items.map((item) => item.id),
      [hostTwo, correction.id],
    );
    h.failures.continuePlacesInbox = true;
    h.settleRun(child, { reason: "model_error" });
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "settled");
    const firstResume = await h.step(reporter);
    assert.equal(record(firstResume.checkpoint).phase, "watch");
    assert.equal(h.submissions.get(hostTwo)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(hostTwo), true);
    h.settleRun(child, { reason: "model_error" });
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "settled");
    const secondResume = await h.step(reporter);
    assert.equal(record(secondResume.checkpoint).phase, "settled");
    assert.equal(secondResume.status, "sleeping");
    assert.equal(h.submissions.get(correction.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(correction.id), true);
    const continues = [...h.submissions.values()].filter(
      (submission) => submission.conversationId === child && submission.type === "continue",
    );
    assert.equal(continues.length, 2);
    h.settle(correction.id, "corrected answer");
    assert.equal((await h.step(reporter)).status, "terminal");
    const finished = await h.runs("inspect", 1);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "corrected answer");
    const reportText = text(h.admissions.at(-1)?.draft.content);
    assert.match(reportText, /corrected answer/);
    assert.doesNotMatch(reportText, /draft/);
  },
);

nodeTest(
  "superseding a failed run transfers queued inbox submissions to its successor",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const send = (message: string, id: number) =>
      h.call("intercom", { action: "send", to: child, message }, id);
    assert.equal((await send("keep one", 2)).status, "sent");
    assert.equal((await send("keep two", 3)).status, "sent");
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
    assert.equal(next.status, "pending");
    assert.equal((await h.runs("inspect", 1)).secondary, undefined);
    const successor = await h.runs("inspect", numberValue(next.runId));
    const secondary = records(successor.secondary);
    assert.deepEqual(
      secondary.map((entry) => numberValue(entry.submissionId)),
      keeps.map((item) => item.id),
    );
    assert.ok(secondary.every((entry) => entry.inherited === true && entry.keep === true));
    assert.equal((await h.step(reporter)).status, "terminal");
    const superseded = await h.runs("inspect", 1);
    assert.equal(superseded.status, "failed");
    assert.equal(superseded.successor, next.runId);
    const supersededReport = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
    );
    assert.ok(supersededReport);
    assert.match(text(supersededReport.draft.content), /failed/);
    const successorReporter = numberValue(successor.reporterId);
    h.failures.continuePlacesInbox = true;
    assert.equal((await h.step(successorReporter)).status, "sleeping");
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "watch");
    h.settleRun(child, { answer: "first keep answer" });
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "settled");
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "watch");
    h.settleRun(child, { answer: "second keep answer" });
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "settled");
    assert.equal((await h.step(successorReporter)).status, "terminal");
    const finished = await h.runs("inspect", numberValue(next.runId));
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "second keep answer");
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
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  assert.equal((await h.runs("continue", 1, { prompt: "steer one" }, 2)).status, "steered");
  assert.equal((await h.runs("continue", 1, { prompt: "steer two" }, 3)).status, "steered");
  const steers = h.admissions.filter(
    (item) =>
      item.conversationId === child &&
      (item.draft.content === "steer one" || item.draft.content === "steer two"),
  );
  assert.equal(steers.length, 2);
  assert.ok(steers.every((item) => h.submissions.get(item.id)?.status === "queued"));
  h.settle(primary.id, undefined, "model_error");
  assert.equal((await h.step(reporter)).status, "terminal");
  const failed = await h.runs("inspect", 1);
  assert.equal(failed.status, "failed");
  const successor = await h.runs("inspect", numberValue(failed.successor));
  const secondary = records(successor.secondary);
  assert.deepEqual(
    secondary.map((entry) => numberValue(entry.submissionId)),
    steers.map((item) => item.id),
  );
  assert.ok(secondary.every((entry) => entry.inherited === true && entry.keep === false));
  const successorReporter = numberValue(successor.reporterId);
  h.failures.continuePlacesInbox = true;
  assert.equal((await h.step(successorReporter)).status, "sleeping");
  h.settleRun(child, { answer: "first steer answer" });
  assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "watch");
  h.settleRun(child, { answer: "second steer answer" });
  assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "settled");
  assert.equal((await h.step(successorReporter)).status, "terminal");
  const finished = await h.runs("inspect", numberValue(failed.successor));
  assert.equal(finished.status, "answered");
  assert.equal(finished.text, "second steer answer");
  const report = h.admissions.find(
    (item) => item.draft.requestId === `fitchmultz.subagents:report:${successorReporter}`,
  );
  assert.ok(report);
  assert.match(text(report.draft.content), /second steer answer/);
});

nodeTest("aborting a run still drops queued ordinary steers instead of adopting them", async () => {
  const h = memory();
  const run = await h.call("delegate", { task: "primary" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  assert.equal((await h.runs("continue", 1, { prompt: "drop me" }, 2)).status, "steered");
  const steer = h.admissions.find(
    (item) => item.conversationId === child && item.draft.content === "drop me",
  );
  assert.ok(steer);
  assert.equal(h.submissions.get(steer.id)?.status, "queued");
  await h.runs("stop", 1, {}, 3);
  assert.equal((await h.step(reporter)).status, "terminal");
  const finished = await h.runs("inspect", 1);
  assert.equal(finished.status, "aborted");
  assert.equal(finished.successor, undefined);
  assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(steer.id)).reason, "aborted");
});

nodeTest(
  "superseding a failed host steer with a queued correction never publishes the rejected draft",
  async () => {
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "race" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    const yieldTask = await invokeYieldTask(h, child, "UNAPPROVED-DRAFT");
    assert.ok(yieldTask);
    await h.step(yieldTask.id);
    const hostId = await h.hostAdmit(child, "host steer");
    assert.equal(h.submissions.get(hostId)?.status, "queued");
    const decision = await h.runs(
      "continue",
      numberValue(run.runId),
      { checkpointId: yieldTask.id, prompt: "change" },
      30,
    );
    assert.equal(decision.status, "corrected");
    assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {});
    const correction = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "change",
    );
    assert.ok(correction);
    assert.equal(h.submissions.get(correction.id)?.status, "queued");
    const draftAnswer = numberValue(record(record(h.doc(h.live, child).run).yield).answer);
    const primaryRecord = h.submissions.get(primary.id);
    assert.ok(primaryRecord);
    h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== hostId);
    const hostRecord = h.submissions.get(hostId);
    assert.ok(hostRecord);
    h.submissions.set(hostId, { ...hostRecord, status: "placed" });
    h.doc(h.live, child).run = { first: hostId, inputs: [hostId], taskId: 43 };
    h.settle(hostId, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement" },
      31,
    );
    assert.equal(replacement.status, "pending");
    const successor = await h.runs("inspect", numberValue(replacement.runId));
    const moved = records(successor.secondary);
    assert.deepEqual(
      moved.map((entry) => numberValue(entry.submissionId)),
      [correction.id],
    );
    assert.ok(moved.every((entry) => entry.inherited === true && entry.keep === false));
    assert.equal((await h.step(reporter)).status, "terminal");
    const finished = await h.runs("inspect", numberValue(run.runId));
    assert.equal(finished.status, "aborted");
    assert.equal(finished.text, "");
    assert.equal(finished.yieldAborted, true);
    const reports = h.admissions.filter(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`,
    );
    assert.equal(reports.length, 1);
    const reportText = text(reports[0]?.draft.content);
    assert.match(reportText, /aborted/);
    assert.doesNotMatch(reportText, /UNAPPROVED-DRAFT/);
    assert.ok(h.inbox(child).items.some((item) => item.id === correction.id));
  },
);

nodeTest("superseding a pending yield correction suppresses the rejected draft", async () => {
  const h = memory({ review: () => ({ prompt: "check" }) });
  const run = await h.call("delegate", { task: "race" }, 1);
  const child = numberValue(run.conversationId);
  const reporter = numberValue(run.reporterId);
  await h.step(reporter);
  const primary = h.admissions.find((item) => item.conversationId === child);
  assert.ok(primary);
  const yieldTask = await invokeYieldTask(h, child, "UNAPPROVED-DRAFT");
  assert.ok(yieldTask);
  await h.step(yieldTask.id);
  const decision = await h.runs(
    "continue",
    numberValue(run.runId),
    { checkpointId: yieldTask.id, prompt: "change" },
    30,
  );
  assert.equal(decision.status, "corrected");
  assert.deepEqual(record((await h.step(yieldTask.id)).outcome).result, {
    continue: "change",
  });
  const draftAnswer = numberValue(record(record(h.doc(h.live, child).run).yield).answer);
  const primaryRecord = h.submissions.get(primary.id);
  assert.ok(primaryRecord);
  h.submissions.set(primary.id, { ...primaryRecord, status: "done", answer: draftAnswer });
  delete h.doc(h.live, child).run;
  const replacement = await h.runs(
    "continue",
    numberValue(run.runId),
    { prompt: "replacement" },
    31,
  );
  assert.equal(replacement.status, "pending");
  await h.step(reporter);
  const finished = await h.runs("inspect", numberValue(run.runId));
  assert.equal(finished.status, "aborted");
  assert.equal(finished.text, "");
  assert.equal(finished.yieldAborted, true);
  assert.equal(
    h.admissions.some((item) => item.conversationId === child && item.draft.content === "change"),
    false,
  );
  const reportText = text(
    h.admissions.find((item) => item.draft.requestId === `fitchmultz.subagents:report:${reporter}`)
      ?.draft.content,
  );
  assert.match(reportText, /aborted/);
  assert.doesNotMatch(reportText, /UNAPPROVED-DRAFT/);
});

nodeTest(
  "stopping an adopted continuation before dispatch withdraws retained ordinary steers",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.runs("continue", numberValue(run.runId), { prompt: "steer one" }, 2)).status,
      "steered",
    );
    assert.equal(
      (await h.runs("continue", numberValue(run.runId), { prompt: "steer two" }, 3)).status,
      "steered",
    );
    const steers = h.admissions.filter(
      (item) =>
        item.conversationId === child &&
        (item.draft.content === "steer one" || item.draft.content === "steer two"),
    );
    assert.equal(steers.length, 2);
    h.settle(primary.id, undefined, "model_error");
    assert.equal((await h.step(reporter)).status, "terminal");
    const failed = await h.runs("inspect", numberValue(run.runId));
    assert.equal(failed.status, "failed");
    const adopted = await h.runs("inspect", numberValue(failed.successor));
    assert.equal(adopted.status, "pending");
    assert.equal(records(adopted.secondary).length, 2);
    assert.equal((await h.runs("stop", numberValue(adopted.runId), {}, 10)).status, "stopping");
    assert.equal((await h.step(numberValue(adopted.reporterId))).status, "terminal");
    const aborted = await h.runs("inspect", numberValue(adopted.runId));
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.successor, undefined);
    assert.equal(aborted.secondary, undefined);
    for (const steer of steers) {
      assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(steer.id)).reason, "aborted");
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
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3)).status,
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
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const moved = records((await h.runs("inspect", replacementId)).secondary);
    assert.deepEqual(
      moved.map((entry) => numberValue(entry.submissionId)),
      keeps.map((item) => item.id),
    );
    assert.ok(moved.every((entry) => entry.keep === true && entry.inherited === true));
    assert.equal((await h.runs("stop", replacementId, {}, 31)).status, "stopping");
    assert.equal((await h.step(numberValue(replacement.reporterId))).status, "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted.status, "aborted");
    const successor = await h.runs("inspect", numberValue(aborted.successor));
    assert.equal(successor.status, "pending");
    const inherited = records(successor.secondary);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry.submissionId)),
      keeps.map((item) => item.id),
    );
    assert.ok(inherited.every((entry) => entry.keep === true && entry.inherited === true));
    assert.ok(keeps.every((keep) => h.inbox(child).items.some((item) => item.id === keep.id)));
    h.failures.continuePlacesInbox = true;
    assert.equal((await h.step(numberValue(successor.reporterId))).status, "sleeping");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(numberValue(keeps[0]?.id)), true);
  },
);

nodeTest(
  "stopping a continuation before or after its move withdraws inherited steers and preserves keeps",
  async () => {
    for (const afterMove of [false, true]) {
      const { h, started, placed } = placementFixture();
      const first = await h.call("delegate", { task: "primary" }, 1);
      const child = numberValue(first.conversationId);
      const reporter = numberValue(first.reporterId);
      await h.step(reporter);
      const primary = h.admissions.find((item) => item.conversationId === child);
      assert.ok(primary);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "keep" }, 2)).status,
        "sent",
      );
      const keep = h.admissions.find(
        (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep",
      );
      assert.ok(keep);
      assert.equal(
        (await h.runs("continue", numberValue(first.runId), { prompt: "steer one" }, 3)).status,
        "steered",
      );
      assert.equal(
        (await h.runs("continue", numberValue(first.runId), { prompt: "steer two" }, 4)).status,
        "steered",
      );
      const steers = h.admissions.filter(
        (item) =>
          item.conversationId === child &&
          (item.draft.content === "steer one" || item.draft.content === "steer two"),
      );
      assert.equal(steers.length, 2);
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(first.runId),
        { prompt: "replacement", cwd: "/next" },
        30,
      );
      const replacementId = numberValue(replacement.runId);
      if (afterMove) {
        const moving = h.step(numberValue(replacement.reporterId));
        await started.promise;
        assert.equal((await h.runs("stop", replacementId, {}, 31)).status, "stopping");
        placed.resolve(undefined);
        assert.equal((await moving).status, "terminal");
      } else {
        assert.equal((await h.runs("stop", replacementId, {}, 31)).status, "stopping");
        assert.equal((await h.step(numberValue(replacement.reporterId))).status, "terminal");
      }
      const aborted = await h.runs("inspect", replacementId);
      assert.equal(aborted.status, "aborted");
      for (const steer of steers) {
        assert.equal(h.submissions.get(steer.id)?.status, "unanswered");
        assert.equal(record(h.submissions.get(steer.id)).reason, "aborted");
        assert.equal(
          h.inbox(child).items.some((item) => item.id === steer.id),
          false,
        );
      }
      assert.ok(h.inbox(child).items.some((item) => item.id === keep.id));
      if (afterMove) {
        // After a move attempt, the placement fence blocks implicit wakes until re-placement.
        assert.equal(aborted.successor, undefined);
        const retry = await h.runs(
          "continue",
          replacementId,
          { prompt: "retry", cwd: "/next" },
          32,
        );
        const inherited = records((await h.runs("inspect", numberValue(retry.runId))).secondary);
        assert.deepEqual(
          inherited.map((entry) => numberValue(entry.submissionId)),
          [keep.id],
        );
      } else {
        const successor = await h.runs("inspect", numberValue(aborted.successor));
        assert.equal(successor.status, "pending");
        const inherited = records(successor.secondary);
        assert.deepEqual(
          inherited.map((entry) => numberValue(entry.submissionId)),
          [keep.id],
        );
        assert.ok(inherited.every((entry) => entry.keep === true && entry.inherited === true));
        h.failures.continuePlacesInbox = true;
        assert.equal((await h.step(numberValue(successor.reporterId))).status, "sleeping");
        assert.equal(h.submissions.get(keep.id)?.status, "placed");
        assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
      }
    }
  },
);

nodeTest(
  "older inherited keeps drained before replacement dispatch never override the replacement answer",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3)).status,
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
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    assert.equal(records((await h.runs("inspect", replacementId)).secondary).length, 2);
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
    assert.equal((await h.step(replacementReporter)).status, "sleeping");
    const primaryInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(primaryInput);
    assert.equal(h.submissions.get(primaryInput.id)?.status, "placed");
    h.settle(primaryInput.id, "replacement answer");
    await h.step(replacementReporter);
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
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
      const child = numberValue(run.conversationId);
      const reporter = numberValue(run.reporterId);
      await h.step(reporter);
      const primary = h.admissions.find((item) => item.conversationId === child);
      assert.ok(primary);
      assert.equal(
        (await h.call("intercom", { action: "send", to: child, message: "keep" }, 2)).status,
        "sent",
      );
      const keep = h.admissions.find(
        (item) => item.conversationId === child && item.draft.content === "Intercom from 1: keep",
      );
      assert.ok(keep);
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(run.runId),
        { prompt: "replacement" },
        30,
      );
      const replacementId = numberValue(replacement.runId);
      const replacementReporter = numberValue(replacement.reporterId);
      h.inbox(child).items = [];
      const keepRecord = h.submissions.get(keep.id);
      assert.ok(keepRecord);
      const keepAnswer = h.addEntry({
        conversationId: child,
        kind: "pi.assistant",
        model: [{ role: "assistant", content: [{ type: "text", text: "older keep answer" }] }],
      });
      h.submissions.set(keep.id, { ...keepRecord, status: "done", answer: keepAnswer, entry: 1 });
      assert.equal((await h.step(replacementReporter)).status, "sleeping");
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
      assert.equal(finished.status, reason === "aborted" ? "aborted" : "failed");
      assert.notEqual(finished.text, "older keep answer");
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
    const h = memory({ review: () => ({ prompt: "check" }) });
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.runs("continue", numberValue(run.runId), { prompt: "steer one" }, 2)).status,
      "steered",
    );
    const steer = h.admissions.find(
      (item) => item.conversationId === child && item.draft.content === "steer one",
    );
    assert.ok(steer);
    const yieldTask = await invokeYieldTask(h, child, "draft");
    assert.ok(yieldTask);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 3)).status,
      "queued",
    );
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement", readOnly: true },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const inherited = records((await h.runs("inspect", replacementId)).secondary);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry.submissionId)),
      [steer.id],
    );
    assert.ok(inherited.every((entry) => entry.inherited === true && entry.keep === false));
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
    assert.equal((await h.step(replacementReporter)).status, "sleeping");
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
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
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
  "a replacement primary queued behind a failing host generation resumes from the inbox",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const watching = await h.step(replacementReporter);
    assert.equal(watching.status, "running");
    assert.equal(record(watching.checkpoint).phase, "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.equal(queuedPrimary.draft.whenBusy, "followUp");
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(hostId), true);
    h.settle(hostId, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.ok(h.inbox(child).items.some((item) => item.id === queuedPrimary.id));
    assert.equal(record((await h.step(replacementReporter)).checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    assert.equal((await h.step(replacementReporter)).status, "sleeping");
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
    assert.equal((await h.step(replacementReporter)).status, "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
  },
);

nodeTest(
  "a queued primary watch rearms after a second host input and resumes after host failure under keep",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const watching = await h.step(replacementReporter);
    assert.equal(watching.status, "running");
    assert.equal(record(watching.checkpoint).phase, "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.equal(queuedPrimary.draft.whenBusy, "followUp");
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    const pendingWatch = h.step(replacementReporter);
    const secondHost = await h.hostAdmit(child, "host second");
    assert.equal(h.submissions.get(secondHost)?.status, "queued");
    const woke = await resolvesWithin(
      pendingWatch,
      "queued primary watch missed second host input",
    );
    assert.equal(woke.status, "running");
    assert.equal(record(woke.checkpoint).phase, "settled");
    const rearmed = await h.step(replacementReporter);
    assert.equal(rearmed.status, "running");
    assert.equal(record(rearmed.checkpoint).phase, "watch");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(hostId), true);
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    const afterWatch = await h.step(replacementReporter);
    assert.equal(afterWatch.status, "running");
    assert.equal(record(afterWatch.checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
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
    assert.equal((await h.step(replacementReporter)).status, "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
  },
);

nodeTest(
  "a queued primary keeps watching a live inherited keep generation until failure releases it",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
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
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    assert.deepEqual(
      records((await h.runs("inspect", replacementId)).secondary).map((entry) =>
        numberValue(entry.submissionId),
      ),
      [keep.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keep.id);
    const keepRecord = h.submissions.get(keep.id);
    assert.ok(keepRecord);
    h.submissions.set(keep.id, { ...keepRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keep.id, inputs: [keep.id], taskId: 43 };
    assert.equal(record((await h.step(replacementReporter)).checkpoint).phase, "watch");
    const queuedPrimary = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(queuedPrimary);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    const pendingWatch = h.step(replacementReporter);
    await h.hostAdmit(child, "host second");
    const woke = await resolvesWithin(pendingWatch, "queued primary watch missed host input");
    assert.equal(record(woke.checkpoint).phase, "settled");
    const settled = await h.step(replacementReporter);
    assert.equal(settled.status, "running");
    assert.equal(record(settled.checkpoint).phase, "watch");
    h.settle(keep.id, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "queued");
    assert.equal(record((await h.step(replacementReporter)).checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
    assert.equal(h.submissions.get(queuedPrimary.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(queuedPrimary.id), true);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter)).status, "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
  },
);

nodeTest(
  "flush resumes a queued replacement primary after the host generation fails before flush",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    assert.equal(
      (
        await h.call(
          "intercom",
          { action: "send", to: child, message: "queued before dispatch" },
          2,
        )
      ).status,
      "queued",
    );
    const dispatch = await h.step(replacementReporter);
    assert.equal(dispatch.status, "running");
    assert.equal(record(dispatch.checkpoint).phase, "flush");
    const replacementInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(replacementInput);
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.ok(h.inbox(child).items.some((item) => item.id === replacementInput.id));
    const flush = await h.step(replacementReporter);
    assert.equal(flush.status, "running");
    assert.equal(record(flush.checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
    assert.equal(h.submissions.get(replacementInput.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(replacementInput.id), true);
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter)).status, "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "replacement answer");
    const successor = await h.runs("inspect", numberValue(finished.successor));
    await h.step(numberValue(successor.reporterId));
    const message = h.admissions.findLast(
      (item) =>
        item.conversationId === child &&
        item.draft.content === "Intercom from 1: queued before dispatch",
    );
    assert.ok(message);
    assert.equal(h.submissions.get(message.id)?.status, "placed");
  },
);

nodeTest(
  "superseding a queued replacement primary settles it as aborted without stalling its successor",
  async () => {
    for (const stopNewer of [false, true]) {
      const h = memory();
      const run = await h.call("delegate", { task: "primary" }, 1);
      const child = numberValue(run.conversationId);
      const reporter = numberValue(run.reporterId);
      await h.step(reporter);
      const primary = h.admissions.find((item) => item.conversationId === child);
      assert.ok(primary);
      h.settle(primary.id, undefined, "model_error");
      const replacement = await h.runs(
        "continue",
        numberValue(run.runId),
        { prompt: "replacement" },
        30,
      );
      const replacementId = numberValue(replacement.runId);
      const replacementReporter = numberValue(replacement.reporterId);
      await h.hostAdmit(child, "host live");
      const watching = await h.step(replacementReporter);
      assert.equal(record(watching.checkpoint).phase, "watch");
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
      const newerId = numberValue(newer.runId);
      const newerReporter = numberValue(newer.reporterId);
      assert.equal(newer.status, "pending");
      assert.equal(h.submissions.get(queuedPrimary.id)?.status, "unanswered");
      assert.equal(record(h.submissions.get(queuedPrimary.id)).reason, "aborted");
      assert.equal(
        h.inbox(child).items.some((item) => item.id === queuedPrimary.id),
        false,
      );
      if (stopNewer) {
        assert.equal((await h.runs("stop", newerId, {}, 32)).status, "stopping");
        assert.equal((await h.step(newerReporter)).status, "terminal");
        const stopped = await h.runs("inspect", newerId);
        assert.equal(stopped.status, "aborted");
        assert.equal(stopped.successor, undefined);
      }
      const woke = await h.step(replacementReporter);
      assert.equal(record(woke.checkpoint).phase, "settled");
      const done = await h.step(replacementReporter);
      assert.equal(done.status, "terminal");
      const superseded = await h.runs("inspect", replacementId);
      assert.equal(superseded.status, "aborted");
      const report = h.admissions.find(
        (item) => item.draft.requestId === `fitchmultz.subagents:report:${replacementReporter}`,
      );
      assert.ok(report);
      assert.match(text(report.draft.content), /aborted/);
      if (!stopNewer) {
        assert.equal((await h.step(newerReporter)).status, "sleeping");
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
    const child = numberValue(first.conversationId);
    const firstReporter = numberValue(first.reporterId);
    await h.step(firstReporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3)).status,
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
    await h.runs("stop", numberValue(first.runId), {}, 4);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", numberValue(first.runId));
    const adopted = await h.runs("inspect", numberValue(prior.successor));
    const adoptedId = numberValue(adopted.runId);
    const adoptedReporter = numberValue(adopted.reporterId);
    assert.deepEqual(
      records(adopted.secondary).map((entry) => numberValue(entry.submissionId)),
      [keepOne.id, keepTwo.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 43 };
    assert.equal((await h.runs("stop", adoptedId, {}, 5)).status, "stopping");
    assert.equal((await h.step(adoptedReporter)).status, "terminal");
    const aborted = await h.runs("inspect", adoptedId);
    const successor = await h.runs("inspect", numberValue(aborted.successor));
    const successorId = numberValue(successor.runId);
    const successorReporter = numberValue(successor.reporterId);
    assert.deepEqual(
      records(successor.secondary).map((entry) => numberValue(entry.submissionId)),
      [keepTwo.id],
    );
    assert.equal(h.submissions.get(keepTwo.id)?.status, "queued");
    const dispatch = await h.step(successorReporter);
    assert.equal(dispatch.status, "running");
    assert.equal(record(dispatch.checkpoint).phase, "watch");
    assert.equal(record(dispatch.checkpoint).adopt, true);
    h.settleRun(child, { answer: "keep one answer" });
    assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keepTwo.id), true);
    const rewatched = await h.step(successorReporter);
    assert.equal(record(rewatched.checkpoint).phase, "dispatch");
    const watchingAgain = await h.step(successorReporter);
    assert.equal(watchingAgain.status, "running");
    assert.equal(record(watchingAgain.checkpoint).phase, "watch");
    h.settleRun(child, { answer: "keep two answer" });
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "dispatch");
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "settled");
    assert.equal((await h.step(successorReporter)).status, "terminal");
    const finished = await h.runs("inspect", successorId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "keep two answer");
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
    const child = numberValue(first.conversationId);
    const firstReporter = numberValue(first.reporterId);
    await h.step(firstReporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3)).status,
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
    await h.runs("stop", numberValue(first.runId), {}, 4);
    await h.step(firstReporter);
    const prior = await h.runs("inspect", numberValue(first.runId));
    const adopted = await h.runs("inspect", numberValue(prior.successor));
    const adoptedId = numberValue(adopted.runId);
    const adoptedReporter = numberValue(adopted.reporterId);
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 43 };
    assert.equal((await h.runs("stop", adoptedId, {}, 5)).status, "stopping");
    assert.equal((await h.step(adoptedReporter)).status, "terminal");
    const aborted = await h.runs("inspect", adoptedId);
    const successor = await h.runs("inspect", numberValue(aborted.successor));
    const successorId = numberValue(successor.runId);
    const successorReporter = numberValue(successor.reporterId);
    const dispatch = await h.step(successorReporter);
    assert.equal(dispatch.status, "running");
    assert.equal(record(dispatch.checkpoint).phase, "watch");
    h.settle(keepOne.id, undefined, "model_error");
    assert.equal(h.doc(h.live, child).run, undefined);
    assert.equal(h.submissions.get(keepTwo.id)?.status, "queued");
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "dispatch");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(successorReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
    assert.equal(h.submissions.get(keepTwo.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keepTwo.id), true);
    h.settleRun(child, { answer: "keep two answer" });
    assert.equal((await h.step(successorReporter)).status, "terminal");
    const finished = await h.runs("inspect", successorId);
    assert.equal(finished.status, "answered");
    assert.equal(finished.text, "keep two answer");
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
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    h.settle(primary.id, undefined, "model_error");
    const replacement = await h.runs(
      "continue",
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const queued = await h.call(
      "intercom",
      { action: "send", to: child, message: "queued before dispatch" },
      2,
    );
    assert.equal(queued.status, "queued");
    const dispatch = await h.step(replacementReporter);
    assert.equal(dispatch.status, "running");
    assert.equal(record(dispatch.checkpoint).phase, "flush");
    const replacementInput = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "replacement",
    );
    assert.ok(replacementInput);
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    const flush = await h.step(replacementReporter);
    assert.equal(flush.status, "running");
    assert.equal(record(flush.checkpoint).phase, "watch");
    h.settleRun(child, { reason: "model_error" });
    assert.equal(h.submissions.get(replacementInput.id)?.status, "queued");
    const afterWatch = await h.step(replacementReporter);
    assert.equal(record(afterWatch.checkpoint).phase, "settled");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(replacementReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "settled");
    assert.equal(h.submissions.get(replacementInput.id)?.status, "placed");
    h.settleRun(child, { answer: "replacement answer" });
    assert.equal((await h.step(replacementReporter)).status, "terminal");
    const finished = await h.runs("inspect", replacementId);
    assert.equal(finished.status, "answered");
    const successor = await h.runs("inspect", numberValue(finished.successor));
    await h.step(numberValue(successor.reporterId));
    const message = h.admissions.findLast(
      (item) =>
        item.conversationId === child &&
        item.draft.content === "Intercom from 1: queued before dispatch",
    );
    assert.ok(message);
    assert.equal(h.submissions.get(message.id)?.status, "placed");
  },
);

nodeTest(
  "an adopted successor with a queued Intercom message publishes its drained inherited keep instead of admitting an empty continue",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep one" }, 2)).status,
      "sent",
    );
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "keep two" }, 3)).status,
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
    assert.equal((await h.step(reporter)).status, "terminal");
    const adoptedId = numberValue((await h.runs("inspect", numberValue(run.runId))).successor);
    const adoptedReporter = numberValue((await h.runs("inspect", adoptedId)).reporterId);
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepOne.id);
    const keepOneRecord = h.submissions.get(keepOne.id);
    assert.ok(keepOneRecord);
    h.submissions.set(keepOne.id, { ...keepOneRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keepOne.id, inputs: [keepOne.id], taskId: 50 };
    assert.equal((await h.runs("stop", adoptedId, {}, 4)).status, "stopping");
    assert.equal((await h.step(adoptedReporter)).status, "terminal");
    const successorId = numberValue((await h.runs("inspect", adoptedId)).successor);
    const successorReporter = numberValue((await h.runs("inspect", successorId)).reporterId);
    assert.equal(record((await h.step(successorReporter)).checkpoint).phase, "watch");
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "queued follow-up" }, 5))
        .status,
      "queued",
    );
    h.settleRun(child, { answer: "keep one answer" });
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keepTwo.id);
    h.settle(keepTwo.id, "keep two answer");
    const woke = await h.step(successorReporter);
    assert.equal(record(woke.checkpoint).phase, "dispatch");
    const settled = await h.step(successorReporter);
    assert.equal(record(settled.checkpoint).phase, "settled");
    const finished = await h.step(successorReporter);
    assert.equal(finished.status, "terminal");
    const successorState = await h.runs("inspect", successorId);
    assert.equal(successorState.status, "answered");
    const report = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${successorReporter}`,
    );
    assert.ok(report);
    assert.match(text(report.draft.content), /keep two answer/);
    assert.doesNotMatch(text(report.draft.content), /nothing_to_answer/);
    const followupId = numberValue(successorState.successor);
    const followupReporter = numberValue((await h.runs("inspect", followupId)).reporterId);
    await h.step(followupReporter);
    const followupInput = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: queued follow-up",
    );
    assert.ok(followupInput);
    h.settle(followupInput.id, "follow-up answer");
    assert.equal((await h.step(followupReporter)).status, "terminal");
    const followupReport = h.admissions.find(
      (item) => item.draft.requestId === `fitchmultz.subagents:report:${followupReporter}`,
    );
    assert.ok(followupReport);
    assert.match(text(followupReport.draft.content), /follow-up answer/);
  },
);

nodeTest(
  "a queued beforePrimary keep watch resumes the inbox after host failure under keep",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "original" }, 1);
    const child = numberValue(first.conversationId);
    const reporter = numberValue(first.reporterId);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 2)).status,
      "queued",
    );
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first.runId),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextReporter = numberValue(next.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    const watching = await h.step(nextReporter);
    assert.equal(watching.status, "running");
    assert.equal(record(watching.checkpoint).phase, "watch");
    const before = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.ok(h.inbox(child).items.some((item) => item.id === before.id));
    h.settleRun(child, { reason: "model_error" });
    const woke = await h.step(nextReporter);
    assert.equal(woke.status, "running");
    assert.equal(record(woke.checkpoint).phase, "dispatch");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(nextReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "dispatch");
    assert.deepEqual(
      records(resumed.signals).map((item) => item.key),
      ["before:2", "stop"],
    );
    assert.equal(h.submissions.get(before.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
    h.settleRun(child, { answer: "before answer" });
    const admitted = await h.step(nextReporter);
    assert.equal(admitted.status, "sleeping");
    assert.equal(record(admitted.checkpoint).phase, "settled");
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
    const child = numberValue(first.conversationId);
    const reporter = numberValue(first.reporterId);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 2)).status,
      "queued",
    );
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first.runId),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextId = numberValue(next.runId);
    const nextReporter = numberValue(next.reporterId);
    const hostId = await h.hostAdmit(child, "host live");
    assert.equal(h.submissions.get(hostId)?.status, "placed");
    assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "watch");
    const before = h.admissions.findLast(
      (item) =>
        item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.equal((await h.runs("stop", nextId, {}, 4)).status, "stopping");
    const stoppedDispatch = await h.step(nextReporter);
    assert.equal(stoppedDispatch.status, "running");
    assert.equal(record(stoppedDispatch.checkpoint).phase, "dispatch");
    const draining = await h.step(nextReporter);
    assert.equal(draining.status, "running");
    assert.equal(record(draining.checkpoint).phase, "watch");
    assert.equal(record(draining.checkpoint).draining, true);
    h.settleRun(child, { reason: "model_error" });
    const woke = await h.step(nextReporter);
    assert.equal(woke.status, "running");
    assert.equal(record(woke.checkpoint).phase, "drainBefore");
    h.failures.continuePlacesInbox = true;
    const resumed = await h.step(nextReporter);
    assert.equal(resumed.status, "sleeping");
    assert.equal(record(resumed.checkpoint).phase, "drainBefore");
    assert.equal(h.submissions.get(before.id)?.status, "placed");
    assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
    h.settleRun(child, { answer: "delivered" });
    const done = await h.step(nextReporter);
    assert.equal(done.status, "terminal");
    const finished = await h.runs("inspect", nextId);
    assert.equal(finished.status, "aborted");
  },
);

nodeTest("legacy before checkpoints without keep default to kept through drainBefore", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  assert.equal(
    (await h.call("intercom", { action: "send", to: child, message: "before keep" }, 2)).status,
    "queued",
  );
  assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first.runId),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextReporter = numberValue(next.reporterId);
  const hostId = await h.hostAdmit(child, "host live");
  assert.equal(h.submissions.get(hostId)?.status, "placed");
  assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "watch");
  const before = h.admissions.findLast(
    (item) =>
      item.conversationId === child && item.draft.content === "Intercom from 1: before keep",
  );
  assert.ok(before);
  const stored = h.tasks.get(nextReporter);
  assert.ok(stored);
  const legacyBefore = record(record(record(stored.state).checkpoint).before);
  delete legacyBefore.keep;
  assert.equal(legacyBefore.keep, undefined);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  assert.equal((await h.runs("stop", numberValue(next.runId), {}, 4)).status, "stopping");
  assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "dispatch");
  const draining = await h.step(nextReporter);
  assert.equal(draining.status, "running");
  assert.equal(record(draining.checkpoint).phase, "watch");
  assert.equal(record(draining.checkpoint).draining, true);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  assert.ok(h.inbox(child).items.some((item) => item.id === before.id));
  h.settleRun(child, { reason: "model_error" });
  assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "drainBefore");
  h.failures.continuePlacesInbox = true;
  assert.equal((await h.step(nextReporter)).status, "sleeping");
  assert.equal(h.submissions.get(before.id)?.status, "placed");
  h.settleRun(child, { answer: "delivered" });
  assert.equal((await h.step(nextReporter)).status, "terminal");
});

nodeTest("stopBeforeDispatch withdraws a queued unkept beforePrimary submission", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  assert.equal(
    (await h.runs("continue", numberValue(first.runId), { prompt: "before steer" }, 2)).status,
    "queued",
  );
  assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first.runId),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextId = numberValue(next.runId);
  const nextReporter = numberValue(next.reporterId);
  await h.hostAdmit(child, "host live");
  const watching = await h.step(nextReporter);
  assert.equal(record(watching.checkpoint).phase, "watch");
  const before = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "before steer",
  );
  assert.ok(before);
  assert.equal(h.submissions.get(before.id)?.status, "queued");
  assert.equal((await h.runs("stop", nextId, {}, 4)).status, "stopping");
  assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "dispatch");
  const stopped = await h.step(nextReporter);
  assert.equal(stopped.status, "terminal");
  assert.equal(h.submissions.get(before.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(before.id)).reason, "aborted");
  assert.equal(
    h.inbox(child).items.some((item) => item.id === before.id),
    false,
  );
  const aborted = await h.runs("inspect", nextId);
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.successor, undefined);
  assert.equal(aborted.drainingBefore, undefined);
});

nodeTest("stopBeforeDispatch aborts a placed unkept beforePrimary submission", async () => {
  const h = memory();
  const first = await h.call("delegate", { task: "original" }, 1);
  const child = numberValue(first.conversationId);
  const reporter = numberValue(first.reporterId);
  assert.equal(
    (await h.runs("continue", numberValue(first.runId), { prompt: "before steer" }, 2)).status,
    "queued",
  );
  assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
  const primary = h.admissions[0];
  assert.ok(primary);
  h.settle(primary.id, "finished");
  const next = await h.runs(
    "continue",
    numberValue(first.runId),
    { prompt: "next", readOnly: true },
    3,
  );
  const nextId = numberValue(next.runId);
  const nextReporter = numberValue(next.reporterId);
  const waiting = await h.step(nextReporter);
  assert.equal(waiting.status, "sleeping");
  assert.equal(record(waiting.checkpoint).phase, "dispatch");
  const before = h.admissions.findLast(
    (item) => item.conversationId === child && item.draft.content === "before steer",
  );
  assert.ok(before);
  assert.equal(h.submissions.get(before.id)?.status, "placed");
  assert.equal(h.doc(h.live, child).run?.inputs.includes(before.id), true);
  assert.equal((await h.runs("stop", nextId, {}, 4)).status, "stopping");
  const stopped = await h.step(nextReporter);
  assert.equal(stopped.status, "terminal");
  assert.equal(h.aborted.includes(child), true);
  assert.equal(h.submissions.get(before.id)?.status, "unanswered");
  assert.equal(record(h.submissions.get(before.id)).reason, "aborted");
  assert.equal(h.doc(h.live, child).run, undefined);
  const aborted = await h.runs("inspect", nextId);
  assert.equal(aborted.status, "aborted");
  assert.equal(aborted.successor, undefined);
  assert.equal(aborted.drainingBefore, undefined);
});

nodeTest(
  "stopBeforeDispatch aborts an unkept beforePrimary that becomes placed before its stop commits",
  async () => {
    const h = memory();
    const first = await h.call("delegate", { task: "original" }, 1);
    const child = numberValue(first.conversationId);
    const reporter = numberValue(first.reporterId);
    assert.equal(
      (await h.runs("continue", numberValue(first.runId), { prompt: "before steer" }, 2)).status,
      "queued",
    );
    assert.equal(record((await h.step(reporter)).checkpoint).phase, "flush");
    const primary = h.admissions[0];
    assert.ok(primary);
    h.settle(primary.id, "finished");
    const next = await h.runs(
      "continue",
      numberValue(first.runId),
      { prompt: "next", readOnly: true },
      3,
    );
    const nextId = numberValue(next.runId);
    const nextReporter = numberValue(next.reporterId);
    await h.hostAdmit(child, "host live");
    assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "watch");
    const before = h.admissions.findLast(
      (item) => item.conversationId === child && item.draft.content === "before steer",
    );
    assert.ok(before);
    assert.equal(h.submissions.get(before.id)?.status, "queued");
    assert.equal((await h.runs("stop", nextId, {}, 4)).status, "stopping");
    assert.equal(record((await h.step(nextReporter)).checkpoint).phase, "dispatch");
    h.failures.beforeCommit = async () => {
      h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== before.id);
      const beforeRecord = h.submissions.get(before.id);
      assert.ok(beforeRecord);
      h.submissions.set(before.id, { ...beforeRecord, status: "placed" });
      h.doc(h.live, child).run = { first: before.id, inputs: [before.id], taskId: 44 };
    };
    const raced = await h.step(nextReporter);
    assert.equal(raced.status, "running");
    assert.equal(record(raced.checkpoint).phase, "dispatch");
    assert.equal(record(raced.checkpoint).abortBefore, true);
    const stopped = await h.step(nextReporter);
    assert.equal(stopped.status, "terminal");
    assert.equal(h.aborted.includes(child), true);
    assert.equal(h.submissions.get(before.id)?.status, "unanswered");
    assert.equal(record(h.submissions.get(before.id)).reason, "aborted");
    assert.equal(h.doc(h.live, child).run, undefined);
    const aborted = await h.runs("inspect", nextId);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.successor, undefined);
    assert.equal(aborted.drainingBefore, undefined);
  },
);

nodeTest(
  "stopping a replacement before dispatch does not adopt an already-placed inherited keep",
  async () => {
    const h = memory();
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "placed keep" }, 2)).status,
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
      numberValue(run.runId),
      { prompt: "replacement" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const inherited = records((await h.runs("inspect", replacementId)).secondary);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry.submissionId)),
      [keep.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keep.id);
    const keepRecord = h.submissions.get(keep.id);
    assert.ok(keepRecord);
    h.submissions.set(keep.id, { ...keepRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keep.id, inputs: [keep.id], taskId: 43 };
    assert.equal((await h.runs("stop", replacementId, {}, 31)).status, "stopping");
    const stopped = await h.step(replacementReporter);
    assert.equal(stopped.status, "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.successor, undefined);
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
  },
);

nodeTest(
  "stopping a replacement during its move does not adopt an already-placed inherited keep",
  async () => {
    const fixture = placementFixture();
    const { h } = fixture;
    const run = await h.call("delegate", { task: "primary" }, 1);
    const child = numberValue(run.conversationId);
    const reporter = numberValue(run.reporterId);
    await h.step(reporter);
    const primary = h.admissions.find((item) => item.conversationId === child);
    assert.ok(primary);
    assert.equal(
      (await h.call("intercom", { action: "send", to: child, message: "placed keep" }, 2)).status,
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
      numberValue(run.runId),
      { prompt: "replacement", cwd: "/next" },
      30,
    );
    const replacementId = numberValue(replacement.runId);
    const replacementReporter = numberValue(replacement.reporterId);
    const inherited = records((await h.runs("inspect", replacementId)).secondary);
    assert.deepEqual(
      inherited.map((entry) => numberValue(entry.submissionId)),
      [keep.id],
    );
    h.inbox(child).items = h.inbox(child).items.filter((item) => item.id !== keep.id);
    const keepRecord = h.submissions.get(keep.id);
    assert.ok(keepRecord);
    h.submissions.set(keep.id, { ...keepRecord, status: "placed" });
    h.doc(h.live, child).run = { first: keep.id, inputs: [keep.id], taskId: 43 };
    const moving = h.step(replacementReporter);
    await fixture.started.promise;
    assert.equal((await h.runs("stop", replacementId, {}, 31)).status, "stopping");
    fixture.placed.resolve(undefined);
    assert.equal((await moving).status, "terminal");
    const aborted = await h.runs("inspect", replacementId);
    assert.equal(aborted.status, "aborted");
    assert.equal(aborted.successor, undefined);
    assert.equal(h.doc(h.live, child).run?.inputs.includes(keep.id), true);
  },
);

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

nodeTest(
  "Durable completion notices report per-run UsageDoc spend (models + tools) and omit usage for upgraded tasks without usageStart",
  async () => {
    const h = memory({}, { withUsageDoc: true });
    const first = await h.call("delegate", { task: "analyze", name: "worker" }, 10);
    const child = numberValue(first.conversationId);
    const reporter1 = numberValue(first.reporterId);
    await h.step(reporter1);
    const input1 = h.admissions.at(0);
    assert.ok(input1 !== undefined);

    // Record spend across BOTH models and tools buckets during run 1.
    const usageState = h.doc(h.usageDoc, child);
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 800_000,
        output: 200_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_000_000,
        cost: { total: 0.35 },
      },
    };
    usageState.tools = {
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
    const reporter2 = numberValue(second.reporterId);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 850_000,
        output: 200_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 1_050_000,
        cost: { total: 0.4 },
      },
    };
    h.settle(input2.id, "second answer");
    await h.step(reporter2);
    assert.equal(
      h.admissions.at(-1)?.draft.content,
      "Subagent worker (run 20) answered [$0.05, 50.0K tokens]: second answer",
    );

    // Upgraded in-flight task without usageStart omits usage instead of misreporting cumulative spend!
    const third = await h.runs("continue", 20, { prompt: "upgraded" }, 30);
    const reporter3 = numberValue(third.reporterId);
    await h.step(reporter3);
    const input3 = h.admissions.at(-1);
    assert.ok(input3 !== undefined);
    const storedTask = h.tasks.get(reporter3);
    assert.ok(storedTask !== undefined);
    const checkpoint = record(storedTask.state.checkpoint);
    delete checkpoint.usageStart;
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
    const reports: Record<string, unknown>[] = [];
    const h = memory(
      {
        inputDraft: (notice) => {
          if (notice.kind === "report") {
            reports.push(notice);
          }
          return { content: notice.text };
        },
      },
      { withUsageDoc: true },
    );
    const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
    const child = numberValue(first.conversationId);
    const reporter1 = numberValue(first.reporterId);
    await h.step(reporter1);
    const input1 = h.admissions.at(-1);
    assert.ok(input1 !== undefined);

    // Run 1 incurs $1.00 / 100K tokens and settles, BEFORE reporter 1 runs settled.
    const usageState = h.doc(h.usageDoc, child);
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 80_000,
        output: 20_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100_000,
        cost: { total: 1.0 },
      },
    };
    h.settle(input1.id, "run 1 done");

    // Continuation run 2 starts immediately, incurs $2.00 / 200K tokens (total $3.00 / 300K),
    // and settles BEFORE reporter 1 ever runs!
    const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
    const reporter2 = numberValue(second.reporterId);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 240_000,
        output: 60_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 300_000,
        cost: { total: 3.0 },
      },
    };
    h.settle(input2.id, "run 2 done");

    // Now reporter 1 wakes up late — it MUST report $1.00 (not $3.00), and reporter 2 reports $2.00!
    await h.step(reporter1);
    await h.step(reporter2);

    assert.equal(reports.length, 2);
    const [firstReport, secondReport] = reports;
    assert.ok(firstReport !== undefined && secondReport !== undefined);
    assert.equal(firstReport.usage, "$1.00, 100.0K tokens");
    assert.match(String(firstReport.text), /runId 10\) answered \[\$1\.00, 100\.0K tokens\]/);
    assert.equal(secondReport.usage, "$2.00, 200.0K tokens");
    assert.match(String(secondReport.text), /runId 20\) answered \[\$2\.00, 200\.0K tokens\]/);
  },
);

nodeTest(
  "overlapped follow-up dispatched while predecessor is still placed omits usage on both runs instead of reporting combined spend",
  async () => {
    const reports: Record<string, unknown>[] = [];
    const h = memory(
      {
        inputDraft: (notice) => {
          if (notice.kind === "report") {
            reports.push(notice);
          }
          return { content: notice.text };
        },
      },
      { withUsageDoc: true },
    );
    const first = await h.call("delegate", { task: "run 1", name: "worker" }, 10);
    const child = numberValue(first.conversationId);
    const reporter1 = numberValue(first.reporterId);
    await h.step(reporter1);
    const input1 = h.admissions.at(-1);
    assert.ok(input1 !== undefined);

    // Simulate a follow-up continuation dispatched while submission 1 is still "placed"
    // (LiveDoc cleared before submission 1 transitions out of "placed").
    delete h.doc(h.live, child).run;
    const second = await h.runs("continue", 10, { prompt: "run 2" }, 20);
    const reporter2 = numberValue(second.reporterId);
    await h.step(reporter2);
    const input2 = h.admissions.at(-1);
    assert.ok(input2 !== undefined);

    // Now run 1 finishes ($1) and run 2 finishes ($2 -> total $3).
    const usageState = h.doc(h.usageDoc, child);
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 80_000,
        output: 20_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100_000,
        cost: { total: 1.0 },
      },
    };
    h.settle(input1.id, "run 1 done");
    usageState.models = {
      "openai/gpt-6.3-astra": {
        input: 240_000,
        output: 60_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 300_000,
        cost: { total: 3.0 },
      },
    };
    h.settle(input2.id, "run 2 done");

    await h.step(reporter1);
    await h.step(reporter2);

    assert.equal(reports.length, 2);
    const [firstReport, secondReport] = reports;
    assert.ok(firstReport !== undefined && secondReport !== undefined);
    // Neither notice lies by claiming combined $3 spend or run 1's unbilled remainder.
    assert.equal(firstReport.usage, undefined);
    assert.equal(firstReport.text, "Subagent worker (runId 10) answered: run 1 done");
    assert.equal(secondReport.usage, undefined);
    assert.equal(secondReport.text, "Subagent worker (runId 20) answered: run 2 done");

    // Conversely, if predecessor is still "placed" at restart() time but settles BEFORE
    // successor dispatch runs, dispatch captures the exact boundary cleanly for both runs!
    const third = await h.call("delegate", { task: "run 3", name: "worker2" }, 30);
    const child2 = numberValue(third.conversationId);
    const reporter3 = numberValue(third.reporterId);
    await h.step(reporter3);
    const input3 = h.admissions.at(-1);
    assert.ok(input3 !== undefined);
    delete h.doc(h.live, child2).run;
    const fourth = await h.runs("continue", 30, { prompt: "run 4" }, 40);
    const reporter4 = numberValue(fourth.reporterId);

    // Predecessor settles BEFORE run 4 dispatches!
    const usageState2 = h.doc(h.usageDoc, child2);
    usageState2.models = {
      "openai/gpt-6.3-astra": {
        input: 80_000,
        output: 20_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 100_000,
        cost: { total: 1.0 },
      },
    };
    h.settle(input3.id, "run 3 done");

    await h.step(reporter4);
    const input4 = h.admissions.at(-1);
    assert.ok(input4 !== undefined);
    usageState2.models = {
      "openai/gpt-6.3-astra": {
        input: 240_000,
        output: 60_000,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 300_000,
        cost: { total: 3.0 },
      },
    };
    h.settle(input4.id, "run 4 done");
    await h.step(reporter3);
    await h.step(reporter4);

    assert.equal(reports.length, 4);
    assert.equal(reports[2]?.usage, "$1.00, 100.0K tokens");
    assert.equal(reports[3]?.usage, "$2.00, 200.0K tokens");
  },
);
