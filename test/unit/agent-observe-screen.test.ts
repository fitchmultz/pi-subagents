import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import * as net from "node:net";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import * as tui from "@earendil-works/pi-tui";
import { ActorObservation } from "../../src/agent/observation.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import { ObserverScreen, type ObserverData } from "../../src/agent/observe-screen.ts";
import type { ObserverStore } from "../../src/agent/observe-store.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  agentObservationSocketPath,
  preparePrivateSocketPath,
} from "../../src/pi-intercom/broker/paths.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";
import {
  fixture,
  isolateObservationSockets,
  mouse,
  now,
  observationSocket,
  plainTheme,
  saveActor,
  saveRun,
  saveSettledRun,
  VirtualTerminal,
  waitUntil,
  writeSessionJournal,
} from "../support/agent-observe-model.ts";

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
    const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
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
    const previous = process.env["PI_INTERCOM_RUNTIME_DIR"];
    process.env["PI_INTERCOM_RUNTIME_DIR"] = path.join(base, "ic");
    t.after(() => {
      if (previous === undefined) {
        delete process.env["PI_INTERCOM_RUNTIME_DIR"];
      } else {
        process.env["PI_INTERCOM_RUNTIME_DIR"] = previous;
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
