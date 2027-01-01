import "../support/isolated-home.ts";
import assert from "node:assert/strict";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test as nodeTest } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { gunzipSync } from "node:zlib";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import {
  CustomMessageComponent,
  getMarkdownTheme,
  initTheme,
  SessionManager,
  type Theme,
  ToolExecutionComponent,
} from "@earendil-works/pi-coding-agent";
import { TuiAltScreen, visibleWidth } from "@earendil-works/pi-tui";
import extension from "../../src/index.ts";
import { VirtualTerminal } from "../support/agent-observe-model.ts";
import { createNativeSessionFixture } from "../support/native-session.ts";

const cwd = "/workspace";
const id = "01234567-89ab-7cde-8fed-0123456789ab";
const forkEntryId = "12345678";
const model = "local-review/accounts/sandbox-team/routers/review-engine";
const args = {
  name: "index-review",
  prompt: "Review retry ordering.\n\nCheck simultaneous receipts.\nKeep the raw journal.",
  cwd: "/workspace/lane",
  model,
  thinking: "high",
  context: "fork",
  forkEntryId,
  readOnly: true,
  persistent: null,
};
const receipt = {
  id,
  receipt: "launch",
  name: args.name,
  model,
  cwd: args.cwd,
  sessionFile: "/private/saved-session.jsonl",
  thinking: "high",
  context: "fork",
  forkEntryId,
  readOnly: true,
  nativeReceipt: null,
  diagnostics: ["Fork cache cannot be reused."],
};
const launchResult = {
  details: receipt,
  content: [{ type: "text" as const, text: JSON.stringify(receipt) }],
  isError: false,
};
const options = { compactView: true, showImages: false };

function lines(card: ToolExecutionComponent, width = 46): string[] {
  const output = card.render(width);
  assert.ok(output.every((line) => visibleWidth(line) <= width));
  return output.map((line) => stripVTControlCharacters(line).trimEnd());
}

function click(card: ToolExecutionComponent, row: number, rendered: string[]): void {
  assert.ok(row >= 0, rendered.join("\n"));
  const result = card.handleMouse({
    type: "click",
    button: "left",
    x: 2,
    y: row,
    screenX: 2,
    screenY: row,
    width: 46,
    height: rendered.length,
    shift: false,
    alt: false,
    ctrl: false,
  });
  assert.equal(result?.handled, true, rendered.join("\n"));
}

await nodeTest(
  "native delegate cards show a useful cold preview and clean first-click expansion",
  async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "agent-tool-cards-"));
    initTheme("dark", false);
    const fx = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      configure: extension,
      bindExtensions: false,
    });
    try {
      const tool = fx.session.getToolDefinition("delegate");
      assert.ok(tool);
      const ui = new TuiAltScreen(new VirtualTerminal(46, 20), false);
      ui.requestRender = () => undefined;
      const card = new ToolExecutionComponent(
        "delegate",
        "call-launch",
        args,
        options,
        tool,
        ui,
        cwd,
      );
      const first = lines(card).join("\n");
      assert.match(first, /Delegate index-review.*Review retry/);
      assert.doesNotMatch(first, /forkEntryId|null|accounts\/sandbox-team|Keep the raw journal/);

      card.updateResult(launchResult);
      const collapsed = lines(card);
      assert.match(collapsed.join("\n"), /Launch recorded.*Read-only/);
      assert.match(collapsed.join("\n"), /Fork cache/);
      const clickTarget =
        typeof Reflect.get(card, "setCompactView") === "function"
          ? "Delegate index-review"
          : "Launch recorded";
      click(
        card,
        collapsed.findIndex((line) => line.includes(clickTarget)),
        collapsed,
      );
      const expanded = lines(card).join("\n");
      for (const value of [
        "review-engine",
        "high",
        "/workspace/lane",
        "Fork",
        "Read-only",
        "Review retry ordering.",
        "Check simultaneous receipts.",
        "Keep the raw journal.",
        "Fork cache cannot be reused.",
      ]) {
        assert.ok(expanded.includes(value), expanded);
      }
      assert.doesNotMatch(
        expanded,
        /01234567|12345678|saved-session|accounts\/sandbox-team|null|["{]/,
      );
      for (const value of [
        args.name,
        args.cwd,
        "review-engine",
        "Read-only",
        "Review retry ordering.",
      ]) {
        assert.equal(expanded.split(value).length, 2, expanded);
      }
      assert.equal(launchResult.details, receipt);
      assert.equal(launchResult.content[0]?.text, JSON.stringify(receipt));

      await fx.session.bindExtensions({ mode: "tui" });
      assert.match(lines(card).join("\n"), /Keep the raw journal/);
      const inherited = new ToolExecutionComponent(
        "delegate",
        "call-inherited",
        {
          prompt: "\n\u001b[31mReview the index.\u0007\n\n**Return a summary.**",
          cwd: null,
          model: "null",
          thinking: "null",
          readOnly: false,
        },
        options,
        tool,
        ui,
        cwd,
      );
      inherited.updateResult({
        ...launchResult,
        details: {
          ...receipt,
          model: "accounts/sandbox-team/deployments/examiner",
          cwd: join(homedir(), "repos", "index"),
          readOnly: false,
          thinking: "off",
        },
      });
      const inheritedCollapsed = lines(inherited).join("\n");
      assert.match(inheritedCollapsed, /Delegate · Review the index\./);
      assert.doesNotMatch(inheritedCollapsed, /Read-only|accounts|\u0007/);
      inherited.setExpanded(true);
      const inheritedExpanded = lines(inherited).join("\n");
      assert.match(inheritedExpanded, /examiner · Thinking: off/);
      assert.match(inheritedExpanded, /Fresh context/);
      assert.match(inheritedExpanded, /Directory: ~\/repos\/index/);
      assert.match(inheritedExpanded, /Return a summary\./);
      assert.doesNotMatch(inheritedExpanded, /Read-only|null|accounts\/sandbox-team|\*\*/);
      const emphasized = inherited
        .render(46)
        .find((line) => stripVTControlCharacters(line).includes("Return a summary."));
      if (getMarkdownTheme().bold("Return a summary.") !== "Return a summary.") {
        assert.match(emphasized ?? "", /\u001b\[1m/);
      }
    } finally {
      await fx.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await fx.dispose();
    }
  },
);

await nodeTest(
  "native colored delegate keeps settings whole and separates the receipt at phone and desktop widths",
  async (t) => {
    using root = mkdtempDisposableSync(join(tmpdir(), "agent-tool-layout-"));
    initTheme("dark", false);
    let theme: Theme | undefined;
    new CustomMessageComponent(
      { role: "custom", customType: "theme-probe", content: "theme", display: true, timestamp: 1 },
      (_message, _options, active) => {
        theme = active;
        return;
      },
    ).render(46);
    assert.ok(theme !== undefined);
    const active = theme;
    const fx = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      configure: extension,
      mode: "tui",
    });
    try {
      const tool = fx.session.getToolDefinition("delegate");
      assert.ok(tool);
      const ui = new TuiAltScreen(new VirtualTerminal(67, 29), false);
      ui.requestRender = () => undefined;
      const leaf = "catalog-verify-v4p1-flash-ultrafast";
      const selected = `local-review/accounts/sandbox-team/routers/${leaf}`;
      const prompt =
        "Compare the two inventory snapshots.\n\nCheck **duplicate entries**.\n\nReturn a short summary.";
      const card = new ToolExecutionComponent(
        "delegate",
        "call-layout",
        { name: "inventory-review", model: selected, thinking: "high", readOnly: true, prompt },
        options,
        tool,
        ui,
        cwd,
      );
      card.updateResult({
        ...launchResult,
        details: {
          ...receipt,
          name: "inventory-review",
          model: selected,
          cwd: join(homedir(), "inventory"),
          context: "fresh",
          diagnostics: [],
        },
      });
      card.setExpanded(true);
      for (const width of [46, 67, 97]) {
        await t.test(`${width} columns`, () => {
          const rendered = lines(card, width).map((line) => line.trim());
          const ansi = card.render(width);
          const promptRow = rendered.findIndex((line) => line.includes("Compare the two"));
          const metaStart = rendered.findIndex((line) => line.includes(leaf));
          assert.ok(promptRow >= 0, rendered.join("\n"));
          assert.ok(metaStart >= 0, rendered.join("\n"));
          const metadata = rendered.slice(metaStart, promptRow);
          assert.equal(metadata.length, width === 97 ? 1 : 2, rendered.join("\n"));
          for (const field of [leaf, "Thinking: high", "Fresh context", "Read-only"]) {
            assert.ok(
              metadata.some((line) => line.includes(field)),
              rendered.join("\n"),
            );
          }
          assert.ok(ansi.some((line) => line.includes(active.fg("accent", leaf))));
          assert.ok(ansi.some((line) => line.includes(active.fg("text", "high"))));
          assert.doesNotMatch(ansi[promptRow] ?? "", /\u001b\[1m/u);
          const outcomeRow = rendered.findIndex((line) => line.includes("✓ Launch recorded"));
          assert.equal(rendered[outcomeRow - 1], "", rendered.join("\n"));
          assert.match(rendered[outcomeRow] ?? "", /✓ Launch recorded · Directory: ~\/inventory/u);
          assert.equal(ansi[outcomeRow]?.includes(active.fg("success", "✓ ")), true);
          assert.doesNotMatch(
            rendered.join("\n"),
            /accounts\/sandbox-team|saved-session|01234567/u,
          );
        });
      }
    } finally {
      await fx.session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
      await fx.dispose();
    }
  },
);

await nodeTest(
  "delegate cards show an explicit requested directory and terminal launch outcomes",
  async (t) => {
    using root = mkdtempDisposableSync(join(tmpdir(), "agent-tool-outcome-"));
    initTheme("dark", false);
    const fx = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      configure: extension,
      bindExtensions: false,
    });
    try {
      const tool = fx.session.getToolDefinition("delegate");
      assert.ok(tool);
      const ui = new TuiAltScreen(new VirtualTerminal(46, 20), false);
      ui.requestRender = () => undefined;
      const card = new ToolExecutionComponent(
        "delegate",
        "call-terminal",
        { prompt: args.prompt, cwd: "../review-lane" },
        options,
        tool,
        ui,
        cwd,
      );
      await t.test("keeps the relative directory pending and after a rejection", () => {
        card.setExpanded(true);
        const pending = lines(card).join("\n");
        card.updateResult({
          content: [{ type: "text", text: "Model unavailable." }],
          isError: true,
        });
        const rejected = lines(card).join("\n");
        const directory = /Requested directory: \.\.\/review-lane/u;
        assert.deepEqual(
          [directory.test(pending), directory.test(rejected)],
          [true, true],
          `${pending}\n${rejected}`,
        );
        assert.match(rejected, /Model unavailable/);
      });

      for (const [status, error] of [
        ["stopped", "Stopped by owner"],
        ["failed", "Model unavailable"],
        ["completed", undefined],
      ] as const) {
        await t.test(`shows an already ${status} child in the collapsed result`, () => {
          card.updateResult({
            ...launchResult,
            details: {
              ...receipt,
              cwd: "/workspace/review-lane",
              readOnly: false,
              diagnostics: [],
              result: { status, error },
            },
          });
          card.setExpanded(false);
          const collapsed = lines(card).join("\n");
          assert.ok(collapsed.includes(`Child ${status}`), collapsed);
          assert.doesNotMatch(collapsed, /Launch recorded|Requested directory/);
          if (error !== undefined) {
            assert.ok(collapsed.includes(error), collapsed);
          }
          card.setExpanded(true);
          const expanded = lines(card).join("\n");
          assert.match(expanded, /Directory: \/workspace\/review-lane/);
          assert.doesNotMatch(expanded, /Requested directory/);
        });
      }
    } finally {
      await fx.dispose();
    }
  },
);

await nodeTest(
  "routine handled successes take one line while errors and management details remain visible",
  async (t) => {
    using root = mkdtempDisposableSync(join(tmpdir(), "run-tool-cards-"));
    initTheme("dark", false);
    const fx = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      configure: extension,
      bindExtensions: false,
    });
    try {
      const tool = fx.session.getToolDefinition("agent_runs");
      assert.ok(tool);
      const ui = new TuiAltScreen(new VirtualTerminal(46, 20), false);
      ui.requestRender = () => undefined;
      const createCard = (action: string, targets: Record<string, unknown> = { id }) =>
        new ToolExecutionComponent(
          "agent_runs",
          `call-${action}`,
          { action, ...targets },
          options,
          tool,
          ui,
          cwd,
        );
      const render = (action: string, text: string, isError: boolean, details: unknown = {}) => {
        const card = createCard(action);
        card.updateResult({ content: [{ type: "text", text }], details, isError });
        return card;
      };
      const handled = createCard("handled");
      const pendingSingle = lines(handled).join("\n");
      assert.match(pendingSingle, /Mark reports handled 01234567/);
      assert.ok(!pendingSingle.includes(id));
      const visibleHandledLines = () =>
        lines(handled)
          .map((line) => line.trim())
          .filter(Boolean);
      for (const [text, acknowledgement] of [
        ["Handled 1 child report.", "Handled 1 child report."],
        ["Review acknowledged.\u0007\nReport filed.", "Review acknowledged. Report filed."],
      ] as const) {
        handled.updateResult({
          content: [{ type: "text", text }],
          details: { ids: [id] },
          isError: false,
        });
        for (const expanded of [false, true]) {
          handled.setExpanded(expanded);
          assert.deepEqual(visibleHandledLines(), [acknowledgement]);
        }
      }
      handled.updateResult({
        content: [
          { type: "text", text: "Review acknowledged." },
          { type: "text", text: "Report filed." },
        ],
        details: { ids: [id] },
        isError: false,
      });
      assert.deepEqual(visibleHandledLines(), ["Review acknowledged.", "Report filed."]);
      await t.test("shows the batch being handled before result and after rejection", () => {
        const reviewing = createCard("handled", {
          ids: [id, "abcdefgh-xxxx-xxxx-xxxx-xxxxxxxxxxxx"],
        });
        const pending = lines(reviewing).join("\n");
        reviewing.updateResult({
          content: [{ type: "text", text: "No matching child report on this branch." }],
          isError: true,
        });
        const rejected = lines(reviewing).join("\n");
        const operation = /Mark reports handled.*2 report IDs/u;
        assert.deepEqual(
          [operation.test(pending), operation.test(rejected)],
          [true, true],
          `${pending}\n${rejected}`,
        );
        assert.match(rejected, /No matching child report on this branch/);
        assert.doesNotMatch(rejected, /01234567|abcdefgh/);
      });
      for (const action of ["list", "unhandled", "inspect", "stop", "continue"]) {
        const card = render(action, "First line\nReason for outcome", false, {
          ...receipt,
          receipt: "continuation",
        });
        card.setExpanded(true);
        assert.match(lines(card).join("\n"), /First line\s+Reason for outcome/);
      }
      await t.test("distinguishes explicit fixed thinking, persistent, and inherited mode", () => {
        for (const [persistent, expected] of [
          [false, "Fixed thinking"],
          [true, "Persistent"],
          [undefined, undefined],
        ] as const) {
          const continued = createCard("continue", { id, persistent });
          continued.setExpanded(true);
          const text = lines(continued).join("\n");
          if (expected === undefined) {
            assert.doesNotMatch(text, /Fixed thinking|Persistent/);
          } else {
            assert.ok(text.includes(expected), text);
          }
        }
        const override = createCard("continue", { id, persistent: false, thinking: "low" });
        override.setExpanded(true);
        assert.match(lines(override).join("\n"), /Fixed thinking: low/);
      });
    } finally {
      await fx.dispose();
    }
  },
);

await nodeTest(
  "reopened session export keeps the full assignment and machine receipt",
  async () => {
    using root = mkdtempDisposableSync(join(tmpdir(), "agent-tool-export-"));
    initTheme("dark", false);
    const selector = `${model}:high`;
    const { thinking: _thinking, ...suffixedArgs } = args;
    const manager = SessionManager.create(root.path, join(root.path, "sessions"));
    manager.appendMessage({ role: "user", content: "Start review.", timestamp: 1 });
    manager.appendMessage(
      fauxAssistantMessage(
        [
          {
            type: "toolCall",
            name: "delegate",
            id: "call-launch",
            arguments: { ...suffixedArgs, model: selector },
          },
        ],
        { stopReason: "toolUse", timestamp: 2 },
      ),
    );
    manager.appendMessage({
      ...launchResult,
      role: "toolResult",
      toolCallId: "call-launch",
      toolName: "delegate",
      timestamp: 3,
    });
    const journal = manager.getSessionFile();
    assert.ok(journal !== undefined);
    const fx = await createNativeSessionFixture({
      cwd: root.path,
      agentDir: root.path,
      configure: extension,
      bindExtensions: false,
      sessionManager: SessionManager.open(journal),
    });
    try {
      const html = readFileSync(
        await fx.session.exportToHtml(join(root.path, "export.html")),
        "utf8",
      );
      const script = /<script\b([^>]*\bid="session-data"[^>]*)>([^<]+)<\/script>/u.exec(html);
      assert.ok(script?.[2] !== undefined);
      const encoded = Buffer.from(script[2].trim(), "base64");
      const data =
        script[1]?.includes('data-encoding="gzip"') === true ? gunzipSync(encoded) : encoded;
      const json = data.toString("utf8");
      const parsed: unknown = JSON.parse(json);
      assert.ok(parsed !== null && typeof parsed === "object");
      const exportTools: unknown = Reflect.get(parsed, "renderedTools");
      assert.ok(exportTools !== null && typeof exportTools === "object");
      const custom: unknown = Reflect.get(exportTools, "call-launch");
      assert.ok(custom !== null && typeof custom === "object");
      const callHtml: unknown = Reflect.get(custom, "callHtml");
      assert.equal(typeof callHtml, "string");
      assert.match(String(callHtml), /Keep the raw journal\./);
      assert.match(String(callHtml), /review-engine:high/);
      assert.doesNotMatch(
        JSON.stringify(custom),
        /01234567|12345678|saved-session|local-review\/|accounts\/sandbox-team|Thinking: high/,
      );
      assert.ok(json.includes(selector));
      assert.ok(json.includes(id));
      assert.ok(json.includes(receipt.sessionFile));
      assert.ok(json.includes(JSON.stringify(JSON.stringify(receipt))));
    } finally {
      await fx.dispose();
    }
  },
);
