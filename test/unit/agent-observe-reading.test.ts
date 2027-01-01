import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import * as path from "node:path";
import { test as nodeTest, type TestContext } from "node:test";
import * as tui from "@earendil-works/pi-tui";
import { Card } from "../../src/agent/observe-card.ts";
import { runInspectorIntent } from "../../src/agent/observe-keymap.ts";
import { initTheme } from "../../src/agent/observe-layout.ts";
import { Reading } from "../../src/agent/observe-reading.ts";
import type { ObserverStore } from "../../src/agent/observe-store.ts";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { renderWorkbenchFrame } from "../../src/agent/observe-workbench-layout.ts";
import {
  fixture,
  mouse,
  plainTheme,
  saveSettledRun,
  VirtualTerminal,
  waitUntil,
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

    assert.match(linesAt("first"), /◉ ▸ Activity · 1 call/u);
    assert.equal(toolCard("first"), undefined);
    keyboardToggle();
    assert.match(linesAt("first"), /◉ ▸ read/u);
    assert.match(linesAt("second"), /◉ ▸ Activity · 1 call/u);
    assert.equal(toolCard("second"), undefined);
    keyboardToggle();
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
