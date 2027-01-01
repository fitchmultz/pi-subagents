import { isAbsolute, resolve } from "node:path";
import type { Theme, ThemeColor, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { sanitizeTerminalInline, sanitizeTerminalText } from "./intercom-text.ts";
import { fireworksModelLeaf } from "./model-label.ts";
import { shortenCwd } from "./path-label.ts";
import { isRecord, isUnknownArray, recordAt, type UnknownRecord } from "./unknown.ts";

type CallRenderer = NonNullable<ToolDefinition["renderCall"]>;
type ResultRenderer = NonNullable<ToolDefinition["renderResult"]>;
export interface AgentToolCardLayout {
  readonly wrap: (text: string, width: number) => readonly string[];
  readonly fit: (text: string, width: number) => string;
  readonly prompt: (text: string, width: number, theme: Theme) => readonly string[];
}

function argsRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function selector(value: unknown): string | undefined {
  // The tool argument preparation hook treats the string "null" as omitted.
  return value === "null" ? undefined : sanitizeTerminalInline(value);
}

function modelLabel(model: string | undefined): string | undefined {
  if (model === undefined) {
    return;
  }
  const withoutProvider = model.slice(model.indexOf("/") + 1);
  return fireworksModelLeaf(model) ?? fireworksModelLeaf(withoutProvider) ?? withoutProvider;
}

function workingDirectory(value: unknown, cwd: string): string | undefined {
  if (typeof value !== "string" || value === "" || resolve(cwd, value) === resolve(cwd)) {
    return;
  }
  return sanitizeTerminalInline(isAbsolute(value) ? shortenCwd(value) : value);
}

function absoluteDirectory(value: unknown): string | undefined {
  return typeof value === "string" && isAbsolute(value)
    ? sanitizeTerminalInline(shortenCwd(resolve(value)))
    : undefined;
}

function launchDirectoryLabel(value: unknown, showRelative: boolean): string | undefined {
  const absolute = absoluteDirectory(value);
  if (absolute !== undefined) {
    return `Directory: ${absolute}`;
  }
  const relative = showRelative ? sanitizeTerminalInline(value) : undefined;
  return relative === undefined ? undefined : `Requested directory: ${relative}`;
}

function assignment(value: unknown): string {
  return typeof value === "string" ? sanitizeTerminalText(value).trimEnd() : "";
}

interface CardField {
  readonly text: string;
  readonly color: ThemeColor;
  readonly prefix?: readonly [text: string, color: ThemeColor];
}

function settings(args: UnknownRecord, fixed = false): CardField[] {
  const model = modelLabel(selector(args["model"]));
  const thinking = selector(args["thinking"]);
  const fields: CardField[] = model === undefined ? [] : [{ text: model, color: "accent" }];
  if (args["persistent"] === true) {
    fields.push({ text: "Persistent", color: "text" });
  } else if (thinking !== undefined) {
    fields.push({
      text: thinking,
      color: "text",
      prefix: [fixed ? "Fixed thinking: " : "Thinking: ", "muted"],
    });
  } else if (fixed) {
    fields.push({ text: "Fixed thinking", color: "text" });
  }
  return fields;
}

function contextLabel(args: UnknownRecord): string {
  if (args["context"] !== "fork") {
    return "Fresh context";
  }
  return sanitizeTerminalInline(args["forkEntryId"]) === undefined
    ? "Forked context"
    : "Fork from selected entry";
}

function inheritedSettings(args: UnknownRecord, details: UnknownRecord): CardField[] {
  const selectedModel = selector(details["model"]);
  const requestedModel = selector(args["model"]);
  const thinking = selector(details["thinking"]);
  // A matching suffix is part of the already rendered selector, not another setting.
  const explicitSuffix =
    selectedModel !== undefined &&
    thinking !== undefined &&
    requestedModel === `${selectedModel}:${thinking}`;
  return settings({
    model: requestedModel === undefined ? selectedModel : undefined,
    thinking: selector(args["thinking"]) === undefined && !explicitSuffix ? thinking : undefined,
    persistent: details["persistent"] === true && args["persistent"] !== true,
  });
}

function launchOutcome(
  status: unknown,
): readonly [label: string, color: ThemeColor, glyph: string] {
  switch (status) {
    case "completed":
      return ["Child completed", "text", "✓"];
    case "stopped":
      return ["Child stopped", "warning", "■"];
    case "failed":
      return ["Child failed", "error", "×"];
    default:
      return ["Launch recorded", "text", "✓"];
  }
}

function reportsTarget(args: UnknownRecord): string | undefined {
  const id = sanitizeTerminalInline(args["id"])?.slice(0, 8);
  const ids = args["ids"];
  if (isUnknownArray(ids) && ids.length > 0) {
    const count = `${ids.length} report ID${ids.length === 1 ? "" : "s"}`;
    return id === undefined ? count : `${id} and ${count}`;
  }
  return id;
}

function appendText(
  lines: string[],
  text: string | undefined,
  color: ThemeColor,
  theme: Theme,
  layout: AgentToolCardLayout,
  width: number,
): void {
  if (text !== undefined && text !== "") {
    for (const line of layout.wrap(text, width)) {
      lines.push(theme.fg(color, line.trimEnd()));
    }
  }
}

function appendFields(
  lines: string[],
  fields: readonly CardField[],
  theme: Theme,
  layout: AgentToolCardLayout,
  width: number,
): void {
  const separator = " · ";
  let plainRow = "";
  let styledRow = "";
  for (const { text, color, prefix } of fields) {
    const plain = (prefix?.[0] ?? "") + text;
    const joined = plainRow + separator + plain;
    if (plainRow !== "" && layout.fit(joined, width) !== joined) {
      lines.push(styledRow);
      plainRow = "";
      styledRow = "";
    }
    if (layout.fit(plain, width) !== plain) {
      // A field can wrap only when it cannot fit even on an empty row.
      appendText(lines, plain, color, theme, layout, width);
      continue;
    }
    const styled =
      (prefix === undefined ? "" : theme.fg(prefix[1], prefix[0])) + theme.fg(color, text);
    plainRow += (plainRow === "" ? "" : separator) + plain;
    styledRow += (styledRow === "" ? "" : theme.fg("muted", separator)) + styled;
  }
  if (styledRow !== "") {
    lines.push(styledRow);
  }
}

function appendPrompt(
  lines: string[],
  prompt: string,
  theme: Theme,
  layout: AgentToolCardLayout,
  width: number,
): void {
  if (prompt !== "") {
    for (const line of layout.prompt(prompt, width, theme)) {
      lines.push(line);
    }
  }
}

function heading(
  title: string,
  target: string | undefined,
  preview: string | undefined,
  theme: Theme,
  layout: AgentToolCardLayout,
  width: number,
): string {
  const name = target === undefined ? "" : ` ${target}`;
  const body = preview === undefined ? "" : ` · ${preview}`;
  const fitted = layout.fit(title + name + body, width);
  const prefix = theme.fg("toolTitle", theme.bold(fitted.slice(0, title.length)));
  const end = title.length + name.length;
  return (
    prefix +
    (name === "" ? "" : theme.fg("accent", fitted.slice(title.length, end))) +
    (body === "" ? "" : theme.fg("text", fitted.slice(end)))
  );
}

function showFullCall(context: Parameters<CallRenderer>[2]): boolean {
  // Official Pi's static export renders the call once with finalized arguments and expanded=false.
  // Live cards arrive with a prior component before the host marks execution and args complete.
  return (
    context.expanded ||
    (context.lastComponent === undefined && context.executionStarted && context.argsComplete)
  );
}

const runActions: Readonly<Record<string, string>> = {
  list: "List agent runs",
  inspect: "Inspect agent run",
  continue: "Continue agent run",
  stop: "Stop agent run",
  unhandled: "List unhandled reports",
};

function runRange(args: UnknownRecord): string {
  const fields = [
    ["Offset", args["offset"]],
    ["End offset", args["endOffset"]],
    ["Length", args["length"]],
  ] as const;
  return fields
    .flatMap(([label, value]) => (typeof value === "number" ? [`${label}: ${value}`] : []))
    .join(" · ");
}

export function createAgentToolCards(
  getLayout: () => AgentToolCardLayout,
  renderDefaultResult: ResultRenderer,
): {
  readonly delegate: { readonly renderCall: CallRenderer; readonly renderResult: ResultRenderer };
  readonly runs: { readonly renderCall: CallRenderer; readonly renderResult: ResultRenderer };
} {
  function card(
    draw: (layout: AgentToolCardLayout, width: number) => readonly string[],
  ): Component {
    let last: { layout: AgentToolCardLayout; width: number; lines: readonly string[] } | undefined;
    return {
      render(width) {
        if (width < 1) {
          return [];
        }
        const layout = getLayout();
        if (last?.layout !== layout || last.width !== width) {
          last = { layout, width, lines: draw(layout, width) };
        }
        return last.lines;
      },
      invalidate() {
        last = undefined;
      },
    };
  }

  const renderDelegateCall: CallRenderer = (value, theme, context) => {
    const args = argsRecord(value);
    const name = sanitizeTerminalInline(args["name"]);
    const prompt = assignment(args["prompt"]);
    const full = showFullCall(context);
    const firstLine = full
      ? undefined
      : sanitizeTerminalInline(prompt.trimStart().split("\n", 1)[0]);
    const fields: CardField[] = full
      ? [...settings(args), { text: contextLabel(args), color: "muted" }]
      : [];
    if (full && args["readOnly"] === true) {
      fields.push({ text: "Read-only", color: "muted" });
    }
    const cwd = full
      ? launchDirectoryLabel(args["cwd"], context.isPartial || context.isError)
      : undefined;
    return card((layout, width) => {
      const lines = [heading("Delegate", name, firstLine, theme, layout, width)];
      if (full) {
        appendFields(lines, fields, theme, layout, width);
        appendText(lines, cwd, "muted", theme, layout, width);
        appendPrompt(lines, prompt, theme, layout, width);
      }
      return lines;
    });
  };

  const renderDelegateResult: ResultRenderer = (result, options, theme, context) => {
    const details = argsRecord(result.details);
    if (
      context.isError ||
      options.isPartial ||
      details["receipt"] !== "launch" ||
      typeof details["sessionFile"] !== "string"
    ) {
      return renderDefaultResult(result, options, theme, context);
    }
    const args = argsRecord(context.args);
    const inherited = options.expanded ? inheritedSettings(args, details) : [];
    // A saved call's context.cwd can reflect a later directory change. For omitted
    // and relative paths, only the receipt knows the actual launch directory.
    const cwd =
      options.expanded && absoluteDirectory(args["cwd"]) === undefined
        ? absoluteDirectory(details["cwd"])
        : undefined;
    const diagnostics = isUnknownArray(details["diagnostics"])
      ? details["diagnostics"].filter((item): item is string => typeof item === "string")
      : [];
    const earlyResult = recordAt(details, "result");
    const earlyError = earlyResult?.["error"];
    const [outcome, color, glyph] = launchOutcome(earlyResult?.["status"]);
    const readOnly =
      details["readOnly"] === true && (!options.expanded || args["readOnly"] !== true);
    const errorPreview = sanitizeTerminalInline(earlyError);
    const diagnosticPreview = options.expanded
      ? undefined
      : (errorPreview ?? sanitizeTerminalInline(diagnostics[0]));
    const expand = context.keyHint("app.tools.expand", "to expand");
    return card((layout, width) => {
      const status =
        readOnly && (options.expanded || errorPreview === undefined)
          ? `${outcome} · Read-only`
          : outcome;
      if (options.expanded) {
        const lines = [""];
        const footer: CardField[] = [
          {
            text: status,
            color: color === "text" ? "muted" : color,
            prefix: [`${glyph} `, color === "text" ? "success" : color],
          },
        ];
        if (cwd !== undefined) {
          footer.push({ text: `Directory: ${cwd}`, color: "muted" });
        }
        appendFields(lines, footer, theme, layout, width);
        appendFields(lines, inherited, theme, layout, width);
        if (typeof earlyError === "string") {
          appendText(lines, sanitizeTerminalText(earlyError), "error", theme, layout, width);
        }
        for (const diagnostic of diagnostics) {
          appendText(lines, sanitizeTerminalText(diagnostic), "warning", theme, layout, width);
        }
        return lines;
      }
      const fit = layout.fit(
        diagnosticPreview === undefined ? status : `${status} · ${diagnosticPreview}`,
        width,
      );
      return [
        theme.fg(color, fit.slice(0, status.length)) +
          theme.fg(errorPreview === undefined ? "warning" : "error", fit.slice(status.length)),
        theme.fg("muted", layout.fit(`(${sanitizeTerminalInline(expand) ?? "expand"})`, width)),
      ];
    });
  };

  const renderRunsCall: CallRenderer = (value, theme, context) => {
    const args = argsRecord(value);
    const action = args["action"];
    if (action === "handled") {
      if (!context.isPartial && !context.isError) {
        // The finished outcome already says what happened and how many reports were handled.
        return card(() => []);
      }
      const target = reportsTarget(args);
      return card((layout, width) => [
        heading("Mark reports handled", target, undefined, theme, layout, width),
      ]);
    }
    const title =
      typeof action === "string" && Object.hasOwn(runActions, action)
        ? (runActions[action] ?? "Agent runs")
        : "Agent runs";
    const id = sanitizeTerminalInline(args["id"]);
    const prompt = assignment(args["prompt"]);
    const full = showFullCall(context);
    const firstLine = full
      ? undefined
      : sanitizeTerminalInline(prompt.trimStart().split("\n", 1)[0]);
    return card((layout, width) => {
      const lines = [heading(title, full ? id : id?.slice(0, 8), firstLine, theme, layout, width)];
      if (full) {
        const cwd = workingDirectory(args["cwd"], context.cwd);
        const mode = args["readOnly"];
        const fields = settings(args, action === "continue" && args["persistent"] === false);
        if (typeof mode === "boolean") {
          fields.push({ text: mode ? "Read-only" : "Can edit", color: "muted" });
        }
        appendFields(lines, fields, theme, layout, width);
        appendText(
          lines,
          cwd === undefined ? undefined : `Directory: ${cwd}`,
          "muted",
          theme,
          layout,
          width,
        );
        appendText(lines, runRange(args), "muted", theme, layout, width);
        appendPrompt(lines, prompt, theme, layout, width);
      }
      return lines;
    });
  };

  const renderRunsResult: ResultRenderer = (result, options, theme, context) => {
    const ids = recordAt(result, "details")?.["ids"];
    if (
      !context.isError &&
      !options.isPartial &&
      argsRecord(context.args)["action"] === "handled" &&
      isUnknownArray(ids) &&
      ids.length > 0 &&
      ids.every((id) => typeof id === "string")
    ) {
      const outcome = `Handled ${ids.length} child report${ids.length === 1 ? "" : "s"}.`;
      return card((layout, width) => [theme.fg("dim", layout.fit(outcome, width))]);
    }
    return renderDefaultResult(result, options, theme, context);
  };

  return {
    delegate: { renderCall: renderDelegateCall, renderResult: renderDelegateResult },
    runs: { renderCall: renderRunsCall, renderResult: renderRunsResult },
  };
}
