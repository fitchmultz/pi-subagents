import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import * as tui from "@earendil-works/pi-tui";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spy } from "sinon";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { Observer } from "../../src/agent/observe.ts";
import { write } from "../../src/agent/storage.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  agentObservationSocketPath,
  preparePrivateSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  fixture,
  isolateObservationSockets,
  now,
  plainTheme,
  observationSocket,
  saveActor,
  saveRun,
  saveSettledRun,
  VirtualTerminal,
  writeSessionJournal,
} from "../support/agent-observe-model.ts";

function observationSnapshot(id: string, leafId: string | null = null) {
  return {
    t: "snapshot",
    v: 1,
    generation: id,
    rootId: id,
    sessionId: `session-${id}`,
    seq: 0,
    leafId,
    activity: { phase: "Working", tools: [] },
  };
}

nodeTest(
  "opening usage tracking beside an inventory scan collects usage once",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    const dir = saveSettledRun(base, "usage-run", 100, "usage");
    fs.appendFileSync(
      path.join(dir, "session.jsonl"),
      `${JSON.stringify({
        type: "message",
        id: "usage-entry",
        parentId: "m-usage-run",
        message: {
          role: "assistant",
          provider: "hosted",
          model: "alpha",
          content: [],
          usage: {
            input: 1000,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 1000,
            cost: { input: 1, output: 0, cacheRead: 0, cacheWrite: 0, total: 1 },
          },
          timestamp: now,
        },
      })}\n`,
    );
    const sessionManager = SessionManager.inMemory(base);
    const getEntries = t.mock.method(sessionManager, "getEntries");
    const published = Promise.withResolvers<undefined>();
    const store = new ObserverStore({
      owner: "parent",
      base,
      sessionManager,
      onUpdate: () => {
        if (store.usageSummary() !== "") {
          published.resolve(undefined);
        }
      },
    });
    t.after(() => store.dispose());
    store.setUsageTracking(true);
    await store.scanNow();
    await published.promise;
    // A queued follow-up collects via setImmediate after the first publication.
    await nextTurn();
    await nextTurn();
    assert.equal(getEntries.mock.callCount(), 1);
    store.setUsageTracking(false);
    assert.equal(store.usageSummary(), "");
  },
);

nodeTest(
  "activity frames do not revise a detail transcript and rewritten blocks reuse the live budget",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    isolateObservationSockets(t, base);
    const identity = { token: "detail", rootId: "detail", sessionId: "session-detail" };
    const endpoint = preparePrivateSocketPath(agentObservationSocketPath(identity.token));
    const incoming = Promise.withResolvers<net.Socket>();
    const server = net.createServer((socket) => {
      socket.resume();
      incoming.resolve(socket);
    });
    server.listen(endpoint);
    t.after(() => server.close());
    await once(server, "listening");
    fs.chmodSync(endpoint, 0o600);
    let changed = Promise.withResolvers<undefined>();
    const channel = new ObservationChannel(() => changed.resolve(undefined));
    channel.connect(identity);
    t.after(() => channel.clear());
    const socket = await incoming.promise;
    t.after(() => socket.destroy());
    const send = async (frame: unknown) => {
      changed = Promise.withResolvers<undefined>();
      writeMessage(socket, frame);
      await changed.promise;
    };
    const snapshot = {
      t: "snapshot",
      v: 1,
      generation: identity.token,
      rootId: identity.rootId,
      sessionId: identity.sessionId,
      seq: 0,
      leafId: null,
      activity: { phase: "Working", tools: [] },
    };
    await send({
      ...snapshot,
      activity: { ...snapshot.activity, model: "alpha", thinking: "high" },
    });
    const client = channel.current;
    assert.equal(client?.connected, true);
    const baseline = client.revision;
    await send({ t: "activity", activity: { phase: "Thinking", tools: [], provider: "local" } });
    assert.equal(client.activity, "Thinking");
    assert.equal(client.activityDetail?.provider, "local");
    assert.equal(client.revision, baseline);
    assert.equal(client.model, "alpha");
    assert.equal(client.thinking, "high");
    await send(snapshot);
    assert.equal(client.model, "");
    assert.equal(client.thinking, "");
    assert.equal(Object.hasOwn(client.activityDetail ?? {}, "text"), false);

    const delta = (count: number, blocks: unknown[], reset = false) =>
      send({
        t: "delta",
        settled: [],
        tools: [],
        message: { key: 1, ended: false, count, blocks, reset },
      });
    const text = "x".repeat(200_000);
    await delta(2, [[0, "text", 0, text]], true);
    for (let i = 0; i < 4; i++) {
      await delta(2, [[0, "thinking", 0, text]]);
      await delta(2, [[1, "text", 0, text]]);
      await delta(1, []);
    }
    assert.ok(client.connected);
    assert.ok(client.message !== undefined);
    assert.equal(client.message.blocks.length, 1);
    const [block] = client.message.blocks;
    assert.ok(block !== undefined);
    assert.equal(block.type, "thinking");
    assert.equal(block.text?.length, text.length);

    const closed = once(socket, "close");
    channel.pause();
    assert.equal(client.message, undefined, "local close releases the live preview immediately");
    await closed;
    assert.equal(channel.current, undefined);
    assert.equal(channel.connecting, false);
  },
);

nodeTest(
  "detail frames keep emoji intact and empty branch departures invalidate live state",
  async (t) => {
    const { base } = fixture(t);
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const manager = native.session.sessionManager;
    manager.appendCustomEntry("only-metadata");
    const state = new LiveState(
      native.session,
      () => undefined,
      (error) => {
        throw new Error("Native settlement failed", { cause: error });
      },
    );
    state.observe(true);
    const version = state.version;
    manager.resetLeaf();
    assert.equal(
      state.resolve(),
      true,
      "leaving a branch with no message entries invalidates detail viewers",
    );
    assert.equal(state.version, version + 1);
    assert.equal(state.evicted, 1);

    const model = native.faux.getModel();
    const expected = `${"x".repeat(261_921)}😀${"y".repeat(100)}`;
    state.apply({
      type: "message_start",
      message: {
        role: "assistant",
        content: [{ type: "text", text: expected }],
        api: model.api,
        provider: model.provider,
        model: model.id,
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: now,
      },
    });
    const socket = new net.Socket();
    t.after(() => socket.destroy());
    const viewer = new Viewer(socket, "detail");
    let actual = "";
    for (let i = 0; i < 2; i++) {
      const json = viewer.delta(state);
      assert.ok(json !== undefined);
      const frame: unknown = JSON.parse(json);
      assert.ok(
        isRecord(frame) && isRecord(frame["message"]) && Array.isArray(frame["message"]["blocks"]),
      );
      const item: unknown = frame["message"]["blocks"][0];
      assert.ok(Array.isArray(item));
      const fields: readonly unknown[] = item;
      const [index, type, offset, text] = fields;
      assert.deepEqual([index, type, offset], [0, "text", actual.length]);
      assert.ok(typeof text === "string" && text.length > 0 && text.isWellFormed());
      actual += text;
    }
    assert.equal(actual, expected);
    assert.equal(viewer.wants(state), false);

    const call = { toolCallId: "x", toolName: "read" };
    state.tool({ ...call, type: "tool_execution_start", args: {} });
    const update = {
      ...call,
      type: "tool_execution_update" as const,
      args: {},
      partialResult: "next",
    };
    state.tool(update);
    state.tool({ ...call, type: "tool_execution_end", result: "done", isError: false });
    const finished = state.version;
    state.tool(update);
    assert.equal(state.version, finished, "late tool progress does not wake a detail viewer");
    assert.equal(state.progressUpdates, 1);
    state.dispose();
    assert.equal(state.message, undefined);
    assert.equal(state.tools.size, 0);
  },
);

nodeTest("observer coalesces strip updates and cancels a pending render on dispose", async (t) => {
  const { base } = fixture(t);
  const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
  t.after(native.dispose);
  const widget = t.mock.method(native.context.ui, "setWidget");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let scanned = Promise.withResolvers<undefined>();
  const observer = new Observer(native.context, base, () => scanned.resolve(undefined));
  t.after(() => observer.dispose());
  for (const id of ["broken-a", "broken-b"]) {
    write(path.join(base, id, "launch.json"), { version: 1 });
    scanned = Promise.withResolvers<undefined>();
    observer.scan();
    await scanned.promise;
  }
  t.mock.timers.tick(249);
  assert.equal(widget.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(widget.mock.callCount(), 1);
  scanned = Promise.withResolvers<undefined>();
  observer.scan();
  await scanned.promise;
  observer.dispose();
  t.mock.timers.tick(250);
  assert.equal(widget.mock.callCount(), 2);
  assert.equal(widget.mock.calls[1]?.arguments[1], undefined);
});

nodeTest("watch resolves exact names before prefixes across uncached launches", (t) => {
  const { base, store } = fixture(t);
  saveRun(base, "abcde123-first", 1, "Build");
  saveRun(base, "abcde123-second", 2, "build-tests");
  assert.equal(store.watch("build").launch.id, "abcde123-first");
  assert.equal(store.watch("BUILD-t").launch.id, "abcde123-second");
  assert.throws(() => store.watch("bui"), /Ambiguous child name/u);
  assert.throws(() => store.watch("abcde123"), /Ambiguous child run prefix/u);
  saveRun(base, "other", 3, "BUILD");
  assert.throws(() => store.watch("build"), /Ambiguous child name/u);
});

nodeTest(
  "an inventory wake while draining a batch refreshes already loaded live rows",
  async (t) => {
    const { base, store } = fixture(t);
    for (let i = 0; i < 51; i++) {
      saveActor(base, `worker-${i}`, i);
    }
    await store.scanNow();
    const loaded = store.allRows();
    assert.equal(loaded.length, 50);
    assert.equal(store.hasPendingBatch, true);
    const changed = loaded[0];
    assert.ok(changed?.live === true);
    write(path.join(base, changed.id, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    await store.scanNow();
    assert.equal(
      store.hasPendingBatch,
      true,
      "the wake requeues the loaded rows behind outstanding work",
    );
    await store.scanNow("continue");
    assert.equal(store.row(changed.id)?.waitingSummary, "Running CI");
    assert.equal(store.allRows().length, 51);
    assert.equal(store.hasPendingBatch, false, "continuation drains without starting another pass");
  },
);

nodeTest(
  "the strip puts unavailable and waiting workers ahead of newer running workers",
  async (t) => {
    const { base, store } = fixture(t);
    write(path.join(base, "broken", "launch.json"), { version: 1 });
    const waiting = saveActor(base, "waiting", 2);
    write(path.join(waiting, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    for (let i = 3; i <= 25; i++) {
      saveActor(base, `worker-${i}`, i);
    }
    await store.scanNow();
    assert.deepEqual(
      store
        .strip()
        .slice(0, 4)
        .map(({ id }) => id),
      ["broken", "waiting", "worker-25", "worker-24"],
    );
  },
);

nodeTest(
  "inventory keeps failures, All keeps completions, and only live or unavailable runs reach the strip",
  async (t) => {
    const { base, store } = fixture(t);
    const failed = saveRun(base, "failed", 100);
    write(path.join(failed, "result.json"), {
      id: "failed",
      owner: "parent",
      status: "failed",
      endedAt: 5000,
      telemetry: { turns: 7, compactions: 2, costUsd: 1.25 },
      error: "Build failed",
    });
    const completed = saveRun(base, "completed", 200);
    write(path.join(completed, "result.json"), {
      id: "completed",
      owner: "parent",
      status: "completed",
      endedAt: 6000,
    });
    saveActor(base, "live", 50);
    write(path.join(base, "broken", "launch.json"), { version: 1 });
    await store.scanNow();
    assert.equal(store.totalCount(), 4);
    assert.deepEqual(
      store.allRows().map((item) => item.status),
      ["running", "completed", "failed", "unavailable"],
    );
    assert.deepEqual(
      store.inventory().map((item) => item.id),
      ["live", "failed", "broken"],
    );
    assert.deepEqual(
      store.strip().map((item) => item.id),
      ["broken", "live"],
    );
    assert.partialDeepStrictEqual(store.row("failed"), {
      provider: "hosted",
      model: "alpha",
      thinking: "high",
      readOnly: true,
      context: "fork",
      cwd: base,
      turns: 7,
      compactions: 2,
      costUsd: 1.25,
      error: "Build failed",
      elapsedMs: 4900,
    });
    fs.rmSync(completed, { recursive: true });
    await store.scanNow();
    assert.equal(store.totalCount(), 3);
    assert.equal(store.row("completed"), undefined);
  },
);

nodeTest(
  "details distinguish an unscanned actor from a lost run and read fresh diagnostics without rescanning",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveActor(base, "active", 100);
    saveRun(base, "lost", 200);
    write(path.join(dir, "telemetry.json"), { turns: 13, compactions: 1, costUsd: 0.42 });
    const scan = store.scanNow();
    assert.equal(store.checking(), true);
    assert.equal(store.totalCount(), 2);
    assert.equal(store.row("active"), undefined);
    assert.equal(store.details("active")?.row.status, "running");
    assert.equal(store.details("lost")?.row.status, "interrupted");
    await scan;
    assert.equal(store.ready, true);
    assert.partialDeepStrictEqual(store.row("active"), {
      live: true,
      status: "running",
      turns: 13,
      costUsd: 0.42,
    });
    const before = store.details("active");
    assert.ok(before);
    assert.equal(before.outputBytes, undefined);
    assert.equal(before.waiting, undefined);
    const outputFile = path.join(dir, "output.txt");
    fs.writeFileSync(outputFile, "雪😀\n");
    write(path.join(dir, "waiting.json"), {
      since: 400,
      work: [{ id: "build", description: "Running CI" }],
    });
    write(path.join(dir, "wake-failure.json"), { at: 500, reason: "Missing session" });
    const after = store.details("active");
    assert.ok(after);
    assert.equal(after.outputFile, outputFile);
    assert.equal(after.outputBytes, 8);
    assert.equal(after.wakeFailure, "Missing session");
    assert.deepEqual(after.waiting?.work, [{ id: "build", description: "Running CI" }]);
  },
);

nodeTest(
  "malformed optional JSON degrades per run without aborting batch commits or details()",
  async (t) => {
    const { base, store } = fixture(t);
    const activeDir = saveActor(base, "active-corrupt", 100);
    const doneDir = saveRun(base, "completed-sibling", 200);
    write(path.join(doneDir, "result.json"), {
      id: "completed-sibling",
      owner: "parent",
      status: "completed",
      endedAt: 5000,
    });
    fs.writeFileSync(path.join(activeDir, "waiting.json"), "{broken json");
    fs.writeFileSync(path.join(activeDir, "telemetry.json"), "{broken json");
    await store.scanNow();
    assert.equal(store.error(), "");
    assert.equal(store.row("active-corrupt")?.status, "running");
    assert.equal(store.row("active-corrupt")?.waitingCount, undefined);
    assert.equal(store.row("completed-sibling")?.status, "completed");

    fs.writeFileSync(path.join(activeDir, "wake-failure.json"), "{broken json");
    const snapshot = store.details("active-corrupt");
    assert.ok(snapshot);
    assert.equal(snapshot.row.status, "running");
    assert.equal(snapshot.waiting, undefined);
    assert.equal(snapshot.wakeFailure, undefined);
  },
);

nodeTest(
  "raising and lowering the activity limit connects and releases the next live peer",
  { timeout: 5000 },
  async (t) => {
    const updated = Promise.withResolvers<undefined>();
    const { base, store } = fixture(t, () => updated.resolve(undefined));
    const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
      }
    });
    saveActor(base, "first", 200);
    saveActor(base, "second", 100);
    const socketPath = preparePrivateSocketPath(agentObservationSocketPath("second"));
    const connected = Promise.withResolvers<net.Socket>();
    const server = net.createServer((socket) => {
      socket.resume();
      connected.resolve(socket);
    });
    t.after(() => {
      server.close();
    });
    server.listen(socketPath);
    await once(server, "listening");
    fs.chmodSync(socketPath, 0o600);
    store.setActivityLimit(1);
    await store.scanNow();
    // A second scan projects any existing peer, including one still connecting.
    await store.scanNow();
    assert.equal(store.row("second")?.activity, undefined);
    store.setActivityLimit(2);
    const socket = await connected.promise;
    writeMessage(socket, {
      t: "snapshot",
      v: 1,
      generation: "second",
      rootId: "second",
      sessionId: "session-second",
      seq: 0,
      leafId: null,
      activity: {
        phase: "Working",
        tools: ["read"],
        provider: "local",
        model: "beta",
        thinking: "xhigh",
      },
    });
    await updated.promise;
    assert.partialDeepStrictEqual(store.row("second"), {
      activity: "Working · read",
      runningTools: 1,
      liveProvider: "local",
      liveModel: "beta",
      liveThinking: "xhigh",
    });
    const closed = once(socket, "close");
    store.setActivityLimit(1);
    await closed;
    for (const field of [
      "activity",
      "runningTools",
      "liveProvider",
      "liveModel",
      "liveThinking",
    ] as const) {
      assert.equal(store.row("second")?.[field], undefined);
    }
  },
);

nodeTest("watch accepts case-insensitive non-hex ID prefixes", (t) => {
  const { base, store } = fixture(t);
  saveRun(base, "worker-NEWLINE", 4);
  assert.equal(store.watch("WORKER-ne").launch.id, "worker-NEWLINE");
});

nodeTest(
  "Details picks up fresh terminal, successor, and end-time changes without rescanning",
  async (t) => {
    const { base, store } = fixture(t);
    const done = saveActor(base, "finishing", 100);
    const continued = saveActor(base, "continuing", 100);
    await store.scanNow();
    assert.equal(store.row("finishing")?.status, "running");
    assert.equal(store.row("continuing")?.status, "running");
    const result = { id: "finishing", owner: "parent", status: "completed", endedAt: 300 };
    write(path.join(done, "result.json"), result);
    write(path.join(continued, "successor.json"), { id: "later" });
    assert.partialDeepStrictEqual(store.details("finishing")?.row, {
      status: "completed",
      live: false,
      endedAt: 300,
      elapsedMs: 200,
    });
    assert.partialDeepStrictEqual(store.details("continuing")?.row, {
      status: "interrupted",
      live: false,
      successorId: "later",
    });
    await store.scanNow();
    write(path.join(done, "result.json"), { ...result, endedAt: 900 });
    write(path.join(continued, "successor.json"), { id: "later-again" });
    assert.equal(store.details("finishing")?.row.elapsedMs, 800);
    assert.equal(store.details("continuing")?.row.successorId, "later-again");
  },
);

nodeTest(
  "billing repairs update settled rows and settled prompts are loaded only on demand",
  async (t) => {
    const { base, store } = fixture(t);
    const id = "billing";
    const dir = saveRun(base, id, 100, "Billing run");
    const launch = store.watch(id).launch;
    const file = path.join(dir, "result.json");
    const result = { id, owner: "parent", status: "completed", endedAt: 500 };
    write(file, { ...result, accountingPending: { terminalCandidate: "m", baseline: [] } });
    await store.scanNow();
    assert.equal(store.row(id)?.status, "completed");
    assert.equal(store.row(id)?.costUsd, undefined);
    write(file, { ...result, telemetry: { turns: 4, compactions: 0, costUsd: 0.25 } });
    await store.scanNow();
    const settled = store.row(id);
    assert.equal(settled?.costUsd, 0.25);
    for (const field of ["rootId", "predecessor", "sessionFile"]) {
      assert.equal(Object.hasOwn(settled, field), false);
    }
    assert.equal(typeof settled.promptPreview, "string");
    const launchPath = path.join(dir, "launch.json");
    const opens = spy(fs, "openSync");
    syncBuiltinESMExports();
    t.after(() => {
      opens.restore();
      syncBuiltinESMExports();
    });
    const launchReads = () =>
      opens.getCalls().filter(({ args: [opened] }) => opened === launchPath).length;
    assert.equal(store.watch("BILLING RUN").launch.prompt, "");
    assert.equal(store.watch(id).launch.sessionFile, launch.sessionFile);
    assert.equal(launchReads(), 0);
    write(launchPath, { ...launch, prompt: "fresh assignment" });
    assert.equal(store.details(id)?.launch.prompt, "fresh assignment");
    write(launchPath, { ...launch, prompt: "reopened assignment" });
    assert.equal(store.watch(id).launch.prompt, "");
    assert.equal(launchReads(), 1);
    assert.equal(store.details(id)?.launch.prompt, "reopened assignment");
    assert.equal(launchReads(), 2);
  },
);

nodeTest(
  "activity usage refresh trails a burst and cancels on disable and dispose",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    isolateObservationSockets(t, base);
    saveActor(base, "usage-peer", 100);
    const incoming = await observationSocket(t, "usage-peer");
    const sessionManager = SessionManager.inMemory(base);
    const getEntries = sessionManager.getEntries.bind(sessionManager);
    let collected = Promise.withResolvers<undefined>();
    const reads = t.mock.method(sessionManager, "getEntries", () => {
      collected.resolve(undefined);
      return getEntries();
    });
    let activity = Promise.withResolvers<undefined>();
    const store = new ObserverStore({
      base,
      owner: "parent",
      sessionManager,
      onUpdate: () => undefined,
      onActivity: () => activity.resolve(undefined),
    });
    t.after(() => store.dispose());
    store.setUsageTracking(true);
    await store.scanNow();
    await collected.promise;
    await nextTurn();
    await nextTurn();
    const socket = await incoming.promise;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const send = async (frame: unknown) => {
      activity = Promise.withResolvers<undefined>();
      writeMessage(socket, frame);
      await activity.promise;
      await nextTurn();
      await nextTurn();
    };
    const ping = (phase: string) => send({ t: "activity", activity: { phase, tools: [] } });
    await send(observationSnapshot("usage-peer"));
    await ping("Reading");
    await ping("Thinking");
    assert.equal(reads.mock.callCount(), 1);
    collected = Promise.withResolvers<undefined>();
    t.mock.timers.tick(1000);
    await collected.promise;
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 2);
    await ping("Working again");
    store.setUsageTracking(false);
    t.mock.timers.tick(1000);
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 2);
    collected = Promise.withResolvers<undefined>();
    store.setUsageTracking(true);
    await collected.promise;
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 3);
    await ping("Finishing");
    store.dispose();
    t.mock.timers.tick(1000);
    await nextTurn();
    await nextTurn();
    assert.equal(reads.mock.callCount(), 3);
  },
);

nodeTest(
  "record coverage uses the indexed leaf once and live signatures reuse serialized object values",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    isolateObservationSockets(t, base);
    const id = "coverage";
    const dir = saveActor(base, id, 100);
    writeSessionJournal(dir, id, "saved message");
    const incoming = await observationSocket(t, id);
    let changed = Promise.withResolvers<undefined>();
    const channel = new ObservationChannel(() => changed.resolve(undefined));
    const { identity } = store.watch(id);
    assert.ok(identity);
    channel.connect(identity);
    t.after(() => channel.clear());
    const socket = await incoming.promise;
    const send = async (frame: unknown) => {
      changed = Promise.withResolvers<undefined>();
      writeMessage(socket, frame);
      await changed.promise;
    };
    await send(observationSnapshot(id, `m-${id}`));
    const client = channel.current;
    assert.ok(client?.connected === true);
    initTheme("dark", false);
    const reading = new Reading(store.watch(id), {
      tui: new tui.TuiAltScreen(new VirtualTerminal(), false),
      theme: plainTheme,
      hideThinking: false,
      changed: () => undefined,
      loaded: () => undefined,
    });
    const transcript = reading.transcript;
    t.after(() => transcript.pause());
    const records = transcript.journal.native.records;
    const forward = t.mock.fn(records.findIndex.bind(records));
    const backward = t.mock.fn(records.findLastIndex.bind(records));
    records.findIndex = forward;
    records.findLastIndex = backward;
    const scans = () => forward.mock.callCount() + backward.mock.callCount();
    assert.equal(transcript.sync(client), true);
    const covered = scans();
    assert.equal(covered, 1);
    await send(observationSnapshot(id, `m-${id}`));
    assert.equal(transcript.sync(client), true);
    assert.equal(scans(), covered, "unchanged indexed leaf does not rescan journal records");
    await send(observationSnapshot(id, "unpublished"));
    assert.equal(transcript.sync(client), true);
    assert.equal(scans(), covered, "a missing leaf is detected by the native ID index");

    await send(observationSnapshot(id, `m-${id}`));
    await send({
      t: "delta",
      settled: [],
      tools: [],
      message: {
        key: 1,
        ended: false,
        count: 1,
        reset: true,
        blocks: [[0, "toolCall", "c", "read", { path: "/tmp/a" }]],
      },
    });
    const partial = { content: [{ type: "text", text: "preview" }] };
    const end = { result: { content: [] }, isError: false };
    const args = { path: "/tmp/a" };
    client.tools.set("c", { id: "c", name: "read", args, partial, end });
    const call = client.message?.blocks[0];
    assert.ok(call);
    call.args = args;
    const stringify = t.mock.method(JSON, "stringify");
    assert.equal(transcript.sync(client), true);
    assert.equal(transcript.hasNewerActivity(client), false);
    assert.equal(transcript.hasNewerActivity(client), false);
    for (const payload of [args, partial, end]) {
      assert.equal(
        stringify.mock.calls.filter(({ arguments: [value] }) => value === payload).length,
        1,
      );
    }
    const tool = client.tools.get("c");
    assert.ok(tool);
    tool.partial = { content: [{ type: "text", text: "new preview" }] };
    assert.equal(transcript.hasNewerActivity(client), true);
    changed = Promise.withResolvers<undefined>();
    socket.end();
    await changed.promise;
    assert.equal(client.closed, true);
    assert.equal(client.message, undefined);
    assert.equal(client.tools.size, 0);
  },
);
