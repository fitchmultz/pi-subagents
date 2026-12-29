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
  visibleWidth,
  type Component,
} from "@earendil-works/pi-tui";
import {
  completionDisposition,
  type CompletionDisposition,
} from "../agent/completion-disposition.ts";
import { readInboundEntry } from "../pi-intercom/inbound-record.ts";
import { normalizeLine } from "../pi-intercom/message-format.ts";
import { REMOTE_CLI_MODEL } from "../pi-intercom/remote-metadata.ts";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./compact-card-preview.ts";
import { messageTextSpan, readMessageText } from "./message-text.ts";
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

function previewPrefix(text: string): string {
  const prefix = text.slice(0, 4096);
  const end = prefix.charCodeAt(prefix.length - 1);
  const whole = end >= 0xd800 && end <= 0xdbff ? prefix.slice(0, -1) : prefix;
  return whole.split("\n", 40).join("\n");
}

function preview(
  content: Component,
  expanded: boolean,
  theme: Theme,
  { expandHint, clipped = false }: { expandHint?: string; clipped?: boolean },
): Component {
  if (expanded) {
    return content;
  }
  let cache: { width: number; lines: readonly string[] } | undefined;
  return {
    render(width) {
      if (cache?.width !== width) {
        const { visualLines, skippedCount } = truncateToVisualLines(
          content.render(width).join("\n"),
          COMPACT_PREVIEW_LINES,
          width,
          0,
          "start",
        );
        const hint = theme.fg(
          "dim",
          clipped ? "… more" : omittedLinesHint(skippedCount, expandHint),
        );
        cache = {
          width,
          lines:
            clipped || skippedCount > 0
              ? [...visualLines, truncateToWidth(hint, width)]
              : visualLines,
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
    { expandHint: context.keyHint("app.tools.expand", "to expand") },
  );

function shortRunId(value: unknown): string | undefined {
  const id = normalizeLine(value);
  return id === undefined || id.length <= 8 ? id : id.slice(0, 8);
}

interface CompactCardSummary {
  readonly title: string | Component;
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

function completionStatusColor(status: CompletionDisposition): "success" | "error" | "warning" {
  if (status === "completed") {
    return "success";
  }
  return status === "failed" ? "error" : "warning";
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
  const text =
    readMessageText(message.content, recordAt(message.details, "page")) ?? messageText(message);
  const output = normalizeLine(previewPrefix(text));
  return output === undefined ? undefined : theme.fg("customMessageText", output);
}

function truncatedCue(details: unknown, theme: Theme): string {
  const page = recordAt(details, "page");
  const truncated =
    page?.truncated === true ||
    (typeof page?.nextOffset === "number" &&
      typeof page.size === "number" &&
      page.nextOffset < page.size);
  return truncated ? theme.fg("dim", " · truncated") : "";
}

class CompletionSummaryTitle implements Component {
  private readonly actor: string;
  private readonly status: CompletionDisposition;
  private readonly cue: string;
  private readonly theme: Theme;
  constructor(theme: Theme, actor: string, status: CompletionDisposition, cue: string) {
    this.theme = theme;
    this.actor = actor;
    this.status = status;
    this.cue = cue;
  }
  invalidate(): void {
    // Derived from immutable completion props.
  }
  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const status = this.theme.fg(completionStatusColor(this.status), this.status);
    const tail = `${this.theme.fg("dim", " · ")}${status}${this.cue}`;
    const tailWidth = visibleWidth(tail);
    const actorWidth = safeWidth - tailWidth;
    let line: string;
    if (actorWidth < 4) {
      line = truncateToWidth(`${status}${this.cue}`, safeWidth);
    } else {
      const actor = truncateToWidth(`Agent ${this.actor}`, actorWidth, "…");
      line = `${this.theme.fg("customMessageLabel", this.theme.bold(actor))}${tail}`;
    }
    return [line + " ".repeat(Math.max(0, safeWidth - visibleWidth(line)))];
  }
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
  const title = new CompletionSummaryTitle(theme, actor, status, truncatedCue(details, theme));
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
  box.addChild(
    typeof summary.title === "string" ? new TruncatedText(summary.title, 0, 0) : summary.title,
  );
  if (summary.body !== undefined) {
    box.addChild(new TruncatedText(summary.body, 0, 0));
  }
  return box;
}

function omissionGap(
  text: string,
  page: Record<string, unknown>,
  span: { readonly start: number; readonly end: number },
): { readonly start: number; readonly end: number } | undefined {
  if (
    page.truncated !== true ||
    typeof page.nextOffset !== "number" ||
    typeof page.tailOffset !== "number"
  ) {
    return undefined;
  }
  const marker = `\n\n[Omitted middle bytes ${page.nextOffset}-${page.tailOffset - 1} (`;
  const start = text.indexOf(marker, span.start);
  const end = start < 0 ? -1 : text.indexOf("]\n\n", start + marker.length);
  return end >= 0 && end + 3 <= span.end ? { start, end } : undefined;
}

function completionExpandedBody(
  text: string,
  page: Record<string, unknown> | undefined,
  markdown: (source: string) => Markdown,
  theme: Theme,
): Component | undefined {
  if (page === undefined) {
    return undefined;
  }
  const span = messageTextSpan(text, page) ?? { start: 0, end: text.length };
  const gap = omissionGap(text, page, span);
  const suffix = text.slice(span.end).replace(/^\n+/u, "");
  if (gap === undefined && suffix.length === 0) {
    return undefined;
  }
  const container = new Container();
  if (gap === undefined) {
    container.addChild(markdown(text.slice(0, span.end)));
  } else {
    container.addChild(markdown(text.slice(0, gap.start)));
    container.addChild(new Text(theme.fg("muted", text.slice(gap.start + 2, gap.end + 1)), 0, 1));
    container.addChild(markdown(text.slice(gap.end + 3, span.end)));
  }
  if (suffix.length > 0) {
    container.addChild(new Text("", 0, 0));
    container.addChild(markdown(suffix));
  }
  return container;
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
      const markdown = (source: string) =>
        new Markdown(source, 0, 0, getMarkdownTheme(), {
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
      const prefix = previewPrefix(text);
      const clipped = prefix.length < text.length;
      const summary = markdown(prefix);
      const collapsed = preview(summary, false, theme, { clipped });
      const expandedBody = (): Component => {
        const page = type === "agent-completion" ? recordAt(message.details, "page") : undefined;
        return (
          completionExpandedBody(text, page, markdown, theme) ??
          (clipped ? markdown(text) : summary)
        );
      };
      let full: Component | undefined;
      const body: Component = {
        render(width) {
          if (!isExpanded()) {
            return collapsed.render(width);
          }
          full ??= expandedBody();
          return full.render(width);
        },
        invalidate() {
          collapsed.invalidate();
          full?.invalidate();
        },
      };
      box.addChild(
        new (class extends Container {
          override render(width: number): readonly string[] {
            this.clear();
            const label = theme.fg("customMessageLabel", theme.bold(`[${type}]`));
            if (!clipped && summary.render(width).length <= COMPACT_PREVIEW_LINES) {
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

export interface CompactCards {
  readonly registerCompactMessages: (pi: ExtensionAPI, types: readonly string[]) => void;
  readonly renderCompactResult: typeof renderCompactResult;
}
