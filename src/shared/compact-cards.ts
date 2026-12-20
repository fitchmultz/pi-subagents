import {
  getMarkdownTheme,
  truncateToVisualLines,
  type ExtensionAPI,
  type MessageRenderer,
  type Theme,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
  Box,
  Container,
  Markdown,
  Spacer,
  Text,
  TruncatedText,
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import type { RunStatus } from "../agent/run-state.ts";
import { readInboundEntry } from "../pi-intercom/inbound-record.ts";
import { normalizeLine } from "../pi-intercom/message-format.ts";
import { REMOTE_CLI_MODEL } from "../pi-intercom/remote-metadata.ts";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./compact-card-preview.ts";
import { readMessageText } from "./message-text.ts";
import { actionText } from "./tui-action.ts";
import { isRecord, isUnknownArray, recordAt } from "./unknown.ts";

export * as hostSDK from "@earendil-works/pi-coding-agent";

function messageText({ content, customType, details }: Parameters<MessageRenderer>[0]): string {
  const text =
    typeof content === "string"
      ? content
      : content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n");
  if (text !== "" || !isRecord(details)) {
    return text;
  }
  if (customType === "agent-completion") {
    const page = recordAt(details, "page");
    return typeof page?.text === "string" ? page.text : text;
  }
  return customType === "intercom_message" && typeof details.bodyText === "string"
    ? details.bodyText
    : text;
}

function preview(
  content: Component,
  expanded: boolean | (() => boolean),
  theme: Theme,
  expandHint?: string,
): Component {
  if (expanded === true) {
    return content;
  }
  const isExpanded = typeof expanded === "function" ? expanded : () => expanded;
  let cache: { width: number; lines: readonly string[] } | undefined;
  return {
    render(width) {
      if (isExpanded()) {
        return content.render(width);
      }
      if (cache?.width !== width) {
        const { visualLines, skippedCount } = truncateToVisualLines(
          content.render(width).join("\n"),
          COMPACT_PREVIEW_LINES,
          width,
          0,
          "start",
        );
        const hint = theme.fg("dim", omittedLinesHint(skippedCount, expandHint));
        cache = {
          width,
          lines: skippedCount > 0 ? [...visualLines, truncateToWidth(hint, width)] : visualLines,
        };
      }
      return cache.lines;
    },
    invalidate() {
      cache = undefined;
      content.invalidate();
    },
  };
}

export const renderCompactResult: NonNullable<ToolDefinition["renderResult"]> = (
  result,
  { expanded },
  theme,
  context,
) =>
  preview(
    new Text(
      theme.fg(
        "toolOutput",
        result.content
          .filter((block) => block.type === "text")
          .map((block) => block.text)
          .join("\n"),
      ),
      0,
      0,
    ),
    expanded,
    theme,
    // Pi injects keyHint so the hint shows the user's configured keys.
    context.keyHint("app.tools.expand", "to expand"),
  );

function shortRunId(value: unknown): string | undefined {
  const id = normalizeLine(value);
  return id === undefined || id.length <= 8 ? id : id.slice(0, 8);
}

interface CompactCardSummary {
  readonly title: string;
  readonly body?: string | undefined;
}

function intercomCompactSummary(
  message: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  if (readMessageText(message.content, message.details) === undefined) {
    return undefined;
  }
  const entry = readInboundEntry(message);
  if (entry === undefined) {
    return undefined;
  }
  const sender = normalizeLine(entry.from.name) ?? normalizeLine(entry.from.id);
  if (sender === undefined) {
    return undefined;
  }
  const forwarded = entry.from.model === REMOTE_CLI_MODEL && entry.from.nativeSender !== true;
  const heading = forwarded ? `📨 Forwarded by ${sender}` : `📨 From ${sender}`;
  const body = normalizeLine(entry.message.content.text);
  return {
    title: theme.fg("customMessageLabel", theme.bold(heading)),
    ...(body === undefined ? {} : { body: theme.fg("customMessageText", body) }),
  };
}

type CompletionDisposition = Exclude<RunStatus, "running">;

function completionStatusColor(status: CompletionDisposition): "success" | "error" | "warning" {
  if (status === "completed") {
    return "success";
  }
  return status === "failed" ? "error" : "warning";
}

function completionDisposition(value: unknown): CompletionDisposition | undefined {
  return value === "completed" ||
    value === "failed" ||
    value === "stopped" ||
    value === "interrupted"
    ? value
    : undefined;
}

function completionBody(
  message: Parameters<MessageRenderer>[0],
  status: CompletionDisposition,
  error: string | undefined,
  theme: Theme,
): string | undefined {
  if (error !== undefined) {
    return theme.fg(status === "failed" ? "error" : "warning", error);
  }
  const output = normalizeLine(readMessageText(message.content, recordAt(message.details, "page")));
  return output === undefined ? undefined : theme.fg("customMessageText", output);
}

function completionCompactSummary(
  message: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  const { details } = message;
  if (!isRecord(details)) {
    return undefined;
  }
  const result = recordAt(details, "result");
  const status = completionDisposition(result === undefined ? details.status : result.status);
  const actor = normalizeLine(details.name) ?? shortRunId(details.id) ?? shortRunId(result?.id);
  if (status === undefined || actor === undefined) {
    return undefined;
  }
  const title = `${theme.fg("customMessageLabel", theme.bold(`Agent ${actor}`))} ${theme.fg("dim", "·")} ${theme.fg(completionStatusColor(status), status)}`;
  const body = completionBody(message, status, normalizeLine(result?.error), theme);
  return { title, ...(body === undefined ? {} : { body }) };
}

function firstFindingReason(escalation: Readonly<Record<string, unknown>>): string | undefined {
  const first: unknown = Array.isArray(escalation.findings) ? escalation.findings[0] : undefined;
  if (!isRecord(first)) {
    return undefined;
  }
  const file = normalizeLine(first.file);
  const why = normalizeLine(first.why);
  return file !== undefined && why !== undefined ? `${file}: ${why}` : undefined;
}

function pauseNumberLabel(value: unknown): string {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? ` #${value}` : "";
}

function escalationCompactSummary(
  message: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  const { details } = message;
  const escalation = recordAt(details, "escalation");
  if (!isRecord(details) || escalation === undefined) {
    return undefined;
  }
  const actor =
    normalizeLine(details.name) ?? shortRunId(details.id) ?? shortRunId(escalation.runId);
  const reason = firstFindingReason(escalation) ?? normalizeLine(escalation.summary);
  if (actor === undefined || reason === undefined) {
    return undefined;
  }
  const heading = `Overseer pause${pauseNumberLabel(escalation.pauseNumber)}`;
  const title = `${theme.fg("warning", theme.bold(heading))} ${theme.fg("dim", "·")} ${theme.fg("customMessageLabel", theme.bold(actor))}`;
  return { title, body: theme.fg("customMessageText", reason) };
}

function watchdogCompactSummary(
  { details }: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  if (!isRecord(details) || !isUnknownArray(details.runs)) {
    return undefined;
  }
  const { activeCount, overdueCount } = details;
  if (typeof activeCount !== "number" || typeof overdueCount !== "number") {
    return undefined;
  }
  const names = details.runs
    .filter(isRecord)
    .map((run) => normalizeLine(run.name) ?? shortRunId(run.id))
    .filter((name): name is string => name !== undefined);
  const title = `${theme.fg("customMessageLabel", theme.bold("Child check-in"))} ${theme.fg("dim", "·")} ${activeCount} active, ${overdueCount} due`;
  return names.length === 0
    ? { title }
    : { title, body: theme.fg("customMessageText", names.join(", ")) };
}

function compactCardSummary(
  type: string,
  message: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  switch (type) {
    case "intercom_message":
      return intercomCompactSummary(message, theme);
    case "agent-completion":
      return completionCompactSummary(message, theme);
    case "agent-escalation":
      return escalationCompactSummary(message, theme);
    case "agent-watchdog":
      return watchdogCompactSummary(message, theme);
    default:
      return undefined;
  }
}

function renderCompactSummaryCard(
  summary: CompactCardSummary,
  outputPad: number,
  theme: Theme,
): Component {
  const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
  box.addChild(new TruncatedText(summary.title, 0, 0));
  if (summary.body !== undefined) {
    box.addChild(new TruncatedText(summary.body, 0, 0));
  }
  return box;
}

export function createCompactMessageRenderers(
  types: readonly string[],
): Map<string, MessageRenderer> {
  const expandedByMessage = new WeakMap<object, { global: boolean; expanded: boolean }>();
  const renderers = new Map<string, MessageRenderer>();
  for (const type of types) {
    renderers.set(type, (message, options, theme) => {
      const { outputPad } = options;
      const compactView: unknown = Reflect.get(options, "compactView");
      if (compactView === true && !options.expanded) {
        const summary = compactCardSummary(type, message, theme);
        if (summary !== undefined) {
          return renderCompactSummaryCard(summary, outputPad, theme);
        }
      }
      const nativeClick = compactView !== undefined;
      const text = messageText(message);
      const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
      const markdown = new Markdown(text, 0, 0, getMarkdownTheme(), {
        color: (line) => theme.fg("customMessageText", line),
      });
      const isExpanded = (): boolean => {
        if (nativeClick) {
          return options.expanded;
        }
        const saved = expandedByMessage.get(message);
        if (saved !== undefined) {
          if (saved.global === options.expanded) {
            return saved.expanded;
          }
          expandedByMessage.delete(message);
        }
        return options.expanded;
      };
      const body = preview(markdown, nativeClick ? options.expanded : isExpanded, theme);
      box.addChild(
        new (class extends Container {
          override render(width: number): readonly string[] {
            this.clear();
            const label = theme.fg("customMessageLabel", theme.bold(`[${type}]`));
            if (markdown.render(width).length <= COMPACT_PREVIEW_LINES) {
              this.addChild(new Text(label, 0, 0));
            } else {
              const expanded = isExpanded();
              const header = `${label} · ${options.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand")}`;
              this.addChild(
                nativeClick
                  ? new Text(header, 0, 0)
                  : actionText(header, () => {
                      expandedByMessage.set(message, {
                        global: options.expanded,
                        expanded: !isExpanded(),
                      });
                      body.invalidate();
                    }),
              );
            }
            return super.render(width);
          }
        })(),
      );
      box.addChild(new Spacer(1));
      box.addChild(body);
      return box;
    });
  }
  return renderers;
}

export function registerCompactMessages(pi: ExtensionAPI, types: readonly string[]): void {
  for (const [type, renderer] of createCompactMessageRenderers(types)) {
    pi.registerMessageRenderer(type, renderer);
  }
}

export interface CompactCards {
  readonly registerCompactMessages: typeof registerCompactMessages;
  readonly renderCompactResult: typeof renderCompactResult;
}
