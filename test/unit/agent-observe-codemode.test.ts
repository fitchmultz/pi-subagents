import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { test as nodeTest } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ConversationJournal } from "../../src/agent/journal-tail.ts";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { Card } from "../../src/agent/observe-card.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { codemodeRenderers, initTheme, TuiAltScreen } from "../../src/agent/observe-layout.ts";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import {
  isolateObservationSockets,
  observationSocket,
  VirtualTerminal,
  waitUntil,
} from "../support/agent-observe-model.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

function observeOptions() {
  initTheme("dark", false);
  const hostTui = new TuiAltScreen(new VirtualTerminal(90, 32), false);
  hostTui.requestRender = () => undefined;
  return { tui: hostTui, cwd: process.cwd(), hideThinking: false };
}

function plainText(lines: readonly string[]): string {
  return lines.map((line) => stripVTControlCharacters(line)).join("\n");
}

function assertSyntaxHighlighted(lines: readonly string[], snippet: string): void {
  const line = lines.find((entry) => stripVTControlCharacters(entry).includes(snippet));
  assert.ok(line !== undefined, `expected rendered code line containing ${snippet}`);
  const fgCodes = new Set(line.match(/\u001b\[(?:38;[0-9;]+|3[0-7]|9[0-7])m/gu) ?? []);
  assert.ok(
    fgCodes.size >= 2,
    `expected built-in syntax highlighting tokens on ${JSON.stringify(line)}`,
  );
}

nodeTest(
  "saved codemode cards use built-in syntax rendering without fabricating omitted details and keep older host fallback",
  async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "observe-codemode-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const file = path.join(root, "child.jsonl");
    const script = [
      'const label = "hello";',
      "const count = 42;",
      ...Array.from({ length: 10 }, (_, index) => `const step${index} = count + ${index};`),
      "return `${label}:${step9}`;",
    ].join("\n");
    const output = Array.from({ length: 8 }, (_, index) => `SUMMARY_LINE_${index + 1}`).join("\n");

    fs.writeFileSync(
      file,
      [
        { type: "session", id: "codemode-session", version: 3 },
        {
          type: "message",
          id: "call-1",
          parentId: null,
          message: {
            role: "assistant",
            content: [
              { type: "toolCall", id: "tc-saved", name: "codemode", arguments: { code: script } },
            ],
          },
        },
        {
          type: "message",
          id: "res-1",
          parentId: "call-1",
          message: {
            role: "toolResult",
            toolName: "codemode",
            toolCallId: "tc-saved",
            content: [
              { type: "text", text: "Script completed\nWall time 0.4 seconds\nOutput:\n" },
              { type: "text", text: output },
            ],
            details: {
              calls: Array.from({ length: 270 }, (_, index) => ({
                id: `tc-saved/${index}`,
                name: "read",
                args: `{"path":"src/f${index}.ts"}`,
                status: index === 269 ? "error" : "ok",
              })),
              fullOutputPath: `/tmp/${"nested/".repeat(200)}out.txt`,
            },
            isError: false,
          },
        },
      ]
        .map((entry) => JSON.stringify(entry))
        .join("\n") + "\n",
    );

    const journal = new ConversationJournal(file, "codemode-session");
    const resultEntry = journal.entries()[1];
    assert.ok(resultEntry !== undefined);
    const [page, call] = await Promise.all([
      journal.page(resultEntry),
      journal.call("tc-saved", resultEntry.value.id),
    ]);
    assert.ok(call !== undefined);

    const card = new Card(resultEntry.value.id);
    card.selected = true;
    card.publish(page, call["arguments"], observeOptions());

    const collapsed = card.render(90);
    const collapsedPlain = plainText(collapsed);
    assert.match(collapsedPlain, /◉ codemode/u);
    assert.match(collapsedPlain, /SUMMARY_LINE_1/);

    if (codemodeRenderers !== undefined) {
      assertSyntaxHighlighted(collapsed, 'const label = "hello";');
      assert.doesNotMatch(collapsedPlain, /Script completed\nWall time/);
      assert.doesNotMatch(collapsedPlain, /const step9 = count \+ 9;/);
      assert.doesNotMatch(collapsedPlain, /\b256\b|Full output:/);
    } else {
      assert.match(collapsedPlain, /code=/);
      assert.match(collapsedPlain, /Script completed/);
    }

    card.toggle();
    const expandedPlain = plainText(card.render(90));
    assert.match(expandedPlain, /const step9 = count \+ 9;/);
    assert.match(expandedPlain, /SUMMARY_LINE_8/);
  },
);

nodeTest(
  "live codemode preserves syntax presentation, bounded details, and oversize script continuity across journal handoff",
  async (t) => {
    const base = fs.mkdtempSync(
      path.join(process.platform === "android" ? os.tmpdir() : "/tmp", "obs-cm-"),
    );
    t.after(() => fs.rmSync(base, { recursive: true, force: true }));
    isolateObservationSockets(t, base);

    const manager = SessionManager.create(base, base);
    const userId = manager.appendMessage({
      role: "user",
      content: "Inspect repository",
      timestamp: Date.now(),
    });
    const native = await createNativeSessionFixture({
      cwd: base,
      agentDir: base,
      sessionManager: manager,
    });
    t.after(() => native.dispose());
    const sessionFile = native.session.sessionManager.getSessionFile();
    const sessionId = native.session.sessionManager.getSessionId();
    assert.ok(sessionFile !== undefined);

    const script = 'const target = "README.md";\nreturn await tools.read({ path: target });';
    const bigScript = `const prefix = "BIG_START";\n// ${"x".repeat(70_000)}\nreturn "BIG_END_MARKER";`;
    const model = native.faux.getModel();

    const state = new LiveState(
      native.session,
      () => undefined,
      (error) => {
        throw new Error("LiveState failed", { cause: error });
      },
    );
    state.observe(true);
    const dummySocket = new net.Socket();
    t.after(() => dummySocket.destroy());
    const viewer = new Viewer(dummySocket, "detail");

    const identity = { token: "cm-live", rootId: "cm-live", sessionId };
    const incoming = await observationSocket(t, identity.token);
    let loadedCount = 0;
    const transcript = new ObserverTranscript({
      file: sessionFile,
      sessionId,
      cwd: base,
      tui: observeOptions().tui,
      hideThinking: false,
      changed: () => undefined,
      loaded: () => {
        loadedCount += 1;
      },
    });
    t.after(() => transcript.pause());

    let updates = 0;
    const channel = new ObservationChannel(() => {
      updates += 1;
    });
    t.after(() => channel.pause());
    channel.connect(identity);
    const socket = await incoming.promise;

    const flushDelta = async (reason: string) => {
      const raw = viewer.delta(state);
      assert.ok(raw !== undefined, `expected delta for ${reason}`);
      const before = updates;
      writeMessage(socket, JSON.parse(raw));
      await waitUntil(() => updates > before, reason);
    };

    writeMessage(socket, {
      t: "snapshot",
      v: 1,
      generation: identity.token,
      rootId: identity.rootId,
      sessionId,
      seq: 0,
      leafId: userId,
      activity: { phase: "Working", tools: [] },
    });
    await waitUntil(() => channel.current?.connected === true, "observation baseline arrives");
    const client = channel.current;
    assert.ok(client !== undefined);

    const streamingAssistant = {
      role: "assistant" as const,
      content: [
        {
          type: "toolCall" as const,
          id: "tc-live",
          name: "codemode",
          arguments: { code: script },
        },
      ],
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
      stopReason: "toolUse" as const,
      timestamp: Date.now(),
    };
    state.apply({ type: "message_start", message: streamingAssistant });
    await flushDelta("preparing codemode call");
    transcript.sync(client);
    const preparingLines = transcript.render(90);
    assert.match(plainText(preparingLines), /Preparing tool call/);
    if (codemodeRenderers !== undefined) {
      assertSyntaxHighlighted(preparingLines, 'const target = "README.md";');
    }

    state.tool({
      type: "tool_execution_start",
      toolCallId: "tc-live",
      toolName: "codemode",
      args: { code: script },
    });
    await flushDelta("running codemode start");
    transcript.sync(client);
    const runningPlain = plainText(transcript.render(90));
    assert.match(runningPlain, /Running/);
    if (codemodeRenderers !== undefined) {
      assert.notEqual(
        runningPlain.replace(/Running/g, ""),
        plainText(preparingLines).replace(/Preparing tool call/g, ""),
        "starting execution updates native call state once args are complete",
      );
    }

    state.tool({
      type: "tool_execution_update",
      toolCallId: "tc-live",
      toolName: "codemode",
      args: { code: script },
      partialResult: {
        content: [],
        details: {
          calls: [
            {
              id: "tc-live/1",
              name: "read",
              args: '{"path":"PARTIAL_TARGET.md"}',
              status: "running",
            },
          ],
        },
      },
    });
    await flushDelta("live partial nested call");
    transcript.sync(client);
    if (codemodeRenderers !== undefined) {
      assert.match(plainText(transcript.render(90)), /PARTIAL_TARGET\.md/);
    }

    const endedResult = {
      content: [
        { type: "text" as const, text: "Script completed\nWall time 0.2 seconds\nOutput:\n" },
        { type: "text" as const, text: "LIVE_CM_OUTPUT" },
      ],
      details: {
        calls: [
          {
            id: "tc-live/1",
            name: "read",
            args: '{"path":"PARTIAL_TARGET.md"}',
            status: "ok",
            durationMs: 11,
          },
        ],
      },
    };
    state.tool({
      type: "tool_execution_end",
      toolCallId: "tc-live",
      toolName: "codemode",
      result: endedResult,
      isError: false,
    });
    state.tool({
      type: "tool_execution_start",
      toolCallId: "tc-big",
      toolName: "codemode",
      args: { code: bigScript },
    });
    state.tool({
      type: "tool_execution_end",
      toolCallId: "tc-big",
      toolName: "codemode",
      result: {
        content: [
          { type: "text" as const, text: "Script completed\nWall time 0.3 seconds\nOutput:\n" },
          { type: "text" as const, text: "BIG_CM_OUTPUT" },
        ],
        details: { calls: [] },
      },
      isError: false,
    });
    await flushDelta("ended live codemode results");
    transcript.sync(client);
    const endedPlain = plainText(transcript.render(90));
    assert.match(endedPlain, /LIVE_CM_OUTPUT/);
    assert.match(endedPlain, /BIG_CM_OUTPUT/);
    assert.match(endedPlain, /Live preview · not yet saved/);

    const assistantId = native.session.sessionManager.appendMessage({
      ...streamingAssistant,
      content: [
        { type: "toolCall", id: "tc-live", name: "codemode", arguments: { code: script } },
        { type: "toolCall", id: "tc-big", name: "codemode", arguments: { code: bigScript } },
      ],
    });
    const res1Id = native.session.sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "tc-live",
      toolName: "codemode",
      content: endedResult.content,
      details: endedResult.details,
      isError: false,
      timestamp: Date.now(),
    });
    const res2Id = native.session.sessionManager.appendMessage({
      role: "toolResult",
      toolCallId: "tc-big",
      toolName: "codemode",
      content: [
        { type: "text", text: "Script completed\nWall time 0.3 seconds\nOutput:\n" },
        { type: "text", text: "BIG_CM_OUTPUT" },
      ],
      details: { calls: [] },
      isError: false,
      timestamp: Date.now(),
    });

    const beforeSettle = updates;
    writeMessage(socket, {
      t: "delta",
      settled: [
        [1, assistantId, 1, null],
        [2, res1Id, null, "tc-live"],
        [3, res2Id, null, "tc-big"],
      ],
      tools: [],
    });
    await waitUntil(() => updates > beforeSettle, "settlement delta arrives");
    transcript.sync(client);
    await waitUntil(() => loadedCount >= 4, "published codemode cards hydrate");

    const settledLines = transcript.render(90);
    const settledPlain = plainText(settledLines);
    assert.match(settledPlain, /LIVE_CM_OUTPUT/);
    assert.match(settledPlain, /BIG_CM_OUTPUT/);
    assert.doesNotMatch(settledPlain, /Live preview · not yet saved/);
    if (codemodeRenderers !== undefined) {
      assertSyntaxHighlighted(settledLines, 'const target = "README.md";');
    }

    for (const pos of transcript.positions) {
      if (transcript.select(pos.start, Math.max(1, pos.end - pos.start))) {
        transcript.toggle();
      }
    }
    assert.match(plainText(transcript.render(90)), /BIG_END_MARKER/);
  },
);
