import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import { stripVTControlCharacters } from "node:util";
import {
  CustomMessageComponent,
  DefaultResourceLoader,
  initTheme,
  keyHint,
  keyText,
  SessionManager,
  SettingsManager,
  ToolExecutionComponent,
  type ExtensionAPI,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import { TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import extension from "../../src/index.ts";
import { ConversationJournal } from "../../src/agent/journal-tail.ts";
import { LiveState } from "../../src/agent/observation-state.ts";
import { Viewer } from "../../src/agent/observation-view.ts";
import { Card } from "../../src/agent/observe-card.ts";
import { ObservationChannel } from "../../src/agent/observe-client.ts";
import { initTheme as initObserveTheme } from "../../src/agent/observe-layout.ts";
import { ObserverTranscript } from "../../src/agent/observe-transcript.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";
import { writeMessage } from "../../src/pi-intercom/broker/framing.ts";
import { acceptedSendReceipt, missingLocalTarget } from "../../src/pi-intercom/outbound-results.ts";
import { renderCompactResult, renderIntercomCall } from "../../src/shared/compact-cards.ts";
import {
  fixture,
  isolateObservationSockets,
  observationSocket,
  VirtualTerminal,
  waitUntil,
} from "../support/agent-observe-model.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const SYNTHETIC_PEER_ID = "pi-1234567890abcdef1234567890abcdef";
const SYNTHETIC_UUID = "01234567-89ab-7cde-8fed-0123456789ab";

type CallRenderContext = Parameters<typeof renderIntercomCall>[2];

const localDevices = {
  destination: (to: string) => ({ kind: "local" as const, name: to.trim(), suffix: "" }),
};

function loadDarkTheme(): Theme {
  initTheme("dark", false);
  let activeTheme: Theme | undefined;
  const probe = new CustomMessageComponent(
    { role: "custom", customType: "probe", content: "probe", display: true, timestamp: 1 },
    (_message, _options, theme) => {
      activeTheme = theme;
      return;
    },
  );
  assert.ok(probe.render(80).length > 0);
  assert.ok(activeTheme !== undefined);
  return activeTheme;
}

const darkTheme: Theme = loadDarkTheme();

function plainLines(lines: readonly string[]): string[] {
  return lines.map((line) => stripVTControlCharacters(line));
}

function renderContext(overrides: Partial<CallRenderContext> = {}): CallRenderContext {
  return {
    args: {},
    toolCallId: "call-1",
    invalidate: () => undefined,
    lastComponent: undefined,
    state: {},
    cwd: process.cwd(),
    executionStarted: false,
    argsComplete: false,
    isPartial: false,
    expanded: false,
    showImages: false,
    isError: false,
    durationMs: undefined,
    outputPad: 1,
    keyHint,
    keyText,
    ...overrides,
  };
}

function makeObserveOptions() {
  initObserveTheme("dark", false);
  const hostTui = new TuiAltScreen(new VirtualTerminal(67, 29), false);
  hostTui.requestRender = () => undefined;
  return { tui: hostTui, cwd: process.cwd(), hideThinking: false };
}

nodeDescribe("intercom tool card rendering", () => {
  nodeIt(
    "renders compact send header, message preview, and structured Sent/Queued receipts on narrow widths",
    () => {
      const args = {
        action: "send",
        to: SYNTHETIC_PEER_ID,
        exact: true,
        message:
          "Parent assigned me to inspect the cold-start query path and confirm zero regressions.",
      };
      const sent = acceptedSendReceipt(
        SYNTHETIC_PEER_ID,
        { id: "deadbeef12345678", accepted: true, delivered: true },
        SYNTHETIC_PEER_ID,
        localDevices,
      );

      const callCollapsed = plainLines(
        renderIntercomCall(args, darkTheme, renderContext({ args })).render(66),
      );
      assert.equal(callCollapsed[0], "intercom send → pi-12345678…");
      assert.equal(callCollapsed.length, 3);
      assert.match(callCollapsed.slice(1).join(" "), /Parent assigned me to inspect/);
      assert.doesNotMatch(callCollapsed.join("\n"), /exact|action=|1234567890abcdef/);

      const resultCollapsed = plainLines(
        renderCompactResult(
          { content: [...sent.content], details: sent.details },
          { expanded: false, isPartial: false },
          darkTheme,
          renderContext({ args }),
        ).render(66),
      );
      assert.equal(resultCollapsed.length, 1);
      assert.match(resultCollapsed[0] ?? "", /^Sent · /);
      assert.doesNotMatch(resultCollapsed[0] ?? "", /1234567890abcdef|deadbeef/);

      const queued = acceptedSendReceipt(
        SYNTHETIC_PEER_ID,
        { id: "55aa66bb77cc88dd", accepted: true, delivered: false, queued: true, reason: "busy" },
        SYNTHETIC_PEER_ID,
        localDevices,
      );
      const queuedCollapsed = plainLines(
        renderCompactResult(
          { content: [...queued.content], details: queued.details },
          { expanded: false, isPartial: false },
          darkTheme,
          renderContext({ args }),
        ).render(66),
      );
      assert.match(queuedCollapsed[0] ?? "", /^Queued · /);

      const callExpanded = plainLines(
        renderIntercomCall(args, darkTheme, renderContext({ args, expanded: true })).render(66),
      ).join("\n");
      assert.match(callExpanded, /to: pi-1234567890abcdef1234567890abcdef/);
      assert.match(callExpanded, /exact: true/);
      assert.match(callExpanded, /zero regressions/);

      const resultExpanded = plainLines(
        renderCompactResult(
          { content: [...sent.content], details: sent.details },
          { expanded: true, isPartial: false },
          darkTheme,
          renderContext({ args, expanded: true }),
        ).render(66),
      ).join("\n");
      assert.match(
        resultExpanded,
        /Message sent to pi-1234567890abcdef1234567890abcdef \(deadbeef\)/,
      );
    },
  );

  nodeIt(
    "keeps error sends, batches, attachments, names, and list/last/status/claim truthful",
    () => {
      const failed = missingLocalTarget(SYNTHETIC_UUID);
      const failArgs = {
        action: "send",
        to: SYNTHETIC_UUID,
        exact: true,
        message: "Check deployment health.",
      };
      const failResult = plainLines(
        renderCompactResult(
          { content: [...failed.content], details: failed.details },
          { expanded: false, isPartial: false },
          darkTheme,
          renderContext({ args: failArgs, isError: true }),
        ).render(66),
      ).join("\n");
      assert.doesNotMatch(failResult, /^Sent ·|^Queued ·/);
      assert.match(failResult, /was not sent:\s+connected session not found/);

      const batchArgs = {
        action: "send",
        to: [
          "pi-11112222333344445555666677778888",
          "pi-11112222aaaabbbbccccddddeeeeffff",
          "peer-gamma@studio",
        ],
        message: "Sync up.",
        attachments: [{ type: "snippet", name: "patch.ts", content: "export const ok = true;" }],
      };
      const batchHeader = plainLines(
        renderIntercomCall(batchArgs, darkTheme, renderContext({ args: batchArgs })).render(66),
      )[0];
      assert.equal(batchHeader, "intercom send → 3 peers · 1 attachment · pi-11112222…");

      const longBatchArgs = {
        action: "send",
        to: [
          "very-long-workspace-session-alias-name-that-would-overflow",
          "peer-beta",
          "peer-gamma",
        ],
        message: "Sync up.",
        attachments: [{ type: "snippet", name: "patch.ts", content: "export const ok = true;" }],
      };
      const narrowBatchHeader = plainLines(
        renderIntercomCall(longBatchArgs, darkTheme, renderContext({ args: longBatchArgs })).render(
          40,
        ),
      )[0];
      assert.equal(narrowBatchHeader, "intercom send → 3 peers · 1 attachment");

      // Exact boundary sweep: width 23 fits "intercom send → 3 peers" with 0 cols left for attachments.
      const batchHeaderAt23 = plainLines(
        renderIntercomCall(longBatchArgs, darkTheme, renderContext({ args: longBatchArgs })).render(
          23,
        ),
      )[0];
      assert.equal(batchHeaderAt23, "intercom send → 3 peers");
      assert.equal(visibleWidth(batchHeaderAt23), 23);

      const sweepCases = [
        longBatchArgs,
        { action: "send", to: ["peer-a", "peer-b", "peer-c"], message: "No attachments." },
        {
          action: "send",
          to: "very-long-workspace-session-alias-name-that-would-overflow",
          message: "Check file.",
          attachments: [{ type: "file", name: "spec.md", content: "# Spec" }],
        },
        { action: "list", device: "studio", scope: "project", children: true },
        { action: "status", scope: "project" },
        { action: "claim", message: "" },
      ];
      for (const sample of sweepCases) {
        const component = renderIntercomCall(sample, darkTheme, renderContext({ args: sample }));
        for (let width = 1; width <= 80; width += 1) {
          const lines = component.render(width);
          for (const line of lines) {
            assert.ok(
              visibleWidth(line) <= width,
              `overflow at width ${width} for ${JSON.stringify(sample)}: ${stripVTControlCharacters(line)}`,
            );
            assert.doesNotMatch(line, /\u001b\[0?m/);
          }
        }
      }

      const longSingleArgs = {
        action: "send",
        to: "very-long-workspace-session-alias-name-that-would-overflow",
        message: "Check file.",
        attachments: [{ type: "file", name: "spec.md", content: "# Spec" }],
      };
      const narrowSingleHeader = plainLines(
        renderIntercomCall(
          longSingleArgs,
          darkTheme,
          renderContext({ args: longSingleArgs }),
        ).render(42),
      )[0];
      assert.ok(visibleWidth(narrowSingleHeader ?? "") <= 42);
      assert.match(narrowSingleHeader ?? "", /1 attachment$/);
      assert.match(narrowSingleHeader ?? "", /^intercom send → very/);

      const aliasSent = acceptedSendReceipt(
        "worker-alias",
        { id: "deadbeef12345678", accepted: true, delivered: true },
        SYNTHETIC_PEER_ID,
        localDevices,
      );
      const aliasCollapsed = plainLines(
        renderCompactResult(
          { content: [...aliasSent.content], details: aliasSent.details },
          { expanded: false, isPartial: false },
          darkTheme,
          renderContext({ args: { action: "send", to: "worker-alias", message: "Hi" } }),
        ).render(66),
      );
      assert.match(aliasCollapsed[0] ?? "", /^Sent → pi-12345678… · /);

      const batchExpanded = plainLines(
        renderIntercomCall(
          batchArgs,
          darkTheme,
          renderContext({ args: batchArgs, expanded: true }),
        ).render(80),
      ).join("\n");
      assert.match(batchExpanded, /pi-11112222333344445555666677778888/);
      assert.match(batchExpanded, /pi-11112222aaaabbbbccccddddeeeeffff/);
      assert.match(batchExpanded, /peer-gamma@studio/);
      assert.match(batchExpanded, /export const ok = true;/);

      assert.equal(
        plainLines(
          renderIntercomCall(
            { action: "send", to: "peer-alpha@macbook", message: "Hi" },
            darkTheme,
            renderContext(),
          ).render(66),
        )[0],
        "intercom send → peer-alpha@macbook",
      );
      assert.equal(
        plainLines(
          renderIntercomCall(
            { action: "send", to: `${SYNTHETIC_PEER_ID}@studio`, message: "Hi" },
            darkTheme,
            renderContext(),
          ).render(66),
        )[0],
        "intercom send → pi-12345678…@studio",
      );
      assert.equal(
        plainLines(
          renderIntercomCall(
            { action: "list", device: "studio", scope: "project", children: true },
            darkTheme,
            renderContext(),
          ).render(66),
        )[0],
        "intercom list @studio · project · +children",
      );
      assert.equal(
        plainLines(
          renderIntercomCall(
            { action: "last", to: "peer-alpha" },
            darkTheme,
            renderContext(),
          ).render(66),
        )[0],
        "intercom last ← peer-alpha",
      );
      assert.equal(
        plainLines(
          renderIntercomCall({ action: "claim", message: "" }, darkTheme, renderContext()).render(
            66,
          ),
        )[0],
        "intercom claim · clear",
      );

      const peerListResult = plainLines(
        renderCompactResult(
          {
            content: [{ type: "text", text: "full roster" }],
            details: { peerListPreview: { count: 2, rows: ["peer-a · idle", "peer-b · busy"] } },
          },
          { expanded: false, isPartial: false },
          darkTheme,
          renderContext({ args: { action: "list" } }),
        ).render(66),
      ).join("\n");
      assert.match(peerListResult, /2 peers listed/);
      assert.match(peerListResult, /peer-a · idle/);
    },
  );

  nodeIt(
    "preserves all raw arguments in static HTML export calls and handles narrow Unicode/ANSI safely",
    async (t) => {
      const args = {
        action: "send",
        to: SYNTHETIC_PEER_ID,
        exact: true,
        message: "Line one\nLine two\nLine three",
        unknownField: "keep-me",
      };
      const officialExportCall = plainLines(
        renderIntercomCall(
          args,
          darkTheme,
          renderContext({
            args,
            expanded: false,
            lastComponent: undefined,
            executionStarted: true,
            argsComplete: true,
            isPartial: true,
          }),
        ).render(80),
      ).join("\n");
      assert.match(officialExportCall, /pi-1234567890abcdef1234567890abcdef/);
      assert.match(officialExportCall, /Line three/);
      assert.match(officialExportCall, /unknownField: keep-me/);

      const dirtyArgs = {
        action: "send",
        to: "\u001b[31mpeer-🚀-日本語\u001b[0m",
        message: "\u001b[32m漢字テスト👨‍👩‍👧‍👦\u001b[0m\u0007\u0008\u009b " + "あ".repeat(40),
        ["bad\u0007\u0008key\u009b"]: "val\u0007\u0008\u009b",
      };
      for (const width of [20, 40, 66]) {
        const styledLines = renderIntercomCall(
          dirtyArgs,
          darkTheme,
          renderContext({ args: dirtyArgs }),
        ).render(width);
        for (const line of styledLines) {
          assert.ok(visibleWidth(line) <= width, `width ${width} exceeded: ${line}`);
          assert.doesNotMatch(line, /\u001b\[0?m/);
          assert.doesNotMatch(
            stripVTControlCharacters(line),
            /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/,
          );
        }
      }

      const expandedDirty = plainLines(
        renderIntercomCall(
          dirtyArgs,
          darkTheme,
          renderContext({ args: dirtyArgs, expanded: true }),
        ).render(80),
      ).join("\n");
      assert.doesNotMatch(expandedDirty, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/);
      assert.match(expandedDirty, /bad key: val/);

      // Early fallback before session_start also strips BEL/BS/C1 controls from keys, args, and results.
      let fallbackChecked = false;
      const loader = new DefaultResourceLoader({
        cwd: process.cwd(),
        agentDir: getPiAgentDir(),
        settingsManager: SettingsManager.inMemory(),
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        extensionFactories: [
          (pi: ExtensionAPI) => {
            const registerTool = t.mock.method(pi, "registerTool");
            extension(pi);
            const intercomTool = registerTool.mock.calls
              .map(({ arguments: [tool] }) => tool)
              .find((tool) => tool.name === "intercom");
            assert.ok(intercomTool?.renderCall !== undefined);
            assert.ok(intercomTool.renderResult !== undefined);
            const fallbackCall = plainLines(
              intercomTool
                .renderCall(dirtyArgs, darkTheme, renderContext({ args: dirtyArgs }))
                .render(66),
            ).join("\n");
            assert.doesNotMatch(
              fallbackCall,
              /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/,
            );
            const fallbackResult = plainLines(
              intercomTool
                .renderResult(
                  { content: [{ type: "text", text: "ok\u0007\u0008\u009bdone" }], details: {} },
                  { expanded: false, isPartial: false },
                  darkTheme,
                  renderContext(),
                )
                .render(66),
            ).join("\n");
            assert.doesNotMatch(
              fallbackResult,
              /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/,
            );
            fallbackChecked = true;
          },
        ],
      });
      await loader.reload();
      assert.equal(fallbackChecked, true);
    },
  );

  nodeIt(
    "delivers structured send receipts through both ConversationJournal.page() and live observe-card handoffs without leaking unrelated details",
    async () => {
      const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "intercom-card-journal-"));
      try {
        const journalFile = path.join(tempDir, "session.jsonl");
        const sent = acceptedSendReceipt(
          SYNTHETIC_PEER_ID,
          { id: "deadbeef12345678", accepted: true, delivered: true },
          SYNTHETIC_PEER_ID,
          localDevices,
        );
        const sendArgs = {
          action: "send",
          to: SYNTHETIC_PEER_ID,
          exact: true,
          message: "Ready for review on the compact intercom card.",
        };
        const aliasArgs = {
          action: "send",
          to: "worker-alias",
          message: "Alias routing check.",
        };
        const aliasSent = acceptedSendReceipt(
          "worker-alias",
          { id: "cafebabe12345678", accepted: true, delivered: true },
          SYNTHETIC_PEER_ID,
          localDevices,
        );
        const listDetails = {
          sessionCount: 4,
          peerListPreview: {
            count: 4,
            rows: [
              "peer-a · idle",
              "peer-b · busy",
              "peer-c · idle",
              "peer-d · dropped-from-preview",
            ],
          },
          unrelatedBlob: "z".repeat(400),
        };
        const entries = [
          {
            type: "session",
            version: 3,
            id: "sess-1",
            timestamp: "2027-01-01T00:00:00.000Z",
            cwd: tempDir,
          },
          {
            type: "message",
            id: "e1",
            parentId: null,
            timestamp: "2027-01-01T00:00:01.000Z",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "tc-1", name: "intercom", arguments: sendArgs }],
            },
          },
          {
            type: "message",
            id: "e2",
            parentId: "e1",
            timestamp: "2027-01-01T00:00:02.000Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-1",
              toolName: "intercom",
              content: sent.content,
              details: { ...sent.details, unrelatedBlob: "x".repeat(500) },
              isError: false,
            },
          },
          {
            type: "message",
            id: "e3",
            parentId: "e2",
            timestamp: "2027-01-01T00:00:03.000Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-2",
              toolName: "intercom",
              content: aliasSent.content,
              details: aliasSent.details,
              isError: false,
            },
          },
          {
            type: "message",
            id: "e4",
            parentId: "e3",
            timestamp: "2027-01-01T00:00:04.000Z",
            message: {
              role: "toolResult",
              toolCallId: "tc-3",
              toolName: "intercom",
              content: [{ type: "text", text: "full roster output" }],
              details: listDetails,
              isError: false,
            },
          },
        ];
        fs.writeFileSync(
          journalFile,
          `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`,
        );

        const journal = new ConversationJournal(journalFile, "sess-1");
        const record = journal.entries().find((entry) => entry.value.id === "e2");
        assert.ok(record !== undefined);

        const page = await journal.page(record);
        assert.deepEqual(page.message["details"], {
          accepted: true,
          reasonCode: "message_accepted",
          recipient: SYNTHETIC_PEER_ID,
        });

        const opts = makeObserveOptions();
        const publishedCard = new Card("e2");
        publishedCard.publish(page, sendArgs, opts);
        const collapsedText = plainLines(publishedCard.render(66)).join("\n");
        assert.match(collapsedText, /intercom send → pi-12345678…/);
        assert.match(collapsedText, /Ready for review on the compact intercom card\./);
        assert.match(collapsedText, /\bSent · /);
        assert.doesNotMatch(collapsedText, /Sent →|1234567890abcdef|deadbeef/);

        const aliasRecord = journal.entries().find((entry) => entry.value.id === "e3");
        assert.ok(aliasRecord !== undefined);
        const aliasPage = await journal.page(aliasRecord);
        const aliasCard = new Card("e3");
        aliasCard.publish(aliasPage, aliasArgs, opts);
        const aliasCardText = plainLines(aliasCard.render(66)).join("\n");
        assert.match(aliasCardText, /intercom send → worker-alias/);
        assert.match(aliasCardText, /Sent → pi-12345678… · /);

        const listRecord = journal.entries().find((entry) => entry.value.id === "e4");
        assert.ok(listRecord !== undefined);
        const listPage = await journal.page(listRecord);
        assert.deepEqual(listPage.message["details"], {
          peerListPreview: {
            count: 4,
            rows: ["peer-a · idle", "peer-b · busy", "peer-c · idle"],
          },
        });
        const savedListCard = new Card("e4");
        savedListCard.publish(listPage, { action: "list" }, opts);
        const liveListCard = new Card("live-list");
        liveListCard.updateTool(
          {
            id: "tc-live-list",
            name: "intercom",
            args: { json: { action: "list" } },
            end: {
              result: {
                json: {
                  content: [{ type: "text", text: "full roster output" }],
                  details: listDetails,
                },
              },
              isError: false,
            },
          },
          opts,
          false,
        );
        const savedListText = plainLines(savedListCard.render(66)).join("\n");
        const liveListText = plainLines(liveListCard.render(66)).join("\n");
        for (const rendered of [savedListText, liveListText]) {
          assert.match(rendered, /4 peers listed/);
          assert.match(rendered, /peer-a · idle/);
          assert.match(rendered, /peer-b · busy/);
        }

        publishedCard.toggle();
        const expandedText = plainLines(publishedCard.render(66)).join("\n");
        assert.match(expandedText, /pi-1234567890abcdef1234567890abcdef/);
        assert.match(
          expandedText,
          /Message sent to pi-1234567890abcdef1234567890abcdef \(deadbeef\)/,
        );

        // Live tool handoff before journal publication also renders the structured compact receipt.
        const liveCard = new Card("live-1");
        liveCard.updateTool(
          {
            id: "tc-live",
            name: "intercom",
            args: { json: sendArgs },
            end: {
              result: { json: { content: sent.content, details: sent.details } },
              isError: false,
            },
          },
          opts,
          false,
        );
        const liveText = plainLines(liveCard.render(66)).join("\n");
        assert.match(liveText, /intercom send → pi-12345678…/);
        assert.match(liveText, /\bSent · /);
        assert.match(liveText, /Live preview · not yet saved/);
        assert.doesNotMatch(liveText, /Awaiting journal publication/);

        const assistantCard = new Card("live-assistant");
        assistantCard.stream(
          { blocks: [{ type: "text", text: "Checking status." }], ended: false },
          false,
        );
        assert.match(plainLines(assistantCard.render(66)).join("\n"), /In progress/);
        assistantCard.stream(
          { blocks: [{ type: "text", text: "Checking status." }], ended: true },
          false,
        );
        const endedAssistantText = plainLines(assistantCard.render(66)).join("\n");
        assert.match(endedAssistantText, /Live preview · not yet saved/);
        assert.doesNotMatch(endedAssistantText, /Awaiting journal publication/);

        // Real main-session ToolExecutionComponent uses the exact same shared renderers.
        const native = new ToolExecutionComponent(
          "intercom",
          "tc-native",
          sendArgs,
          { showImages: false },
          { renderCall: renderIntercomCall, renderResult: renderCompactResult },
          opts.tui,
          tempDir,
        );
        native.updateResult({ content: [...sent.content], details: sent.details, isError: false });
        const nativeCollapsed = plainLines(native.render(66)).join("\n");
        assert.match(nativeCollapsed, /intercom send → pi-12345678…/);
        assert.match(nativeCollapsed, /\bSent · /);
        native.setExpanded(true);
        const nativeExpanded = plainLines(native.render(66)).join("\n");
        assert.match(
          nativeExpanded,
          /Message sent to pi-1234567890abcdef1234567890abcdef \(deadbeef\)/,
        );
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );

  nodeIt(
    "restores authoritative tool arguments after oversize live previews publish for both intercom and built-in tools",
    { timeout: 10_000 },
    async (t) => {
      const { base } = fixture(t);
      isolateObservationSockets(t, base);
      const native = await createNativeSessionFixture({
        cwd: base,
        agentDir: base,
        sessionManager: SessionManager.create(base, base),
      });
      t.after(native.dispose);
      native.session.sessionManager.appendMessage({
        role: "user",
        content: [{ type: "text", text: "Run oversize tools" }],
        timestamp: Date.now(),
      });
      const sessionFile = native.session.sessionManager.getSessionFile();
      const sessionId = native.session.sessionManager.getSessionId();
      assert.ok(sessionFile !== undefined);

      // Build realistic oversize tool arguments (>64 KiB VALUE_BUDGET in observation-state.ts).
      const bigIntercomArgs = {
        action: "send",
        to: SYNTHETIC_PEER_ID,
        exact: true,
        message: `Oversize intercom lead summary.\n${"m".repeat(70_000)}\nEND_INTERCOM_MARKER`,
        attachments: [
          { type: "snippet", name: "big-diff.ts", content: `const marker = "ATT_OK";\n` },
        ],
      };
      const bigWriteArgs = {
        path: "big-output.txt",
        content: `START_WRITE_MARKER\n${"w".repeat(70_000)}\nEND_WRITE_MARKER`,
      };
      const sent = acceptedSendReceipt(
        SYNTHETIC_PEER_ID,
        { id: "deadbeef12345678", accepted: true, delivered: true },
        SYNTHETIC_PEER_ID,
        localDevices,
      );

      // Feed real LiveState + Viewer to verify observation-state.ts bounds both calls as unavailable.
      const state = new LiveState(
        native.session,
        () => undefined,
        (error) => {
          throw new Error("LiveState failed", { cause: error });
        },
      );
      state.observe(true);
      state.tool({
        type: "tool_execution_start",
        toolCallId: "tc-big-intercom",
        toolName: "intercom",
        args: bigIntercomArgs,
      });
      state.tool({
        type: "tool_execution_end",
        toolCallId: "tc-big-intercom",
        toolName: "intercom",
        result: { content: sent.content, details: sent.details },
        isError: false,
      });
      state.tool({
        type: "tool_execution_start",
        toolCallId: "tc-big-write",
        toolName: "write",
        args: bigWriteArgs,
      });
      state.tool({
        type: "tool_execution_end",
        toolCallId: "tc-big-write",
        toolName: "write",
        result: { content: [{ type: "text", text: "Wrote 70036 bytes to big-output.txt" }] },
        isError: false,
      });

      const dummySocket = new net.Socket();
      t.after(() => dummySocket.destroy());
      const viewer = new Viewer(dummySocket, "detail");
      const rawDelta = viewer.delta(state);
      assert.ok(rawDelta !== undefined);
      const parsedDelta: unknown = JSON.parse(rawDelta);
      assert.match(rawDelta, /"unavailable":"oversize"/);

      // Stream that exact live delta through a real ObservationChannel into ObserverTranscript.
      const identity = { token: "oversize-handoff", rootId: "oversize-handoff", sessionId };
      const incoming = await observationSocket(t, identity.token);

      const opts = makeObserveOptions();
      let loadedCount = 0;
      const transcript = new ObserverTranscript({
        file: sessionFile,
        sessionId,
        cwd: base,
        tui: opts.tui,
        hideThinking: false,
        changed: () => undefined,
        loaded: () => {
          loadedCount += 1;
        },
      });
      t.after(() => transcript.pause());

      let clientUpdates = 0;
      const channel = new ObservationChannel(() => {
        clientUpdates += 1;
      });
      t.after(() => channel.pause());
      channel.connect(identity);
      const socket = await incoming.promise;
      const sendFrame = (frame: unknown) => {
        writeMessage(socket, frame);
      };
      sendFrame({
        t: "snapshot",
        v: 1,
        generation: identity.token,
        rootId: identity.rootId,
        sessionId,
        seq: 0,
        leafId: null,
        activity: { phase: "Working", tools: [] },
      });
      sendFrame(parsedDelta);
      await waitUntil(
        () => channel.current?.tools.size === 2 && clientUpdates >= 2,
        "live oversize tools arrive",
      );

      const client = channel.current;
      assert.ok(client !== undefined);
      transcript.sync(client);
      const liveRendered = plainLines(transcript.render(66)).join("\n");
      assert.match(liveRendered, /Live preview · not yet saved/);
      assert.doesNotMatch(liveRendered, /Awaiting journal publication/);

      // Now publish the authoritative assistant toolCall + toolResult entries to the native journal.
      const model = native.faux.getModel();
      const assistantId = native.session.sessionManager.appendMessage({
        role: "assistant",
        content: [
          {
            type: "toolCall",
            id: "tc-big-intercom",
            name: "intercom",
            arguments: bigIntercomArgs,
          },
          { type: "toolCall", id: "tc-big-write", name: "write", arguments: bigWriteArgs },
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
        stopReason: "toolUse",
        timestamp: Date.now(),
      });
      const intercomResultId = native.session.sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: "tc-big-intercom",
        toolName: "intercom",
        content: [...sent.content],
        details: {
          messageId: "deadbeef12345678",
          accepted: true,
          delivered: true,
          queued: false,
          reasonCode: "message_accepted",
          recipient: SYNTHETIC_PEER_ID,
        },
        isError: false,
        timestamp: Date.now(),
      });
      const writeResultId = native.session.sessionManager.appendMessage({
        role: "toolResult",
        toolCallId: "tc-big-write",
        toolName: "write",
        content: [{ type: "text", text: "Wrote 70036 bytes to big-output.txt" }],
        isError: false,
        timestamp: Date.now(),
      });
      const updatesBeforeSettle = clientUpdates;
      sendFrame({
        t: "delta",
        settled: [
          [1, assistantId, null, null],
          [2, intercomResultId, null, "tc-big-intercom"],
          [3, writeResultId, null, "tc-big-write"],
        ],
        tools: [],
      });
      await waitUntil(() => clientUpdates > updatesBeforeSettle, "settlement delta arrives");
      transcript.sync(client);
      await waitUntil(() => loadedCount >= 3, "published cards hydrate authoritative args");

      const collapsedAfterHandoff = plainLines(transcript.render(66)).join("\n");
      assert.match(collapsedAfterHandoff, /intercom send → pi-12345678…/);
      assert.match(collapsedAfterHandoff, /Oversize intercom lead summary\./);
      assert.match(collapsedAfterHandoff, /\bSent · /);
      assert.match(collapsedAfterHandoff, /big-output\.txt/);
      assert.doesNotMatch(collapsedAfterHandoff, /Live preview · not yet saved/);

      // Toggle every tool card open and verify full authoritative args survive the handoff (not `{}`).
      const positions = [...transcript.positions];
      for (const pos of positions) {
        if (transcript.select(pos.start, Math.max(1, pos.end - pos.start))) {
          transcript.toggle();
        }
      }
      const expandedAfterHandoff = plainLines(transcript.render(80)).join("\n");
      assert.match(expandedAfterHandoff, /END_INTERCOM_MARKER/);
      assert.match(expandedAfterHandoff, /ATT_OK/);
      assert.match(
        expandedAfterHandoff,
        /Message sent to pi-1234567890abcdef1234567890abcdef \(deadbeef\)/,
      );
      assert.match(expandedAfterHandoff, /START_WRITE_MARKER/);
      assert.match(expandedAfterHandoff, /END_WRITE_MARKER/);
    },
  );
});
