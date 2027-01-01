import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { describe as nodeDescribe, it as nodeIt } from "node:test";
import {
  CustomMessageComponent,
  DefaultResourceLoader,
  initTheme,
  keyHint,
  keyText,
  SettingsManager,
  type MessageRenderer,
  type MessageRenderOptions,
  type Theme,
} from "@earendil-works/pi-coding-agent";
import {
  Markdown,
  stripTerminalSequences,
  visibleWidth,
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { interruption, notification } from "../../src/agent/completion-notice.ts";
import { formatHumanUsd } from "../../src/durable/usage-format.ts";
import { createCompactMessageRenderers } from "../../src/shared/compact-cards.ts";
import { actionText } from "../../src/shared/tui-action.ts";
import { textSpan } from "../../src/shared/message-text.ts";
import { REMOTE_CLI_MODEL } from "../../src/pi-intercom/remote-metadata.ts";
import { getPiAgentDir } from "../../src/pi-intercom/agent-dir.ts";

interface RendererFixture {
  readonly renderer: MessageRenderer;
  readonly renderers: ReadonlyMap<string, MessageRenderer>;
  readonly theme: Theme;
}

const baseOptions: MessageRenderOptions = {
  expanded: false,
  outputPad: 1,
  keyHint,
  keyText,
};

const compactOptions: MessageRenderOptions & { compactView: boolean } = {
  ...baseOptions,
  compactView: true,
};

function makeMessage(content: string, customType = "intercom_message") {
  return {
    role: "custom" as const,
    customType,
    content,
    display: true,
    timestamp: 1,
  };
}

function makeLines(prefix: string, count: number): string {
  return Array.from({ length: count }, (_, index) => `${prefix}-line-${index + 1}`).join("\n");
}

function plainLines(component: Component, width = 80): string[] {
  return component.render(width).map(stripTerminalSequences);
}

function renderText(component: Component, width = 80): string {
  return plainLines(component, width).join("\n");
}

function nonBlank(component: Component, width: number): string[] {
  return plainLines(component, width)
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

function clickHeader(
  component: Component,
  headerToken: string,
  width = 80,
): {
  readonly press: TuiMouseEventResult | undefined;
  readonly click: TuiMouseEventResult | undefined;
} {
  const lines = plainLines(component, width);
  const y = lines.findIndex((line) => line.includes(headerToken));
  assert.ok(y >= 0, `Missing header ${headerToken} in:\n${lines.join("\n")}`);
  const row = lines[y];
  assert.ok(row !== undefined);
  const x = row.indexOf(headerToken);
  assert.ok(x >= 0);
  const baseEvent: Omit<TuiMouseEvent, "type"> = {
    button: "left",
    x,
    y,
    screenX: x,
    screenY: y,
    width,
    height: lines.length,
    shift: false,
    alt: false,
    ctrl: false,
  };
  return {
    press: component.handleMouse?.({ ...baseEvent, type: "press" }),
    click: component.handleMouse?.({ ...baseEvent, type: "click" }),
  };
}

const RENDERER_TYPES = [
  "intercom_message",
  "agent-completion",
  "agent-watchdog",
  "subagent-notify",
] as const;

function loadDarkTheme(): Theme {
  initTheme("dark");
  let activeTheme: Theme | undefined;
  const probe = new CustomMessageComponent(
    makeMessage("theme-probe"),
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

async function setupRenderer(): Promise<RendererFixture> {
  const renderers = createCompactMessageRenderers(RENDERER_TYPES);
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
      (pi) => {
        for (const [type, renderer] of renderers) {
          pi.registerMessageRenderer(type, renderer);
        }
      },
    ],
  });
  await loader.reload();
  const loaded = loader.getExtensions();
  assert.deepEqual(loaded.errors, []);
  const extension = loaded.extensions.at(0);
  assert.ok(extension !== undefined);
  const renderer = extension.messageRenderers.get("intercom_message");
  assert.ok(renderer !== undefined);
  return { renderer, renderers: extension.messageRenderers, theme: darkTheme };
}

function makeIntercomFixture(model = "google/gemini-4-neon") {
  const forwarded = model === REMOTE_CLI_MODEL;
  const header = forwarded
    ? "**📨 Forwarded by relay-cli** · Reply via intercom send\n\n"
    : "**📨 From peer-worker-alpha** (Native session cwd: /workspaces/coordination/checkouts/warehouse/release) · Reply via intercom send to `pi-1234567890abcdef`\n\n";
  const body = "Verify 32 MiB payload limit on 4K frames.\nSecond line.";
  return {
    ...makeMessage(header + body, "intercom_message"),
    details: {
      from: {
        id: forwarded ? "remote-1234" : "pi-1234567890abcdef",
        name: forwarded ? "relay-cli" : "peer-worker-alpha",
        cwd: "/tmp/a",
        model,
      },
      message: { id: "msg-1", timestamp: 1 },
      ...textSpan(header, body),
    },
  };
}

nodeDescribe("compact card interactions, caching, and host compatibility", () => {
  nodeIt("prefers visible content and falls back to legacy journal text", async () => {
    const { renderer } = await setupRenderer();
    for (const [type, details] of [
      ["intercom_message", { bodyText: "legacy body" }],
      ["agent-completion", { page: { text: "legacy body" } }],
    ] as const) {
      const render = (content: string) =>
        renderText(
          new CustomMessageComponent({ ...makeMessage(content, type), details }, renderer),
        );
      assert.match(render(""), /legacy body/);
      assert.match(render("current body"), /current body/);
      assert.doesNotMatch(render("current body"), /legacy body/);
    }
  });

  nodeIt(
    "toggles only the clicked message and clears stale overrides on global changes when compactView is undefined",
    async () => {
      const { renderer, theme } = await setupRenderer();
      const messageA = makeMessage(makeLines("alpha", 8));
      const messageB = makeMessage(makeLines("beta", 8));

      const cardA = renderer(messageA, baseOptions, theme);
      const cardB = renderer(messageB, baseOptions, theme);
      assert.ok(cardA !== undefined && cardB !== undefined);

      const initialA = renderText(cardA);
      assert.match(initialA, /to expand/);
      assert.match(initialA, /alpha-line-4/);
      assert.match(initialA, /… 4 more lines/);
      assert.doesNotMatch(initialA, /alpha-line-8/);
      assert.doesNotMatch(renderText(cardB), /beta-line-8/);

      const firstClick = clickHeader(cardA, "[intercom_message]");
      assert.ok(firstClick.press !== undefined && firstClick.click !== undefined);
      assert.equal(firstClick.press.handled, true);
      assert.equal(firstClick.click.handled, true);
      assert.equal(firstClick.click.render, true);
      assert.match(renderText(cardA), /to collapse/);
      assert.match(renderText(cardA), /alpha-line-8/);
      assert.doesNotMatch(renderText(cardA), /… 4 more lines/);
      assert.doesNotMatch(renderText(cardB), /beta-line-8/);

      clickHeader(cardA, "[intercom_message]");
      assert.match(renderText(cardA), /… 4 more lines/);
      assert.doesNotMatch(renderText(cardA), /alpha-line-8/);

      // A global toggle supersedes per-card overrides without resurrecting them.
      clickHeader(cardA, "[intercom_message]");
      assert.match(renderText(cardA), /alpha-line-8/);
      const globalExpandedA = renderer(messageA, { ...baseOptions, expanded: true }, theme);
      assert.ok(globalExpandedA !== undefined);
      assert.match(renderText(globalExpandedA), /alpha-line-8/);
      const globalCollapsedA = renderer(messageA, { ...baseOptions, expanded: false }, theme);
      assert.ok(globalCollapsedA !== undefined);
      assert.match(renderText(globalCollapsedA), /to expand/);
      assert.doesNotMatch(renderText(globalCollapsedA), /alpha-line-8/);

      // Starting globally expanded: clicking cardA collapses only cardA while cardB stays expanded.
      const expandedA = renderer(messageA, { ...baseOptions, expanded: true }, theme);
      const expandedB = renderer(messageB, { ...baseOptions, expanded: true }, theme);
      assert.ok(expandedA !== undefined && expandedB !== undefined);
      clickHeader(expandedA, "[intercom_message]");
      assert.match(renderText(expandedA), /to expand/);
      assert.doesNotMatch(renderText(expandedA), /alpha-line-8/);
      assert.match(renderText(expandedB), /to collapse/);
      assert.match(renderText(expandedB), /beta-line-8/);

      // Short messages keep a plain header without expand/collapse hints.
      const shortCard = renderer(makeMessage(makeLines("short", 3)), baseOptions, theme);
      assert.ok(shortCard !== undefined);
      const shortText = renderText(shortCard);
      assert.match(shortText, /\[intercom_message\]/);
      assert.doesNotMatch(shortText, /to expand|to collapse|more lines/);
    },
  );

  nodeIt(
    "caches collapsed layout per width, clears on invalidate, and guards actionText coordinates",
    async (t) => {
      const { renderer, theme } = await setupRenderer();
      const card = renderer(makeMessage(makeLines("short", 2)), baseOptions, theme);
      assert.ok(card !== undefined);
      const markdownRender = t.mock.method(Markdown.prototype, "render");
      card.render(80);
      const afterFirst = markdownRender.mock.callCount();
      assert.ok(afterFirst > 0);
      card.render(80);
      assert.equal(markdownRender.mock.callCount(), afterFirst);
      card.render(40);
      const afterResize = markdownRender.mock.callCount();
      assert.ok(afterResize > afterFirst);
      card.invalidate();
      card.render(40);
      const afterInvalidate = markdownRender.mock.callCount();
      assert.ok(afterInvalidate > afterResize);
      card.render(40);
      assert.equal(markdownRender.mock.callCount(), afterInvalidate);

      let clicked = 0;
      const target = actionText("click me", () => {
        clicked += 1;
      });
      const send = (x: number, y: number) =>
        target.handleMouse?.({
          type: "click",
          button: "left",
          x,
          y,
          screenX: x,
          screenY: y,
          width: 20,
          height: 2,
          shift: false,
          alt: false,
          ctrl: false,
        });
      assert.equal(send(1, 1), undefined);
      assert.equal(send(-1, 0), undefined);
      assert.equal(clicked, 0);
      assert.deepEqual(send(1, 0), { handled: true, render: true });
      assert.equal(clicked, 1);
    },
  );

  nodeIt(
    "preview prefix preserves trailing unpaired surrogates and never splits surrogate pairs",
    async () => {
      const { renderer, renderers, theme } = await setupRenderer();
      const unpaired = renderer(makeMessage(`${"a".repeat(4095)}\ud83d`), baseOptions, theme);
      assert.ok(unpaired !== undefined);
      assert.doesNotMatch(renderText(unpaired, 4200), /to expand/u);

      const completionRender = renderers.get("agent-completion");
      assert.ok(completionRender !== undefined);
      const body = "summary".padEnd(4095, " ") + "😀";
      const paired = completionRender(
        {
          ...makeMessage(body, "agent-completion"),
          details: { id: "abc", status: "completed", page: textSpan("", body) },
        },
        compactOptions,
        theme,
      );
      assert.ok(paired !== undefined);
      assert.equal(nonBlank(paired, 80)[1], "summary");
    },
  );

  nodeIt(
    "renders a non-intercepting Text header when options.compactView is defined so left clicks bubble",
    async () => {
      const { renderer, theme } = await setupRenderer();
      for (const compactView of [false, true]) {
        const message = makeMessage(makeLines("fork", 8));
        const collapsedOptions: MessageRenderOptions & { compactView: boolean } = {
          ...baseOptions,
          compactView,
        };
        const card = renderer(message, collapsedOptions, theme);
        assert.ok(card !== undefined);
        const collapsed = renderText(card);
        assert.match(collapsed, /to expand/);
        assert.match(collapsed, /fork-line-4/);
        assert.match(collapsed, /… 4 more lines/);
        assert.doesNotMatch(collapsed, /fork-line-8/);

        const result = clickHeader(card, "[intercom_message]");
        assert.equal(result.press, undefined);
        assert.equal(result.click, undefined);

        const expandedCard = renderer(message, { ...collapsedOptions, expanded: true }, theme);
        assert.ok(expandedCard !== undefined);
        assert.match(renderText(expandedCard), /to collapse/);
        assert.match(renderText(expandedCard), /fork-line-8/);
      }
    },
  );

  nodeIt(
    "toggles a single CustomMessageComponent independently on click across official and fork hosts",
    async () => {
      const { renderer } = await setupRenderer();
      const componentA = new CustomMessageComponent(makeMessage(makeLines("one", 8)), renderer);
      const componentB = new CustomMessageComponent(makeMessage(makeLines("two", 8)), renderer);

      assert.doesNotMatch(renderText(componentA), /one-line-8/);
      assert.doesNotMatch(renderText(componentB), /two-line-8/);
      clickHeader(componentA, "[intercom_message]");
      assert.match(renderText(componentA), /one-line-8/);
      assert.doesNotMatch(renderText(componentB), /two-line-8/);
      clickHeader(componentA, "[intercom_message]");
      assert.doesNotMatch(renderText(componentA), /one-line-8/);
      clickHeader(componentA, "[intercom_message]");
      assert.match(renderText(componentA), /one-line-8/);

      componentA.setExpanded(true);
      assert.match(renderText(componentA), /one-line-8/);
      componentA.setExpanded(false);
      assert.doesNotMatch(renderText(componentA), /one-line-8/);
    },
  );
});

nodeDescribe("compact card summaries and completion markdown boundaries", () => {
  nodeIt("summarizes a child check-in without losing the roster on expansion", async () => {
    const { renderers, theme } = await setupRenderer();
    const render = renderers.get("agent-watchdog");
    assert.ok(render);
    const message = {
      ...makeMessage("Active child check-in (2 active, 1 due)\nabc12345 running", "agent-watchdog"),
      details: {
        activeCount: 2,
        overdueCount: 1,
        runs: [{ id: "abc12345", name: "review" }, { id: "def67890" }],
      },
    };
    const card = render(message, compactOptions, theme);
    assert.ok(card);
    assert.deepEqual(nonBlank(card, 80), ["Child check-in · 2 active, 1 due", "review, def67890"]);
    const unnamed = render(
      { ...message, details: { activeCount: 2, overdueCount: 1, runs: [{}, {}] } },
      compactOptions,
      theme,
    );
    assert.ok(unnamed);
    assert.deepEqual(nonBlank(unnamed, 80), ["Child check-in · 2 active, 1 due"]);
    const expanded = render(message, { ...compactOptions, expanded: true }, theme);
    assert.ok(expanded);
    assert.match(nonBlank(expanded, 80).join(" "), /abc12345 running/u);
  });

  nodeIt("96 KiB completion cards render only a bounded preview until expanded", async (t) => {
    const { renderers, theme } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const markdown = t.mock.method(Markdown.prototype, "render");
    const header = "Agent run abc: completed.\n";
    const body =
      ("Visible summary\n" + "line of output\n".repeat(6551)).padEnd(96 * 1024 - 4, "x") + "\nEND";
    const message = (page: object) => ({
      ...makeMessage(header + body, "agent-completion"),
      details: { id: "abc", status: "completed", page: { ...textSpan(header, body), ...page } },
    });
    for (const page of [
      { truncated: false, size: body.length, nextOffset: body.length },
      { truncated: true },
      { size: body.length + 1, nextOffset: body.length },
    ]) {
      const card = render(message(page), compactOptions, theme);
      assert.ok(card);
      const rows = nonBlank(card, 80);
      assert.equal(rows.length, 2);
      assert.equal(rows[0]?.includes("· truncated"), page.truncated !== false);
      assert.match(rows[1] ?? "", /^Visible summary/u);
    }
    assert.equal(markdown.mock.callCount(), 0);
    const card = render(message({}), baseOptions, theme);
    assert.ok(card);
    const rows = nonBlank(card, 80);
    assert.match(rows[0] ?? "", /^✓ Agent abc · completed · to expand$/u);
    assert.deepEqual(rows.slice(1, 4), ["Visible summary", "line of output", "line of output"]);
    assert.ok(markdown.mock.callCount() > 0);
    assert.ok(
      markdown.mock.calls.every(({ result }) => result !== undefined && result.length <= 40),
    );
    clickHeader(card, "Agent abc · completed");
    const expandedRows = nonBlank(card, 80);
    assert.equal(expandedRows.includes("Agent run abc: completed."), false);
    assert.ok(expandedRows.includes("END"));
    assert.ok(
      markdown.mock.calls.some(({ result }) => result !== undefined && result.length > 6500),
    );
    clickHeader(card, "Agent abc · completed");
    assert.equal(nonBlank(card, 80).includes("END"), false);
  });

  nodeIt("names failed and stopped agents and separates their error from the report", async () => {
    const { renderers, theme } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const id = "d22dce5c-b170-4dd6-a220-40f0b9dee40b";
    for (const [status, glyph, error, expectedError, color, output] of [
      ["failed", "✗", "Schema missing", "Schema missing.", "error", "Partial report."],
      ["stopped", "⊘", "Stopped by request!", "Stopped by request!", "warning", ""],
    ] as const) {
      const header = `Agent run ${id}: ${status}. ${error} For review.\n`;
      const card = render(
        {
          ...makeMessage(header + output, "agent-completion"),
          details: {
            id,
            name: "billing-schema",
            result: { id, status, error },
            page: textSpan(header, output),
          },
        },
        baseOptions,
        theme,
      );
      assert.ok(card);
      const rows = nonBlank(card, 80);
      assert.equal(rows[0], `${glyph} billing-schema · ${status}`);
      assert.equal(rows[1], expectedError);
      assert.ok(card.render(80).some((line) => line.includes(theme.fg(color, status))));
      assert.ok(card.render(80).some((line) => line.includes(theme.fg(color, expectedError))));
      assert.equal(rows.includes("Partial report."), status === "failed");
      assert.doesNotMatch(rows.join(" "), /For review|d22dce5c|Agent run/u);
      const expanded = render(
        {
          ...makeMessage(header + output, "agent-completion"),
          details: {
            id,
            name: "billing-schema",
            result: { id, status, error },
            page: textSpan(header, output),
          },
        },
        { ...baseOptions, expanded: true },
        theme,
      );
      assert.ok(expanded);
      const expandedText = nonBlank(expanded, 100).join(" ");
      assert.ok(expandedText.includes(expectedError));
      assert.equal(expandedText.includes("Partial report."), status === "failed");
      assert.doesNotMatch(expandedText, /For review|d22dce5c|Agent run/u);
    }
  });

  nodeIt("keeps the run name and truncated status on narrow native completion cards", async () => {
    const { renderers } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const header = "Agent run 12345678: completed.\n";
    const output = "A report with a saved tail.";
    const card = new CustomMessageComponent(
      {
        ...makeMessage(header + output, "agent-completion"),
        details: {
          id: "12345678",
          name: "retry-worker",
          result: { status: "completed" },
          outputFile: "/tmp/retry-report.md",
          page: { ...textSpan(header, output), truncated: true, nextOffset: 27, size: 120 },
        },
      },
      render,
    );
    for (const width of [46, 47, 48, 40]) {
      assert.match(nonBlank(card, width)[0] ?? "", /^✓ retry-worker · completed · truncated$/u);
    }
    assert.match(
      nonBlank(card, 80)[0] ?? "",
      /^✓ retry-worker · completed · truncated · to expand$/u,
    );
    card.setExpanded(true);
    assert.match(nonBlank(card, 47)[0] ?? "", /^✓ retry-worker · completed · truncated$/u);
    const expandedText = nonBlank(card, 100).join("\n");
    assert.doesNotMatch(expandedText, /Agent run 12345678/u);
    assert.match(
      expandedText,
      /Truncated \(27 of 120 bytes\) · Full file: \/tmp\/retry-report\.md/u,
    );
  });

  nodeIt("shows the diagnostic after leading blank lines on a native completion card", async () => {
    const { renderers } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const error = `${"\n \t".repeat(1500)}Schema missing\n Check the latest migration`;
    const header = `Agent run 12345678: failed. ${error} For review.\n`;
    const output = "Partial report.";
    const card = new CustomMessageComponent(
      {
        ...makeMessage(header + output, "agent-completion"),
        details: {
          id: "12345678",
          name: "retry-worker",
          result: { status: "failed", error },
          page: textSpan(header, output),
        },
      },
      render,
    );
    assert.deepEqual(nonBlank(card, 80).slice(1, 3), [
      "Schema missing Check the latest migration.",
      "Partial report.",
    ]);
    card.setExpanded(true);
    const expandedRows = nonBlank(card, 80);
    assert.ok(expandedRows.includes("Schema missing"));
    assert.ok(expandedRows.includes("Check the latest migration"));
    assert.ok(expandedRows.includes("Partial report."));
    assert.doesNotMatch(expandedRows.join("\n"), /For review|Agent run 12345678/u);
  });

  nodeIt(
    "expanded completion isolates open fences from omission notices and parent suffixes",
    async () => {
      const { renderers } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render);
      const notice =
        "[Omitted middle bytes 15-1014 (1000 of 1028 bytes total). Full file: /tmp/report]";
      const omittedCard = new CustomMessageComponent(
        {
          ...makeMessage(`\`\`\`text\nexample\n\n${notice}\n\n## Conclusion`, "agent-completion"),
          details: { page: { truncated: true, nextOffset: 15, tailOffset: 1015, size: 1028 } },
        },
        render,
      );
      omittedCard.setExpanded(true);
      assert.deepEqual(nonBlank(omittedCard, 120).slice(-2), [notice, "Conclusion"]);

      const header = "Agent run r1: completed.\n";
      const output = `\`\`\`text\nexample\n\n${notice}\n\ncode()\n\`\`\`\nDone.`;
      const parentNote = "\n[Additional context]\n- **Check** line 1.";
      const suffixCard = new CustomMessageComponent(
        {
          ...makeMessage(`${header}${output}${parentNote}`, "agent-completion"),
          details: {
            page: {
              truncated: true,
              nextOffset: 15,
              tailOffset: 1015,
              size: 1040,
              textStart: header.length,
              textEnd: header.length + output.length,
            },
          },
        },
        render,
      );
      suffixCard.setExpanded(true);
      assert.deepEqual(nonBlank(suffixCard, 120).slice(-2), [
        "[Additional context]",
        "- Check line 1.",
      ]);
    },
  );

  nodeIt(
    "renders two-row compact summaries for intercom and completion with fallbacks and truncation",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const intercomRenderer = renderers.get("intercom_message");
      const completionRenderer = renderers.get("agent-completion");
      assert.ok(intercomRenderer !== undefined && completionRenderer !== undefined);

      const intercomMsg = makeIntercomFixture();
      for (const width of [50, 120]) {
        const card = intercomRenderer(intercomMsg, compactOptions, theme);
        assert.ok(card !== undefined);
        const rows = nonBlank(card, width);
        assert.equal(rows.length, 2);
        assert.match(rows[0] ?? "", /^📨 From peer-worker-alpha$/);
        assert.match(rows[1] ?? "", /Verify 32 MiB payload limit/);
        assert.equal(clickHeader(card, "From peer-worker-alpha", width).click, undefined);
      }

      const forwardedCard = intercomRenderer(
        makeIntercomFixture(REMOTE_CLI_MODEL),
        compactOptions,
        theme,
      );
      assert.ok(forwardedCard !== undefined);
      assert.match(nonBlank(forwardedCard, 80)[0] ?? "", /^📨 Forwarded by relay-cli$/);

      const failedHeader =
        "Agent run 89d68340-8d71-4eb8-96e2-78bb06546829: failed. Build exited 101\n";
      const completedHeader = "Agent run 4a98d3c9-cd65-4e1c-b411-66fd06f75823: completed.\n";
      const completionCases: readonly (readonly [
        Parameters<MessageRenderer>[0],
        readonly string[],
      ])[] = [
        [
          {
            ...makeMessage(`${failedHeader}Compiled 14 crates.`, "agent-completion"),
            details: {
              id: "89d68340-8d71-4eb8-96e2-78bb06546829",
              name: "build-worker",
              result: { status: "failed", error: "Build exited 101: unresolved import" },
              page: textSpan(failedHeader, "Compiled 14 crates."),
            },
          },
          ["✗ build-worker · failed", "Build exited 101: unresolved import."],
        ],
        [
          {
            ...makeMessage(`${completedHeader}All 18 tests pass.`, "agent-completion"),
            details: {
              id: "4a98d3c9-cd65-4e1c-b411-66fd06f75823",
              result: { status: "completed" },
              page: textSpan(completedHeader, "All 18 tests pass."),
            },
          },
          ["✓ Agent 4a98d3c9 · completed", "All 18 tests pass."],
        ],
        [
          {
            ...makeMessage("Fallback summary.", "agent-completion"),
            details: { id: "abc", status: "completed" },
          },
          ["✓ Agent abc · completed", "Fallback summary."],
        ],
      ];
      for (const [message, expected] of completionCases) {
        const card = completionRenderer(message, compactOptions, theme);
        assert.ok(card !== undefined);
        assert.deepEqual(nonBlank(card, 80), expected);
      }

      const longActor = completionRenderer(
        {
          ...makeMessage("Agent run abc: failed.", "agent-completion"),
          details: {
            id: "abcdef1234567890",
            name: "worker-with-an-extremely-long-name-that-does-not-fit",
            status: "failed",
            page: { truncated: true },
            result: { status: "failed", error: "boom" },
          },
        },
        compactOptions,
        theme,
      );
      assert.ok(longActor !== undefined);
      assert.match(nonBlank(longActor, 30)[0] ?? "", /failed · truncated/u);
    },
  );

  nodeIt("gives narrow inbound headers to the sender before the expand hint", async () => {
    const { renderer, theme } = await setupRenderer();
    const message = makeIntercomFixture();
    const card = renderer(message, baseOptions, theme);
    assert.ok(card !== undefined);
    assert.match(nonBlank(card, 80)[0] ?? "", /From peer-worker-alpha.*to expand/u);
    const narrowHeader = nonBlank(card, 20)[0] ?? "";
    assert.match(narrowHeader, /^📨 From peer-/u);
    assert.doesNotMatch(narrowHeader, /to expand/u);
    assert.equal(clickHeader(card, "peer-", 20).click?.handled, true);
    assert.match(renderText(card, 100), /Reply via intercom send to\s+pi-1234567890abcdef/u);

    const shortBody = "OK.";
    const shortCard = renderer(
      {
        ...message,
        content: shortBody,
        details: { ...message.details, ...textSpan("", shortBody) },
      },
      baseOptions,
      theme,
    );
    assert.ok(shortCard !== undefined);
    assert.equal(nonBlank(shortCard, 30)[0], "📨 From peer-worker-alpha");
  });

  nodeIt(
    "preserves expanded details, official/legacy fallbacks, and click toggle on fork hosts",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const intercomRenderer = renderers.get("intercom_message");
      const noteRenderer = renderers.get("subagent-notify");
      assert.ok(intercomRenderer !== undefined && noteRenderer !== undefined);

      const intercomMsg = makeIntercomFixture();
      const expanded = intercomRenderer(intercomMsg, { ...compactOptions, expanded: true }, theme);
      assert.ok(expanded !== undefined);
      assert.match(renderText(expanded, 100), /pi-1234567890abcdef/);

      for (const fallbackOptions of [baseOptions, { ...compactOptions, compactView: false }]) {
        const card = intercomRenderer(intercomMsg, fallbackOptions, theme);
        assert.ok(card !== undefined);
        const narrow = renderText(card, 44);
        assert.match(narrow, /From peer-worker/);
        assert.match(narrow, /Verify 32 MiB payload limit/);
        assert.doesNotMatch(narrow, /workspaces|pi-1234567890abcdef/);
        const full = intercomRenderer(intercomMsg, { ...fallbackOptions, expanded: true }, theme);
        assert.ok(full !== undefined);
        assert.match(renderText(full, 100), /Reply via intercom send to\s+pi-1234567890abcdef/);
      }

      // Unsupported record without a valid visible textSpan never redisplays nested message.content.text.
      const unsupported = intercomRenderer(
        {
          ...makeMessage("raw body", "intercom_message"),
          details: {
            from: { id: "pi-1", name: "peer", cwd: "/tmp", model: "google/gemini-4-neon" },
            message: { id: "m1", timestamp: 1, content: { text: "hidden nested text" } },
          },
        },
        compactOptions,
        theme,
      );
      assert.ok(unsupported !== undefined);
      const unsupportedText = renderText(unsupported);
      assert.match(unsupportedText, /\[intercom_message\]/);
      assert.doesNotMatch(unsupportedText, /hidden nested text/);

      const noteCard = noteRenderer(
        makeMessage("Heads-up note.", "subagent-notify"),
        compactOptions,
        theme,
      );
      assert.ok(noteCard !== undefined);
      assert.match(renderText(noteCard), /\[subagent-notify\]/);

      const hostComponent = new CustomMessageComponent(intercomMsg, intercomRenderer);
      const setCompactView: unknown = Reflect.get(hostComponent, "setCompactView");
      if (process.env["PI_COMPAT_HOST"] === "fork") {
        assert.equal(
          typeof setCompactView,
          "function",
          "Fitch Pi CustomMessageComponent must expose setCompactView",
        );
      }
      if (typeof setCompactView === "function") {
        Reflect.apply(setCompactView, hostComponent, [true]);
        assert.equal(nonBlank(hostComponent, 80).length, 2);
        clickHeader(hostComponent, "From peer-worker-alpha", 80);
        assert.match(renderText(hostComponent), /Second line\./);
        clickHeader(hostComponent, "[intercom_message]", 80);
        assert.equal(nonBlank(hostComponent, 80).length, 2);
      } else {
        const officialText = renderText(hostComponent);
        assert.match(officialText, /From peer-worker-alpha/);
        assert.match(officialText, /Verify 32 MiB payload limit/);
      }
    },
  );
});

nodeDescribe("agent-completion human presentation and shared cost formatting", () => {
  nodeIt("formats sub-cent human spend in exact cents and promotes cleanly at one cent", () => {
    assert.equal(formatHumanUsd(0), "");
    assert.equal(formatHumanUsd(-0.5), "");
    assert.equal(formatHumanUsd(Number.NaN), "");
    assert.equal(formatHumanUsd(Number.POSITIVE_INFINITY), "");
    assert.equal(formatHumanUsd(0.005), "0.5¢");
    assert.equal(formatHumanUsd(0.004), "0.4¢");
    assert.equal(formatHumanUsd(0.003), "0.3¢");
    assert.equal(formatHumanUsd(0.0025), "0.25¢");
    assert.equal(formatHumanUsd(0.0005), "0.05¢");
    assert.equal(formatHumanUsd(0.00015), "0.015¢");
    assert.equal(formatHumanUsd(0.00005), "0.005¢");
    assert.equal(formatHumanUsd(0.00994), "0.99¢");
    assert.equal(formatHumanUsd(0.00995), "$0.01");
    assert.equal(formatHumanUsd(0.01), "$0.01");
    assert.equal(formatHumanUsd(0.45), "$0.45");
    assert.equal(formatHumanUsd(1.25), "$1.25");
  });

  nodeIt(
    "matches the incoming message surface without losing Markdown or exposing raw metadata",
    async (t) => {
      const { renderer: renderIncoming, renderers } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);

      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-completion-card-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const outputFile = path.join(dir, "audit-report.md");
      const body = [
        "Author preamble: verified the migration path.",
        "",
        "## Audit Result",
        "",
        "- Updated `src/billing/migrations.ts` and `test/unit/billing.test.ts`",
        "- All **18 checks** pass cleanly.",
        "",
        "```ts",
        "export const migrated = true;",
        "```",
      ].join("\n");
      fs.writeFileSync(outputFile, body);

      const launch = {
        version: 1 as const,
        id: "d22dce5c-b170-4dd6-a220-40f0b9dee40b",
        rootId: "d22dce5c-b170-4dd6-a220-40f0b9dee40b",
        owner: "owner-1",
        cwd: dir,
        agentDir: getPiAgentDir(),
        sdk: "pi",
        entry: "entry.js",
        sessionFile: path.join(dir, "child.jsonl"),
        sessionId: "child-1",
        prompt: "audit migrations",
        context: "fresh" as const,
        provider: "google",
        model: "gemini-4-neon",
        thinking: "high" as const,
        trusted: true,
        name: "billing-schema",
        createdAt: 1,
      };
      const built = notification(
        launch,
        {
          id: launch.id,
          owner: launch.owner,
          status: "completed",
          endedAt: 2,
          telemetry: { turns: 3, compactions: 1, costUsd: 0.005 },
        },
        { file: outputFile, size: Buffer.byteLength(body), budget: 96 * 1024 },
      );
      // Full machine/model-visible receipt remains completely untouched.
      assert.ok(typeof built.message.content === "string");
      assert.match(built.message.content, /^Agent run d22dce5c-b170-4dd6-a220-40f0b9dee40b:/u);
      assert.match(built.message.content, /For review\./u);

      const message = { role: "custom" as const, ...built.message, timestamp: 1 };
      for (const themeName of ["dark", "light"] as const) {
        initTheme(themeName, false);
        let activeTheme: Theme | undefined;
        new CustomMessageComponent(makeMessage("probe"), (_m, _o, current) => {
          activeTheme = current;
          return;
        }).render(80);
        assert.ok(activeTheme !== undefined);

        const messageBg = activeTheme.getBgAnsi("customMessageBg");
        assert.notEqual(messageBg, activeTheme.getBgAnsi("toolPendingBg"));
        const textFg = activeTheme.getFgAnsi("customMessageText");
        for (const options of [
          baseOptions,
          compactOptions,
          { ...compactOptions, compactView: false },
          { ...compactOptions, expanded: true },
        ]) {
          const incoming = renderIncoming(makeIntercomFixture(), options, activeTheme);
          const completion = render(message, options, activeTheme);
          assert.ok(incoming !== undefined && completion !== undefined);
          for (const width of [30, 80]) {
            const incomingBody = incoming
              .render(width)
              .find((line) => stripTerminalSequences(line).includes("Verify 32 MiB payload"));
            const [completionHeader, ...completionRows] = completion.render(width);
            const completionBody = completionRows.find((line) =>
              stripTerminalSequences(line).includes("Author preamble:"),
            );
            assert.ok(
              incomingBody !== undefined &&
                completionHeader !== undefined &&
                completionBody !== undefined,
            );
            assert.ok(incomingBody.startsWith(messageBg));
            assert.ok(completionHeader.startsWith(messageBg));
            assert.ok(completionHeader.includes(activeTheme.getFgAnsi("success")));
            assert.ok(completionBody.startsWith(messageBg));
            assert.ok(completionBody.includes(textFg));
            if (width === 30 && options === compactOptions) {
              assert.ok(completionBody.includes(`${messageBg}…`));
            }
          }
        }

        const collapsed = render(message, baseOptions, activeTheme);
        assert.ok(collapsed !== undefined);
        const collapsedStyled = collapsed.render(80);
        const collapsedPlain = collapsedStyled.map(stripTerminalSequences);
        const mdHeadingFg = activeTheme.getFgAnsi("mdHeading");
        const mdCodeFg = activeTheme.getFgAnsi("mdCode");

        assert.doesNotMatch(collapsedStyled[0] ?? "", /\u001b\[0?m/u);
        assert.ok(collapsedStyled.slice(1).some((line) => line.includes(mdHeadingFg)));
        assert.match(
          collapsedPlain[0]?.trim() ?? "",
          /^✓ billing-schema · completed · 3 turns · 1 compaction · 0\.5¢ · to expand$/u,
        );
        assert.match(collapsedPlain.join("\n"), /Author preamble: verified the migration path\./u);
        assert.doesNotMatch(
          collapsedPlain.join("\n"),
          /d22dce5c|Agent run |Name: "billing-schema"|For review/u,
        );

        const expanded = render(message, { ...baseOptions, expanded: true }, activeTheme);
        assert.ok(expanded !== undefined);
        const expandedStyled = expanded.render(80);
        const expandedPlain = expandedStyled.map(stripTerminalSequences).join("\n");
        assert.ok(expandedStyled.slice(1).some((line) => line.includes(mdCodeFg)));
        assert.match(expandedPlain, /Author preamble: verified the migration path\./u);
        assert.match(expandedPlain, /src\/billing\/migrations\.ts/u);
        assert.match(expandedPlain, /test\/unit\/billing\.test\.ts/u);
        assert.match(expandedPlain, /export const migrated = true;/u);
        assert.doesNotMatch(
          expandedPlain,
          /d22dce5c|Agent run |Name: "billing-schema"|For review/u,
        );
      }
      initTheme("dark", false);
    },
  );

  nodeIt(
    "preserves truncated middle notices, parent suffixes, unavailable replies, interruptions, zero cost, and never parses prose",
    async (t) => {
      const { renderers, theme } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);

      // Prose that looks like machine telemetry never populates structured metadata.
      const fakeHeader = "Agent run 11112222: completed.\n";
      const fakeProse = "Agent run 11112222: completed. [99 turns, 4 compactions, $99.00] Done.";
      const noTelemetryCard = render(
        {
          ...makeMessage(fakeHeader + fakeProse, "agent-completion"),
          details: {
            id: "11112222",
            name: "prose-check",
            result: { status: "completed" },
            page: textSpan(fakeHeader, fakeProse),
          },
        },
        baseOptions,
        theme,
      );
      assert.ok(noTelemetryCard !== undefined);
      assert.equal(nonBlank(noTelemetryCard, 80)[0], "✓ prose-check · completed");
      assert.match(
        renderText(noTelemetryCard, 100),
        /\[99 turns, 4 compactions, \$99\.00\] Done\./u,
      );

      // Structured middle-omitted truncated report isolates open fences and keeps full path + inspect hint.
      const notice =
        "[Omitted middle bytes 15-1014 (1000 of 1040 bytes total). Full file: /tmp/full-report.md | Unread middle: agent_runs inspect id=r1 offset=15 endOffset=1015]";
      const truncHeader = 'Agent run r1: completed. Name: "trunc-worker". For review.\n';
      const truncBody = `\`\`\`text\nexample\n\n${notice}\n\n## Conclusion\nSaved.`;
      const parentNote = "\n[Additional context]\n- **Keep** suffix.";
      const truncCard = render(
        {
          ...makeMessage(`${truncHeader}${truncBody}${parentNote}`, "agent-completion"),
          details: {
            id: "r1",
            name: "trunc-worker",
            result: {
              status: "completed",
              telemetry: { turns: 2, compactions: 0, costUsd: 0.004 },
            },
            outputFile: "/tmp/full-report.md",
            page: {
              truncated: true,
              nextOffset: 15,
              tailOffset: 1015,
              size: 1040,
              textStart: truncHeader.length,
              textEnd: truncHeader.length + truncBody.length,
            },
          },
        },
        { ...baseOptions, expanded: true },
        theme,
      );
      assert.ok(truncCard !== undefined);
      const truncText = renderText(truncCard, 160);
      assert.match(
        truncText,
        /✓ trunc-worker · completed · 2 turns · 0 compactions · 0\.4¢ · truncated/u,
      );
      assert.ok(truncText.includes(notice));
      assert.match(truncText, /Conclusion/u);
      assert.match(truncText, /\[Additional context\]/u);
      assert.match(truncText, /- Keep suffix\./u);
      assert.doesNotMatch(truncText, /Agent run r1:|For review\./u);
      assert.equal(truncText.split("/tmp/full-report.md").length - 1, 1);

      // Reply unavailable shows muted status and preserves outputFile path on expansion without raw header noise.
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-unavail-card-"));
      t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
      const missingFile = path.join(dir, "missing.md");
      const launch = {
        version: 1 as const,
        id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        rootId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        owner: "owner-1",
        cwd: dir,
        agentDir: getPiAgentDir(),
        sdk: "pi",
        entry: "entry.js",
        sessionFile: path.join(dir, "child.jsonl"),
        sessionId: "child-2",
        prompt: "check",
        context: "fresh" as const,
        provider: "google",
        model: "gemini-4-neon",
        thinking: "high" as const,
        trusted: true,
        name: "missing-reply",
        createdAt: 1,
      };
      const unavail = notification(
        launch,
        {
          id: launch.id,
          owner: launch.owner,
          status: "completed",
          endedAt: 2,
          telemetry: { turns: 1, compactions: 0, costUsd: 0 },
        },
        { file: missingFile, size: undefined, budget: 96 * 1024 },
      );
      const unavailMsg = { role: "custom" as const, ...unavail.message, timestamp: 1 };
      const unavailCollapsed = render(unavailMsg, baseOptions, theme);
      assert.ok(unavailCollapsed !== undefined);
      const unavailCollapsedText = renderText(unavailCollapsed, 100);
      assert.match(
        unavailCollapsedText,
        /✓ missing-reply · completed · 1 turn · 0 compactions · \$0\.00/u,
      );
      assert.match(unavailCollapsedText, /Reply unavailable\./u);
      assert.doesNotMatch(unavailCollapsedText, /aaaaaaaa-bbbb|For review/u);

      const unavailExpanded = render(unavailMsg, { ...baseOptions, expanded: true }, theme);
      assert.ok(unavailExpanded !== undefined);
      const unavailExpandedText = renderText(unavailExpanded, 160);
      assert.match(unavailExpandedText, /Reply unavailable\./u);
      assert.ok(unavailExpandedText.includes(`Output file: ${missingFile}`));
      assert.doesNotMatch(unavailExpandedText, /aaaaaaaa-bbbb|For review/u);

      // Native interrupted runs strip only the redundant generated prefix while keeping the recovery warning, inspect command, and saved message intact.
      const interrupted = interruption(launch);
      assert.ok(typeof interrupted.message.content === "string");
      assert.match(
        interrupted.message.content,
        /^Child run aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee: interrupted\. Name: "missing-reply"\./u,
      );
      const interruptedCard = render(
        { role: "custom", ...interrupted.message, timestamp: 1 },
        baseOptions,
        theme,
      );
      assert.ok(interruptedCard !== undefined);
      const interruptedText = renderText(interruptedCard, 160);
      assert.match(interruptedText, /✗ missing-reply · interrupted/u);
      assert.doesNotMatch(interruptedText, /Child run aaaaaaaa-bbbb|Name: "missing-reply"/u);
      assert.match(interruptedText, /The child exited after admission without saving a result\./u);
      assert.match(
        interruptedText,
        /agent_runs inspect\s+id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/u,
      );

      // Unnamed native interruption strips its generated prefix cleanly too.
      const { name: _omittedName, ...unnamedLaunch } = launch;
      const unnamedInterrupted = interruption(unnamedLaunch);
      const unnamedCard = render(
        { role: "custom", ...unnamedInterrupted.message, timestamp: 1 },
        baseOptions,
        theme,
      );
      assert.ok(unnamedCard !== undefined);
      const unnamedText = renderText(unnamedCard, 160);
      assert.match(unnamedText, /✗ Agent aaaaaaaa · interrupted/u);
      assert.doesNotMatch(unnamedText, /Child run aaaaaaaa-bbbb/u);
      assert.match(unnamedText, /agent_runs inspect\s+id=aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/u);

      // Irregular interrupted notices without full native metadata stay untouched (no prose guessing).
      const irregularInterrupted = render(
        {
          ...makeMessage(
            "Child run aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee: interrupted. Custom operator note.",
            "agent-completion",
          ),
          details: { id: launch.id, status: "interrupted" },
        },
        baseOptions,
        theme,
      );
      assert.ok(irregularInterrupted !== undefined);
      assert.match(
        renderText(irregularInterrupted, 160),
        /Child run aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee: interrupted\. Custom operator note\./u,
      );
    },
  );

  nodeIt(
    "fits narrow mobile widths without overflow and toggles cleanly on both official and Fitch hosts",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);

      const header = 'Agent run 99998888: completed. Name: "billing-schema". For review.\n';
      const body = makeLines("finding", 10);
      const msg = {
        ...makeMessage(header + body, "agent-completion"),
        details: {
          id: "99998888",
          name: "billing-schema",
          result: {
            status: "completed",
            telemetry: { turns: 3, compactions: 1, costUsd: 0.005 },
          },
          page: textSpan(header, body),
        },
      };

      for (const width of [30, 40, 48, 66, 80]) {
        for (const opts of [baseOptions, { ...baseOptions, expanded: true }, compactOptions]) {
          const card = render(msg, opts, theme);
          assert.ok(card !== undefined);
          const lines = card.render(width);
          for (const line of lines) {
            assert.ok(visibleWidth(line) <= width, `width ${width} exceeded: ${line}`);
          }
          assert.doesNotMatch(lines[0] ?? "", /\u001b\[0?m/u);
        }
      }

      // Narrow collapsed card falls back to compact telemetry (keeping compactions) and keeps expand hint on footer.
      const narrowCard = render(msg, baseOptions, theme);
      assert.ok(narrowCard !== undefined);
      const narrowRows = nonBlank(narrowCard, 48);
      assert.equal(narrowRows[0], "✓ billing-schema · completed · 3t · 1c · 0.5¢");
      assert.match(narrowRows.at(-2) ?? "", /… \d+ more lines · to expand/u);

      // Expanded narrow card breaks full human-wording stats onto their own header line instead of abbreviating.
      const expandedNarrow = render(msg, { ...baseOptions, expanded: true }, theme);
      assert.ok(expandedNarrow !== undefined);
      const expandedNarrowStyled = expandedNarrow.render(48);
      const expandedNarrowPlain = expandedNarrowStyled.map(stripTerminalSequences);
      const messageBg = theme.getBgAnsi("customMessageBg");
      const [narrowHeader0, narrowHeader1] = expandedNarrowStyled;
      assert.ok(narrowHeader0 !== undefined && narrowHeader1 !== undefined);
      assert.equal(narrowHeader0.includes(messageBg), true);
      assert.equal(narrowHeader1.includes(messageBg), true);
      assert.doesNotMatch(narrowHeader0, /\u001b\[0?m/u);
      assert.doesNotMatch(narrowHeader1, /\u001b\[0?m/u);
      assert.match(expandedNarrowPlain[0]?.trim() ?? "", /^✓ billing-schema · completed/u);
      assert.match(expandedNarrowPlain[1]?.trim() ?? "", /^3 turns · 1 compaction · 0\.5¢/u);

      // 67-col phone width (65 inner cols): keeps full wording with 0 compactions ahead of key hints,
      // and distinguishes exact zero telemetry from absent telemetry.
      const countHeader = "Agent run 55556666: completed.\n";
      const countBody = "Found 12 temp files.";
      const makeCountMsg = (telemetry?: {
        turns: number;
        compactions: number;
        costUsd: number;
      }) => ({
        ...makeMessage(countHeader + countBody, "agent-completion"),
        details: {
          id: "55556666",
          name: "count-temp-files",
          result: { status: "completed", ...(telemetry === undefined ? {} : { telemetry }) },
          page: textSpan(countHeader, countBody),
        },
      });
      const halfCent = render(
        makeCountMsg({ turns: 2, compactions: 0, costUsd: 0.005 }),
        baseOptions,
        theme,
      );
      assert.ok(halfCent !== undefined);
      assert.equal(
        nonBlank(halfCent, 67)[0],
        "✓ count-temp-files · completed · 2 turns · 0 compactions · 0.5¢",
      );

      const zeroTelemetry = render(
        makeCountMsg({ turns: 0, compactions: 0, costUsd: 0 }),
        baseOptions,
        theme,
      );
      assert.ok(zeroTelemetry !== undefined);
      const zeroAt67 = nonBlank(zeroTelemetry, 67);
      assert.equal(zeroAt67[0], "✓ count-temp-files · completed · 0 turns · 0 compactions · $0.00");
      assert.equal(zeroAt67[1], "Found 12 temp files.");
      // Short fully displayed card adds no expand hint row.
      assert.doesNotMatch(renderText(zeroTelemetry, 67), /to expand/u);

      // Narrow collapsed keeps 0c, surfaces expand affordance once when header drops it, and reveals full wording on expand.
      const zeroAt48 = nonBlank(zeroTelemetry, 48);
      assert.equal(zeroAt48[0], "✓ count-temp-fi… · completed · 0t · 0c · $0.00");
      assert.equal(zeroAt48[1], "Found 12 temp files.");
      assert.equal(zeroAt48[2], "… to expand");
      assert.equal((renderText(zeroTelemetry, 48).match(/to expand/gu) ?? []).length, 1);
      clickHeader(zeroTelemetry, "count-temp-", 48);
      const zeroExpandedNarrow = nonBlank(zeroTelemetry, 48);
      assert.match(zeroExpandedNarrow[0] ?? "", /^✓ count-temp-files · completed/u);
      assert.match(zeroExpandedNarrow[1] ?? "", /^0 turns · 0 compactions · \$0\.00/u);
      assert.doesNotMatch(renderText(zeroTelemetry, 48), /to expand/u);

      const absentTelemetry = render(makeCountMsg(undefined), baseOptions, theme);
      assert.ok(absentTelemetry !== undefined);
      assert.equal(nonBlank(absentTelemetry, 67)[0], "✓ count-temp-files · completed");
      assert.doesNotMatch(renderText(absentTelemetry, 67), /turn|compaction|\$|to expand/u);

      // Host CustomMessageComponent toggle works on both official Pi and Fitch Pi (compactView + expanded).
      const hostCard = new CustomMessageComponent(msg, render);
      const setCompactView: unknown = Reflect.get(hostCard, "setCompactView");
      if (typeof setCompactView === "function") {
        Reflect.apply(setCompactView, hostCard, [true]);
        const compactRows = nonBlank(hostCard, 80);
        assert.equal(compactRows.length, 2);
        assert.match(
          compactRows[0] ?? "",
          /✓ billing-schema · completed · 3 turns · 1 compaction · 0\.5¢/u,
        );
        assert.match(compactRows[1] ?? "", /^finding-line-1 finding-line-2/u);
        clickHeader(hostCard, "billing-schema", 80);
        assert.match(renderText(hostCard, 80), /finding-line-10/u);
        assert.doesNotMatch(renderText(hostCard, 80), /99998888|For review/u);
        clickHeader(hostCard, "billing-schema", 80);
        assert.equal(nonBlank(hostCard, 80).length, 2);
      } else {
        assert.doesNotMatch(renderText(hostCard, 80), /finding-line-10/u);
        clickHeader(hostCard, "billing-schema", 80);
        assert.match(renderText(hostCard, 80), /finding-line-10/u);
        assert.doesNotMatch(renderText(hostCard, 80), /99998888|For review/u);
        clickHeader(hostCard, "billing-schema", 80);
        assert.doesNotMatch(renderText(hostCard, 80), /finding-line-10/u);
      }
    },
  );

  nodeIt(
    "surfaces expand affordance once for short-body and empty-body cards when narrow headers drop hints",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);
      const countHeader = "Agent run 55556666: completed.\n";

      // Short body with missing reply output path at width 48 vs wide width 100.
      const missingReplyHeader = "Agent run 55556677: completed.\n";
      const missingReplyMsg = {
        ...makeMessage(
          `${missingReplyHeader}Reply unavailable. Output file: /tmp/missing.md`,
          "agent-completion",
        ),
        details: {
          id: "55556677",
          name: "missing-reply",
          result: {
            status: "completed",
            telemetry: { turns: 1, compactions: 0, costUsd: 0 },
            replyUnavailable: true,
          },
          outputFile: "/tmp/missing.md",
          page: textSpan(missingReplyHeader, "Reply unavailable."),
        },
      };
      const missingAt48 = render(missingReplyMsg, baseOptions, theme);
      assert.ok(missingAt48 !== undefined);
      const missingRows48 = nonBlank(missingAt48, 48);
      assert.equal(missingRows48[0], "✓ missing-reply · completed · 1t · 0c · $0.00");
      assert.equal(missingRows48[1], "Reply unavailable.");
      assert.equal(missingRows48[2], "… to expand");
      assert.equal((renderText(missingAt48, 48).match(/to expand/gu) ?? []).length, 1);
      // Wide card keeps hint in header only (never duplicated below body).
      assert.equal((renderText(missingAt48, 100).match(/to expand/gu) ?? []).length, 1);
      assert.match(nonBlank(missingAt48, 100)[0] ?? "", /to expand/u);

      // Short body with multiline error, truncated details, or parent suffix keeps expand affordance at narrow width.
      const narrowShortHiddenCases = [
        {
          label: "multiline error",
          msg: {
            ...makeMessage(`${countHeader}Short partial.`, "agent-completion"),
            details: {
              id: "55556678",
              name: "err-short",
              result: {
                status: "failed",
                error: "First line\nSecond detail line",
                telemetry: { turns: 1, compactions: 0, costUsd: 0.005 },
              },
              page: textSpan(countHeader, "Short partial."),
            },
          },
        },
        {
          label: "truncated short body",
          msg: {
            ...makeMessage(`${countHeader}Short truncated.`, "agent-completion"),
            details: {
              id: "55556679",
              name: "trunc-short",
              result: {
                status: "completed",
                telemetry: { turns: 1, compactions: 0, costUsd: 0.005 },
              },
              truncated: true,
              outputFile: "/tmp/trunc-short.md",
              page: textSpan(countHeader, "Short truncated."),
            },
          },
        },
        {
          label: "parent suffix",
          msg: {
            ...makeMessage(`${countHeader}Short body.\n\nNext action.`, "agent-completion"),
            details: {
              id: "55556680",
              name: "suffix-short",
              result: {
                status: "completed",
                telemetry: { turns: 1, compactions: 0, costUsd: 0.005 },
              },
              page: textSpan(countHeader, "Short body."),
            },
          },
        },
      ];
      for (const testCase of narrowShortHiddenCases) {
        const card = render(testCase.msg, baseOptions, theme);
        assert.ok(card !== undefined, testCase.label);
        const text48 = renderText(card, 48);
        assert.equal(
          (text48.match(/to expand/gu) ?? []).length,
          1,
          `${testCase.label} should show expand hint once at width 48`,
        );
        assert.match(nonBlank(card, 48).at(-2) ?? "", /^… to expand$/u, testCase.label);
      }

      // Empty-body card with narrow abbreviated telemetry surfaces expand hint without stray blank rows, and stays 1 row when wide.
      const emptyBodyMsg = {
        ...makeMessage(countHeader, "agent-completion"),
        details: {
          id: "55556681",
          name: "empty-body",
          result: {
            status: "completed",
            telemetry: { turns: 2, compactions: 0, costUsd: 0.005 },
          },
          page: textSpan(countHeader, ""),
        },
      };
      const emptyBodyCard = render(emptyBodyMsg, baseOptions, theme);
      assert.ok(emptyBodyCard !== undefined);
      assert.equal(emptyBodyCard.render(80).length, 1);
      assert.doesNotMatch(renderText(emptyBodyCard, 80), /to expand/u);
      const emptyNarrowLines = emptyBodyCard
        .render(48)
        .map((line) => stripTerminalSequences(line).trim());
      assert.deepEqual(emptyNarrowLines, [
        "✓ empty-body · completed · 2t · 0c · 0.5¢",
        "… to expand",
      ]);
      clickHeader(emptyBodyCard, "empty-body", 48);
      const emptyExpandedLines = emptyBodyCard
        .render(48)
        .map((line) => stripTerminalSequences(line).trim());
      assert.match(emptyExpandedLines[0] ?? "", /^✓ empty-body · completed/u);
      assert.match(emptyExpandedLines[1] ?? "", /^2 turns · 0 compactions · 0\.5¢/u);
      assert.equal(emptyExpandedLines.length, 2);

      // Native CustomMessageComponent boundary at width 48 on both official Pi and Fitch Pi.
      const narrowHostCard = new CustomMessageComponent(missingReplyMsg, render);
      const narrowHostRows = nonBlank(narrowHostCard, 48);
      assert.equal(narrowHostRows[0], "✓ missing-reply · completed · 1t · 0c · $0.00");
      assert.equal(narrowHostRows[1], "Reply unavailable.");
      assert.match(narrowHostRows[2] ?? "", /^… .*to expand$/u);
      clickHeader(narrowHostCard, "missing-reply", 48);
      const narrowHostExpanded = renderText(narrowHostCard, 48);
      assert.match(narrowHostExpanded, /1 turn · 0 compactions · \$0\.00/u);
      assert.match(narrowHostExpanded, /Output file: \/tmp\/missing\.md/u);
      assert.doesNotMatch(narrowHostExpanded, /to expand/u);
    },
  );

  nodeIt("toggles native completion cards by clicking secondary hints", async (t) => {
    const { renderers } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render !== undefined);
    const header = "Agent run 12345678: completed.\n";
    const hostCard = (name: string, body: string, suffix = "") =>
      new CustomMessageComponent(
        {
          ...makeMessage(header + body + suffix, "agent-completion"),
          details: {
            id: "12345678",
            name,
            result: {
              status: "completed",
              telemetry: { turns: 2, compactions: 0, costUsd: 0.005 },
            },
            page: textSpan(header, body),
          },
        },
        render,
      );

    await t.test("expanded stats row", () => {
      const width = 60;
      const name = "worker-with-a-forty-character-display-id";
      const card = hostCard(name, makeLines("finding", 10));
      card.setExpanded(true);
      const [headerRow, statsRow] = nonBlank(card, width);
      assert.equal(headerRow, `✓ ${name} · completed`);
      assert.match(statsRow ?? "", /^2 turns · 0 compactions · 0\.5¢.*to collapse/u);
      assert.match(renderText(card, width), /finding-line-10/u);
      assert.equal(clickHeader(card, "to collapse", width).click?.handled, true);
      assert.doesNotMatch(renderText(card, width), /to collapse|finding-line-10/u);
    });

    for (const testCase of [
      {
        label: "short report",
        body: "Short answer.",
        footer: /^… .*to expand/u,
        suffix: "\n\nNext action.",
        hidden: /Next action\./u,
      },
      {
        label: "overflowing report",
        body: makeLines("finding", 10),
        footer: /^… \d+ more lines · .*to expand/u,
        suffix: "",
        hidden: /finding-line-10/u,
      },
    ]) {
      await t.test(testCase.label, () => {
        const width = 48;
        const card = hostCard("count-temp-files", testCase.body, testCase.suffix);
        const rows = nonBlank(card, width);
        assert.match(rows[0] ?? "", /^✓ count-temp-/u);
        assert.doesNotMatch(rows[0] ?? "", /to expand/u);
        assert.match(rows.at(-2) ?? "", testCase.footer);
        assert.doesNotMatch(renderText(card, width), testCase.hidden);
        assert.equal(clickHeader(card, "to expand", width).click?.handled, true);
        assert.match(renderText(card, width), testCase.hidden);
      });
    }
  });

  nodeIt(
    "renders compact /cv completion previews with native Markdown inline styling and safe bounds",
    async (t) => {
      const { renderers, theme } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);

      const header = 'Agent run 77778888: completed. Name: "catalog-import-audit". For review.\n';
      const markdownBody = [
        "### Import check",
        "- **Duplicate:** `LANTERN-07` appears twice in rows 14 and 29.",
        "- **Missing field:** `sku` is empty on row 31.",
      ].join("\n");
      const msg = {
        ...makeMessage(header + markdownBody, "agent-completion"),
        details: {
          id: "77778888",
          name: "catalog-import-audit",
          result: {
            status: "completed",
            telemetry: { turns: 5, compactions: 0, costUsd: 0.01 },
          },
          page: textSpan(header, markdownBody),
        },
      };

      const compactCard = render(msg, compactOptions, theme);
      assert.ok(compactCard !== undefined);
      const styled67 = compactCard.render(67);
      assert.equal(styled67.length, 2);
      for (const line of styled67) {
        assert.ok(visibleWidth(line) <= 67, `width 67 exceeded: ${line}`);
      }
      const previewStyled = styled67[1];
      assert.ok(previewStyled !== undefined);
      const previewPlain = stripTerminalSequences(previewStyled).trim();
      assert.match(previewPlain, /^Import check · Duplicate: LANTERN-07 appears twice/u);
      assert.doesNotMatch(previewPlain, /###|\*\*|`/u);
      // Preserves real native Markdown ANSI styling (heading + inline code) rather than flat unstyled text.
      assert.equal(previewStyled.includes(theme.getFgAnsi("mdHeading")), true);
      assert.equal(previewStyled.includes(theme.getFgAnsi("mdCode")), true);

      for (const narrowWidth of [24, 40, 48]) {
        const lines: readonly string[] = compactCard.render(narrowWidth);
        assert.equal(lines.length, 2);
        for (const line of lines) {
          assert.ok(visibleWidth(line) <= narrowWidth, `width ${narrowWidth} exceeded: ${line}`);
        }
      }

      // Expanded view still renders the full unaltered Markdown report.
      const expandedCard = render(msg, { ...compactOptions, expanded: true }, theme);
      assert.ok(expandedCard !== undefined);
      const expandedText = renderText(expandedCard, 80);
      assert.match(expandedText, /Import check/u);
      assert.match(expandedText, /Duplicate:\s+LANTERN-07 appears twice/u);
      assert.match(expandedText, /Missing field:\s+sku is empty on row 31/u);

      // Leading horizontal rules, code fences, and raw terminal controls are handled safely.
      const fencedBody = [
        "---",
        "",
        "```ts",
        "const ok = true;",
        "```",
        "",
        "### \u001b[31mAlert\u001b[0m\u0007",
        "- **Status:** `PASS`",
      ].join("\n");
      const fencedCard = render(
        {
          ...makeMessage(header + fencedBody, "agent-completion"),
          details: {
            id: "77778889",
            name: "fence-worker",
            result: { status: "completed" },
            page: textSpan(header, fencedBody),
          },
        },
        compactOptions,
        theme,
      );
      assert.ok(fencedCard !== undefined);
      const fencedStyled = fencedCard.render(80)[1] ?? "";
      const fencedPlain = stripTerminalSequences(fencedStyled).trim();
      assert.doesNotMatch(fencedPlain, /```|---|###|\*\*|`/u);
      assert.doesNotMatch(fencedStyled, /\u0007|\u001b\[31m/u);
      assert.match(fencedPlain, /const ok = true;.*Alert.*Status: PASS/u);

      // Folded cards do no Markdown work. When shown, the native renderer receives the
      // available width and never sees content beyond the shared preview prefix.
      const mdRender = t.mock.method(Markdown.prototype, "render");
      const detail = "extra detail line\n";
      const hugeMdBody =
        `${markdownBody}\n${detail.repeat(40)}OUTSIDE PREVIEW\n${detail.repeat(6000)}`.slice(
          0,
          96 * 1024,
        );
      const hugeCard = render(
        {
          ...makeMessage(header + hugeMdBody, "agent-completion"),
          details: {
            id: "77778890",
            name: "huge-md-worker",
            result: { status: "completed" },
            page: textSpan(header, hugeMdBody),
          },
        },
        compactOptions,
        theme,
      );
      assert.ok(hugeCard !== undefined);
      assert.equal(mdRender.mock.callCount(), 0);
      const hugeLines = hugeCard.render(67);
      assert.equal(mdRender.mock.callCount(), 1);
      const firstPaint = mdRender.mock.calls[0];
      assert.ok(firstPaint !== undefined);
      assert.deepEqual(firstPaint.arguments, [65]);
      const previewRows: readonly string[] | undefined = firstPaint.result;
      assert.ok(previewRows !== undefined);
      assert.ok(previewRows.some((line) => line.includes("extra detail line")));
      assert.doesNotMatch(previewRows.join("\n"), /OUTSIDE PREVIEW/u);
      assert.match(
        stripTerminalSequences(hugeLines[1] ?? "").trim(),
        /^Import check · Duplicate: LANTERN-07/u,
      );
      // Repeated render at same width hits cache without re-running Markdown.
      hugeCard.render(67);
      assert.equal(mdRender.mock.callCount(), 1);
      assert.equal(hugeCard.render(40).length, 2);
      assert.deepEqual(mdRender.mock.calls[1]?.arguments, [38]);
    },
  );

  nodeIt(
    "keeps long inline code intact and skips decorative blocks in the single-row preview",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const render = renderers.get("agent-completion");
      assert.ok(render !== undefined);
      const preview = (body: string) => {
        const header = "Agent run 77778891: completed.\n";
        const card = render(
          {
            ...makeMessage(header + body, "agent-completion"),
            details: {
              id: "77778891",
              name: "artifact-verifier",
              result: { status: "completed" },
              page: textSpan(header, body),
            },
          },
          compactOptions,
          theme,
        );
        assert.ok(card !== undefined);
        return card;
      };

      const artifact = preview(`Artifact: \`${"x".repeat(650)}\` is valid.`);
      for (const width of [40, 67, 320]) {
        const lines = artifact.render(width);
        assert.equal(lines.length, 2);
        const row = lines[1];
        assert.ok(row !== undefined);
        assert.ok(visibleWidth(row) <= width);
        assert.equal(stripTerminalSequences(row).trim(), `Artifact: ${"x".repeat(width - 13)}…`);
        assert.ok(row.includes(theme.getFgAnsi("mdCode")));
      }

      const wideArtifact = preview(`\`${"中Z".repeat(100)}\``);
      assert.equal(nonBlank(wideArtifact, 320)[1], "中Z".repeat(100));

      const afterRules = preview(`${"---\n\n".repeat(9)}**Status:** \`PASS\``);
      assert.equal(nonBlank(afterRules, 40)[1], "Status: PASS");
    },
  );
});
