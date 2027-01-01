import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { setImmediate } from "node:timers/promises";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import * as sdk from "@earendil-works/pi-coding-agent";
import { ScrollView, stripTerminalSequences, visibleWidth } from "@earendil-works/pi-tui";
import { spy } from "sinon";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import {
  components,
  observesNativeProgress,
  publishUnavailable,
  rejectUnavailableSelection,
  until,
} from "../support/agent-observe-integration.ts";
import { createObserveTuiSession } from "../support/agent-observe-tui.ts";
import { assertDefined } from "../support/assertions.ts";

function publishReadingRun(options: {
  readonly root: string;
  readonly base: string;
  readonly owner: string;
  readonly id: string;
  readonly name: string;
}) {
  const { root, base, owner, id, name } = options;
  const dir = path.join(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const native = sdk.SessionManager.create(root, dir);
  const file = native.getSessionFile();
  assertDefined(file);
  const launch = {
    ...usageLaunch(file),
    id,
    rootId: id,
    owner,
    name,
    sessionId: native.getSessionId(),
  };
  write(path.join(dir, "launch.json"), launch);
  write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: `tok-${id}` });
  return { launch, native };
}

nodeTest(
  "native reading preserves history anchors across pages, resizes, switches, zoom pauses, rejected selections, and journal replacement",
  { timeout: 30000 },
  async (t) => {
    let aLaunch: ReturnType<typeof publishReadingRun>["launch"] | undefined;
    let bLaunch: ReturnType<typeof publishReadingRun>["launch"] | undefined;
    let aJournal: sdk.SessionManager | undefined;
    const createOpenSpy = () => spy(fs, "openSync");
    let opens: ReturnType<typeof createOpenSpy> | undefined;

    const session = await createObserveTuiSession(t, {
      prefix: "observer-reading-",
      providerName: "observe-reading",
      observerMode: "manual",
      prepare: ({ root, base, owner }) => {
        const a = publishReadingRun({ root, base, owner, id: "reader-a", name: "reader-a" });
        const b = publishReadingRun({ root, base, owner, id: "reader-b", name: "reader-b" });
        aLaunch = a.launch;
        bLaunch = b.launch;
        aJournal = a.native;

        a.native.appendMessage({ role: "user", content: "READING_FIXTURE", timestamp: 1 });
        for (let index = 0; index < 56; index++) {
          const marker = `HISTORY_${String(index).padStart(2, "0")}`;
          a.native.appendMessage(
            fauxAssistantMessage(
              `${marker}\n${`${marker} independent history row 雪😀 `.repeat(15)}\n`,
            ),
          );
        }
        const page = (label: string) => `${label}\n${"W".repeat(32768 - label.length - 2)}\n`;
        a.native.appendMessage(
          fauxAssistantMessage(`${page("PAGE_ONE")}${page("PAGE_TWO")}PAGE_THREE\nLATEST_TAIL`),
        );

        b.native.appendMessage({ role: "user", content: "SECOND_READING_FIXTURE", timestamp: 1 });
        b.native.appendMessage(fauxAssistantMessage("OTHER_CHILD_ONLY"));
      },
      beforeInit: () => {
        opens = createOpenSpy();
        syncBuiltinESMExports();
      },
      onAfterRestore: (root) => {
        opens?.restore();
        syncBuiltinESMExports();
        fs.rmSync(root, { recursive: true, force: true });
      },
    });

    assertDefined(aLaunch);
    assertDefined(bLaunch);
    assertDefined(aJournal);
    const a = aLaunch;
    const b = bLaunch;
    const native = aJournal;
    const { terminal, runtime, shown, reconcile, sendCommand } = session;
    const screen = session.screen();
    const journalReads = () =>
      (opens?.getCalls() ?? []).filter((call) => {
        const args: readonly unknown[] = call.args;
        return args[0] === a.sessionFile;
      }).length;

    const overlays = spy(screen, "showOverlay");
    t.after(() => overlays.restore());

    const assertLoading = () => {
      screen.renderNow();
      assert.equal(shown().match(/Loading published content…/g)?.length, 1, shown());
    };
    const activeTranscript = () => {
      const overlay = overlays.lastCall;
      assertDefined(overlay);
      const transcript = components(overlay.args[0]).find(observesNativeProgress);
      assertDefined(transcript);
      return transcript;
    };
    const renderHydrated = () => {
      const transcript = activeTranscript();
      if (transcript.children.some((card) => "ready" in card && card.ready !== true)) {
        return false;
      }
      screen.renderNow();
      return true;
    };
    const resumePendingHistory = async () => {
      terminal.send("z");
      screen.renderNow();
      assert.doesNotMatch(shown(), /Loading published content/);
      terminal.send("z");
      assertLoading();
      const resumed = activeTranscript();
      const version = resumed.version;
      while (resumed.version === version) {
        await setImmediate(undefined, { signal: t.signal });
      }
      screen.renderNow();
    };
    const keyUntil = (key: string, text: string, repeats = 1) => {
      const overlay = overlays.lastCall;
      assertDefined(overlay);
      const transcript = activeTranscript();
      const scroll = components(overlay.args[0]).find(
        (component) => component instanceof ScrollView && component.children.includes(transcript),
      );
      assert.ok(scroll instanceof ScrollView);
      let previous: { version: number; top: number } | undefined;
      return until(
        () => {
          if (!renderHydrated()) {
            return false;
          }
          if (shown().includes(text)) {
            return true;
          }
          if (previous?.version === transcript.version && previous.top === scroll.scrollTop) {
            return false;
          }
          previous = { version: transcript.version, top: scroll.scrollTop };
          for (let index = 0; index < repeats; index++) {
            terminal.send(key);
          }
          return false;
        },
        `keyboard reaches ${text}`,
        shown,
      );
    };

    const command = sendCommand(`/agents ${a.id}`);
    await until(
      () => shown().includes("LATEST_TAIL"),
      "opening starts at the latest content page",
      shown,
    );
    assert.match(shown(), /Content page 3\/3/);
    terminal.send("\x1b[5~");
    await until(
      () => shown().includes("Content page 2/3"),
      "backward content navigation lands at the previous page end",
      shown,
    );
    await keyUntil("\x1b[5~", "PAGE_TWO");
    terminal.send("\x1b[5~");
    await until(
      () => shown().includes("Content page 1/3"),
      "the next backward content navigation preserves its landing",
      shown,
    );
    await keyUntil("\x1b[5~", "PAGE_ONE");
    await keyUntil("\x1b[5~", "HISTORY_45");
    const anchor = shown().match(/HISTORY_\d+/)?.[0];
    assertDefined(anchor);

    terminal.setSize(46);
    await until(
      () => visibleWidth(screen.getScreenLines()[0] ?? "") === 46,
      "reading resizes to 46 columns",
    );
    assert.ok(shown().includes(anchor), "width reflow preserves the observed native entry");

    await keyUntil("\x1b[5~", "HISTORY_00");
    const saved = shown().match(/HISTORY_\d+/)?.[0];
    assertDefined(saved);

    terminal.click(screen, "reader-b");
    assertLoading();
    await until(
      () => shown().includes("OTHER_CHILD_ONLY") && shown().includes("SECOND_READING_FIXTURE"),
      "switching in place at narrow width hydrates only the selected child",
      shown,
    );
    assert.doesNotMatch(shown(), /HISTORY_\d+/);
    assert.doesNotMatch(shown(), /Loading published content/);

    terminal.click(screen, "reader-a");
    await until(
      () => shown().includes(saved),
      "returning in place restores the first child's entry anchor",
      shown,
    );
    assert.doesNotMatch(
      shown(),
      /OTHER_CHILD_ONLY/,
      "late hydration cannot replace the selected child",
    );

    await keyUntil("\x1b[6~", "HISTORY_45");
    assert.match(
      shown(),
      /Reading earlier|New activity below/,
      "forward history does not silently resume live follow",
    );
    terminal.send("\x1b[F");
    await until(
      () => shown().includes("LATEST_TAIL") && shown().includes("Following live"),
      "End returns to the latest page, not an old page of the last message",
      shown,
    );

    terminal.setSize(46, 12);
    await keyUntil("\x1b[A", "Load earlier activity", 25);
    await until(
      () => !shown().includes("Loading published content") && /HISTORY_\d+/.test(shown()),
      "the top overlap card has rendered its published content",
      shown,
      5000,
    );
    const overlap = shown().match(/HISTORY_(\d+)/)?.[1];
    assert.ok(overlap !== undefined && Number(overlap) > 0, shown());

    terminal.setSize(60);
    await until(
      () => visibleWidth(screen.getScreenLines()[0] ?? "") === 60,
      "the frozen reading renders at 60 columns",
    );
    terminal.send("\t");
    await until(
      () => shown().includes("tab read") && shown().includes(`HISTORY_${overlap}`),
      "narrow list focus keeps the frozen reading mounted in split view",
      shown,
    );
    terminal.setSize(120);
    await until(
      () =>
        visibleWidth(screen.getScreenLines()[0] ?? "") === 120 &&
        shown().includes("Load earlier activity") &&
        shown().includes(`HISTORY_${overlap}`),
      "widening keeps the same frozen anchor without changing list focus",
      shown,
    );
    assert.match(shown(), /enter read/);

    terminal.click(screen, "Load earlier activity");
    assertLoading();
    const previous = `HISTORY_${String(Number(overlap) - 1).padStart(2, "0")}`;
    await resumePendingHistory();
    assert.ok(shown().includes(previous), shown());
    await until(
      () => renderHydrated() && shown().includes(previous),
      "zoom pause/resume continues mouse history hydration above a taller-than-viewport overlap card",
      shown,
      5000,
    );
    assert.doesNotMatch(shown(), /Loading published content/);
    const resizedAnchor = shown().match(/HISTORY_\d+/)?.[0];
    assertDefined(resizedAnchor);

    terminal.send("z");
    await until(
      () => shown().includes("Watching") && !shown().includes(resizedAnchor),
      "zoom-roster hides and pauses the frozen reading",
      shown,
    );
    const hiddenReads = journalReads();
    write(path.join(path.dirname(b.sessionFile), "result.json"), {
      id: b.id,
      owner: b.owner,
      status: "stopped",
      endedAt: 1,
    });
    reconcile();
    await until(
      () => shown().includes("reader-b") && shown().includes("cancelled"),
      "the zoomed roster processes the owner's published inventory update",
      shown,
    );
    assert.equal(
      journalReads(),
      hiddenReads,
      "owner updates do not open the hidden reading's native journal",
    );

    terminal.send("z");
    await until(
      () => shown().includes(resizedAnchor),
      "unzooming reveals the reading again preserving its frozen entry",
      shown,
    );
    assert.match(shown(), /Reading earlier|New activity below/);

    terminal.send("\t");
    await keyUntil("\x1b[B", "Load later activity", 25);
    terminal.click(screen, "Load later activity");
    await until(
      () => shown().includes(`HISTORY_${overlap}`) && !shown().includes("Load later activity"),
      "mouse forward history keeps the overlap instead of jumping to the new window's bottom",
      shown,
      5000,
    );
    assert.match(shown(), /Reading earlier|New activity below/);

    await keyUntil("\x1b[A", "Load earlier activity", 25);
    terminal.click(screen, "Load earlier activity");
    assertLoading();
    terminal.send("\x1b[B");
    screen.renderNow();
    assert.doesNotMatch(shown(), /Load earlier activity/);
    assert.match(shown(), /Loading published content/);
    terminal.send("\x1b[<64;80;6M");
    assertLoading();
    assert.match(shown(), /Load earlier activity/);

    terminal.setSize(120, 32);
    terminal.send("\x1b[F");
    await until(() => shown().includes("LATEST_TAIL"), "return to the live end", shown);

    const unavailable = {
      directory: path.join(path.dirname(path.dirname(a.sessionFile)), "foreign-owner"),
      launch: a,
    };
    await rejectUnavailableSelection({
      terminal,
      screen,
      ...unavailable,
      content: "LATEST_TAIL",
      reconcile,
    });
    native.appendMessage(fauxAssistantMessage("AFTER_REJECTED_SELECTION"));
    reconcile();
    await until(
      () => shown().includes("AFTER_REJECTED_SELECTION"),
      "failed selection does not pause hydration of the displayed healthy reading",
      shown,
      5000,
    );

    fs.renameSync(a.sessionFile, `${a.sessionFile}.replaced`);
    fs.copyFileSync(`${a.sessionFile}.replaced`, a.sessionFile);
    reconcile();
    await until(
      () => shown().includes("Native journal was replaced or truncated; reopen this conversation."),
      "a genuine reading failure remains visible",
      shown,
    );
    const failedReads = journalReads();
    publishUnavailable(unavailable);
    reconcile();
    await until(
      () => shown().includes("Issues 1") && shown().includes(path.basename(unavailable.directory)),
      "the failed reading processes another published owner update",
      shown,
    );
    assert.equal(
      journalReads(),
      failedReads,
      "owner updates do not open a genuinely failed reading's journal",
    );
    fs.rmSync(unavailable.directory, { recursive: true });
    reconcile();

    const readerARow = screen
      .getScreenLines()
      .map(stripTerminalSequences)
      .findIndex((line) => (line.split("│")[0] ?? "").includes("reader-a"));
    assert.ok(readerARow >= 0, shown());
    terminal.clickAt(4, readerARow);
    await until(
      () =>
        shown().includes("AFTER_REJECTED_SELECTION") &&
        !shown().includes("Native journal was replaced or truncated"),
      "reopening rebuilds the failed reading instead of resuming its invalid journal",
      shown,
    );
    native.appendMessage(fauxAssistantMessage("AFTER_REOPENED_READING"));
    reconcile();
    await until(
      () => shown().includes("AFTER_REOPENED_READING"),
      "the reopened reading hydrates new published content",
      shown,
    );
    assert.equal(
      runtime.session.isStreaming,
      false,
      "reading and switching never invoke the provider",
    );
    terminal.send("\x1b");
    await command;
  },
);
