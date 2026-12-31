import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { once } from "node:events";
import * as net from "node:net";
import { test as nodeTest } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  fixture,
  isolateObservationSockets,
  now,
  observationSocket,
  plainTheme,
  saveActor,
  VirtualTerminal,
  writeSessionJournal,
} from "../support/agent-observe-model.ts";

function snapshotFrame(id: string, leafId: string | null = null) {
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
  "activity frames do not revise a detail transcript and rewritten blocks reuse the live budget",
  { timeout: 5000 },
  async (t) => {
    const { base } = fixture(t);
    isolateObservationSockets(t, base);
    const identity = { token: "detail", rootId: "detail", sessionId: "session-detail" };
    const incoming = await observationSocket(t, identity.token);
    let changed = Promise.withResolvers<undefined>();
    const channel = new ObservationChannel(() => changed.resolve(undefined));
    channel.connect(identity);
    t.after(() => channel.clear());
    const socket = await incoming.promise;
    const send = async (frame: unknown) => {
      changed = Promise.withResolvers<undefined>();
      writeMessage(socket, frame);
      await changed.promise;
    };
    const snapshot = snapshotFrame(identity.token);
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

nodeTest(
  "transcript detects unpublished leaves and live tool progress and clears client state on EOF",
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
    await send(snapshotFrame(id, `m-${id}`));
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

    assert.equal(transcript.sync(client), true);
    assert.equal(transcript.hasNewerActivity(client), false);

    await send(snapshotFrame(id, "unpublished"));
    assert.equal(transcript.hasNewerActivity(client), true);

    await send(snapshotFrame(id, `m-${id}`));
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
    client.tools.set("c", { id: "c", name: "read", args: { path: "/tmp/a" }, partial, end });
    assert.equal(transcript.sync(client), true);
    assert.equal(transcript.hasNewerActivity(client), false);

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
