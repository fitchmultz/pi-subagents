import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import * as path from "node:path";
import { test } from "node:test";
import {
  fauxAssistantMessage,
  fauxProvider,
  fauxToolCall,
  InMemoryCredentialStore,
} from "@earendil-works/pi-ai";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  defineTool,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { spy } from "sinon";
import { Type } from "typebox";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { ownIdentity } from "../../src/agent/process.ts";
import { write } from "../../src/agent/storage.ts";
import { usageLaunch } from "../support/agent-launch.ts";
import { components, until } from "../support/agent-observe-integration.ts";
import { plainTheme } from "../support/agent-observe-model.ts";
import {
  createObserveTuiSession,
  type ObserveTuiPrepareContext,
} from "../support/agent-observe-tui.ts";
import { assertDefined } from "../support/assertions.ts";

function createTimelineChild({ root, base, owner }: ObserveTuiPrepareContext): SessionManager {
  const id = "timeline-child";
  const dir = path.join(base, id);
  fs.mkdirSync(dir, { recursive: true });
  const child = SessionManager.create(root, dir);
  const file = child.getSessionFile();
  assertDefined(file);
  write(path.join(dir, "launch.json"), {
    ...usageLaunch(file),
    id,
    rootId: id,
    name: id,
    owner,
    sessionId: child.getSessionId(),
  });
  write(path.join(dir, "actor.lock/process.json"), { ...ownIdentity(), token: "timeline" });
  return child;
}

function toggleActivityHeading(transcript: ObserverTranscript): void {
  const heading = transcript.positions.find((row) => row.id.startsWith("activity:"));
  assertDefined(heading);
  transcript.select(heading.start, 1);
  transcript.toggle();
}

for (const compactView of [undefined, true, "hybrid", false] as const) {
  await test(`native /agents opens a saved activity timeline for compactView=${String(compactView)}`, async (t) => {
    let childFile: string | undefined;
    const projections = spy(fs, "createReadStream");
    syncBuiltinESMExports();
    t.after(() => {
      projections.restore();
      syncBuiltinESMExports();
    });
    const session = await createObserveTuiSession(t, {
      prefix: "timeline-",
      providerName: "timeline-fixture",
      observerMode: "manual",
      settingsJson: compactView === undefined ? {} : { compactView },
      prepare: (context) => {
        const child = createTimelineChild(context);
        childFile = child.getSessionFile();
        child.appendMessage({ role: "user", content: "SYNTHETIC_ASSIGNMENT", timestamp: 1 });
        for (const [index, name] of ["bash", "find"].entries()) {
          const call = `tool-${index}`;
          const args =
            index === 0
              ? { command: `printf SHELL_ARGUMENT ${"piece ".repeat(24)}SHELL_END` }
              : { pattern: "scan.fixture", path: "target-folder" };
          child.appendMessage(
            fauxAssistantMessage(
              [
                {
                  type: "toolCall",
                  id: call,
                  name,
                  arguments: args,
                },
              ],
              { stopReason: "toolUse" },
            ),
          );
          child.appendMessage({
            role: "toolResult",
            toolCallId: call,
            toolName: name,
            content: [{ type: "text", text: index === 0 ? "SHELL_OUTPUT" : "FAILED_OUTPUT" }],
            isError: index === 1,
            timestamp: 2 + index,
          });
        }
        child.appendMessage(
          fauxAssistantMessage(`VISIBLE_UPDATE\n\n${"wrapped 雪 word ".repeat(8)}VISIBLE_ANSWER`),
        );
        write(path.join(context.base, "timeline-child", "result.json"), {
          owner: context.owner,
          id: "timeline-child",
          status: "completed",
          endedAt: Date.now(),
        });
      },
    });
    const { terminal, shown } = session;
    const screen = session.screen();
    const waitFor = (label: string) =>
      until(
        () => {
          screen.renderNow();
          return shown().includes(label);
        },
        label,
        shown,
        3000,
      );
    const done = session.sendCommand("/agents timeline-child");
    await waitFor("VISIBLE_ANSWER");
    assert.match(shown(), /Completed · end of transcript/);
    assert.match(shown(), /VISIBLE_UPDATE/);
    if (compactView === false) {
      await waitFor("SHELL_END");
      await waitFor("FAILED_OUTPUT");
      assert.doesNotMatch(shown(), /Activity · 2 calls/);
    } else {
      assertDefined(childFile);
      const bytes = fs.readFileSync(childFile);
      const resultStart = (marker: string) => {
        const offset = bytes.indexOf(marker);
        assert.ok(offset > 0);
        return bytes.lastIndexOf(0x0a, offset) + 1;
      };
      const shellResult = resultStart("SHELL_OUTPUT");
      const findResult = resultStart("FAILED_OUTPUT");
      const projected = () =>
        projections
          .getCalls()
          .filter((call) => call.args[0] === childFile)
          .map(({ args: [, options] }) =>
            typeof options === "object" ? options.start : undefined,
          );
      const assertClosedTools = () => {
        assert.match(shown(), /▸ bash printf SHELL_ARGUMENT/);
        assert.match(shown(), /▸ find target-folder · failed/);
        assert.doesNotMatch(shown(), /SHELL_END|SHELL_OUTPUT|FAILED_OUTPUT/);
        assert.equal(projected().length, 2, "only the assignment and answer pages were projected");
        assert.ok(!projected().includes(shellResult) && !projected().includes(findResult));
      };
      assert.match(shown(), /◉ ▾ Activity · 2 calls · 1 failed/);
      assertClosedTools();
      terminal.send("\r");
      await waitFor("▸ Activity");
      assert.doesNotMatch(shown(), /▸ bash|▸ find/);
      terminal.send("\x0f");
      await waitFor("▾ Activity");
      assertClosedTools();
      const row = session.lines().findIndex((line) => line.includes("▸ find"));
      assert.ok(row >= 0);
      const col = visibleWidth(session.lines()[row]?.split("▸ find")[0] ?? "") + 1;
      screen.setCopyOnSelect(false);
      terminal.send(`\x1b[<0;${col};${row + 1}M`);
      terminal.send(`\x1b[<32;${col + 5};${row + 1}M`);
      terminal.send(`\x1b[<0;${col + 5};${row + 1}m`);
      assert.equal(screen.hasActiveSelection(), true, "drag selects text without opening tool");
      await waitFor("Reading earlier");
      assert.doesNotMatch(shown(), /FAILED_OUTPUT/);
      screen.resetTextSelection();
      terminal.send("\x1b[B");
      terminal.send("\r");
      await waitFor("SHELL_END");
      await waitFor("SHELL_OUTPUT");
      assert.ok(projected().includes(shellResult), "opening bash projects its result");
      assert.ok(!projected().includes(findResult), "the unopened find result is still unread");
      assert.match(shown(), /VISIBLE_ANSWER/);
      terminal.send("\x0f");
      await waitFor("▸ bash");
      terminal.click(screen, "▸ find");
      await waitFor("FAILED_OUTPUT");
      assert.ok(projected().includes(findResult), "opening find projects its result");
      terminal.send("\x0f");
      await waitFor("▸ find");
      assert.doesNotMatch(shown(), /SHELL_OUTPUT|FAILED_OUTPUT/);
      terminal.click(screen, "▾ Activity");
      await waitFor("▸ Activity");
      assert.doesNotMatch(shown(), /▸ bash|▸ find|SHELL_OUTPUT/);
      terminal.click(screen, "▸ Activity");
      await waitFor("▸ find");
      assert.doesNotMatch(shown(), /SHELL_OUTPUT|FAILED_OUTPUT/);
    }
    terminal.send("\x1b");
    await done;
  });
}

await test("compact /agents retains calls with no result at a native tool-batch cutoff", async (t) => {
  let child: SessionManager | undefined;
  const observer = await createObserveTuiSession(t, {
    prefix: "timeline-cutoff-",
    providerName: "timeline-cutoff-observer",
    observerMode: "manual",
    prepare: (context) => {
      child = createTimelineChild(context);
    },
  });
  assertDefined(child);
  const file = child.getSessionFile();
  assertDefined(file);
  const faux = fauxProvider({ provider: "timeline-cutoff", models: [{ id: "tool-batch" }] });
  const modelRuntime = await ModelRuntime.create({
    credentials: new InMemoryCredentialStore(),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  faux.setResponses([
    fauxAssistantMessage(
      [
        fauxToolCall("cutoff_gate", { path: "returned-target" }, { id: "returned-call" }),
        fauxToolCall("cutoff_gate", { path: "unreturned-target" }, { id: "unreturned-call" }),
      ],
      { stopReason: "toolUse" },
    ),
    fauxAssistantMessage("CUTOFF_BATCH_FINISHED"),
  ]);
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const services = await createAgentSessionServices({
    cwd: observer.root,
    agentDir: observer.agentDir,
    modelRuntime,
    settingsManager: SettingsManager.inMemory(),
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noContextFiles: true,
      noThemes: true,
      noPromptTemplates: true,
    },
  });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: child,
    model: faux.getModel(),
    customTools: [
      defineTool({
        name: "cutoff_gate",
        label: "Cutoff gate",
        description: "Pause the second tool in a native sequential batch.",
        parameters: Type.Object({ path: Type.String() }),
        executionMode: "sequential",
        async execute(id) {
          if (id === "unreturned-call") {
            started.resolve(undefined);
            await release.promise;
          }
          return { content: [{ type: "text", text: `${id} output` }], details: undefined };
        },
      }),
    ],
  });
  await session.bindExtensions({ mode: "print" });
  const prompt = session.prompt("FIXTURE_TOOL_BATCH");
  const { terminal, shown } = observer;
  const screen = observer.screen();
  t.after(async () => {
    release.resolve(undefined);
    terminal.send("\x1b");
    try {
      await prompt;
    } finally {
      await Promise.try(session.dispose.bind(session));
    }
  });
  await Promise.race([started.promise, prompt]);
  const published = SessionManager.open(file).getBranch();
  const cutoff = published.at(-1);
  assertDefined(cutoff);
  assert.ok(cutoff.type === "message" && cutoff.message.role === "toolResult");
  assert.equal(cutoff.message.toolCallId, "returned-call");
  const assistant = published.at(-2);
  assert.ok(assistant?.type === "message" && assistant.message.role === "assistant");
  assert.deepEqual(
    assistant.message.content.map((part) => part.type === "toolCall" && part.id),
    ["returned-call", "unreturned-call"],
  );

  const reads = spy(fs, "createReadStream");
  syncBuiltinESMExports();
  t.after(() => {
    reads.restore();
    syncBuiltinESMExports();
  });
  const waitFor = (label: string) =>
    until(
      () => {
        screen.renderNow();
        return shown().includes(label);
      },
      label,
      shown,
      3000,
    );
  const done = observer.sendCommand("/agents timeline-child");
  await waitFor("FIXTURE_TOOL_BATCH");
  assert.match(shown(), /▾ Activity · 2 calls · 1 without result/);
  await waitFor("cutoff_gate unreturned-target · no result");
  assert.match(shown(), /▸ cutoff_gate returned-target/);
  assert.doesNotMatch(
    shown(),
    /[▸▾] cutoff_gate unreturned-target|Activity[^\n]*(?: running| saving)|returned-call output/,
  );
  terminal.click(screen, "cutoff_gate unreturned-target");
  screen.renderNow();
  assert.match(shown(), /cutoff_gate unreturned-target · no result/);
  assert.doesNotMatch(shown(), /Loading published content/);
  const projected = new Set(
    reads
      .getCalls()
      .filter((call) => call.args[0] === file)
      .map(({ args: [, options] }) => (typeof options === "object" ? options.start : undefined)),
  );
  const bytes = fs.readFileSync(file);
  const toolRecord = bytes.lastIndexOf(0x0a, bytes.indexOf('"returned-call"')) + 1;
  assert.ok(toolRecord > 0 && projected.size > 0);
  assert.ok(
    [...projected].every((start) => start !== undefined && start < toolRecord),
    `visible tool rows did not hydrate the calls or result: ${[...projected].join(", ")} before ${toolRecord}`,
  );
  terminal.send("\x1b");
  await done;

  release.resolve(undefined);
  await prompt;
  assert.ok(
    SessionManager.open(file)
      .getBranch()
      .some(
        (entry) =>
          entry.type === "message" &&
          entry.message.role === "toolResult" &&
          entry.message.toolCallId === "unreturned-call",
      ),
  );
  let pinned: Pick<typeof cutoff, "id" | "timestamp"> | undefined = cutoff;
  const transcript = new ObserverTranscript({
    file,
    sessionId: child.getSessionId(),
    cwd: observer.root,
    tui: screen,
    hideThinking: false,
    compactTheme: plainTheme,
    readEnd: () =>
      pinned === undefined
        ? undefined
        : { entryId: pinned.id, before: Date.parse(pinned.timestamp) },
    changed: () => undefined,
    loaded: () => undefined,
  });
  t.after(() => transcript.pause());
  transcript.sync();
  const historical = transcript.render(96).join("\n");
  assert.match(historical, /cutoff_gate unreturned-target · no result/);
  assert.match(historical, /Activity · 2 calls · 1 without result/);
  assert.doesNotMatch(historical, /running|saving|CUTOFF_BATCH_FINISHED/);
  pinned = assistant;
  transcript.sync();
  const beforeAnyResult = transcript.render(96).join("\n");
  assert.match(beforeAnyResult, /Activity · 2 calls · 2 without result/);
  assert.match(beforeAnyResult, /cutoff_gate returned-target · no result/);
  toggleActivityHeading(transcript);
  assert.match(transcript.render(96).join("\n"), /▸ Activity · 2 calls · 2 without result/);
  pinned = undefined;
  transcript.sync();
  await until(() => transcript.firstLoading === undefined, "current native transcript hydrates");
  const delivered = transcript.render(96).join("\n");
  assert.match(delivered, /▸ Activity · 2 calls *$/m);
  assert.doesNotMatch(
    delivered,
    /cutoff_gate|without result|no result|running|saving|unreturned-call output/,
  );
  toggleActivityHeading(transcript);
  const current = transcript.render(96).join("\n");
  assert.match(current, /▾ Activity · 2 calls/);
  assert.equal(current.match(/cutoff_gate unreturned-target/g)?.length, 1);
  assert.match(current, /CUTOFF_BATCH_FINISHED/);
  assert.doesNotMatch(current, /without result|no result|running|saving/);

  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("cutoff_gate", { path: "failed-batch-target" }), {
      stopReason: "toolUse",
    }),
  ]);
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "tool_execution_start") {
      throw new Error("FIXTURE_BATCH_FAILED");
    }
  });
  try {
    await session.prompt("FIXTURE_FAILED_BATCH");
  } finally {
    unsubscribe();
  }
  const failure = SessionManager.open(file).getBranch().at(-1);
  assert.ok(failure?.type === "message" && failure.message.role === "assistant");
  assert.equal(failure.message.errorMessage, "FIXTURE_BATCH_FAILED");
  transcript.sync();
  await until(() => transcript.firstLoading === undefined, "native batch error hydrates");
  const failed = transcript.render(96).join("\n");
  assert.match(failed, /cutoff_gate failed-batch-target · no result/);
  assert.match(failed, /FIXTURE_BATCH_FAILED/);
});

await test("a pointer scroll wins while an expanded saved tool is still loading", async (t) => {
  const gate = Promise.withResolvers<undefined>();
  let started = false;
  let tool: string | undefined;
  const session = await createObserveTuiSession(t, {
    prefix: "timeline-wheel-",
    providerName: "timeline-wheel",
    observerMode: "manual",
    prepare: (context) => {
      const child = createTimelineChild(context);
      for (let i = 0; i < 30; i++) {
        child.appendMessage(fauxAssistantMessage(`WHEEL_ROW_${i.toString().padStart(2, "0")}`));
      }
      tool = child.appendMessage({
        role: "toolResult",
        toolCallId: "late",
        toolName: "bash",
        content: [{ type: "text", text: "SAVED_TOOL_CONTENT" }],
        isError: false,
        timestamp: 1,
      });
      child.appendMessage(fauxAssistantMessage("WHEEL_ANSWER"));
    },
    onBeforeDispose: () => {
      gate.resolve(undefined);
    },
  });
  const { terminal, shown } = session;
  const screen = session.screen();
  const overlays = spy(screen, "showOverlay");
  t.after(() => overlays.restore());
  const waitFor = (text: string) =>
    until(
      () => {
        screen.renderNow();
        return shown().includes(text);
      },
      text,
      shown,
      3000,
    );
  const done = session.sendCommand("/agents timeline-child");
  await waitFor("WHEEL_ROW_20");
  assert.ok(overlays.called);
  const overlay = overlays.lastCall.args[0];
  const transcript = components(overlay).find(
    (component) => component instanceof ObserverTranscript,
  );
  assertDefined(transcript);
  await until(
    () => transcript.firstLoading === undefined,
    "visible saved messages project before scrolling",
  );
  const page = transcript.journal.page.bind(transcript.journal);
  t.mock.method(transcript.journal, "page", async (...args: Parameters<typeof page>) => {
    if (args[0].value.id === tool) {
      started = true;
      await gate.promise;
    }
    return page(...args);
  });
  await waitFor("▸ bash");
  terminal.click(screen, "▸ bash");
  await until(() => started, "the opened tool is waiting at the journal page read");
  await waitFor("Loading published content");
  const marker = shown().match(/WHEEL_ROW_\d\d/)?.[0];
  assertDefined(marker);
  const markerRow = () => session.lines().findIndex((line) => line.includes(marker));
  const before = markerRow();
  assert.ok(before >= 0);
  const row = session.lines().findIndex((line) => line.includes("▾ bash"));
  assert.ok(row >= 0);
  terminal.send(`\x1b[<64;55;${row + 1}M`);
  await until(
    () => {
      screen.renderNow();
      return markerRow() > before && shown().includes("Loading published content");
    },
    "the wheel moves the viewport before the saved tool's actual read",
    shown,
    1500,
  );
  screen.renderNow();
  assert.ok(markerRow() > before, "redrawing the pending tool does not snap back");
  gate.resolve(undefined);
  terminal.send("\x1b");
  await done;
});

await test("compact journal pages keep the overlap when a page ends on an invisible call", async (t) => {
  let child: SessionManager | undefined;
  const entries: string[] = [];
  const session = await createObserveTuiSession(t, {
    prefix: "timeline-overlap-",
    providerName: "timeline-overlap",
    observerMode: "manual",
    prepare: (context) => {
      child = createTimelineChild(context);
      for (let i = 0; i < 124; i++) {
        if (i === 54 || i === 78) {
          entries.push(
            child.appendMessage(
              fauxAssistantMessage(
                [
                  {
                    type: "toolCall",
                    id: `call-${i}`,
                    name: "bash",
                    arguments: { command: "printf fixture" },
                  },
                ],
                { stopReason: "toolUse" },
              ),
            ),
          );
        } else if (i === 55 || i === 79) {
          entries.push(
            child.appendMessage({
              role: "toolResult",
              toolCallId: `call-${i - 1}`,
              toolName: "bash",
              content: [{ type: "text", text: "HIDDEN_RESULT" }],
              isError: false,
              timestamp: i,
            }),
          );
        } else {
          entries.push(child.appendMessage(fauxAssistantMessage(`PAGE_ROW_${i}`)));
        }
      }
    },
  });
  assertDefined(child);
  const file = child.getSessionFile();
  assertDefined(file);
  const transcript = new ObserverTranscript({
    file,
    sessionId: child.getSessionId(),
    cwd: session.root,
    tui: session.screen(),
    hideThinking: false,
    compactTheme: plainTheme,
    changed: () => undefined,
    loaded: () => undefined,
  });
  t.after(() => transcript.pause());
  transcript.sync();
  assert.equal(transcript.history(-1), entries[100]);
  await until(() => transcript.firstLoading === undefined, "page with the later Activity hydrates");
  const frame = () => transcript.render(96).join("\n");
  assert.match(frame(), /▾ Activity · 1 call/);
  assert.ok(transcript.positions.some((row) => row.id === entries[79]));
  toggleActivityHeading(transcript);
  assert.match(frame(), /▸ Activity · 1 call/);
  assert.equal(transcript.history(-1), entries[77]);
  assert.match(frame(), /▾ Activity · 1 call/, "the distinct earlier group starts open");
  assert.ok(transcript.positions.some((row) => row.id === entries[55]));
  assert.ok(!transcript.positions.some((row) => row.id === entries[79]));
  assert.equal(transcript.history(1), entries[77]);
  assert.match(frame(), /▸ Activity · 1 call/, "the later group stays closed after remount");
  assert.ok(!transcript.positions.some((row) => row.id === entries[79]));

  toggleActivityHeading(transcript);
  assert.equal(transcript.history(-1), entries[77]);
  assert.equal(transcript.history(1), entries[77]);
  const reopened = frame();
  assert.match(reopened, /▾ Activity · 1 call/, "a manual reopen also survives remount");
  assert.ok(transcript.positions.some((row) => row.id === entries[79]));
  assert.doesNotMatch(reopened, /HIDDEN_RESULT/);

  for (let i = 0; i < 4; i++) {
    assert.notEqual(transcript.history(-1), undefined);
  }
  assert.equal(transcript.history(-1), undefined);
  for (let i = 0; i < 3; i++) {
    assert.notEqual(transcript.history(1), undefined);
  }
  const overlap = transcript.history(1);
  assert.equal(overlap, entries[77]);
  await until(() => transcript.firstLoading === undefined, "published overlap hydrates");
  assert.ok(transcript.render(96).some((line) => line.includes("PAGE_ROW_77")));
  assert.notEqual(transcript.history(1), undefined);
  assert.equal(transcript.history(1), undefined);
  await until(() => transcript.firstLoading === undefined, "published tail hydrates");
  assert.ok(transcript.render(96).some((line) => line.includes("PAGE_ROW_123")));

  const batch = Array.from({ length: 30 }, (_, index) =>
    fauxToolCall("read", { path: `bulk-${index + 1}.txt` }, { id: `bulk-${index + 1}` }),
  );
  child.appendMessage(fauxAssistantMessage(batch, { stopReason: "toolUse" }));
  const results: string[] = [];
  for (const { id } of batch) {
    results.push(
      child.appendMessage({
        role: "toolResult",
        toolCallId: id,
        toolName: "read",
        content: [{ type: "text", text: "BULK_RESULT" }],
        isError: false,
        timestamp: 1,
      }),
    );
  }
  transcript.sync();
  assert.match(frame(), /▾ Activity · 24 calls/);
  toggleActivityHeading(transcript);
  assert.match(frame(), /▸ Activity · 24 calls/);

  assert.equal(transcript.history(-1), results[6], "only the seventh call overlaps both pages");
  assert.match(frame(), /▸ Activity · 7 calls/);
  toggleActivityHeading(transcript);
  assert.match(frame(), /▾ Activity · 7 calls/);
  assert.notEqual(transcript.history(-1), undefined);
  assert.doesNotMatch(frame(), /bulk-\d+\.txt/);

  transcript.latest();
  transcript.sync();
  const latest = frame();
  assert.match(latest, /▾ Activity · 24 calls/, "reopening an overlapping slice reopens the group");
  assert.match(latest, /▸ read bulk-30\.txt/);
  assert.doesNotMatch(latest, /BULK_RESULT/);
});
