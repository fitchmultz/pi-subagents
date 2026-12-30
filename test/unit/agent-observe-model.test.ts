import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setImmediate as nextTurn, setTimeout as delay } from "node:timers/promises";
import * as tui from "@earendil-works/pi-tui";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { spy } from "sinon";
import type { Launch } from "../../src/agent/contracts.ts";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { ActorObservation } from "../../src/agent/observation.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { Card } from "../../src/agent/observe-card.ts";
import {
  activityLabel,
  buildFooterHints,
  buildInspectorHeader,
  buildStatusBanner,
  buildTopBar,
  type FooterActionId,
  type FooterHintsOptions,
} from "../../src/agent/observe-chrome.ts";
import { DetailsDrawer } from "../../src/agent/observe-details.ts";
import {
  nextMovedId,
  resolveScreenInput,
  runInspectorIntent,
  syncLiveSets,
} from "../../src/agent/observe-keymap.ts";
import {
  dispatchLayoutMouse,
  initTheme,
  renderLayoutFrame,
} from "../../src/agent/observe-layout.ts";
import { RosterList } from "../../src/agent/observe-list.ts";
import {
  breakpointOf,
  conflictingModels,
  duplicateNames,
  effectiveModel,
  effectiveProvider,
  effectiveThinking,
  filterAndGroupRows,
  formatAgeOrDuration,
  formatCompactDuration,
  formatCost,
  formatModelForBudget,
  formatModelLabel,
  formatThinkingBadge,
  rowSearchText,
  shortenCwd,
  statusGlyph,
  tabCounts,
  type FilterAndGroupOptions,
  type ObserverFilter,
  type ObserverRow,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "../../src/agent/observe-model.ts";
import { ObserverScreen, type ObserverData } from "../../src/agent/observe-screen.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import { ObserverStore } from "../../src/agent/observe-store.ts";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { renderWorkbenchFrame } from "../../src/agent/observe-workbench-layout.ts";
import { Observer } from "../../src/agent/observe.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  agentObservationSocketPath,
  preparePrivateSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { createTuiActions } from "../../src/shared/tui-action-factory.ts";
import { isRecord } from "../../src/shared/unknown.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const now = new Date(2026, 0, 1, 12).getTime();

function row(
  id: string,
  status: ObserverRow["status"] = "running",
  fields: Partial<ObserverRow> = {},
): ObserverRow {
  return { id, name: id, status, live: status === "running", createdAt: now - 60_000, ...fields };
}

function groups(
  rows: readonly ObserverRow[],
  tab: ObserverFilter,
  options: Partial<Pick<FilterAndGroupOptions, "query" | "pinnedSettledIds">> = {},
) {
  return filterAndGroupRows({
    rows,
    tab,
    now,
    query: "",
    pinnedSettledIds: new Set(),
    ...options,
  }).map((group) => [group.label].concat(group.rows.map((item) => item.id)));
}

nodeTest("the roster changes layout at 72 and 120 columns", () => {
  assert.deepEqual([71, 72, 119, 120].map(breakpointOf), ["narrow", "medium", "medium", "wide"]);
});

nodeTest("Active puts unavailable runs first and keeps in-view settlements", () => {
  const rows = [
    row("waiting-old", "running", { waitingCount: 1, createdAt: 10 }),
    row("running-old", "running", { createdAt: 20 }),
    row("unreadable", "unavailable", { createdAt: 0 }),
    row("finished", "completed"),
    row("failed", "failed"),
    row("waiting-new", "running", { waitingCount: 2, createdAt: 50 }),
    row("running-new", "running", { waitingCount: 0, createdAt: 60 }),
    row("other", "stopped"),
  ];
  assert.deepEqual(groups(rows, "active"), [
    ["Needs attention", "unreadable"],
    ["Running", "running-new", "running-old"],
    ["Waiting", "waiting-new", "waiting-old"],
  ]);
  const pinnedSettledIds = new Set(["finished", "failed"]);
  assert.deepEqual(groups(rows, "active", { pinnedSettledIds }), [
    ["Needs attention", "unreadable", "failed"],
    ["Running", "running-new", "running-old", "finished"],
    ["Waiting", "waiting-new", "waiting-old"],
  ]);
  assert.deepEqual(tabCounts(rows, 83, pinnedSettledIds), { active: 7, attention: 2, all: 83 });
  assert.deepEqual(tabCounts(rows, 0, new Set()), { active: 5, attention: 2, all: 8 });
});

nodeTest("Attention groups unavailable, failed, and interrupted runs newest first", () => {
  const rows = [
    row("lost-old", "interrupted", { createdAt: 10 }),
    row("lost-new", "interrupted", { createdAt: 20 }),
    row("healthy"),
    row("done", "completed"),
    row("error-old", "failed", { createdAt: 30 }),
    row("error-new", "failed", { createdAt: 40 }),
    row("cancelled", "stopped"),
    row("missing-old", "unavailable", { createdAt: 50 }),
    row("missing-new", "unavailable", { createdAt: 60 }),
  ];
  assert.deepEqual(groups(rows, "attention"), [
    ["Unavailable", "missing-new", "missing-old"],
    ["Failed", "error-new", "error-old"],
    ["Interrupted", "lost-new", "lost-old"],
  ]);
});

nodeTest("All orders live rows ahead of local settlement dates across a year boundary", () => {
  const yesterday = new Date(2025, 11, 31, 23, 59).getTime();
  const rows = [
    row("oldest", "interrupted", { createdAt: new Date(2025, 1, 3, 10).getTime() }),
    row("cancelled", "stopped", { createdAt: yesterday - 1000, endedAt: yesterday }),
    row("early", "completed", { createdAt: yesterday, endedAt: now - 5000 }),
    row("long-lived", "running", { createdAt: yesterday }),
    row("older", "failed", { createdAt: new Date(2025, 10, 30, 12).getTime() }),
    row("latest", "completed", { createdAt: yesterday - 2000, endedAt: now }),
    row("unknown", "unavailable", { createdAt: 0 }),
  ];
  assert.deepEqual(groups(rows, "all"), [
    ["Active", "unknown", "long-lived"],
    ["Today", "latest", "early"],
    ["Yesterday", "cancelled"],
    ["2025-11-30", "older"],
    ["2025-02-03", "oldest"],
  ]);
});

nodeTest(
  "search combines case-insensitive terms across identity, model, error, and directory fields",
  () => {
    const rows = [
      row("a91bc", "running", {
        name: "Reviewer",
        provider: "Anthropic",
        model: "Sonnet",
        thinking: "xhigh",
        cwd: "/projects/ledger",
        mode: "persistent · 2m elapsed",
      }),
      row("broken", "failed", { name: "Builder", error: "Compiler timed out" }),
      row("unrelated"),
    ];
    for (const query of [
      "view",
      "91b",
      "THROP",
      "onne",
      "xhi",
      "edger",
      "  SONNET   reviewer  ",
      "anthropic/sonnet persistent",
    ]) {
      assert.deepEqual(groups(rows, "all", { query }), [["Active", "a91bc"]], query);
    }
    assert.deepEqual(groups(rows, "all", { query: "compiler" }), [["Today", "broken"]]);
    assert.deepEqual(groups(rows, "all", { query: "compiler ledger" }), []);
  },
);

nodeTest(
  "formatModelForBudget preserves model IDs when long or colliding providers exceed the budget",
  () => {
    const gateway = row("gw", "running", {
      provider: "cloudflare-ai-gateway",
      model: "gpt-6.3-astra",
    });
    const rotate = row("rot", "running", {
      provider: "chatgpt-rotate",
      model: "gpt-6.3-astra",
    });
    const neon = row("neon", "running", {
      provider: "google",
      model: "gemini-4-neon",
    });
    assert.equal(
      formatModelForBudget(neon, { maxWidth: 20, compact: false, forceProvider: false }),
      "google/gemini-4-neon",
    );
    assert.equal(
      formatModelForBudget(neon, { maxWidth: 17, compact: false, forceProvider: false }),
      "gemini-4-neon",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 18, compact: false, forceProvider: true }),
      "clo…/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 18, compact: true, forceProvider: false }),
      "gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 40, compact: false, forceProvider: true }),
      "cloudflare-ai-gateway/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 24, compact: true, forceProvider: true }),
      "cloudflare/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 22, compact: true, forceProvider: true }),
      "cloudfl…/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(rotate, { maxWidth: 24, compact: true, forceProvider: true }),
      "chatgpt/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(gateway, { maxWidth: 12, compact: true, forceProvider: true }),
      "gpt-6.3-astra",
    );
    const peers = new Set(["cloudflare-ai-gateway", "cloudflare-workers"]);
    assert.equal(
      formatModelForBudget(gateway, {
        maxWidth: 22,
        compact: true,
        forceProvider: true,
        peerProviders: peers,
      }),
      "cag/gpt-6.3-astra",
    );
    assert.equal(
      formatModelForBudget(
        row("wk", "running", { provider: "cloudflare-workers", model: "gpt-6.3-astra" }),
        { maxWidth: 22, compact: true, forceProvider: true, peerProviders: peers },
      ),
      "cw/gpt-6.3-astra",
    );
  },
);

nodeTest("duplicate names and cross-provider model collisions are independent", () => {
  const local = row("one", "running", { name: "Audit", provider: "local", model: "local/alpha" });
  const hosted = row("two", "running", { name: "Build", model: "hosted/alpha" });
  const unique = row("three", "running", { name: "Audit", provider: "hosted", model: "beta" });
  const rows = [
    local,
    hosted,
    unique,
    row("four", "running", { provider: "hosted", model: "beta" }),
  ];
  assert.deepEqual(duplicateNames(rows), new Set(["Audit"]));
  const conflicts = conflictingModels(rows);
  assert.deepEqual(conflicts, new Set(["alpha"]));
  const compact = { compact: true, forceProvider: conflicts.has("alpha") };
  assert.equal(formatModelLabel(local, compact), "local/alpha");
  assert.equal(formatModelLabel(hosted, compact), "hosted/alpha");
  assert.equal(formatModelLabel(unique, { compact: true, forceProvider: false }), "beta");
  assert.equal(formatModelLabel(unique, { compact: false, forceProvider: false }), "hosted/beta");
});

nodeTest("each live model field supersedes only its own launch value, including in search", () => {
  const launch = row("review", "running", { provider: "local", model: "alpha", thinking: "high" });
  const live = { ...launch, liveProvider: "hosted", liveModel: "beta", liveThinking: "xhigh" };
  assert.deepEqual(
    [effectiveProvider(live), effectiveModel(live), effectiveThinking(live)],
    ["hosted", "beta", "xhigh"],
  );
  assert.deepEqual(formatThinkingBadge(live), { text: "xhigh", color: "thinkingXhigh" });
  const lowerEffort = row("other", "running", {
    provider: "hosted",
    model: "beta",
    thinking: "high",
  });
  assert.deepEqual(groups([live, lowerEffort], "active", { query: "hosted beta xhigh" }), [
    ["Running", "review"],
  ]);
  assert.deepEqual(groups([live], "active", { query: "alpha" }), []);
  for (const fallback of [
    launch,
    { ...launch, liveProvider: "", liveModel: "", liveThinking: "" },
  ]) {
    assert.deepEqual(
      [effectiveProvider(fallback), effectiveModel(fallback), effectiveThinking(fallback)],
      ["local", "alpha", "high"],
    );
  }
});

nodeTest(
  "thinking badges use native theme colors and persistent mode overrides fixed effort",
  () => {
    for (const [thinking, color] of Object.entries({
      off: "thinkingOff",
      minimal: "thinkingMinimal",
      low: "thinkingLow",
      medium: "thinkingMedium",
      high: "thinkingHigh",
      xhigh: "thinkingXhigh",
      max: "thinkingMax",
    })) {
      assert.deepEqual(formatThinkingBadge(row("run", "running", { thinking })), {
        text: thinking,
        color,
      });
    }
    assert.deepEqual(
      formatThinkingBadge(row("run", "running", { persistent: true, liveThinking: "max" })),
      { text: "pers", color: "accent" },
    );
    assert.equal(formatThinkingBadge(row("run")), undefined);
  },
);

nodeTest("status glyphs distinguish running, waiting, settlement, and cancellation", () => {
  const rows = [
    row("live"),
    row("idle", "running", { waitingCount: 2 }),
    row("ok", "completed"),
    row("error", "failed"),
    row("lost", "interrupted"),
    row("missing", "unavailable"),
    row("stop", "stopped"),
  ];
  assert.deepEqual(rows.map(statusGlyph), [
    { glyph: "…", color: "warning", label: "running" },
    { glyph: "…", color: "muted", label: "waiting" },
    { glyph: "✓", color: "success", label: "done" },
    { glyph: "✗", color: "error", label: "failed" },
    { glyph: "✗", color: "warning", label: "interrupted" },
    { glyph: "✗", color: "error", label: "unavailable" },
    { glyph: "⊘", color: "muted", label: "cancelled" },
  ]);
});

nodeTest("compact time displays live age, then freezes duration at settlement", () => {
  assert.deepEqual(
    [-1, 59_999, 60_000, 61_999, 3_600_000, 3_661_000, 86_400_000, Number.NaN].map(
      formatCompactDuration,
    ),
    ["0s", "59s", "1m", "1m1s", "1h", "1h1m", "1d", ""],
  );
  assert.equal(formatAgeOrDuration(row("live"), now), "1m");
  const done = row("done", "completed", { endedAt: now - 20_000 });
  assert.equal(formatAgeOrDuration(done, now), "40s");
  assert.equal(formatAgeOrDuration({ ...done, elapsedMs: 3000 }, now), "3s");
  assert.equal(formatAgeOrDuration(row("lost", "interrupted"), now), "1m ago");
  assert.equal(formatAgeOrDuration(row("missing", "unavailable", { createdAt: 0 }), now), "");
});

nodeTest(
  "cost suppresses missing or nonpositive amounts and cwd shortens only a true home prefix",
  () => {
    assert.deepEqual([undefined, Number.NaN, -1, 0, 1.2, 12.349].map(formatCost), [
      "",
      "",
      "",
      "",
      "$1.20",
      "$12.35",
    ]);
    assert.equal(shortenCwd("/home/dev", "/home/dev/"), "~");
    assert.equal(shortenCwd("/home/dev/code", "/home/dev"), "~/code");
    assert.equal(shortenCwd("/home/develop/code", "/home/dev"), "/home/develop/code");
    assert.equal(shortenCwd("C:\\Users\\dev\\repo", "C:\\Users\\dev"), "~\\repo");
    assert.equal(shortenCwd(undefined), "");
  },
);

function fixture(t: TestContext, onActivity?: () => void) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "obs-"));
  const store = new ObserverStore({ base, owner: "parent", onUpdate: () => undefined, onActivity });
  store.setActivityLimit(0);
  t.after(() => {
    store.dispose();
    fs.rmSync(base, { recursive: true, force: true });
  });
  return { base, store };
}

function saveRun(base: string, id: string, createdAt: number, name?: string): string {
  const dir = path.join(base, id);
  const launch: Launch = {
    ...usageLaunch(path.join(dir, "session.jsonl")),
    id,
    rootId: id,
    ...(name === undefined ? {} : { name }),
    sessionId: `session-${id}`,
    createdAt,
    provider: "hosted",
    model: "alpha",
    thinking: "high",
    readOnly: true,
    context: "fork",
    cwd: base,
  };
  write(path.join(dir, "launch.json"), launch);
  return dir;
}

function saveActor(base: string, id: string, createdAt: number): string {
  const dir = saveRun(base, id, createdAt);
  write(path.join(dir, "actor.lock", "process.json"), { ...ownIdentity(), token: id });
  return dir;
}

function isolateObservationSockets(t: TestContext, base: string): void {
  const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
  process.env.PI_INTERCOM_RUNTIME_DIR = path.join(base, "ic");
  t.after(() => {
    if (previous === undefined) {
      delete process.env.PI_INTERCOM_RUNTIME_DIR;
    } else {
      process.env.PI_INTERCOM_RUNTIME_DIR = previous;
    }
  });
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
      assert.ok(isRecord(frame) && isRecord(frame.message) && Array.isArray(frame.message.blocks));
      const item: unknown = frame.message.blocks[0];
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

const plainTheme: ObserverTheme = {
  fg: (_color, text) => text,
  bg: (_color, text) => text,
  bold: (text) => text,
  italic: (text) => text,
  inverse: (text) => text,
};

function makeRoster(rows: readonly ObserverRow[], selected: string) {
  const roster = new RosterList({
    theme: plainTheme,
    onSelect: () => undefined,
    onFocusInspector: () => undefined,
    onToggleGroup: () => undefined,
  });
  const baseState = {
    groups: [{ key: "running", label: "Running", rows }],
    selected,
    collapsedGroups: new Set<string>(),
    focused: true,
    checking: false,
    loadedCount: rows.length,
    totalCount: rows.length,
    now,
    emptyMessage: "Empty",
  };
  return { roster, baseState };
}

nodeTest(
  "RosterList enables 2-line rows when zoomed at medium width and preserves model and thinking badges",
  () => {
    const running = row("running", "running", {
      name: "Reviewer",
      provider: "chatgpt-rotate",
      model: "gpt-6.3-astra",
      thinking: "high",
    });
    const { roster, baseState } = makeRoster([running], "running");
    roster.update({
      ...baseState,
      breakpoint: "medium",
      zoomed: false,
      bodyHeight: 40,
    });
    const oneLine = roster.render(94);
    assert.equal(oneLine.length, 2);

    roster.update({
      ...baseState,
      breakpoint: "medium",
      zoomed: true,
      bodyHeight: 40,
    });
    const twoLine = roster.render(94);
    assert.equal(twoLine.length, 3);
    assert.match(twoLine[2] ?? "", /chatgpt-rotate\/gpt-6\.3-astra/);
    assert.match(twoLine[2] ?? "", /high/);

    roster.update({
      ...baseState,
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 30,
    });
    const wideSplit = roster.render(62);
    assert.equal(wideSplit.length, 3);
    assert.match(wideSplit[2] ?? "", /gpt-6\.3-astra/);
    assert.match(wideSplit[2] ?? "", /high/);
  },
);

nodeTest("RosterList keeps the selected row revealed across 58 -> 94 -> 150 -> 58 resizes", () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(`run-${String(index).padStart(2, "0")}`, "running", { name: `worker-${index}` }),
  );
  const target = "run-15";
  const { roster, baseState } = makeRoster(rows, target);
  const steps: readonly { width: number; breakpoint: "narrow" | "medium" | "wide"; vh: number }[] =
    [
      { width: 58, breakpoint: "narrow", vh: 10 },
      { width: 94, breakpoint: "medium", vh: 10 },
      { width: 150, breakpoint: "wide", vh: 22 },
      { width: 58, breakpoint: "narrow", vh: 10 },
    ];
  for (const step of steps) {
    roster.getContentWidth(step.width);
    roster.update({
      ...baseState,
      breakpoint: step.breakpoint,
      zoomed: false,
      bodyHeight: step.vh,
    });
    const lines = roster.render(step.width);
    roster.updateLayout(lines.length, step.vh, () => undefined);
    const visible = lines.slice(roster.scrollTop, roster.scrollTop + step.vh);
    assert.ok(
      visible.some((line) => line.includes("◉") && line.includes("worker-15")),
      `expected worker-15 visible at width=${step.width} scrollTop=${roster.scrollTop}`,
    );
  }
});

nodeTest("RosterList keeps newly revealed rows visible on viewport shrink", () => {
  const rows = Array.from({ length: 20 }, (_, index) =>
    row(`run-${index}`, "running", { name: `worker-${index}` }),
  );
  const { roster, baseState } = makeRoster(rows, "run-10");
  for (const index of [10, 19]) {
    roster.update({
      ...baseState,
      selected: `run-${index}`,
      breakpoint: "narrow",
      zoomed: false,
      bodyHeight: 8,
    });
    const lines = roster.render(58);
    for (const height of [8, 4]) {
      roster.updateLayout(lines.length, height, () => undefined);
      const visible = lines.slice(roster.scrollTop, roster.scrollTop + height);
      assert.ok(visible.some((line) => line.includes("◉") && line.includes(`worker-${index}`)));
    }
  }
});

nodeTest("DetailsDrawer fits labels and wide values into one column", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  drawer.update(
    { launch: { ...usageLaunch("/tmp/session.jsonl"), cwd: "/界" }, row: row("r1", "running") },
    now,
  );
  const lines = drawer.render(1);
  assert.ok(lines.some((line) => line === "/"));
  for (const line of lines) {
    assert.ok(tui.visibleWidth(line) <= 1, line);
  }
});

nodeTest("a wrapped checking footer reserves the narrow roster scrollbar", () => {
  const { roster, baseState } = makeRoster([row("live")], "live");
  const state = { ...baseState, breakpoint: "narrow" as const, zoomed: false, bodyHeight: 2 };
  roster.update(state);
  roster.updateLayout(roster.render(20).length, 2, () => undefined);
  assert.equal(roster.getContentWidth(20), 20);
  roster.update({ ...state, checking: true, totalCount: 50 });
  assert.equal(roster.getContentWidth(20), 19);
});

nodeTest("DetailsDrawer uses singular and plural units for turns and compactions", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  const baseLaunch = usageLaunch("/tmp/session.jsonl");
  const snapshot = (turns: number, compactions: number): RunDetailsSnapshot => ({
    launch: baseLaunch,
    row: row("r1", "completed", { turns, compactions }),
  });
  drawer.update(snapshot(1, 1), now);
  const singularText = drawer.render(100).join("\n");
  assert.match(singularText, /\b1 turn\b/);
  assert.match(singularText, /\b1 compaction\b/);

  drawer.update(snapshot(2, 3), now);
  const pluralText = drawer.render(100).join("\n");
  assert.match(pluralText, /\b2 turns\b/);
  assert.match(pluralText, /\b3 compactions\b/);
});

nodeTest(
  "raising and lowering the activity limit connects and releases the next live peer",
  { timeout: 5000 },
  async (t) => {
    const updated = Promise.withResolvers<undefined>();
    const { base, store } = fixture(t, () => updated.resolve(undefined));
    const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
    process.env.PI_INTERCOM_RUNTIME_DIR = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = previous;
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

const { actionRow, packedHints } = createTuiActions(tui);

function mouse(
  component: Pick<tui.Component, "handleMouse">,
  type: tui.TuiMouseEventType,
  x: number,
  width: number,
  y = 0,
  button: tui.TuiMouseButton = "left",
) {
  return component.handleMouse?.({
    type,
    button,
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: 1,
    shift: false,
    alt: false,
    ctrl: false,
  });
}

nodeTest(
  "row taps select on press and open once on click, including in the final padded column",
  () => {
    const actions: string[] = [];
    const target = actionRow(new tui.TruncatedText("Run"), {
      onPress: () => actions.push("select"),
      onClick: () => actions.push("open"),
    });
    assert.deepEqual(target.render(12), ["Run         "]);
    for (const x of [0, 11]) {
      actions.length = 0;
      assert.equal(mouse(target, "press", x, 12)?.handled, true);
      mouse(target, "release", x, 12);
      assert.deepEqual(actions, ["select"]);
      assert.equal(mouse(target, "click", x, 12)?.handled, true);
      assert.deepEqual(actions, ["select", "open"]);
    }
  },
);

nodeTest("leaving the row cancels a tap; the next valid tap still works", () => {
  let opens = 0;
  const target = actionRow(new tui.TruncatedText("Run"), {
    onClick: () => {
      opens++;
    },
  });
  mouse(target, "press", 1, 12);
  mouse(target, "drag", 1, 12, 1);
  mouse(target, "release", 1, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 0);
  mouse(target, "press", 1, 12);
  mouse(target, "release", 12, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 0);
  mouse(target, "click", -1, 12);
  mouse(target, "click", 12, 12);
  mouse(target, "click", 1, 12, 1);
  mouse(target, "click", 1, 12, 0, "right");
  assert.equal(opens, 0);
  mouse(target, "press", 1, 12);
  mouse(target, "release", 1, 12);
  mouse(target, "click", 1, 12);
  assert.equal(opens, 1);
});

nodeTest("a synthesized click survives a roster rebuild between press and release", () => {
  const actions: string[] = [];
  const previous = actionRow(new tui.TruncatedText("Run"), {
    onPress: () => actions.push("select"),
    onClick: () => actions.push("stale"),
  });
  assert.equal(mouse(previous, "press", 3, 12)?.render, true);
  const rebuilt = actionRow(new tui.TruncatedText("Selected"), {
    onClick: () => actions.push("open"),
  });
  mouse(rebuilt, "release", 3, 12);
  mouse(rebuilt, "click", 3, 12);
  assert.deepEqual(actions, ["select", "open"]);
});

nodeTest("packed hints skip oversized actions and hit only the displayed terminal columns", () => {
  const actions: string[] = [];
  const hints = [
    { text: "View", display: "\u001b[1m看\u001b[0m", action: () => actions.push("view") },
    { text: "Show details", action: () => actions.push("details") },
    { text: "Go", action: () => actions.push("go") },
  ];
  const render = (width: number) =>
    packedHints(hints, { width }).render(width).map(tui.stripTerminalSequences);
  assert.deepEqual(render(1), [" "]);
  assert.deepEqual(render(6), ["看    "]);
  assert.deepEqual(render(7), ["看 · Go"]);
  const target = packedHints(hints, { width: 10 });
  assert.deepEqual(target.render(10).map(tui.stripTerminalSequences), ["看 · Go   "]);
  const columns = ["view", "view", "", "", "", "go", "go", "", "", ""];
  for (const [x, expected] of columns.entries()) {
    mouse(target, "press", x, 10);
    mouse(target, "release", x, 10);
    mouse(target, "click", x, 10);
    assert.deepEqual(actions.splice(0), expected === "" ? [] : [expected], `column ${x}`);
  }
  mouse(target, "press", 0, 10);
  mouse(target, "release", 5, 10);
  mouse(target, "click", 5, 10);
  mouse(target, "click", 0, 10, 0, "right");
  assert.deepEqual(actions, []);
});

nodeTest("RosterList truncation preserves ANSI foreground colors and pads selected rows", () => {
  const ansiTheme: ObserverTheme = {
    fg: (color, text) => {
      if (color === "warning") {
        return `\x1b[33m${text}\x1b[39m`;
      }
      return color === "accent" ? `\x1b[36m${text}\x1b[39m` : `\x1b[90m${text}\x1b[39m`;
    },
    bg: (_color, text) => `\x1b[48;5;238m${text}\x1b[49m`,
    bold: (text) => `\x1b[1m${text}\x1b[22m`,
    italic: (text) => `\x1b[3m${text}\x1b[23m`,
    inverse: (text) => `\x1b[7m${text}\x1b[27m`,
  };
  const roster = new RosterList({
    theme: ansiTheme,
    onSelect: () => undefined,
    onFocusInspector: () => undefined,
    onToggleGroup: () => undefined,
  });
  const rows = [
    row("sel", "running", { name: "very-long-selected-worker-name" }),
    row("unsel", "running", { name: "very-long-unselected-worker-name", waitingCount: 2 }),
  ];
  roster.update({
    groups: [{ key: "running", label: "Running", rows }],
    selected: "sel",
    collapsedGroups: new Set(),
    focused: true,
    checking: false,
    loadedCount: rows.length,
    totalCount: rows.length,
    now,
    breakpoint: "narrow",
    zoomed: false,
    bodyHeight: 10,
    emptyMessage: "Empty",
  });
  const lines = roster.render(12);
  assert.equal(lines.length, 2, "single non-attention group in narrow peek mode omits header");
  const selectedLine = lines[0] ?? "";
  const unselectedLine = lines[1] ?? "";
  assert.equal(tui.visibleWidth(selectedLine), 12);
  assert.equal(tui.visibleWidth(unselectedLine), 12);
  assert.ok(tui.stripTerminalSequences(selectedLine).includes("…"));
  assert.ok(tui.stripTerminalSequences(unselectedLine).includes("…"));
  assert.ok(selectedLine.includes("\x1b[48;5;238m"), "selected truncated row keeps selectedBg");
  assert.ok(selectedLine.includes("\x1b[36m"), "selected truncated row keeps accent ANSI color");
  assert.ok(selectedLine.includes("\x1b[33m"), "selected truncated row keeps status ANSI color");
  assert.ok(selectedLine.includes("\x1b[1m"), "selected truncated row keeps bold ANSI style");
  assert.ok(
    unselectedLine.includes("\x1b[90m…"),
    "unselected truncated waiting row keeps its muted status glyph",
  );
  assert.ok(unselectedLine.includes("\x1b[1m"), "unselected truncated row keeps bold ANSI style");
});

nodeTest(
  "RosterList re-applies selectedBg after truncation resets so the rest of the selected row stays highlighted",
  () => {
    const bgOpen = "\u001b[48;5;238m";
    const bgClose = "\u001b[49m";
    const ansiTheme: ObserverTheme = {
      fg: (color, text) => {
        if (color === "accent") {
          return `\u001b[38;2;0;128;255m${text}\u001b[39m`;
        }
        if (color === "warning") {
          return `\u001b[38;5;49m${text}\u001b[39m`;
        }
        return `\u001b[90m${text}\u001b[39m`;
      },
      bg: (_color, text) => `${bgOpen}${text}${bgClose}`,
      bold: (text) => `\u001b[1m${text}\u001b[22m`,
      italic: (text) => `\u001b[3m${text}\u001b[23m`,
      inverse: (text) => `\u001b[7m${text}\u001b[27m`,
    };
    const roster = new RosterList({
      theme: ansiTheme,
      onSelect: () => undefined,
      onFocusInspector: () => undefined,
      onToggleGroup: () => undefined,
    });
    const rows = [
      row("sel", "running", {
        name: "parity-mesh-batch-worker-very-long-name",
        turns: 4,
        costUsd: 0.12,
      }),
    ];
    roster.update({
      groups: [{ key: "running", label: "Running", rows }],
      selected: "sel",
      collapsedGroups: new Set(),
      focused: true,
      checking: false,
      loadedCount: rows.length,
      totalCount: rows.length,
      now,
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 24,
      emptyMessage: "Empty",
    });
    const lines = roster.render(34);
    const selectedLine = lines[1] ?? "";
    const plain = tui.stripTerminalSequences(selectedLine);
    assert.equal(tui.visibleWidth(selectedLine), 34);
    assert.ok(plain.includes("parity-mesh-"), `expected truncated name in "${plain}"`);
    assert.ok(plain.includes("…"), `expected ellipsis in "${plain}"`);
    assert.ok(plain.includes("1m"), `expected right-side age metric in "${plain}"`);
    assert.ok(selectedLine.includes("\u001b[0m"), "truncated segment emits SGR reset inside row");
    let bgActive = false;
    let visibleOutsideBg = 0;
    const tokenRe = /\u001b\[[0-9;]*m|[^\u001b]+/gu;
    for (const [token] of selectedLine.matchAll(tokenRe)) {
      if (token === bgOpen) {
        bgActive = true;
      } else if (token === bgClose || token === "\u001b[0m" || token === "\u001b[m") {
        bgActive = false;
      } else if (!token.startsWith("\u001b[") && !bgActive) {
        visibleOutsideBg += token.length;
      }
    }
    assert.equal(
      visibleOutsideBg,
      0,
      `every visible cell in a selected row must be covered by selectedBg: ${JSON.stringify(selectedLine)}`,
    );
    assert.ok(
      !selectedLine.includes("\u001b[38;2;0;128;255m\u001b[48;5;238m"),
      "truecolor fg containing 0 does not falsely trigger selectedBg re-emit",
    );
    assert.ok(
      !selectedLine.includes("\u001b[38;5;49m\u001b[48;5;238m"),
      "256-color fg containing 49 does not falsely trigger selectedBg re-emit",
    );
  },
);

nodeTest(
  "RosterList two-line layout drops non-colliding provider under tight model budget and preserves colliding providers",
  () => {
    const running = row("p1", "running", {
      name: "parity-mesh-batch",
      provider: "google",
      model: "gemini-4-neon",
      thinking: "xhigh",
    });
    const { roster, baseState } = makeRoster([running], "p1");
    roster.update({ ...baseState, breakpoint: "wide", zoomed: false, bodyHeight: 20 });
    const singlePlain = roster.render(48).map(tui.stripTerminalSequences).join("\n");
    assert.ok(
      singlePlain.includes("gemini-4-neon"),
      `non-colliding two-line row keeps model ID: ${singlePlain}`,
    );
    assert.equal(
      singlePlain.includes("go…/gemini-4-neon"),
      false,
      `non-colliding two-line row avoids abbreviated provider: ${singlePlain}`,
    );

    const peer = row("p2", "running", {
      name: "peer-neon",
      provider: "cloudflare-ai-gateway",
      model: "gemini-4-neon",
      thinking: "high",
    });
    const colliding = makeRoster([running, peer], "p1");
    colliding.roster.update({
      ...colliding.baseState,
      groups: [{ key: "running", label: "Running", rows: [running, peer] }],
      breakpoint: "wide",
      zoomed: false,
      bodyHeight: 20,
    });
    const collidingPlain = colliding.roster.render(48).map(tui.stripTerminalSequences).join("\n");
    assert.ok(
      collidingPlain.includes("go…/gemini-4-neon") ||
        collidingPlain.includes("google/gemini-4-neon"),
      `colliding two-line row retains provider disambiguation: ${collidingPlain}`,
    );
  },
);

nodeTest("Card places the selected tool glyph after leading background SGR codes", () => {
  initTheme("dark", false);
  const terminal = new VirtualTerminal(80, 24);
  const hostTui = new tui.TuiAltScreen(terminal, false);
  hostTui.requestRender = () => undefined;
  const card = new Card("tool-card-1");
  card.selected = true;
  card.publish(
    {
      page: 0,
      pages: 1,
      message: {
        role: "toolResult",
        toolName: "read",
        toolCallId: "call-1",
        content: [{ type: "text", text: "line one\nline two" }],
        isError: false,
      },
    },
    { path: "src/agent/observe-card.ts" },
    { tui: hostTui, cwd: process.cwd(), hideThinking: false },
  );
  const width = 44;
  const lines = card.render(width);
  const plainLines = lines.map(tui.stripTerminalSequences);
  const headerIndex = plainLines.findIndex((line) => line.includes("◉ "));
  assert.ok(headerIndex >= 0, "selected tool card renders ◉ header prefix");
  const headerLine = lines[headerIndex] ?? "";
  assert.ok(
    tui.visibleWidth(headerLine) <= width,
    `header visibleWidth (${tui.visibleWidth(headerLine)}) must not exceed ${width}`,
  );
  const bgMatch = /^\u001b\[48;[0-9;]+m/u.exec(headerLine);
  assert.ok(bgMatch !== null, `expected leading background SGR in ${JSON.stringify(headerLine)}`);
  assert.ok(
    headerLine.indexOf("◉ ") >= bgMatch[0].length,
    `◉ must appear after leading background SGR: ${JSON.stringify(headerLine)}`,
  );
});

class VirtualTerminal extends tui.ProcessTerminal {
  width: number;
  height: number;
  constructor(width = 120, height = 24) {
    super();
    this.width = width;
    this.height = height;
  }
  override get columns(): number {
    return this.width;
  }
  override get rows(): number {
    return this.height;
  }
  override start(): void {
    // Headless test terminal.
  }
  override stop(): void {
    // Headless test terminal.
  }
  override write(): void {
    // Headless test terminal.
  }
}

function writeSessionJournal(dir: string, id: string, text: string): void {
  const file = path.join(dir, "session.jsonl");
  const records = [
    JSON.stringify({ type: "session", id: `session-${id}`, version: 3 }),
    JSON.stringify({
      type: "message",
      id: `m-${id}`,
      parentId: null,
      message: { role: "assistant", content: [{ type: "text", text }], timestamp: now },
    }),
  ];
  fs.writeFileSync(file, `${records.join("\n")}\n`);
}

function saveSettledRun(base: string, id: string, createdAt: number, text: string): string {
  const dir = saveRun(base, id, createdAt);
  writeSessionJournal(dir, id, text);
  write(path.join(dir, "result.json"), {
    id,
    owner: "parent",
    status: "completed",
    endedAt: createdAt + 1000,
    telemetry: { turns: 2, compactions: 1, costUsd: 0.12 },
  });
  return dir;
}

async function waitUntil(check: () => boolean, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) {
      return;
    }
    await delay(15);
  }
  assert.fail(`Timed out waiting for: ${label}`);
}

function mountScreen(
  t: TestContext,
  store: ObserverStore,
  options: {
    readonly selected?: string | undefined;
    readonly width?: number | undefined;
    readonly height?: number | undefined;
    readonly done?: () => void;
  } = {},
) {
  initTheme("dark", false);
  const watchCalls: string[] = [];
  const detailsCalls: string[] = [];
  const width = options.width ?? 120;
  const terminal = new VirtualTerminal(width, options.height ?? 24);
  const hostTui = new tui.TuiAltScreen(terminal, false);
  const requests = t.mock.method(hostTui, "requestRender", () => undefined);
  const keys = new tui.KeybindingsManager({
    ...tui.TUI_KEYBINDINGS,
    "app.session.togglePath": { defaultKeys: "ctrl+p" },
    "app.tools.expand": { defaultKeys: "ctrl+o" },
    "app.thinking.toggle": { defaultKeys: "ctrl+t" },
  });
  const data: ObserverData = {
    inventory: () => store.inventory(),
    allRows: () => store.allRows(),
    totalCount: () => store.totalCount(),
    checking: () => store.checking(),
    row: (id) => store.row(id),
    status: () => store.status(),
    error: () => store.error(),
    watch: (id) => {
      watchCalls.push(id);
      return store.watch(id);
    },
    details: (id) => {
      detailsCalls.push(id);
      return store.details(id);
    },
  };
  const screen = new ObserverScreen({
    data,
    tui: hostTui,
    theme: plainTheme,
    keys,
    done: options.done ?? (() => undefined),
    selected: options.selected,
  });
  t.after(() => screen.dispose());
  const renderText = () => screen.render(width).map(tui.stripTerminalSequences).join("\n");
  return {
    screen,
    terminal,
    watchCalls,
    detailsCalls,
    renderText,
    requests,
  };
}

nodeTest(
  "the workbench releases its detail viewer on settlement and reopens it if the run returns",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    isolateObservationSockets(t, base);
    const dir = saveActor(base, "watched", 100);
    writeSessionJournal(dir, "watched", "PUBLISHED");
    const native = await createNativeSessionFixture({ cwd: base, agentDir: base });
    t.after(native.dispose);
    const actor = await ActorObservation.open(native.session, {
      token: "watched",
      rootId: "watched",
      sessionId: "session-watched",
    });
    t.after(() => actor.close());
    await store.scanNow();

    const mounted = mountScreen(t, store, { selected: "watched" });
    await waitUntil(
      () => actor.watched && mounted.renderText().includes("PUBLISHED"),
      "live journal opens",
    );
    assert.deepEqual(mounted.watchCalls, ["watched"], "opening reuses the fetched actor identity");

    const claim = path.join(dir, "actor.lock", "process.json");
    fs.unlinkSync(claim);
    await store.scanNow();
    assert.equal(store.row("watched")?.live, false);
    mounted.screen.update();
    await waitUntil(() => !actor.watched, "the old actor is free to park");
    assert.match(mounted.renderText(), /PUBLISHED/);

    write(claim, { ...ownIdentity(), token: "watched" });
    await store.scanNow();
    mounted.screen.update();
    await waitUntil(() => actor.watched, "a detail viewer reconnects after the run returns");
    assert.deepEqual(mounted.watchCalls, ["watched", "watched"]);
  },
);

nodeTest(
  "ObserverScreen caches Details drawer snapshots across scrolls and repaints, refreshing only on open, switch, and update",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    saveSettledRun(base, "run-a", 200, "TRANSCRIPT_ALPHA");
    saveSettledRun(base, "run-b", 100, "TRANSCRIPT_BETA");
    await store.scanNow();

    const mounted = mountScreen(t, store);
    await waitUntil(() => mounted.renderText().includes("TRANSCRIPT_ALPHA"), "initial run-a loads");
    assert.deepEqual(mounted.detailsCalls, []);

    mounted.screen.handleInput("i");
    assert.ok(mounted.renderText().includes("Identity & Lineage"));
    assert.deepEqual(mounted.detailsCalls, ["run-a"]);

    for (const key of ["j", "j", "\x1b[6~", "\x1b[5~", "g"]) {
      mounted.screen.handleInput(key);
      mounted.renderText();
    }
    mounted.screen.refreshActivity();
    mounted.renderText();
    assert.deepEqual(
      mounted.detailsCalls,
      ["run-a"],
      "scrolling Details drawer or activity repaints never re-invokes data.details()",
    );

    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("\x1b[B");
    mounted.screen.handleInput("\r");
    await waitUntil(() => mounted.renderText().includes("TRANSCRIPT_BETA"), "switched to run-b");
    assert.deepEqual(mounted.detailsCalls, ["run-a", "run-b"]);

    mounted.screen.update();
    assert.deepEqual(mounted.detailsCalls, ["run-a", "run-b", "run-b"]);
    const paints = mounted.requests.mock.callCount();
    mounted.screen.update();
    assert.equal(mounted.requests.mock.callCount(), paints, "unchanged details do not repaint");

    mounted.screen.handleInput("i");
    mounted.screen.update();
    mounted.renderText();
    assert.deepEqual(
      mounted.detailsCalls,
      ["run-a", "run-b", "run-b", "run-b"],
      "closing Details clears cache and stops reloading on update()",
    );

    mounted.screen.handleInput("i");
    assert.deepEqual(mounted.detailsCalls, ["run-a", "run-b", "run-b", "run-b", "run-b"]);
  },
);

nodeTest(
  "ObserverScreen flushes pending debounced child switches on immediate Tab and Details, but cancels on tab switch or search",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    saveSettledRun(base, "run-1", 400, "MARKER_ONE");
    saveSettledRun(base, "run-2", 300, "MARKER_TWO");
    saveSettledRun(base, "run-3", 200, "MARKER_THREE");
    saveSettledRun(base, "run-4", 100, "MARKER_FOUR");
    await store.scanNow();

    const mounted = mountScreen(t, store);
    await waitUntil(() => mounted.renderText().includes("MARKER_ONE"), "run-1 rendered");
    mounted.watchCalls.length = 0;

    // Down to uncached run-2 -> immediate Tab (<100ms) commits run-2 and focuses its inspector.
    mounted.screen.handleInput("\x1b[B");
    assert.deepEqual(mounted.watchCalls, [], "uncached Down waits for scrub debounce");
    mounted.screen.handleInput("\t");
    assert.deepEqual(mounted.watchCalls, ["run-2"], "immediate Tab commits pending child switch");
    await waitUntil(
      () =>
        mounted.renderText().includes("MARKER_TWO") && mounted.renderText().includes("tab list"),
      "inspector focuses newly selected run-2 transcript",
    );

    // Return to roster, Down to uncached run-3 -> immediate i opens run-3 and loads its details.
    mounted.screen.handleInput("\t");
    mounted.watchCalls.length = 0;
    mounted.detailsCalls.length = 0;
    mounted.screen.handleInput("\x1b[B");
    assert.deepEqual(mounted.watchCalls, []);
    mounted.screen.handleInput("i");
    assert.deepEqual(mounted.watchCalls, ["run-3"]);
    assert.deepEqual(mounted.detailsCalls, ["run-3"]);
    await waitUntil(
      () =>
        mounted.renderText().includes("MARKER_THREE") &&
        mounted.renderText().includes("Identity & Lineage"),
      "immediate i commits pending run-3 and opens its Details drawer",
    );

    // Close details, return to roster, Down to uncached run-4 -> Shift+Tab cancels pending open.
    mounted.screen.handleInput("\x1b");
    mounted.screen.handleInput("\t");
    mounted.watchCalls.length = 0;
    mounted.screen.handleInput("\x1b[B");
    mounted.screen.handleInput("\x1b[Z");
    await delay(140);
    assert.deepEqual(mounted.watchCalls, [], "tab switch cancels pending open without opening");

    // Back to All tab on cached run-3, Down to uncached run-4 -> / cancels pending open.
    mounted.screen.handleInput("3");
    mounted.screen.handleInput("\x1b[B");
    mounted.screen.handleInput("/");
    await delay(140);
    assert.deepEqual(mounted.watchCalls, [], "opening search cancels pending open without opening");
  },
);

nodeTest(
  "ObserverScreen.refreshActivity coalesces repaints and connect skips watch() for settled or active live runs, reconnecting after disconnect",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
    process.env.PI_INTERCOM_RUNTIME_DIR = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = previous;
      }
    });

    saveSettledRun(base, "settled-run", 100, "SETTLED_BODY");
    const liveDir = saveActor(base, "live-run", 200);
    writeSessionJournal(liveDir, "live-run", "LIVE_BODY");

    const socketPath = preparePrivateSocketPath(agentObservationSocketPath("live-run"));
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.resume();
      sockets.push(socket);
    });
    t.after(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    });
    server.listen(socketPath);
    await once(server, "listening");
    fs.chmodSync(socketPath, 0o600);

    await store.scanNow();

    // Settled run: connect() never calls watch() on render, update, or refreshActivity.
    const settled = mountScreen(t, store, { selected: "settled-run" });
    await waitUntil(
      () => settled.renderText().includes("SETTLED_BODY"),
      "settled transcript loads",
    );
    settled.watchCalls.length = 0;
    settled.renderText();
    settled.screen.update();
    settled.screen.refreshActivity();
    settled.renderText();
    assert.deepEqual(settled.watchCalls, [], "settled run never triggers watch() in connect()");

    // Live run: skips watch() while connecting and while connected; reconnects after disconnect.
    const live = mountScreen(t, store, { selected: "live-run" });
    await waitUntil(() => sockets.length === 1, "live detail client connects");
    const firstSocket = sockets[0];
    assert.ok(firstSocket !== undefined);

    // Still connecting (awaiting baseline snapshot): connect() must not re-call watch().
    live.watchCalls.length = 0;
    live.renderText();
    live.screen.update();
    assert.deepEqual(live.watchCalls, [], "connecting live run skips duplicate watch() calls");

    writeMessage(firstSocket, {
      t: "snapshot",
      v: 1,
      generation: "live-run",
      rootId: "live-run",
      sessionId: "session-live-run",
      seq: 0,
      leafId: null,
      activity: { phase: "Working", tools: ["read"] },
    });
    await waitUntil(() => live.renderText().includes("Working · read"), "live baseline applied");

    live.watchCalls.length = 0;
    live.detailsCalls.length = 0;
    live.screen.refreshActivity();
    live.screen.refreshActivity();
    live.screen.refreshActivity();
    assert.deepEqual(live.watchCalls, [], "refreshActivity does not invoke watch()");
    assert.deepEqual(live.detailsCalls, [], "refreshActivity does not invoke details()");
    live.renderText();
    live.screen.update();
    assert.deepEqual(live.watchCalls, [], "connected live run skips duplicate watch() calls");

    // Disconnect the actor socket: next update()/render() calls watch() once and reconnects.
    live.watchCalls.length = 0;
    const disconnected = once(firstSocket, "close");
    firstSocket.destroy();
    await disconnected;
    await waitUntil(() => {
      live.screen.update();
      return sockets.length === 2;
    }, "live detail client reconnects after disconnect");
    assert.deepEqual(live.watchCalls, ["live-run"]);
    live.watchCalls.length = 0;
    live.renderText();
    live.screen.update();
    assert.deepEqual(live.watchCalls, [], "reconnecting live client skips duplicate watch() calls");
  },
);

nodeTest(
  "buildFooterHints places esc first across every mode, retains it under narrow truncation, and keeps click hitboxes aligned",
  () => {
    const actions: FooterActionId[] = [];
    const renderHints = (overrides: Partial<FooterHintsOptions> & { width: number }) => {
      const component = buildFooterHints({
        theme: plainTheme,
        paneFocus: "inspector",
        layoutMode: "split",
        rowCount: 3,
        live: true,
        following: true,
        drawerOpen: false,
        hasQuery: false,
        expandKey: "ctrl+o",
        onAction: (action) => actions.push(action),
        ...overrides,
      });
      const line = tui.stripTerminalSequences(component.render(overrides.width)[0] ?? "");
      return { component, line };
    };

    const modes: readonly (readonly [
      string,
      Partial<FooterHintsOptions> & { width: number },
      string,
    ])[] = [
      ["inspector 120", { paneFocus: "inspector", width: 120 }, "esc close · ←→ agent"],
      ["inspector 60", { paneFocus: "inspector", width: 60 }, "esc close  tab list"],
      ["inspector 46", { paneFocus: "inspector", width: 46 }, "esc close  tab list"],
      [
        "inspector 120 drawer",
        { paneFocus: "inspector", width: 120, drawerOpen: true },
        "esc hide details · ←→ agent",
      ],
      [
        "inspector 60 zoomed",
        { paneFocus: "inspector", width: 60, layoutMode: "zoom-inspector" },
        "esc split  tab list",
      ],
      ["roster 120", { paneFocus: "roster", width: 120 }, "esc close · ↑↓ select"],
      ["roster 60", { paneFocus: "roster", width: 60 }, "esc close  tab read"],
      ["roster 46", { paneFocus: "roster", width: 46 }, "esc close  tab read"],
      [
        "details 120",
        { paneFocus: "details", width: 120, drawerOpen: true },
        "esc close · ↑↓/pgdn",
      ],
      ["details 60", { paneFocus: "details", width: 60, drawerOpen: true }, "esc close  ↑↓/pgdn"],
      ["search 120", { paneFocus: "search", width: 120, hasQuery: true }, "esc clear · ↑↓ match"],
      ["search 60", { paneFocus: "search", width: 60, hasQuery: true }, "esc clear  ↑↓ match"],
    ];
    for (const [label, opts, prefix] of modes) {
      const { line } = renderHints(opts);
      assert.ok(line.startsWith(prefix), `${label}: expected "${prefix}" at col 0, got "${line}"`);
    }

    // Extreme narrow truncation drops every other hint before dropping esc across all modes.
    for (const paneFocus of ["inspector", "roster", "details", "search"] as const) {
      const expected = paneFocus === "search" ? "esc clear" : "esc close";
      const { line } = renderHints({ paneFocus, width: 12 });
      assert.equal(line.trimEnd(), expected, `${paneFocus} at width 12 must retain "${expected}"`);
    }
    assert.equal(
      renderHints({ paneFocus: "roster", width: 12, drawerOpen: true }).line.trimEnd(),
      "esc back",
    );
    assert.equal(
      renderHints({ paneFocus: "roster", width: 20, drawerOpen: true }).line.trimEnd(),
      "esc back  tab read",
    );
    assert.equal(
      renderHints({
        paneFocus: "inspector",
        width: 72,
        drawerOpen: true,
        following: false,
      }).line.startsWith("esc hide details · "),
      true,
    );

    const click = (component: tui.Component, x: number, width: number) => {
      actions.length = 0;
      mouse(component, "press", x, width);
      mouse(component, "release", x, width);
      mouse(component, "click", x, width);
      return [...actions];
    };

    // Wide inspector: "esc close · ←→ agent · ..."
    const wide = renderHints({ paneFocus: "inspector", width: 120 });
    assert.deepEqual(click(wide.component, 0, 120), ["escape"]);
    assert.deepEqual(click(wide.component, 8, 120), ["escape"]);
    assert.deepEqual(click(wide.component, 9, 120), []);
    assert.deepEqual(click(wide.component, 10, 120), []);
    assert.deepEqual(click(wide.component, 11, 120), []);
    assert.deepEqual(click(wide.component, 12, 120), ["next-agent"]);
    const tabListX = wide.line.indexOf("tab list");
    assert.ok(tabListX > 12);
    assert.deepEqual(click(wide.component, tabListX, 120), ["focus-roster"]);

    // Narrow inspector: "esc close  tab list  ..."
    const narrow = renderHints({ paneFocus: "inspector", width: 60 });
    assert.deepEqual(click(narrow.component, 0, 60), ["escape"]);
    assert.deepEqual(click(narrow.component, 8, 60), ["escape"]);
    assert.deepEqual(click(narrow.component, 9, 60), []);
    assert.deepEqual(click(narrow.component, 10, 60), []);
    assert.deepEqual(click(narrow.component, 11, 60), ["focus-roster"]);

    // Search mode: "esc clear · ↑↓ match · enter apply"
    const search = renderHints({ paneFocus: "search", width: 120, hasQuery: true });
    assert.deepEqual(click(search.component, 0, 120), ["clear-search"]);
    const applyX = search.line.indexOf("enter apply");
    assert.ok(applyX > 12);
    assert.deepEqual(click(search.component, applyX, 120), ["apply-search"]);

    assert.match(
      renderHints({ paneFocus: "inspector", width: 120, thinkingKey: "ctrl+t" }).line,
      /ctrl\+t thinking/u,
    );
    assert.match(
      renderHints({ paneFocus: "inspector", width: 120, thinkingKey: "alt+t" }).line,
      /alt\+t thinking/u,
    );
    assert.doesNotMatch(renderHints({ paneFocus: "inspector", width: 120 }).line, /thinking/u);
  },
);

nodeTest(
  "RosterList keeps a visible selected row on live updates without overriding wheel-away",
  () => {
    const rows = Array.from({ length: 20 }, (_, index) =>
      row(`run-${String(index).padStart(2, "0")}`, "running", { name: `worker-${index}` }),
    );
    const { roster, baseState } = makeRoster(rows, "run-10");
    const state = {
      ...baseState,
      breakpoint: "narrow" as const,
      zoomed: false,
      bodyHeight: 10,
    };
    roster.update(state);
    const initial = roster.render(40);
    roster.updateLayout(initial.length, 10, () => undefined);
    assert.ok(
      initial
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .some((line) => line.includes("◉") && line.includes("worker-10")),
      "selected row starts visible",
    );

    const inserted = [
      ...Array.from({ length: 15 }, (_, index) =>
        row(`new-${index}`, "running", { name: `new-worker-${index}` }),
      ),
      ...rows,
    ];
    roster.update({
      ...state,
      groups: [{ key: "running", label: "Running", rows: inserted }],
      loadedCount: inserted.length,
      totalCount: inserted.length,
    });
    const updated = roster.render(40);
    roster.updateLayout(updated.length, 10, () => undefined);
    assert.ok(
      updated
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .some((line) => line.includes("◉") && line.includes("worker-10")),
      "selected row remains visible after rows are inserted above it",
    );

    roster.scrollTo(0);
    roster.update({
      ...state,
      groups: [
        {
          key: "running",
          label: "Running",
          rows: [row("new-extra", "running", { name: "new-extra" }), ...inserted],
        },
      ],
      loadedCount: inserted.length + 1,
      totalCount: inserted.length + 1,
    });
    const away = roster.render(40);
    roster.updateLayout(away.length, 10, () => undefined);
    assert.equal(roster.scrollTop, 0, "wheeled-away scroll position is not overridden");
    assert.ok(
      away
        .slice(roster.scrollTop, roster.scrollTop + 10)
        .every((line) => !line.includes("worker-10")),
      "selected row stays off-screen after the reader scrolled away",
    );

    const scrollable = makeRoster(
      Array.from({ length: 20 }, (_, index) => row(`many-${index}`, "running")),
      "many-0",
    );
    scrollable.roster.update({
      ...scrollable.baseState,
      breakpoint: "narrow",
      zoomed: false,
      bodyHeight: 10,
    });
    const lines = scrollable.roster.render(40);
    scrollable.roster.updateLayout(lines.length, 10, () => undefined);
    assert.equal(scrollable.roster.getContentWidth(40), 39, "scrollbar reserves the right column");
  },
);

nodeTest(
  "metadata drops trailing tokens whole while model truncates, and statuses use display labels",
  () => {
    const component = buildInspectorHeader({
      width: 30,
      theme: plainTheme,
      row: row("run", "running", {
        name: "worker",
        provider: "openai",
        model: "gpt-5.4",
        thinking: "high",
        turns: 4,
        costUsd: 1.25,
        cwd: "/tmp/project",
      }),
      position: undefined,
      activity: "Working",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      drawerOpen: false,
      zoomed: false,
      compactHeight: false,
      now,
      onToggleDetails: () => undefined,
      onToggleZoom: () => undefined,
    });
    const meta = tui.stripTerminalSequences(component.render(30)[1] ?? "").trimEnd();
    assert.match(meta, /gpt-5\.4/u);
    assert.match(meta, /high/u);
    assert.match(meta, /4t/u);
    assert.doesNotMatch(meta, /\$/u, "cost is dropped whole, never sliced to $...");

    assert.equal(
      activityLabel({
        row: row("stopped", "stopped", { live: false }),
        client: undefined,
        connecting: false,
      }),
      "Cancelled",
    );
    const errorBanner = buildStatusBanner({
      theme: plainTheme,
      row: row("stopped", "stopped", { live: false, error: "boom" }),
    });
    assert.ok(errorBanner !== undefined);
    assert.match(tui.stripTerminalSequences(errorBanner.render(80)[0] ?? ""), /^Cancelled: boom/u);
    assert.match(rowSearchText(row("alpha", "completed", { live: false })), /\bdone\b/u);
    assert.match(rowSearchText(row("wait", "running", { waitingCount: 1 })), /\bwaiting\b/u);
  },
);

nodeTest("DetailsDrawer hangs wrapped values under their labels", () => {
  const drawer = new DetailsDrawer({ theme: plainTheme });
  const launch = usageLaunch("/tmp/session.jsonl");
  drawer.update(
    {
      launch: { ...launch, cwd: "/very/long/project/path/that/wraps/across/several/columns" },
      row: row("r1", "running"),
    },
    now,
  );
  const lines = drawer.render(44).map((line) => tui.stripTerminalSequences(line));
  const cwdIndex = lines.findIndex((line) => line.trimStart().startsWith("Cwd:"));
  assert.ok(cwdIndex >= 0);
  const continuation = lines[cwdIndex + 1] ?? "";
  assert.match(continuation, /^ {5}\S/u, "wrapped value starts under the value column");
});

nodeTest("roster Down starts at the first row and roster End is never Follow Live", () => {
  assert.equal(nextMovedId(["a", "b", "c"], "", 1), "a");
  assert.equal(nextMovedId(["a", "b", "c"], "", -1), "c");
  const keys = new tui.KeybindingsManager(tui.TUI_KEYBINDINGS);
  assert.deepEqual(resolveScreenInput("\x1b[F", "roster", keys), {
    scope: "roster",
    kind: "roster-edge",
    edge: "end",
  });
});

nodeTest("entry-relative anchors clamp offsets to the current card height", () => {
  const terminal = new VirtualTerminal(80, 24);
  const hostTui = new tui.TuiAltScreen(terminal, false);
  hostTui.requestRender = () => undefined;
  const transcript = new ObserverTranscript({
    file: "/unused",
    sessionId: "unused",
    cwd: "/",
    tui: hostTui,
    hideThinking: false,
    changed: () => undefined,
    loaded: () => undefined,
  });
  transcript.positions.push({ id: "card", start: 10, end: 14 });
  const anchor = transcript.anchor(12);
  assert.deepEqual(anchor, { id: "card", offset: 2 });
  transcript.positions[0] = { id: "card", start: 10, end: 11 };
  assert.equal(transcript.line(anchor), 10, "offset clamps to the collapsed card height");
  transcript.positions[0] = { id: "card", start: 10, end: 11 };
  assert.deepEqual(transcript.anchor(10), { id: "card", offset: 0 });
});

nodeTest("peek rows keep a readable urgent status fallback at narrow widths", () => {
  const unavailable = row("unavailable", "unavailable", { name: "worker", live: false });
  const failed = row("failed", "failed", {
    name: "worker",
    live: false,
    error: "Compiler timed out with a very long diagnostic message",
  });
  const { roster, baseState } = makeRoster([unavailable, failed], "unavailable");
  roster.update({
    ...baseState,
    breakpoint: "narrow",
    zoomed: false,
    bodyHeight: 10,
  });
  const unavailableLine = tui.stripTerminalSequences(roster.render(28)[0] ?? "").trimEnd();
  assert.match(unavailableLine, /\bunavail…/u);
  const failedLine = tui.stripTerminalSequences(roster.render(28)[1] ?? "").trimEnd();
  assert.match(failedLine, /\bfailed\b/u);
});

nodeTest(
  "ObserverScreen keeps filter selection in sync, avoids autoOpen during search, and normalizes zoom drawer state",
  async (t) => {
    const { base, store } = fixture(t);
    saveSettledRun(base, "done-run", 300, "DONE_TEXT");
    const failedDir = saveRun(base, "failed-run", 200);
    writeSessionJournal(failedDir, "failed-run", "FAILED_TEXT");
    write(path.join(failedDir, "result.json"), {
      id: "failed-run",
      owner: "parent",
      status: "failed",
      endedAt: 2300,
      error: "Build failed",
    });
    await store.scanNow();

    const mounted = mountScreen(t, store, { selected: "done-run" });
    await waitUntil(() => mounted.renderText().includes("DONE_TEXT"), "selected run loads");
    mounted.watchCalls.length = 0;
    mounted.screen.handleInput("2");
    await waitUntil(
      () =>
        mounted.watchCalls.includes("failed-run") && mounted.renderText().includes("FAILED_TEXT"),
      "filter switch opens the highlighted target",
    );

    mounted.screen.handleInput("i");
    assert.ok(mounted.renderText().includes("Identity & Lineage"));
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("z");
    assert.ok(!mounted.renderText().includes("Identity & Lineage"));
    mounted.screen.handleInput("i");
    const reopened = mounted.renderText();
    assert.ok(reopened.includes("Identity & Lineage"), "first i in zoom-roster opens Details");
    assert.ok(reopened.includes("▾ details"), "opening Details exits zoom-roster to split");
  },
);

nodeTest("background scan does not steal focus from active search", async (t) => {
  const { base, store } = fixture(t);
  await store.scanNow();
  const mounted = mountScreen(t, store);
  mounted.screen.handleInput("/");
  saveSettledRun(base, "late-run", 100, "LATE_TEXT");
  await store.scanNow();
  mounted.screen.update();
  assert.deepEqual(mounted.watchCalls, [], "search focus blocks autoOpen of a new run");
});

nodeTest(
  "short stacked Details keeps banner, reading, and follow visible, omits the orphan divider, and survives resize",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    for (const [id, createdAt, name, marker] of [
      ["fail-a", 300, "worker-a", "FAIL_A_TEXT"],
      ["fail-b", 200, "worker-b", "FAIL_B_TEXT"],
    ] as const) {
      const dir = saveRun(base, id, createdAt, name);
      writeSessionJournal(dir, id, marker);
      write(path.join(dir, "result.json"), {
        id,
        owner: "parent",
        status: "failed",
        endedAt: createdAt + 1000,
        error: `banner ${id}`,
      });
    }
    await store.scanNow();
    const mounted = mountScreen(t, store, {
      selected: "fail-a",
      width: 100,
      height: 10,
    });
    await waitUntil(() => mounted.renderText().includes("FAIL_A_TEXT"), "failed transcript loads");
    mounted.terminal.height = 8;
    const compactClosed = mounted.renderText();
    assert.match(compactClosed, /◉ ✗ worker-a/);
    assert.match(compactClosed, /\bInspector\b/);
    assert.match(compactClosed, /banner fail-a/);
    assert.match(compactClosed, /FAIL_A_TEXT/);
    assert.match(compactClosed, /Failed · end of transcript/);
    mounted.terminal.height = 10;
    mounted.screen.handleInput("i");
    const guarded = mounted.renderText();
    assert.match(guarded, /worker-a/);
    assert.match(guarded, /Inspector/);
    assert.match(guarded, /banner fail-a/);
    assert.match(guarded, /── Details ─/);
    assert.match(guarded, /Inherited parent context \(fork\)/);
    assert.match(guarded, /FAIL_A_TEXT/);
    assert.match(guarded, /Failed · end of transcript/);

    mounted.terminal.height = 8;
    const compact = mounted.renderText();
    assert.doesNotMatch(compact, /\bInspector\b/, "orphan outer divider is omitted with no roster");
    assert.doesNotMatch(compact, /◉ ✗ worker-a/, "roster yields when the body cannot fit it");
    assert.match(compact, /banner fail-a/);
    assert.match(compact, /── Details ─/);
    assert.match(compact, /Inherited parent context \(fork\)/);
    assert.match(compact, /FAIL_A_TEXT/);
    assert.match(compact, /Failed · end of transcript/);

    mounted.terminal.height = 30;
    const tall = mounted.renderText();
    assert.match(tall, /worker-a/);
    assert.match(tall, /worker-b/);
    mounted.screen.handleInput("\x1b");
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("\x1b[B");
    await waitUntil(
      () => mounted.renderText().includes("FAIL_B_TEXT"),
      "navigation selects the next run after returning to a taller layout",
    );
  },
);

nodeTest(
  "paused reading resumes with refreshed journal and pending indicator",
  { timeout: 15000 },
  async (t) => {
    const { base, store } = fixture(t);
    const previous = process.env.PI_INTERCOM_RUNTIME_DIR;
    process.env.PI_INTERCOM_RUNTIME_DIR = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env.PI_INTERCOM_RUNTIME_DIR;
      } else {
        process.env.PI_INTERCOM_RUNTIME_DIR = previous;
      }
    });
    const dir = saveActor(base, "resume-run", 300);
    writeSessionJournal(dir, "resume-run", "OLD_MARKER");
    const socketPath = preparePrivateSocketPath(agentObservationSocketPath("resume-run"));
    const sockets: net.Socket[] = [];
    const server = net.createServer((socket) => {
      socket.resume();
      sockets.push(socket);
    });
    t.after(() => {
      for (const socket of sockets) {
        socket.destroy();
      }
      server.close();
    });
    server.listen(socketPath);
    await once(server, "listening");
    fs.chmodSync(socketPath, 0o600);
    await store.scanNow();
    const mounted = mountScreen(t, store, { selected: "resume-run" });
    await waitUntil(() => mounted.renderText().includes("OLD_MARKER"), "transcript loads");
    const journal = path.join(dir, "session.jsonl");
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("z");
    assert.doesNotMatch(mounted.renderText(), /OLD_MARKER/, "zoom-roster hides reading");
    fs.appendFileSync(
      journal,
      `${JSON.stringify({
        type: "message",
        id: "m-new",
        parentId: "m-resume-run",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "NEW_MARKER" }],
          timestamp: now,
        },
      })}\n`,
    );
    mounted.screen.handleInput("z");
    await waitUntil(
      () => mounted.renderText().includes("NEW_MARKER"),
      "following reading syncs newly appended journal records after resume",
    );

    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("\x1b[5~");
    await waitUntil(() => mounted.renderText().includes("Reading earlier"), "reading freezes");
    mounted.screen.handleInput("\t");
    mounted.screen.handleInput("z");
    fs.appendFileSync(
      journal,
      `${JSON.stringify({
        type: "message",
        id: "m-newer",
        parentId: "m-new",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "NEWER_MARKER" }],
          timestamp: now + 1,
        },
      })}\n`,
    );
    mounted.screen.handleInput("z");
    await waitUntil(
      () => mounted.renderText().includes("New activity below"),
      "frozen reading marks appended journal activity pending after resume",
    );
  },
);

nodeTest("out-of-range timestamps go to Earlier and never break Details", () => {
  const invalid = row("bad-time", "completed", { createdAt: 1e20, endedAt: 1e20 });
  assert.deepEqual(groups([invalid], "all"), [["Earlier", "bad-time"]]);
  const drawer = new DetailsDrawer({ theme: plainTheme });
  drawer.update(
    {
      launch: { ...usageLaunch("/tmp/session.jsonl"), createdAt: invalid.createdAt },
      row: invalid,
    },
    now,
  );
  const text = drawer.render(80).join("\n");
  assert.match(text, /Identity & Lineage/u);
  assert.doesNotMatch(text, /Started:|Ended:/u);
});

nodeTest("home shortening normalizes repeated separators but never abbreviates a root", () => {
  assert.equal(shortenCwd("/home/dev/code", "/home/dev///"), "~/code");
  assert.equal(shortenCwd("C:\\Users\\dev\\repo", "C:\\Users\\dev\\\\"), "~\\repo");
  assert.equal(shortenCwd("C:\\code", "C:\\"), "C:\\code");
  assert.equal(shortenCwd("/code", "///"), "/code");
});

nodeTest("live and pinned inventories release disappeared run IDs", () => {
  const seen = new Set(["still-live", "settled", "removed-live"]);
  const pinned = new Set(["removed-pinned", "back-live"]);
  syncLiveSets([row("still-live"), row("settled", "completed"), row("back-live")], seen, pinned);
  assert.deepEqual(seen, new Set(["still-live", "back-live"]));
  assert.deepEqual(pinned, new Set(["settled"]));
});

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

nodeTest("Details bounds waiting descriptions and rebuilds only for visible body changes", (t) => {
  const fg = t.mock.fn(plainTheme.fg);
  const drawer = new DetailsDrawer({ theme: { ...plainTheme, fg } });
  const launch = { ...usageLaunch("/tmp/session.jsonl"), createdAt: now - 6000 };
  const snapshot = {
    launch,
    row: row("drawer"),
    waiting: {
      since: now,
      work: Array.from({ length: 10 }, (_, i) => ({ id: `${i}`, description: `job-${i + 1}` })),
    },
  };
  drawer.update(snapshot, now);
  const render = () => drawer.render(100).join("\n");
  assert.match(render(), /Waiting \(10\):.*job-8 · … \+2 more/u);
  assert.doesNotMatch(render(), /job-9/u);
  const initial = fg.mock.callCount();
  drawer.update(snapshot, now + 1);
  assert.equal(fg.mock.callCount(), initial, "the same displayed duration keeps the body");
  snapshot.row.liveModel = "new-model";
  snapshot.row.liveProvider = "new-provider";
  snapshot.row.liveThinking = "new-thinking";
  drawer.update(snapshot, now + 1);
  assert.match(render(), /new-provider\/new-model · new-thinking/u);
  drawer.update(snapshot, now + 2000);
  assert.match(render(), /Elapsed: 8s/u);
  drawer.updateLayout(drawer.render(100).length, 4, () => undefined);
  drawer.scrollBy(6);
  assert.equal(drawer.scrollTop, 6);
  drawer.update({ ...snapshot, launch: { ...launch, id: "other" } }, now);
  assert.equal(drawer.scrollTop, 0);
});

async function observationSocket(
  t: TestContext,
  token: string,
): Promise<PromiseWithResolvers<net.Socket>> {
  const endpoint = preparePrivateSocketPath(agentObservationSocketPath(token));
  const incoming = Promise.withResolvers<net.Socket>();
  const server = net.createServer((socket) => {
    socket.resume();
    t.after(() => socket.destroy());
    incoming.resolve(socket);
  });
  t.after(() => server.close());
  server.listen(endpoint);
  await once(server, "listening");
  fs.chmodSync(endpoint, 0o600);
  return incoming;
}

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

function appendObserverEntry(dir: string, id: string, parentId: string, message: unknown): void {
  fs.appendFileSync(
    path.join(dir, "session.jsonl"),
    `${JSON.stringify({ type: "message", id, parentId, message })}\n`,
  );
}

function toolResult(id: string, text: string) {
  return {
    role: "toolResult",
    toolName: "read",
    toolCallId: id,
    content: [{ type: "text", text }],
    isError: false,
  };
}

function testReading(t: TestContext, store: ObserverStore, id: string): Reading {
  initTheme("dark", false);
  const reading = new Reading(store.watch(id), {
    tui: new tui.TuiAltScreen(new VirtualTerminal(), false),
    hideThinking: false,
    initiallyPaused: true,
    changed: () => undefined,
    loaded: () => undefined,
  });
  t.after(() => reading.transcript.pause());
  return reading;
}

nodeTest("PageDown at the end keeps following and PageUp at the top still freezes", (t) => {
  const { base, store } = fixture(t);
  saveSettledRun(base, "page-follow", 100, "content");
  const reading = testReading(t, store, "page-follow");
  reading.resume();
  reading.scroll.updateLayout(reading.transcript.render(40).length, 8, () => undefined);
  assert.equal(reading.scroll.scrollTop, 0);
  assert.equal(reading.scroll.isFollowingEnd, true);
  reading.page(1);
  assert.equal(reading.following, true);
  reading.page(-1);
  assert.equal(reading.following, false);
});

nodeTest("expansion survives rendering a remounted tool before its content hydrates", async (t) => {
  const { base, store } = fixture(t);
  const dir = saveSettledRun(base, "expanded", 100, "first");
  appendObserverEntry(dir, "result", "m-expanded", toolResult("read", "file contents"));
  const reading = testReading(t, store, "expanded");
  const transcript = reading.transcript;
  reading.resume();
  await waitUntil(() => transcript.firstLoading === undefined, "tools hydrate");
  transcript.render(70);
  assert.equal(transcript.select(0, 100), true);
  transcript.toggle();
  transcript.render(70);
  reading.setHideThinking(true);
  transcript.render(70);
  const remounted = transcript.children.find(
    (child) => child instanceof Card && child.id === "result",
  );
  assert.ok(remounted instanceof Card && remounted.loading);
  assert.equal(remounted.expanded, true);
  await waitUntil(() => remounted.ready, "remounted expanded tool hydrates");
  assert.equal(remounted.expanded, true);
});

nodeTest(
  "identical latest and content page requests share their in-flight journal read",
  async (t) => {
    const { base, store } = fixture(t);
    saveSettledRun(base, "page-reads", 100, "content ".repeat(7000));
    const reading = testReading(t, store, "page-reads");
    const transcript = reading.transcript;
    const page = t.mock.method(transcript.journal, "page");
    reading.resume();
    transcript.latest();
    transcript.latest();
    await waitUntil(() => transcript.firstLoading === undefined, "latest page hydrates");
    assert.deepEqual(
      page.mock.calls.map((call) => call.arguments[1]),
      [0, 1],
    );
    assert.equal(
      page.mock.calls.some((call) => call.arguments[2]?.signal?.aborted === true),
      false,
    );
    const height = transcript.render(80).length;
    assert.equal(transcript.contentPage(0, height, -1), true);
    assert.equal(transcript.contentPage(0, height, -1), true);
    const card = transcript.children.find((child) => child instanceof Card);
    assert.ok(card instanceof Card);
    await waitUntil(() => card.page === 0, "earlier page hydrates");
    assert.deepEqual(
      page.mock.calls.map((call) => call.arguments[1]),
      [0, 1, 0],
    );
    assert.equal(
      page.mock.calls.some((call) => call.arguments[2]?.signal?.aborted === true),
      false,
    );
  },
);

nodeTest(
  "loading row moves to the next unresolved card when new activity arrives mid-read",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveSettledRun(base, "loading", 100, "FIRST_CONTENT");
    const reading = testReading(t, store, "loading");
    const transcript = reading.transcript;
    const late = Promise.withResolvers<undefined>();
    t.after(() => late.resolve(undefined));
    const page = transcript.journal.page.bind(transcript.journal);
    t.mock.method(transcript.journal, "page", async (...args: Parameters<typeof page>) => {
      if (args[0].value.id === "late") {
        await late.promise;
      }
      return page(...args);
    });
    reading.resume();
    appendObserverEntry(dir, "late", "m-loading", {
      role: "assistant",
      content: [{ type: "text", text: "LATE_CONTENT" }],
    });
    assert.equal(transcript.sync(), true);
    await waitUntil(() => transcript.firstLoading?.id === "late", "first entry hydrates");
    const lines = transcript.render(70).map(tui.stripTerminalSequences);
    const first = lines.findIndex((line) => line.includes("FIRST_CONTENT"));
    const marker = lines.findIndex((line) => line.includes("Loading published content"));
    assert.ok(first >= 0 && marker > first);
    assert.equal(marker + 1, transcript.positions[1]?.start);
  },
);

nodeTest(
  "restored scroll anchors select the visible tool in the same frame and reuse unchanged render output",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveSettledRun(base, "frame", 100, "opening");
    appendObserverEntry(dir, "first", "m-frame", toolResult("first-call", "first file"));
    appendObserverEntry(dir, "gap", "first", {
      role: "assistant",
      content: [{ type: "text", text: "gap\n\n".repeat(20) }],
    });
    appendObserverEntry(
      dir,
      "second",
      "gap",
      toolResult("second-call", "second file\n".repeat(20)),
    );
    const reading = testReading(t, store, "frame");
    reading.resume();
    await waitUntil(() => reading.transcript.firstLoading === undefined, "both tools hydrate");
    const options = {
      root: reading.scroll,
      width: 70,
      height: 4,
      requestRender: () => undefined,
      visibleReading: reading,
    };
    renderWorkbenchFrame({ ...options, anchor: { id: "first", offset: 0 } });
    const first = reading.transcript.children.find(
      (child) => child instanceof Card && child.id === "first",
    );
    const second = reading.transcript.children.find(
      (child) => child instanceof Card && child.id === "second",
    );
    assert.ok(first instanceof Card && second instanceof Card);
    assert.equal(first.selected, true);
    assert.equal(second.selected, false);
    renderWorkbenchFrame({ ...options, anchor: { id: "second", offset: 0 } });
    assert.equal(first.selected, false);
    assert.equal(second.selected, true);
    const render = t.mock.method(reading.transcript, "render");
    renderWorkbenchFrame({ ...options, anchor: { id: "second", offset: 1 } });
    assert.equal(
      render.mock.callCount(),
      1,
      "only scrolling reuses the first frame's component output",
    );
  },
);

nodeTest("a selected wide-glyph tool row fills its width and a click reuses body height", (t) => {
  initTheme("dark", false);
  const card = new Card("wide-tool");
  card.selected = true;
  card.publish(
    { page: 0, pages: 1, message: toolResult("call", "wide") },
    {},
    {
      tui: new tui.TuiAltScreen(new VirtualTerminal(), false),
      cwd: process.cwd(),
      hideThinking: false,
    },
  );
  const tool = card.tool;
  assert.ok(tool);
  t.mock.method(tool, "render", () => ["界界界"]);
  const containerRender = t.mock.method(tui.Container.prototype, "render");
  const lines = card.render(7);
  assert.equal(tui.visibleWidth(lines[0] ?? ""), 7);
  containerRender.mock.resetCalls();
  assert.equal(mouse(card, "click", 0, 7)?.handled, true);
  assert.equal(card.expanded, true);
  assert.equal(containerRender.mock.callCount(), 0);
});

nodeTest(
  "narrow chrome keeps search clickable and compacts inspector controls before clipping",
  () => {
    const search = new tui.Input({ prompt: "/ ", placeholder: "filter" });
    search.setValue("find");
    let opened = 0;
    const options = {
      width: 8,
      theme: plainTheme,
      tab: "all" as const,
      counts: { active: 1234, attention: 99, all: 12345 },
      checking: false,
      error: "",
      searching: false,
      searchQuery: "",
      searchInput: search,
      onSelectTab: () => undefined,
      onOpenSearch: () => {
        opened++;
      },
    };
    const top = buildTopBar(options);
    const line = tui.stripTerminalSequences(top.render(8)[0] ?? "");
    const trigger = line.indexOf("[/]");
    assert.ok(trigger >= 0);
    mouse(top, "press", trigger, 8);
    mouse(top, "release", trigger, 8);
    mouse(top, "click", trigger, 8);
    assert.equal(opened, 1);
    assert.match(buildTopBar({ ...options, searching: true }).render(8)[0] ?? "", /^\/ find/u);

    let details = 0;
    let zoom = 0;
    const header = buildInspectorHeader({
      width: 10,
      theme: plainTheme,
      row: row("narrow"),
      position: undefined,
      activity: "Working",
      provider: undefined,
      model: undefined,
      thinking: undefined,
      drawerOpen: false,
      zoomed: false,
      compactHeight: true,
      now,
      onToggleDetails: () => {
        details++;
      },
      onToggleZoom: () => {
        zoom++;
      },
    });
    const frame = renderLayoutFrame(header, 10, 1, () => undefined);
    const controls = tui.stripTerminalSequences(frame.lines[0] ?? "");
    const hitHeader = {
      handleMouse: (event: tui.TuiMouseEvent) => dispatchLayoutMouse(header, frame, event),
    };
    assert.equal(tui.visibleWidth(controls), 10);
    assert.match(controls, /\[i\] \[z\]$/u);
    for (const label of ["[i]", "[z]"]) {
      const x = controls.indexOf(label);
      mouse(hitHeader, "press", x, 10);
      mouse(hitHeader, "release", x, 10);
      mouse(hitHeader, "click", x, 10);
    }
    assert.deepEqual([details, zoom], [1, 1]);
  },
);

nodeTest("inspector-only actions are no-ops without an active Reading", () => {
  for (const intent of [
    { scope: "inspector", kind: "page-inspector", direction: 1 },
    { scope: "inspector", kind: "scroll-top" },
    { scope: "inspector", kind: "toggle-tool" },
  ] as const) {
    assert.equal(runInspectorIntent(intent, undefined), "noop");
  }
});

nodeTest(
  "Details pane click preserves a run hidden from the roster and Escape dismisses failed-reading Details",
  async (t) => {
    const { base, store } = fixture(t);
    saveSettledRun(base, "focused", Date.now(), "DETAILS_FOCUSED");
    saveSettledRun(base, "other", Date.now() - 2 * 86400000, "OTHER_TRANSCRIPT");
    await store.scanNow();
    const done = t.mock.fn();
    const mounted = mountScreen(t, store, { selected: "focused", done });
    const { screen, renderText, watchCalls } = mounted;
    await waitUntil(() => renderText().includes("DETAILS_FOCUSED"), "focused run hydrates");
    screen.handleInput("\t");
    screen.handleInput("\x1b[D");
    screen.handleInput("i");
    const lines = renderText().split("\n");
    const y = lines.findIndex((line) => line.includes("tab pane"));
    const x = lines[y]?.indexOf("tab pane") ?? -1;
    assert.ok(x >= 0 && y >= 0);
    watchCalls.length = 0;
    mouse(screen, "press", x, 120, y);
    mouse(screen, "release", x, 120, y);
    mouse(screen, "click", x, 120, y);
    assert.deepEqual(watchCalls, []);
    assert.match(renderText(), /tab list/u);
    assert.match(renderText(), /DETAILS_FOCUSED/u);

    t.mock.method(Reading.prototype, "syncClient", () => {
      throw new Error("broken transcript fixture");
    });
    screen.update();
    const failed = renderText();
    assert.match(failed, /broken transcript fixture/u);
    assert.match(failed, /Identity & Lineage/u);
    screen.handleInput("\x1b");
    assert.equal(done.mock.callCount(), 0);
    assert.doesNotMatch(renderText(), /Identity & Lineage/u);
  },
);

nodeTest(
  "a failed detail connection keeps its cooldown across renders and store notifications",
  { timeout: 5000 },
  async (t) => {
    const { base, store } = fixture(t);
    isolateObservationSockets(t, base);
    const id = "retry-row";
    const clock = performance.now.bind(performance);
    let offset = 0;
    t.mock.method(performance, "now", () => clock() + offset);
    const dir = saveActor(base, id, 100);
    writeSessionJournal(dir, id, "SAVED_READING");
    const incoming = await observationSocket(t, id);
    await store.scanNow();
    const { screen, renderText, watchCalls } = mountScreen(t, store, { selected: id });
    const socket = await incoming.promise;
    assert.match(renderText(), /Connecting/u);
    watchCalls.length = 0;
    socket.end();
    await waitUntil(
      () => !renderText().includes("Connecting"),
      "failed connect updates chrome without an inventory scan",
    );
    for (let i = 0; i < 3; i++) {
      renderText();
    }
    assert.deepEqual(watchCalls, []);

    write(path.join(dir, "actor.lock", "process.json"), {
      ...ownIdentity(),
      token: "not-listening",
    });
    await store.scanNow();
    renderText();
    renderText();
    assert.deepEqual(watchCalls, [id], "a new actor token gets one connection attempt");
    for (let i = 0; i < 3; i++) {
      screen.update();
      renderText();
    }
    assert.deepEqual(watchCalls, [id], "inventory and usage notifications do not retry");

    offset = 10_000;
    renderText();
    renderText();
    assert.deepEqual(watchCalls, [id, id], "the same actor can retry after cooldown");

    const live = store.row(id);
    assert.ok(live);
    live.runningTools = 0;
    screen.refreshActivity();
    await waitUntil(() => watchCalls.length === 3, "activity readiness retries without a render");
    for (let i = 0; i < 3; i++) {
      screen.refreshActivity();
      screen.update();
      renderText();
    }
    assert.deepEqual(watchCalls, [id, id, id], "a peer that stays ready does not retry");

    screen.handleInput("\t");
    screen.handleInput("\r");
    assert.deepEqual(watchCalls, [id, id, id, id], "explicitly opening retries immediately");
  },
);

nodeTest(
  "collapsed roster groups survive search but reset when their last unfiltered row disappears",
  async (t) => {
    const { base, store } = fixture(t);
    const removed = saveActor(base, "old-running-row", 100);
    saveSettledRun(base, "past", 50, "PAST");
    await store.scanNow();
    const { screen, renderText } = mountScreen(t, store);
    screen.handleInput("\x1b[D");
    assert.doesNotMatch(renderText(), /◉ ▶ old-running-row/u);
    screen.handleInput("/");
    for (const key of "no match") {
      screen.handleInput(key);
    }
    screen.update();
    screen.handleInput("\x1b");
    assert.doesNotMatch(renderText(), /◉ ▶ old-running-row/u);
    fs.rmSync(removed, { recursive: true });
    await store.scanNow();
    screen.update();
    saveActor(base, "replacement-running-row", 200);
    await store.scanNow();
    screen.update();
    assert.match(renderText(), /replacement-running-row/u);
  },
);
