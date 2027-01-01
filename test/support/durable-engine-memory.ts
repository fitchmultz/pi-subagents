import assert from "node:assert/strict";
import * as builders from "@earendil-works/pi-schema";
import { compile, type Schema } from "@earendil-works/pi-schema";
import { createSubagentsDurableExtensionWithPrimitives } from "../../src/durable/core.ts";
import type {
  AgentChange,
  ConversationOptions,
  Doc,
  DurableExtension,
  Entry,
  EntryQuery,
  GenerationHarness,
  Json,
  LiveRun,
  SignalResult,
  Submission,
  SubmissionDraft,
  SubagentsDurableOptions,
  ToolExecutionApi,
  TaskOptions,
  TaskToken,
} from "../../src/durable/index.ts";
import { json, numberValue, record, records, text, textAt } from "./assertions.ts";

// The registry erases task input/checkpoint types. Dispatch by the stored phase,
// just as a reopened host does, without importing an optional host in this suite.
function callable(value: unknown): value is (...args: unknown[]) => unknown {
  return typeof value === "function";
}
export function invoke(value: unknown, ...args: unknown[]): unknown {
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
export interface MemoryOptions {
  readonly withUsageDoc?: boolean;
  readonly parent?: Pick<AgentChange, "model" | "thinkingLevel">;
  readonly models?: ToolExecutionApi["models"];
  readonly toolDetails?: ToolExecutionApi["details"];
}

function createMemory(
  options: SubagentsDurableOptions = {},
  { withUsageDoc = false, parent = {}, models, toolDetails }: MemoryOptions = {},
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
  type HostInputDraft = Omit<Extract<SubmissionDraft, { type: "input" }>, "whenBusy"> & {
    whenBusy: "steer" | "followUp";
  };
  type HostDraft = HostInputDraft | Extract<SubmissionDraft, { type: "continue" }>;
  const admissions: { conversationId: number; draft: HostInputDraft; id: number }[] = [];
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
    afterCommit?: () => void;
    queueWithoutRun?: boolean;
    continuePlacesInbox?: boolean;
    watchDoc?: (call: number, kind: string) => void;
    failWatchStart?: { readonly kind: string; readonly conversationId: number };
  } = {};
  type FakeInboxItem = { id: number; mode: string; onAbort?: string; reserved?: true };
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
    SubmissionSettled: signal("pi.submission-settled"),
    defineTool: (tool: object) => tool,
    defineExtension: (extension: DurableExtension) => extension,
    defineTask: (definition: object) => ({ definition }),
    defineDoc: (definition: Record<string, unknown>) => {
      assert.deepEqual(
        [definition["scope"], definition["history"], definition["fork"], definition["version"]],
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
  };
  // Native abort marks a task; only its terminal receipt guarantees settlement.
  const marked = new Map<number, number>();
  const harness: GenerationHarness = {
    async abortTask(id) {
      assert.equal(inside, false);
      const child = owners.keys().find((key) => liveState(key).run?.taskId === id);
      if (child === undefined) {
        return "terminal";
      }
      marked.set(id, child);
      aborted.push(child);
      return "marked";
    },
    async waitForTask(id) {
      assert.equal(inside, false);
      const child = marked.get(id);
      marked.delete(id);
      if (
        child !== undefined &&
        liveState(child).run?.taskId === id &&
        failures.deferAbort !== true
      ) {
        settleRun(child, {});
      }
    },
  };
  const extension = createSubagentsDurableExtensionWithPrimitives(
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
    { harness: () => harness, ...options },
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
    const definition = record(record(task)["definition"]);
    const taskId = ++next;
    tasks.set(taskId, {
      definition,
      input,
      conversationId,
      state: { checkpoint: invoke(definition["initial"], input) },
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
        state.run = { first: nextItem.id, inputs: [nextItem.id], taskId: ++next };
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
        if (submission.status === "queued" || submission.status === "placed") {
          submissions.set(id, { ...submission, status: "done", answer: entryId });
        }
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
          taskId: ++next,
        };
      }
    } else {
      const reason = outcome.reason ?? "aborted";
      for (const id of ids) {
        const submission = submissions.get(id);
        assert.ok(submission);
        if (submission.status === "queued" || submission.status === "placed") {
          submissions.set(id, {
            ...submission,
            status: "unanswered",
            reason,
            ...(outcome.detail === undefined ? {} : { detail: outcome.detail }),
          });
        }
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
    function dedupedSubmissionId(draft: HostDraft): number | undefined {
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
    function rememberRequestId(draft: HostDraft, id: number) {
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
      admit: (_tx: object, draft: HostDraft) => {
        assert.ok(inside);
        readable();
        const existingId = dedupedSubmissionId(draft);
        if (existingId !== undefined) {
          return existingId;
        }
        written = true;
        const state = liveState(conversationId);
        const identity = {
          ...(draft.requestId === undefined ? {} : { requestId: draft.requestId }),
          ...(draft.notify === undefined ? {} : { notify: draft.notify }),
        };
        if (draft.type === "input" && draft.whenIdle === "reject") {
          assert.notEqual(state.run, undefined, "conversation idle");
        }
        if (draft.type === "continue") {
          assert.equal(state.run, undefined, "conversation busy");
          const id = ++next;
          const placed = failures.continuePlacesInbox === true ? placeContinueInbox() : [];
          state.run = { first: placed[0] ?? id, inputs: [...placed, id], taskId: ++next };
          submissions.set(id, {
            conversationId,
            id,
            type: "continue",
            status: "placed",
            ...identity,
          });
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
          state.run ??= { first: id, inputs: [id], taskId: ++next };
        }
        admissions.push({ conversationId, draft, id });
        submissions.set(id, { conversationId, id, type: draft.type, status, ...identity });
        rememberRequestId(draft, id);
        return id;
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
      ...(toolDetails === undefined ? {} : { details: toolDetails }),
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
    const previous = structuredClone(record(state["checkpoint"]));
    const phase = text(previous["phase"]);
    const handler = cancel ? definition["abort"] : record(definition["phases"])[phase];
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
        const after = failures.afterCommit;
        delete failures.afterCommit;
        after?.();
      },
    };
    await invoke(handler, task, runtime, context);
    if (task.state["status"] === "running") {
      assert.notDeepEqual(
        task.state["checkpoint"],
        previous,
        `${phase} returned without durable progress`,
      );
    }
    return task.state;
  }
  async function wake(taskId: number) {
    const task = tasks.get(taskId);
    assert.ok(task);
    assert.equal(task.state["status"], "sleeping", `Task ${taskId} is not sleeping`);
    const keys = records(task.state["signals"]).map((item) => item["key"]);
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
    const output = json(textAt(result["output"]));
    return {
      output,
      rawOutput: textAt(result["output"]),
      isError: result["isError"],
      details: record(result["details"]),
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
    {
      onAbort = "withdraw",
      whenBusy = "steer",
    }: Pick<Partial<HostInputDraft>, "onAbort" | "whenBusy"> = {},
  ) {
    const handle = conversation(conversationId);
    return commit(async (txObj: object) =>
      handle.admit(txObj, {
        type: "input",
        content,
        whenBusy,
        onAbort,
        requestId: `host:${content}`,
      }),
    ).then((id) => numberValue(id));
  }
  function placeSteer(conversationId: number, id: number) {
    const { items } = inboxState(conversationId);
    const index = items.findIndex((item) => item.id === id && item.mode === "steer");
    assert.ok(index >= 0, "Missing offered steering input");
    const run = liveState(conversationId).run;
    assert.ok(run);
    const submission = submissions.get(id);
    assert.equal(submission?.status, "queued");
    items.splice(index, 1);
    submissions.set(id, { ...submission, status: "placed" });
    run.inputs.push(id);
    notifyWatchers();
  }
  function hostToolBoundary(conversationId: number) {
    const run = liveState(conversationId).run;
    assert.ok(run);
    clearMemos(numberValue(run.taskId));
    run.taskId = ++next;
    // Under the default one-at-a-time settings, only the first unreserved steer joins the run.
    const steer = inboxState(conversationId).items.find(
      (item) => item.mode === "steer" && item.reserved === undefined,
    );
    if (steer !== undefined) {
      placeSteer(conversationId, steer.id);
    } else {
      notifyWatchers();
    }
  }
  function reserveHostSteer(conversationId: number, id: number) {
    const inbox = inboxState(conversationId);
    const item = inbox.items.find((candidate) => candidate.id === id && candidate.mode === "steer");
    assert.ok(item);
    assert.equal(item.reserved, undefined);
    item.reserved = true;
    notifyWatchers();
    return {
      accept: () => placeSteer(conversationId, id),
      restore: () => {
        assert.ok(inbox.items.includes(item), "Missing offered steering input");
        assert.equal(item.reserved, true);
        delete item.reserved;
        notifyWatchers();
      },
    };
  }
  return {
    advanceClock: (ms: number) => {
      now += ms;
    },
    inCommit: () => inside,
    member: (id: number) => record(docs.get(`fitchmultz.subagents.member:${id}`)?.["child"]),
    call,
    execution,
    runs,
    step,
    wake,
    api,
    doc,
    agentDoc: agentToken,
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
    hook,
    hostAdmit,
    hostToolBoundary,
    reserveHostSteer,
    failures,
    memos,
    signals,
  };
}

export type MemoryHarness = ReturnType<typeof createMemory>;

export function memory(
  options: SubagentsDurableOptions = {},
  harnessOptions: MemoryOptions = {},
): MemoryHarness {
  return createMemory(options, harnessOptions);
}

export function parkYield(h: MemoryHarness, child: number, answer: string): void {
  const entryId = h.addEntry({
    conversationId: child,
    kind: "pi.assistant",
    model: [{ role: "assistant", content: [{ type: "text", text: answer }] }],
  });
  record(h.doc(h.live, child).run)["yield"] = { answer: entryId, tasks: [] };
}
export async function stepThroughInboxWatch(
  h: MemoryHarness,
  reporter: number,
): Promise<{ next: ReturnType<MemoryHarness["step"]> }> {
  const inboxWatch = Promise.withResolvers<undefined>();
  h.failures.watchDoc = (_call, kind) => {
    if (kind === "pi.inbox") {
      inboxWatch.resolve(undefined);
    }
  };
  const next = h.step(reporter);
  await resolvesWithin(
    Promise.race([
      inboxWatch.promise,
      next.then(() => assert.fail("reporter completed before the provider resolved its offer")),
    ]),
    "reporter missed the pending steering reservation",
  );
  delete h.failures.watchDoc;
  return { next };
}
export async function resolvesWithin<T>(promise: Promise<T>, message: string): Promise<T> {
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
