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
  type Component,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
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
    assert.match(rows[0] ?? "", /^Agent abc · completed · .*to expand/u);
    assert.deepEqual(rows.slice(1, 4), ["Visible summary", "line of output", "line of output"]);
    assert.ok(markdown.mock.callCount() > 0);
    assert.ok(
      markdown.mock.calls.every(({ result }) => result !== undefined && result.length <= 40),
    );
    clickHeader(card, "Agent abc · completed");
    assert.ok(nonBlank(card, 80).includes("Agent run abc: completed."));
    assert.ok(nonBlank(card, 80).includes("END"));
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
    for (const [status, error, expectedError, color, output] of [
      ["failed", "Schema missing", "Schema missing.", "error", "Partial report."],
      ["stopped", "Stopped by request!", "Stopped by request!", "warning", ""],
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
      assert.match(
        rows[0] ?? "",
        new RegExp(`^Agent billing-schema · ${status} · .*to expand`, "u"),
      );
      assert.equal(rows[1], expectedError);
      assert.ok(card.render(80).some((line) => line.includes(theme.fg(color, status))));
      assert.ok(card.render(80).some((line) => line.includes(theme.fg(color, expectedError))));
      assert.equal(rows.includes("Partial report."), status === "failed");
      assert.doesNotMatch(rows.join(" "), /For review|d22dce5c/u);
      clickHeader(card, "Agent billing-schema");
      assert.ok(nonBlank(card, 100).join(" ").includes(`${error} For review.`));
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
          page: { ...textSpan(header, output), truncated: true },
        },
      },
      render,
    );
    for (const width of [46, 47, 48, 39]) {
      assert.match(nonBlank(card, width)[0] ?? "", /retry-worker · completed · truncated$/u);
    }
    assert.match(
      nonBlank(card, 80)[0] ?? "",
      /Agent retry-worker · completed · truncated · .*to expand/u,
    );
    card.setExpanded(true);
    assert.match(nonBlank(card, 47)[0] ?? "", /retry-worker · completed · truncated$/u);
    assert.ok(nonBlank(card, 47).includes(header.trim()));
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
    assert.deepEqual(nonBlank(card, 80).slice(1), [
      "Schema missing Check the latest migration.",
      "Partial report.",
    ]);
    card.setExpanded(true);
    assert.ok(nonBlank(card, 80).includes("Check the latest migration For review."));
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
          ["Agent build-worker · failed", "Build exited 101: unresolved import."],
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
          ["Agent 4a98d3c9 · completed", "All 18 tests pass."],
        ],
        [
          {
            ...makeMessage("Fallback summary.", "agent-completion"),
            details: { id: "abc", status: "completed" },
          },
          ["Agent abc · completed", "Fallback summary."],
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
