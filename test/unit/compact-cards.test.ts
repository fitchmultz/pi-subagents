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

async function setupRenderer(): Promise<{
  readonly renderer: MessageRenderer;
  readonly renderers: ReadonlyMap<string, MessageRenderer>;
  readonly theme: Theme;
}> {
  initTheme("dark");
  const renderers = createCompactMessageRenderers([
    "intercom_message",
    "agent-completion",
    "agent-watchdog",
    "subagent-notify",
  ]);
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

  return {
    renderer,
    renderers: extension.messageRenderers,
    theme: activeTheme,
  };
}

nodeDescribe("compact message renderers", () => {
  nodeIt("prefers visible content and falls back to legacy journal text", async () => {
    const { renderer } = await setupRenderer();
    for (const [type, details] of [
      ["intercom_message", { bodyText: "legacy body" }],
      ["agent-completion", { page: { text: "legacy body" } }],
    ] as const) {
      const render = (content: string) =>
        plainLines(
          new CustomMessageComponent({ ...makeMessage(content, type), details }, renderer),
        ).join("\n");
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
      const baseOptions: MessageRenderOptions = {
        expanded: false,
        outputPad: 1,
        keyHint,
        keyText,
      };

      const cardA = renderer(messageA, baseOptions, theme);
      const cardB = renderer(messageB, baseOptions, theme);
      assert.ok(cardA !== undefined && cardB !== undefined);

      const initialA = plainLines(cardA).join("\n");
      const initialB = plainLines(cardB).join("\n");
      assert.match(initialA, /to expand/);
      assert.match(initialA, /alpha-line-4/);
      assert.match(initialA, /… 4 more lines/);
      assert.doesNotMatch(initialA, /alpha-line-8/);
      assert.match(initialB, /to expand/);
      assert.doesNotMatch(initialB, /beta-line-8/);

      // Clicking cardA toggles only cardA.
      const firstClick = clickHeader(cardA, "[intercom_message]");
      assert.ok(firstClick.press !== undefined && firstClick.click !== undefined);
      assert.equal(firstClick.press.handled, true);
      assert.equal(firstClick.click.handled, true);
      assert.equal(firstClick.click.render, true);

      const afterExpandA = plainLines(cardA).join("\n");
      const afterExpandB = plainLines(cardB).join("\n");
      assert.match(afterExpandA, /to collapse/);
      assert.match(afterExpandA, /alpha-line-8/);
      assert.doesNotMatch(afterExpandA, /… 4 more lines/);
      assert.match(afterExpandB, /to expand/);
      assert.doesNotMatch(afterExpandB, /beta-line-8/);

      // Clicking cardA again collapses only cardA back to the 4-row preview.
      clickHeader(cardA, "[intercom_message]");
      const afterCollapseA = plainLines(cardA).join("\n");
      assert.match(afterCollapseA, /to expand/);
      assert.match(afterCollapseA, /… 4 more lines/);
      assert.doesNotMatch(afterCollapseA, /alpha-line-8/);

      // A global toggle (e.g. Ctrl+O) supersedes a per-card click override and does not resurrect it.
      clickHeader(cardA, "[intercom_message]");
      assert.match(plainLines(cardA).join("\n"), /alpha-line-8/);

      const globalExpandedA = renderer(messageA, { ...baseOptions, expanded: true }, theme);
      assert.ok(globalExpandedA !== undefined);
      assert.match(plainLines(globalExpandedA).join("\n"), /to collapse/);
      assert.match(plainLines(globalExpandedA).join("\n"), /alpha-line-8/);

      const globalCollapsedA = renderer(messageA, { ...baseOptions, expanded: false }, theme);
      assert.ok(globalCollapsedA !== undefined);
      const resetText = plainLines(globalCollapsedA).join("\n");
      assert.match(resetText, /to expand/);
      assert.doesNotMatch(resetText, /alpha-line-8/);

      // Starting globally expanded: clicking cardA collapses only cardA while cardB stays expanded.
      const expandedA = renderer(messageA, { ...baseOptions, expanded: true }, theme);
      const expandedB = renderer(messageB, { ...baseOptions, expanded: true }, theme);
      assert.ok(expandedA !== undefined && expandedB !== undefined);
      assert.match(plainLines(expandedA).join("\n"), /alpha-line-8/);
      assert.match(plainLines(expandedB).join("\n"), /beta-line-8/);

      clickHeader(expandedA, "[intercom_message]");
      assert.match(plainLines(expandedA).join("\n"), /to expand/);
      assert.doesNotMatch(plainLines(expandedA).join("\n"), /alpha-line-8/);
      assert.match(plainLines(expandedB).join("\n"), /to collapse/);
      assert.match(plainLines(expandedB).join("\n"), /beta-line-8/);

      // Short messages keep a plain header without expand/collapse hints.
      const shortCard = renderer(makeMessage(makeLines("short", 3)), baseOptions, theme);
      assert.ok(shortCard !== undefined);
      const shortText = plainLines(shortCard).join("\n");
      assert.match(shortText, /\[intercom_message\]/);
      assert.doesNotMatch(shortText, /to expand|to collapse|more lines/);
    },
  );

  nodeIt(
    "caches collapsed header shortness per width, clears on invalidate, and guards actionText coordinates",
    async (t) => {
      const { renderer, theme } = await setupRenderer();
      const card = renderer(
        makeMessage(makeLines("short", 2)),
        { expanded: false, outputPad: 1, keyHint, keyText },
        theme,
      );
      assert.ok(card !== undefined);
      const markdownRender = t.mock.method(Markdown.prototype, "render");
      card.render(80);
      const afterFirst = markdownRender.mock.callCount();
      assert.equal(afterFirst, 2);
      card.render(80);
      // Re-rendering at the same width reuses both the cached header check and preview body.
      assert.equal(markdownRender.mock.callCount(), afterFirst);
      card.render(40);
      const afterResize = markdownRender.mock.callCount();
      assert.equal(afterResize - afterFirst, 2);
      card.invalidate();
      card.render(40);
      const afterInvalidate = markdownRender.mock.callCount();
      assert.equal(afterInvalidate - afterResize, 2);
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

  nodeIt("does not mark a full preview ending in an unpaired surrogate as clipped", async () => {
    const { renderer, theme } = await setupRenderer();
    const card = renderer(
      makeMessage(`${"a".repeat(4095)}\ud83d`),
      { expanded: false, outputPad: 1, keyHint, keyText },
      theme,
    );
    assert.ok(card);
    assert.doesNotMatch(plainLines(card, 4200).join("\n"), /to expand/u);
  });

  nodeIt(
    "renders a non-intercepting Text header when options.compactView is defined so left clicks bubble",
    async () => {
      const { renderer, theme } = await setupRenderer();
      for (const compactView of [false, true]) {
        const message = makeMessage(makeLines("fork", 8));
        const collapsedOptions: MessageRenderOptions & { compactView: boolean } = {
          expanded: false,
          outputPad: 1,
          compactView,
          keyHint,
          keyText,
        };
        const card = renderer(message, collapsedOptions, theme);
        assert.ok(card !== undefined);

        const collapsed = plainLines(card).join("\n");
        assert.match(collapsed, /to expand/);
        assert.match(collapsed, /fork-line-4/);
        assert.match(collapsed, /… 4 more lines/);
        assert.doesNotMatch(collapsed, /fork-line-8/);

        const result = clickHeader(card, "[intercom_message]");
        assert.equal(result.press, undefined);
        assert.equal(result.click, undefined);

        const expandedOptions: MessageRenderOptions & { compactView: boolean } = {
          ...collapsedOptions,
          expanded: true,
        };
        const expandedCard = renderer(message, expandedOptions, theme);
        assert.ok(expandedCard !== undefined);
        const expanded = plainLines(expandedCard).join("\n");
        assert.match(expanded, /to collapse/);
        assert.match(expanded, /fork-line-8/);
      }
    },
  );

  nodeIt(
    "toggles a single CustomMessageComponent independently on click across official and fork hosts",
    async () => {
      const { renderer } = await setupRenderer();
      const componentA = new CustomMessageComponent(makeMessage(makeLines("one", 8)), renderer);
      const componentB = new CustomMessageComponent(makeMessage(makeLines("two", 8)), renderer);

      assert.doesNotMatch(plainLines(componentA).join("\n"), /one-line-8/);
      assert.doesNotMatch(plainLines(componentB).join("\n"), /two-line-8/);

      clickHeader(componentA, "[intercom_message]");
      assert.match(plainLines(componentA).join("\n"), /one-line-8/);
      assert.doesNotMatch(plainLines(componentB).join("\n"), /two-line-8/);

      clickHeader(componentA, "[intercom_message]");
      assert.doesNotMatch(plainLines(componentA).join("\n"), /one-line-8/);
      assert.doesNotMatch(plainLines(componentB).join("\n"), /two-line-8/);

      clickHeader(componentA, "[intercom_message]");
      assert.match(plainLines(componentA).join("\n"), /one-line-8/);

      componentA.setExpanded(true);
      assert.match(plainLines(componentA).join("\n"), /one-line-8/);
      componentA.setExpanded(false);
      assert.doesNotMatch(plainLines(componentA).join("\n"), /one-line-8/);
    },
  );

  const compactOptions: MessageRenderOptions & { compactView: boolean } = {
    expanded: false,
    outputPad: 1,
    compactView: true,
    keyHint,
    keyText,
  };

  const nonBlank = (component: Component, width: number): string[] =>
    plainLines(component, width)
      .map((line) => line.trim())
      .filter((line) => line !== "");

  function makeIntercomFixture(model = "google/gemini-4-neon") {
    const forwarded = model === REMOTE_CLI_MODEL;
    const header = forwarded
      ? "**📨 Forwarded by relay-cli** · Reply via intercom send\n\n"
      : "**📨 From peer-worker-alpha** (id: `pi-1234567890abcdef`, Native session cwd: /tmp/a)\n\n";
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
    const card = render(message({}), { expanded: false, outputPad: 1, keyHint, keyText }, theme);
    assert.ok(card);
    assert.deepEqual(nonBlank(card, 80).slice(1, 5), [
      "Agent run abc: completed.",
      "Visible summary",
      "line of output",
      "line of output",
    ]);
    assert.ok(markdown.mock.callCount() > 0);
    assert.ok(
      markdown.mock.calls.every(({ result }) => result !== undefined && result.length <= 40),
    );
    clickHeader(card, "[agent-completion]");
    assert.ok(nonBlank(card, 80).includes("END"));
    assert.ok(
      markdown.mock.calls.some(({ result }) => result !== undefined && result.length > 6500),
    );
    clickHeader(card, "[agent-completion]");
    assert.equal(nonBlank(card, 80).includes("END"), false);
  });

  nodeIt("an open code block cannot swallow the omission notice or tail heading", async () => {
    const { renderers } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const head = "```text\nexample";
    const notice =
      "[Omitted middle bytes 15-1014 (1000 of 1028 bytes total). Full file: /tmp/report]";
    const body = `${head}\n\n${notice}\n\n## Conclusion`;
    const card = new CustomMessageComponent(
      {
        ...makeMessage(body, "agent-completion"),
        details: { page: { truncated: true, nextOffset: 15, tailOffset: 1015, size: 1028 } },
      },
      render,
    );
    card.setExpanded(true);
    assert.deepEqual(nonBlank(card, 120).slice(-2), [notice, "Conclusion"]);
  });

  nodeIt("parent notes after page.textEnd render outside a spanning tail code fence", async () => {
    const { renderers } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const header = "Agent run r1: completed.\n";
    const notice =
      "[Omitted middle bytes 15-1014 (1000 of 1040 bytes total). Full file: /tmp/report]";
    const output = `\`\`\`text\nexample\n\n${notice}\n\ncode()\n\`\`\`\nDone.`;
    const parentNote = "\n[Additional context]\n- **Check** line 1.";
    const body = `${header}${output}${parentNote}`;
    const card = new CustomMessageComponent(
      {
        ...makeMessage(body, "agent-completion"),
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
    card.setExpanded(true);
    const lines = nonBlank(card, 120);
    assert.equal(lines.at(-1), "- Check line 1.");
    assert.equal(lines.at(-2), "[Additional context]");
  });

  nodeIt("a collapsed summary never splits a surrogate pair at the preview cut", async () => {
    const { renderers, theme } = await setupRenderer();
    const render = renderers.get("agent-completion");
    assert.ok(render);
    const body = "summary".padEnd(4095, " ") + "😀";
    const card = render(
      {
        ...makeMessage(body, "agent-completion"),
        details: { id: "abc", status: "completed", page: textSpan("", body) },
      },
      compactOptions,
      theme,
    );
    assert.ok(card);
    assert.equal(nonBlank(card, 80)[1], "summary");
  });

  nodeIt("renders two-row compact summaries for intercom and completion", async () => {
    const { renderers, theme } = await setupRenderer();
    const intercomRenderer = renderers.get("intercom_message");
    const completionRenderer = renderers.get("agent-completion");
    assert.ok(intercomRenderer !== undefined);
    assert.ok(completionRenderer !== undefined);

    const intercomMsg = makeIntercomFixture();
    for (const width of [50, 120]) {
      const card: Component | undefined = intercomRenderer(intercomMsg, compactOptions, theme);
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
    const failedCard = completionRenderer(
      {
        ...makeMessage(`${failedHeader}Compiled 14 crates.`, "agent-completion"),
        details: {
          id: "89d68340-8d71-4eb8-96e2-78bb06546829",
          name: "build-worker",
          result: { status: "failed", error: "Build exited 101: unresolved import" },
          page: textSpan(failedHeader, "Compiled 14 crates."),
        },
      },
      compactOptions,
      theme,
    );
    assert.ok(failedCard !== undefined);
    assert.deepEqual(nonBlank(failedCard, 80), [
      "Agent build-worker · failed",
      "Build exited 101: unresolved import",
    ]);

    const completedHeader = "Agent run 4a98d3c9-cd65-4e1c-b411-66fd06f75823: completed.\n";
    const completedCard = completionRenderer(
      {
        ...makeMessage(`${completedHeader}All 18 tests pass.`, "agent-completion"),
        details: {
          id: "4a98d3c9-cd65-4e1c-b411-66fd06f75823",
          result: { status: "completed" },
          page: textSpan(completedHeader, "All 18 tests pass."),
        },
      },
      compactOptions,
      theme,
    );
    assert.ok(completedCard !== undefined);
    assert.deepEqual(nonBlank(completedCard, 80), [
      "Agent 4a98d3c9 · completed",
      "All 18 tests pass.",
    ]);
  });

  nodeIt(
    "falls back to message text without a page and keeps status visible for long actors",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const completionRenderer = renderers.get("agent-completion");
      assert.ok(completionRenderer !== undefined);
      const fallback = completionRenderer(
        {
          ...makeMessage("Fallback summary.", "agent-completion"),
          details: { id: "abc", status: "completed" },
        },
        compactOptions,
        theme,
      );
      assert.ok(fallback !== undefined);
      assert.deepEqual(nonBlank(fallback, 80), ["Agent abc · completed", "Fallback summary."]);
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
      const heading = nonBlank(longActor, 30)[0] ?? "";
      assert.match(heading, /failed · truncated/u);
    },
  );

  nodeIt(
    "preserves expanded details, official/legacy fallbacks, and click toggle on fork hosts",
    async () => {
      const { renderers, theme } = await setupRenderer();
      const intercomRenderer = renderers.get("intercom_message");
      const noteRenderer = renderers.get("subagent-notify");
      assert.ok(intercomRenderer !== undefined);
      assert.ok(noteRenderer !== undefined);

      const intercomMsg = makeIntercomFixture();
      const expanded = intercomRenderer(intercomMsg, { ...compactOptions, expanded: true }, theme);
      assert.ok(expanded !== undefined);
      assert.match(plainLines(expanded, 100).join("\n"), /pi-1234567890abcdef/);

      for (const fallbackOptions of [
        { expanded: false, outputPad: 1, keyHint, keyText },
        { ...compactOptions, compactView: false },
      ]) {
        const card = intercomRenderer(intercomMsg, fallbackOptions, theme);
        assert.ok(card !== undefined);
        assert.match(plainLines(card, 100).join("\n"), /\[intercom_message\]/);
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
      const unsupportedText = plainLines(unsupported, 80).join("\n");
      assert.match(unsupportedText, /\[intercom_message\]/);
      assert.doesNotMatch(unsupportedText, /hidden nested text/);

      const noteCard = noteRenderer(
        makeMessage("Heads-up note.", "subagent-notify"),
        compactOptions,
        theme,
      );
      assert.ok(noteCard !== undefined);
      assert.match(plainLines(noteCard, 80).join("\n"), /\[subagent-notify\]/);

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
        assert.match(plainLines(hostComponent, 80).join("\n"), /Second line\./);
        clickHeader(hostComponent, "[intercom_message]", 80);
        assert.equal(nonBlank(hostComponent, 80).length, 2);
      } else {
        const officialText = plainLines(hostComponent, 80).join("\n");
        assert.match(officialText, /\[intercom_message\]/);
        assert.match(officialText, /Verify 32 MiB payload limit/);
      }
    },
  );
});
