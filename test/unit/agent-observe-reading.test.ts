import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import * as tui from "@earendil-works/pi-tui";
import { Activity } from "../../src/agent/observe-activity.ts";
import { Card } from "../../src/agent/observe-card.ts";
import { ObservationClient } from "../../src/agent/observe-client.ts";
import { runInspectorIntent } from "../../src/agent/observe-keymap.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import type { ObserverStore } from "../../src/agent/observe-store.ts";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { renderWorkbenchFrame } from "../../src/agent/observe-workbench-layout.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { JOURNAL_CONTENT_PREVIEW_UNITS } from "../../src/shared/journal-projections.ts";
import {
  fixture,
  isolateObservationSockets,
  mouse,
  observationSocket,
  plainTheme,
  saveActor,
  saveSettledRun,
  VirtualTerminal,
  waitUntil,
  writeSessionJournal,
} from "../support/agent-observe-model.ts";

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

function testReading(
  t: TestContext,
  store: ObserverStore,
  id: string,
  { compactView }: { compactView?: boolean } = {},
): Reading {
  initTheme("dark", false);
  const reading = new Reading(store.watch(id), {
    tui: new tui.TuiAltScreen(new VirtualTerminal(), false),
    theme: plainTheme,
    hideThinking: false,
    compactTimeline: compactView,
    initiallyPaused: true,
    changed: () => undefined,
    loaded: () => undefined,
  });
  t.after(() => reading.transcript.pause());
  return reading;
}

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
  assert.deepEqual(transcript.anchor(10), { id: "card", offset: 0 });
});

nodeTest(
  "published prompts and notices load, while empty system entries anchor without a read",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveSettledRun(base, "assignment", 100, "");
    appendObserverEntry(dir, "system-shell", "m-assignment", {
      role: "system",
      content: "",
      sections: { preamble: "Machine context" },
    });
    appendObserverEntry(dir, "prompt", "system-shell", {
      role: "user",
      content: "Review the sample catalog import.\n\n1. Check <catalog> and `raw`.",
    });
    appendObserverEntry(dir, "system-note", "prompt", {
      role: "system",
      content: "Visible system notice",
    });
    appendObserverEntry(dir, "long-system-note", "system-note", {
      role: "system",
      content: `${" ".repeat(JOURNAL_CONTENT_PREVIEW_UNITS - 1)}🧪 Notice past the preview`,
    });
    const reading = testReading(t, store, "assignment");
    const { transcript } = reading;
    const page = t.mock.method(transcript.journal, "page");
    reading.resume();
    await waitUntil(() => transcript.firstLoading === undefined, "the saved transcript hydrates");
    assert.deepEqual(
      page.mock.calls.map(({ arguments: [entry] }) => entry.value.id).sort(),
      ["long-system-note", "m-assignment", "prompt", "system-note"],
      "only visible messages need a journal page",
    );

    for (const width of [46, 67, 97]) {
      const lines = transcript.render(width);
      const shell = transcript.positions.find(({ id }) => id === "system-shell");
      const prompt = transcript.positions.find(({ id }) => id === "prompt");
      assert.ok(shell && prompt);
      assert.equal(shell.start, shell.end, "machine-only entries have no display rows");
      assert.equal(prompt.start, shell.end);
      assert.equal(transcript.line({ id: shell.id, offset: 1 }), prompt.start);
      const promptLines = lines.slice(prompt.start, prompt.end);
      assert.match(
        promptLines[0] ?? "",
        /\x1b\[[0-9;]+m/u,
        "the user prompt uses the native theme",
      );
      assert.deepEqual(
        promptLines.map((line) => tui.stripTerminalSequences(line).trim()),
        ["User prompt", "Review the sample catalog import.", "", "1. Check <catalog> and `raw`."],
      );
      assert.ok(lines.every((line) => tui.visibleWidth(line) <= width));
      assert.deepEqual(transcript.anchor(prompt.start + 1), { id: "prompt", offset: 1 });
      const plain = lines.map(tui.stripTerminalSequences).join("\n");
      assert.match(plain, /system +\nVisible system notice/u);
      assert.match(plain, /🧪 Notice past the preview/u);
    }

    appendObserverEntry(dir, "image-prompt", "long-system-note", {
      role: "user",
      content: [{ type: "image", mimeType: "image/png", data: "fixture-image" }],
    });
    assert.equal(transcript.sync(), true);
    await waitUntil(() => transcript.firstLoading === undefined, "the appended prompt hydrates");
    assert.match(
      transcript.render(46).map(tui.stripTerminalSequences).join("\n"),
      /\[image attachment\]/u,
    );
  },
);

nodeTest("Down and PageDown at the end keep following, while PageUp freezes", (t) => {
  const { base, store } = fixture(t);
  saveSettledRun(base, "page-follow", 100, "content");
  const reading = testReading(t, store, "page-follow");
  reading.resume();
  reading.scroll.updateLayout(reading.transcript.render(40).length, 8, () => undefined);
  assert.equal(reading.scroll.scrollTop, 0);
  assert.equal(reading.scroll.isFollowingEnd, true);
  reading.scrollBy(1);
  assert.equal(reading.following, true, "Down cannot move past a transcript that fits");
  assert.equal(reading.scroll.isFollowingEnd, true);
  reading.page(1);
  assert.equal(reading.following, true);
  reading.page(-1);
  assert.equal(reading.following, false);
});

nodeTest("PageUp uses the viewport height at the history landing", async (parentTest) => {
  for (const [from, to] of [
    [20, 20],
    [20, 8],
    [8, 20],
  ] as const) {
    await parentTest.test(`${from} to ${to} rows while hydrating`, async (t) => {
      const { base, store } = fixture(t);
      const dir = saveSettledRun(base, "history-resize", 100, "opening");
      const ids = Array.from({ length: 48 }, (_, index) => `history-row-${index}`);
      let parent = "m-history-resize";
      for (const id of ids) {
        appendObserverEntry(dir, id, parent, { role: "user", content: id });
        parent = id;
      }
      const reading = testReading(t, store, "history-resize");
      const { transcript, scroll } = reading;
      const paint = (height: number) =>
        renderWorkbenchFrame({
          root: scroll,
          width: 70,
          height,
          requestRender: () => undefined,
          visibleReading: reading,
          anchor: reading.anchor(),
        }).lines.map(tui.stripTerminalSequences);
      reading.resume();
      await waitUntil(() => transcript.firstLoading === undefined, "latest history window loads");
      reading.scrollToTop();
      assert.match(paint(from).join("\n"), /Load earlier activity/u);
      const overlapId = transcript.positions[0]?.id;
      assert.ok(overlapId !== undefined);
      const preceding = ids[ids.indexOf(overlapId) - 1];
      assert.ok(preceding !== undefined);

      const release = Promise.withResolvers<undefined>();
      t.after(() => release.resolve(undefined));
      let started = false;
      const readPage = transcript.journal.page.bind(transcript.journal);
      t.mock.method(transcript.journal, "page", async (...args: Parameters<typeof readPage>) => {
        started = true;
        await release.promise;
        return readPage(...args);
      });
      runInspectorIntent({ scope: "inspector", kind: "page-inspector", direction: -1 }, reading);
      await waitUntil(() => started, "PageUp starts a read of older journal entries");
      assert.match(paint(from).join("\n"), /Loading published content/u);
      assert.match(paint(to).join("\n"), /Loading published content/u);
      assert.equal(scroll.viewportHeight, to);
      assert.equal(scroll.scrollTop, 0);

      release.resolve(undefined);
      await waitUntil(() => transcript.firstLoading === undefined, "earlier history window loads");
      const shown = paint(to);
      const overlap = transcript.positions.find(({ id }) => id === overlapId);
      assert.ok(overlap);
      assert.equal(
        scroll.scrollTop + shown.length,
        overlap.start,
        "page ends just before the overlap",
      );
      assert.match(shown.at(-1) ?? "", new RegExp(`\\b${preceding}\\b`, "u"));
    });
  }
});

nodeTest(
  "in full view, expansion survives rendering a remounted tool before it hydrates",
  async (t) => {
    const { base, store } = fixture(t);
    const dir = saveSettledRun(base, "expanded", 100, "first");
    appendObserverEntry(dir, "result", "m-expanded", toolResult("read", "file contents"));
    const reading = testReading(t, store, "expanded", { compactView: false });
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
  },
);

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
  "compact activity disclosures preserve same-frame selection and reuse unchanged render output",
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
    appendObserverEntry(dir, "end", "second", {
      role: "assistant",
      content: [{ type: "text", text: "closing\n\n".repeat(8) }],
    });
    const reading = testReading(t, store, "frame");
    reading.resume();
    const { transcript } = reading;
    await waitUntil(() => transcript.firstLoading === undefined, "assistant messages hydrate");
    const options = {
      root: reading.scroll,
      width: 70,
      height: 4,
      requestRender: () => undefined,
      visibleReading: reading,
    };
    const linesAt = (id: string, offset = 0) =>
      renderWorkbenchFrame({ ...options, anchor: { id, offset } })
        .lines.map(tui.stripTerminalSequences)
        .join("\n");
    const toolCard = (id: string) =>
      transcript.children.find((child) => child instanceof Card && child.id === id);
    const keyboardToggle = () =>
      assert.equal(
        runInspectorIntent({ scope: "inspector", kind: "toggle-tool" }, reading),
        "paint",
      );

    assert.match(linesAt("first", -1), /◉ ▾ Activity · 1 call/u);
    assert.ok(toolCard("first"), "the first collapsed tool is already mounted");
    keyboardToggle();
    assert.match(linesAt("first"), /◉ ▸ Activity · 1 call/u);
    assert.equal(toolCard("first"), undefined);
    keyboardToggle();
    assert.match(linesAt("first", -1), /◉ ▾ Activity · 1 call/u);
    assert.match(linesAt("second"), /◉ ▸ read/u);
    const first = toolCard("first");
    const second = toolCard("second");
    assert.ok(first instanceof Card && second instanceof Card);
    assert.equal(first.ready, false, "opening Activity does not load a collapsed tool");
    assert.equal(second.ready, false);

    linesAt("first");
    assert.equal(first.selected, true);
    assert.equal(second.selected, false);
    linesAt("second");
    assert.equal(first.selected, false);
    assert.equal(second.selected, true);
    keyboardToggle();
    await waitUntil(() => second.ready, "expanded tool loads its saved result");
    assert.match(linesAt("second", 2), /second file/u);
    const render = t.mock.method(transcript, "render");
    linesAt("second", 1);
    assert.equal(
      render.mock.callCount(),
      1,
      "only scrolling reuses the first frame's component output",
    );
    assert.equal(mouse(second, "click", 0, 70)?.handled, true);
    assert.equal(second.expanded, false);
    assert.match(linesAt("second"), /◉ ▸ read/u);
    assert.doesNotMatch(linesAt("second"), /second file/u);
  },
);

nodeTest("folded activity fits saved, busy, and unreturned read targets on resize", async (t) => {
  const { base, store } = fixture(t);
  isolateObservationSockets(t, base);
  const id = "cellwidth";
  const dir = saveActor(base, id, 100);
  writeSessionJournal(dir, id, "Compare files in the release directory.");
  const prefix = "packages/fixture/src/review/catalog-import/audit/";
  const read = (file: string, offset: number) => ({ path: `${prefix}${file}`, offset, limit: 3 });
  const reads = [
    read("alpha-界.csv", 2),
    read("bravo-雪.csv", 6),
    read("pending.csv", 8),
    read("live-界.csv", 9),
  ];
  const command = `printf ORIGINAL_PREFIX ${"word ".repeat(20)}HIDDEN_TAIL`;
  const calls = [
    ...reads.map((args, index) => ({
      type: "toolCall",
      id: `read-${index}`,
      name: "read",
      arguments: args,
    })),
    { type: "toolCall", id: "shell", name: "bash", arguments: { command } },
  ];
  appendObserverEntry(dir, "calls", `m-${id}`, { role: "assistant", content: calls });
  appendObserverEntry(dir, "first", "calls", toolResult("read-0", "FIRST_BODY"));
  appendObserverEntry(dir, "second", "first", toolResult("read-1", "SECOND_BODY"));

  const incoming = await observationSocket(t, id);
  const client = new ObservationClient(
    { token: id, rootId: id, sessionId: `session-${id}` },
    "detail",
    () => undefined,
  );
  t.after(() => client.close());
  const peer = await incoming.promise;
  writeMessage(peer, {
    t: "snapshot",
    v: 1,
    generation: id,
    rootId: id,
    sessionId: `session-${id}`,
    seq: 0,
    leafId: "second",
    activity: { phase: "Working", tools: ["read", "bash"] },
  });
  writeMessage(peer, {
    t: "delta",
    settled: [],
    tools: [
      { id: "read-3", name: "read", args: { json: reads[3] } },
      { id: "shell", name: "bash", args: { json: { command } } },
    ],
  });
  await waitUntil(() => client.tools.size === 2, "live tool arguments arrive");

  const reading = testReading(t, store, id);
  const { transcript } = reading;
  reading.resume(client);
  await waitUntil(() => transcript.firstLoading === undefined, "the assignment hydrates");
  const project = t.mock.method(transcript.journal.native, "project");
  const paint = (width: number) =>
    renderWorkbenchFrame({
      root: reading.scroll,
      width,
      height: 13,
      requestRender: () => undefined,
      visibleReading: reading,
      anchor: { id: "first", offset: 0 },
    }).lines;
  for (const width of [46, 67, 46]) {
    const lines = paint(width);
    const shown = lines.map(tui.stripTerminalSequences).join("\n");
    assert.match(shown, /alpha-界\.csv:2-4/u, `first saved read at ${width} columns`);
    assert.match(shown, /bravo-雪\.csv:6-8/u, `second saved read at ${width} columns`);
    assert.match(shown, /pending\.csv:8-10 · no result/u);
    assert.match(shown, /live-界\.csv:9-11 · running/u);
    assert.match(shown, /bash printf ORIGINAL_PREFIX/u);
    assert.doesNotMatch(shown, /FIRST_BODY|SECOND_BODY|HIDDEN_TAIL/u);
    assert.ok(lines.every((line) => tui.visibleWidth(line) <= width && line.isWellFormed()));
  }
  assert.ok(paint(22).every((line) => tui.visibleWidth(line) <= 22));
  const group = transcript.children.find((child) => child instanceof Activity);
  assert.ok(group && group.expanded);
  assert.equal(mouse(group, "click", 0, 67)?.handled, true);
  writeMessage(peer, {
    t: "delta",
    settled: [],
    tools: [{ id: "read-new", name: "read", args: { json: read("new.csv", 12) } }],
  });
  await waitUntil(() => client.tools.has("read-new"), "the new tool arrives");
  assert.equal(transcript.sync(client), true);
  const collapsed = paint(67).join("\n");
  assert.match(collapsed, /▸ Activity · 6 calls/);
  assert.doesNotMatch(collapsed, /alpha-界\.csv|new\.csv/u);
  assert.equal(mouse(group, "click", 0, 67)?.handled, true);
  assert.match(paint(67).join("\n"), /▸ read [^\n]*new\.csv:12-14 · running/u);
  assert.equal(project.mock.callCount(), 0, "folded labels do not open the journal bodies");
});

nodeTest(
  "live disclosure follows the journal call across publication or disconnect, not a reused ID",
  async (t) => {
    const { base, store } = fixture(t);
    isolateObservationSockets(t, base);
    const id = "disconnect";
    const dir = saveActor(base, id, 100);
    writeSessionJournal(dir, id, "Compare two files.");
    const manager = SessionManager.open(path.join(dir, "session.jsonl"), dir);
    const call = (file: string) =>
      manager.appendMessage(
        fauxAssistantMessage(fauxToolCall("read", { path: file }, { id: "reused" }), {
          stopReason: "toolUse",
        }),
      );
    const result = (text: string) =>
      manager.appendMessage({
        role: "toolResult",
        toolName: "read",
        toolCallId: "reused",
        content: [{ type: "text", text }],
        isError: false,
        timestamp: 1,
      });
    const firstCall = call("earlier.txt");
    const incoming = await observationSocket(t, id);
    const client = new ObservationClient(
      { token: id, rootId: id, sessionId: `session-${id}` },
      "detail",
      () => undefined,
    );
    t.after(() => client.close());
    const peer = await incoming.promise;
    writeMessage(peer, {
      t: "snapshot",
      v: 1,
      generation: id,
      rootId: id,
      sessionId: `session-${id}`,
      seq: 0,
      leafId: firstCall,
      activity: { phase: "Working", tools: ["read"] },
    });
    writeMessage(peer, {
      t: "delta",
      settled: [],
      tools: [{ id: "reused", name: "read", args: { json: { path: "earlier.txt" } } }],
    });
    await waitUntil(() => client.tools.has("reused"), "the native call is observed live");
    const reading = testReading(t, store, id);
    reading.resume(client);
    const { transcript } = reading;
    const shown = () => transcript.render(80).join("\n");
    assert.match(shown(), /▸ read earlier\.txt · running/u);
    const firstTool = transcript.children.find(
      (child) => child instanceof Card && child.activity !== undefined,
    );
    assert.ok(firstTool instanceof Card);
    firstTool.toggle();
    shown();
    const earlier = result("EARLIER_OUTPUT");
    writeMessage(peer, { t: "delta", settled: [[1, earlier, null, "reused"]], tools: [] });
    await waitUntil(() => client.leaf === earlier, "the child announces the first result");
    transcript.sync(client);
    assert.equal(client.tools.size, 0, "the indexed result retires the first live call");
    await waitUntil(() => shown().includes("EARLIER_OUTPUT"), "the open tool keeps its saved body");

    const next = manager.appendMessage({
      role: "user",
      content: "Try the first file.",
      timestamp: 2,
    });
    writeMessage(peer, {
      t: "delta",
      settled: [[2, next, null, null]],
      tools: [],
      message: {
        key: 1,
        reset: true,
        ended: false,
        count: 1,
        blocks: [[0, "toolCall", "reused", "read", { json: { path: "first.txt" } }]],
      },
    });
    await waitUntil(
      () => client.leaf === next && client.message?.blocks[0]?.id === "reused",
      "the next turn prepares a new call with the same tool ID",
    );
    transcript.sync(client);
    assert.match(shown(), /▸ read first\.txt · running/u);
    const group = transcript.children.findLast((child) => child instanceof Activity);
    assert.ok(group);
    assert.equal(mouse(group, "click", 0, 80)?.handled, true);

    transcript.pause();
    const nextCall = call("first.txt");
    assert.equal(reading.resume(), true);
    assert.match(shown(), /▸ Activity · 1 call · 1 without result/u);
    assert.doesNotMatch(shown(), /first\.txt/u);
    writeMessage(peer, {
      t: "delta",
      settled: [[3, nextCall, 1, null]],
      tools: [{ id: "reused", name: "read", args: { json: { path: "first.txt" } } }],
    });
    await waitUntil(
      () => client.leaf === nextCall && client.tools.has("reused"),
      "the published call is now running",
    );
    transcript.sync(client);
    assert.match(shown(), /▸ Activity · 1 call · 1 running/u);
    assert.doesNotMatch(shown(), /first\.txt/u);

    peer.end();
    await waitUntil(() => client.closed, "the observation socket disconnects");
    transcript.sync(client);
    assert.match(shown(), /▸ Activity · 1 call · 1 without result/u);
    assert.doesNotMatch(shown(), /first\.txt/u);

    result("FIRST_OUTPUT");
    manager.appendMessage({
      role: "user",
      content: "Read the other file.",
      timestamp: 3,
    });
    call("second.txt");
    result("SECOND_OUTPUT");
    transcript.sync();
    assert.match(
      shown(),
      /▸ Activity · 1 call[\s\S]*▾ Activity · 1 call[\s\S]*▸ read second\.txt/u,
    );
    assert.doesNotMatch(shown(), /first\.txt|FIRST_OUTPUT|SECOND_OUTPUT/u);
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

nodeTest("inspector-only actions are no-ops without an active Reading", () => {
  for (const intent of [
    { scope: "inspector", kind: "page-inspector", direction: 1 },
    { scope: "inspector", kind: "scroll-top" },
    { scope: "inspector", kind: "toggle-tool" },
  ] as const) {
    assert.equal(runInspectorIntent(intent, undefined), "noop");
  }
});
