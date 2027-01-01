import { stripVTControlCharacters } from "node:util";
import {
  getMarkdownTheme,
  truncateToVisualLines,
  type ExtensionAPI,
  type MessageRenderer,
  type Theme,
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
import { readInboundEntry } from "../pi-intercom/inbound-record.ts";
import { normalizeLine } from "../pi-intercom/message-format.ts";
import { REMOTE_CLI_MODEL } from "../pi-intercom/remote-metadata.ts";
import type { AgentToolCardLayout, createAgentToolCards } from "./agent-tool-card.ts";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./compact-card-preview.ts";
import {
  compactCompletionSummaryComponent,
  completionErrorColor,
  completionOmissionGap,
  fitPlainLine,
  formatCompletionHeader,
  formatTruncatedFooter,
  hasCompletionBody,
  readCompletionProjection,
  shortRunId,
  type CompletionProjection,
  type TextGap,
} from "./completion-card.ts";
import { createCompactResultRenderer, createIntercomCallRenderer } from "./intercom-tool-card.ts";
import { messageTextSpan, readMessageText } from "./message-text.ts";
import { actionText } from "./tui-action.ts";
import { isRecord, isUnknownArray, recordAt } from "./unknown.ts";
import { isSurrogatePairAt } from "./utf16-page.ts";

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
    return typeof page?.["text"] === "string" ? page["text"] : text;
  }
  return customType === "intercom_message" && typeof details["bodyText"] === "string"
    ? details["bodyText"]
    : text;
}

function previewPrefix(text: string): string {
  const end = isSurrogatePairAt(text, 4095) ? 4095 : 4096;
  return text.slice(0, end).split("\n", 40).join("\n");
}

function preview(content: Component, theme: Theme, { clipped }: { clipped: boolean }) {
  let cache:
    | { width: number; visualLines: readonly string[]; skippedCount: number; overflows: boolean }
    | undefined;
  const compute = (width: number) => {
    if (cache?.width !== width) {
      const rendered = content.render(width);
      if (rendered.length === 0) {
        cache = { width, visualLines: [], skippedCount: 0, overflows: clipped };
      } else {
        const { visualLines, skippedCount } = truncateToVisualLines(
          rendered.join("\n"),
          COMPACT_PREVIEW_LINES,
          width,
          0,
          "start",
        );
        cache = { width, visualLines, skippedCount, overflows: clipped || skippedCount > 0 };
      }
    }
    return cache;
  };
  const rows: Component = {
    render: (width) => compute(width).visualLines,
    invalidate() {
      cache = undefined;
      content.invalidate();
    },
  };
  const footer = (width: number, hint?: string): string | undefined => {
    const { skippedCount, overflows } = compute(width);
    if (!overflows) {
      return hint === undefined ? undefined : `${theme.fg("dim", "… ")}${hint}`;
    }
    const lead = theme.fg("dim", clipped ? "… more" : omittedLinesHint(skippedCount));
    return hint === undefined ? lead : `${lead}${theme.fg("dim", " · ")}${hint}`;
  };
  return {
    rows,
    footer,
    overflows: (width: number) => compute(width).overflows,
    render(width: number) {
      const visible = rows.render(width);
      const note = footer(width);
      return note === undefined ? visible : [...visible, truncateToWidth(note, width)];
    },
    invalidate: () => rows.invalidate(),
  };
}

const compactCardPrimitives = {
  Text,
  truncateToWidth,
  visibleWidth,
  truncateToVisualLines,
};

export const agentToolCardLayout: AgentToolCardLayout = {
  wrap: (text, width) => new Text(text, 0, 0).render(width),
  fit: fitPlainLine,
  prompt: (text, width, theme) =>
    new Markdown(
      text,
      0,
      0,
      { ...getMarkdownTheme(), showLinkUrls: true },
      { color: (line) => theme.fg("text", line) },
    ).render(width),
};

export const renderIntercomCall = createIntercomCallRenderer(compactCardPrimitives);
export const renderCompactResult = createCompactResultRenderer(
  compactCardPrimitives,
  compactAgentReceipt,
);

function compactAgentReceipt(details: unknown): string | undefined {
  if (!isRecord(details) || typeof details["sessionFile"] !== "string") {
    return undefined;
  }
  const actor = normalizeLine(details["name"]) ?? shortRunId(details["id"]);
  if (actor === undefined) {
    return undefined;
  }
  switch (details["receipt"]) {
    case "launch":
      return `${actor} · Launch recorded`;
    case "continuation":
      return `${actor} · Continuation recorded`;
    case "existing-successor":
      return `${actor} · Existing successor`;
    case "guidance":
      return `${actor} · Guidance queued; consumption unconfirmed.`;
    default:
      if (details["stopAcknowledged"] === false && typeof details["stopRequest"] === "string") {
        return `${actor} · Stop requested; exit unconfirmed.`;
      }
      return undefined;
  }
}

interface CompactCardSummary {
  readonly title: string | Component;
  readonly body?: string | undefined;
}

function intercomSender(
  entry: NonNullable<ReturnType<typeof readInboundEntry>>,
): string | undefined {
  const sender =
    normalizeLine(stripVTControlCharacters(entry.from.name ?? "")) ??
    normalizeLine(stripVTControlCharacters(entry.from.id));
  if (sender === undefined) {
    return undefined;
  }
  const forwarded = entry.from.model === REMOTE_CLI_MODEL && entry.from.nativeSender !== true;
  return forwarded ? `📨 Forwarded by ${sender}` : `📨 From ${sender}`;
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
  const heading = intercomSender(entry);
  if (heading === undefined) {
    return undefined;
  }
  const body = normalizeLine(entry.message.content.text);
  return {
    title: theme.fg("customMessageLabel", theme.bold(heading)),
    ...(body === undefined ? {} : { body: theme.fg("customMessageText", body) }),
  };
}

function watchdogCompactSummary(
  { details }: Parameters<MessageRenderer>[0],
  theme: Theme,
): CompactCardSummary | undefined {
  if (!isRecord(details) || !isUnknownArray(details["runs"])) {
    return undefined;
  }
  const { activeCount, overdueCount } = details;
  if (typeof activeCount !== "number" || typeof overdueCount !== "number") {
    return undefined;
  }
  const names = details["runs"]
    .filter(isRecord)
    .map((run) => normalizeLine(run["name"]) ?? shortRunId(run["id"]))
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

function markdownBlock(
  source: string,
  theme: Theme,
  color: "text" | "customMessageText",
): Markdown {
  return new Markdown(source, 0, 0, getMarkdownTheme(), {
    color: (line) => theme.fg(color, line),
  });
}

function appendSegmentedMarkdown(
  container: Container,
  source: string,
  gap: TextGap | undefined,
  markdown: (value: string) => Markdown,
  theme: Theme,
): void {
  if (gap === undefined) {
    container.addChild(markdown(source));
    return;
  }
  container.addChild(markdown(source.slice(0, gap.start)));
  container.addChild(new Text(theme.fg("muted", source.slice(gap.start + 2, gap.end + 1)), 0, 1));
  container.addChild(markdown(source.slice(gap.end + 3)));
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
  const gap = completionOmissionGap(text, page, span);
  const suffix = text.slice(span.end).replace(/^\n+/u, "");
  if (gap === undefined && suffix.length === 0) {
    return undefined;
  }
  const container = new Container();
  appendSegmentedMarkdown(container, text.slice(0, span.end), gap, markdown, theme);
  if (suffix.length > 0) {
    container.addChild(new Text("", 0, 0));
    container.addChild(markdown(suffix));
  }
  return container;
}

function expandKeyHint(
  options: Parameters<MessageRenderer>[1],
  theme: Theme,
  expanded: boolean,
): string {
  const label = expanded ? "to collapse" : "to expand";
  return options.keyText("app.tools.expand") === ""
    ? theme.fg("muted", label)
    : options.keyHint("app.tools.expand", label);
}

function completionHairline(outputPad: number, theme: Theme): Component {
  let cache: { width: number; lines: readonly string[] } | undefined;
  return {
    render(width) {
      if (cache?.width !== width) {
        const inner = Math.max(1, width - outputPad * 2);
        cache = {
          width,
          lines: [`${" ".repeat(outputPad)}${theme.fg("borderMuted", "─".repeat(inner))}`],
        };
      }
      return cache.lines;
    },
    invalidate() {
      cache = undefined;
    },
  };
}

function buildCompletionExpanded(
  data: CompletionProjection,
  markdown: (source: string) => Markdown,
  theme: Theme,
): Component {
  const container = new Container();
  let hasContent = false;
  if (data.fullError !== undefined) {
    container.addChild(new Text(theme.fg(completionErrorColor(data.status), data.fullError), 0, 0));
    hasContent = true;
  }
  if (data.replyUnavailable) {
    if (hasContent) {
      container.addChild(new Spacer(1));
    }
    container.addChild(new Text(theme.fg("muted", "Reply unavailable."), 0, 0));
    if (data.outputFile !== undefined) {
      container.addChild(new Text(theme.fg("muted", `Output file: ${data.outputFile}`), 0, 0));
    }
    return container;
  }
  if (data.bodyText.trim() !== "") {
    if (hasContent) {
      container.addChild(new Spacer(1));
    }
    appendSegmentedMarkdown(container, data.bodyText, data.gap, markdown, theme);
    hasContent = true;
  }
  if (data.suffixText.length > 0) {
    if (hasContent) {
      container.addChild(new Spacer(1));
    }
    container.addChild(markdown(data.suffixText));
    hasContent = true;
  }
  if (data.truncated && data.gap === undefined) {
    if (hasContent) {
      container.addChild(new Spacer(1));
    }
    container.addChild(new Text(theme.fg("muted", formatTruncatedFooter(data)), 0, 0));
  }
  return container;
}

function renderCompletionCard(
  data: CompletionProjection,
  options: Parameters<MessageRenderer>[1],
  theme: Theme,
  state: {
    readonly compactView: unknown;
    readonly nativeClick: boolean;
    readonly isExpanded: () => boolean;
    readonly toggle: () => void;
  },
): Component {
  const { outputPad } = options;
  const prefix = previewPrefix(data.bodyText);
  if (state.compactView === true && !options.expanded) {
    const root = new Container();
    const headerBox = new Box(outputPad, 0, (line) => theme.bg("toolPendingBg", line));
    headerBox.addChild({
      render: (width) => [formatCompletionHeader(data, theme, width, "").line],
      invalidate: () => undefined,
    });
    root.addChild(headerBox);
    const body = compactCompletionSummaryComponent(data, prefix, theme);
    if (body !== undefined) {
      const bodyBox = new Box(outputPad, 0);
      bodyBox.addChild(body);
      root.addChild(bodyBox);
    }
    return root;
  }

  const markdown = (source: string) => markdownBlock(source, theme, "text");
  const clipped = prefix.length < data.bodyText.length;
  const collapsedSource = new Container();
  if (data.compactError !== undefined) {
    collapsedSource.addChild(
      new Text(theme.fg(completionErrorColor(data.status), data.compactError), 0, 0),
    );
  }
  if (data.replyUnavailable) {
    collapsedSource.addChild(new Text(theme.fg("muted", "Reply unavailable."), 0, 0));
  } else if (prefix.trim() !== "") {
    collapsedSource.addChild(markdown(prefix));
  }

  let footerHint: string | undefined;
  const collapsed = preview(collapsedSource, theme, { clipped });
  const alwaysExpandable =
    clipped ||
    data.truncated ||
    data.suffixText.length > 0 ||
    data.errorClipped ||
    (data.replyUnavailable && data.outputFile !== undefined);

  const headerBox = new Box(outputPad, 0, (line) => theme.bg("toolPendingBg", line));
  const bodyBox = new Box(outputPad, 0);
  const toggle = () => {
    state.toggle();
    headerBox.invalidate();
    bodyBox.invalidate();
  };

  let full: Component | undefined;
  const body = new (class extends Container {
    override render(width: number): readonly string[] {
      this.clear();
      if (state.isExpanded()) {
        full ??= buildCompletionExpanded(data, markdown, theme);
        this.addChild(full);
      } else {
        this.addChild(collapsed.rows);
        const footer = collapsed.footer(width, footerHint);
        if (footer !== undefined) {
          this.addChild(
            footerHint !== undefined && !state.nativeClick
              ? actionText(footer, toggle)
              : new TruncatedText(footer, 0, 0),
          );
        }
      }
      return super.render(width);
    }
    override invalidate() {
      collapsed.invalidate();
      full?.invalidate();
    }
  })();

  headerBox.addChild(
    new (class extends Container {
      override render(width: number): readonly string[] {
        this.clear();
        const expanded = state.isExpanded();
        const probe = formatCompletionHeader(data, theme, width, "", false);
        const short = !alwaysExpandable && !probe.abbreviated && !collapsed.overflows(width);
        const hint = short ? "" : expandKeyHint(options, theme, expanded);
        const header = formatCompletionHeader(data, theme, width, hint, expanded);
        footerHint = !short && !expanded && header.hintRow === undefined ? hint : undefined;
        if (short || state.nativeClick) {
          this.addChild(new TruncatedText(header.line, 0, 0));
        } else {
          this.addChild(actionText(header.line, toggle));
        }
        if (header.statsLine !== undefined) {
          this.addChild(
            !state.nativeClick && header.hintRow === "stats"
              ? actionText(header.statsLine, toggle)
              : new Text(header.statsLine, 0, 0),
          );
        }
        return super.render(width);
      }
    })(),
  );

  const root = new Container();
  root.addChild(headerBox);
  const hasBody = hasCompletionBody(data);
  if (hasBody || data.telemetry !== undefined) {
    bodyBox.addChild(body);
    root.addChild(bodyBox);
    if (hasBody) {
      root.addChild(completionHairline(outputPad, theme));
    }
  }
  return root;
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
      const nativeClick = compactView !== undefined;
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
      const toggle = (): void => {
        expandedByMessage.set(message, {
          global: options.expanded,
          expanded: !isExpanded(),
        });
      };
      const text = messageText(message);
      if (type === "agent-completion") {
        const projection = readCompletionProjection(message, text);
        if (projection !== undefined) {
          return renderCompletionCard(projection, options, theme, {
            compactView,
            nativeClick,
            isExpanded,
            toggle,
          });
        }
      }
      if (compactView === true && !options.expanded) {
        const summary = compactCardSummary(type, message, theme);
        if (summary !== undefined) {
          return renderCompactSummaryCard(summary, outputPad, theme);
        }
      }
      const box = new Box(outputPad, 1, (line) => theme.bg("customMessageBg", line));
      const markdown = (source: string) => markdownBlock(source, theme, "customMessageText");
      const page = type === "agent-completion" ? recordAt(message.details, "page") : undefined;
      const inboundSpan =
        type === "intercom_message" ? messageTextSpan(text, message.details) : undefined;
      const inbound = inboundSpan === undefined ? undefined : readInboundEntry(message);
      const sender = inbound === undefined ? undefined : intercomSender(inbound);
      const span = sender === undefined ? undefined : inboundSpan;
      // Keep the incoming body first; expansion includes the full header and reply route.
      const previewSource = span === undefined ? text : text.slice(span.start);
      const prefix = previewPrefix(previewSource);
      const clipped = prefix.length < previewSource.length;
      const summary = markdown(prefix);
      const collapsed = preview(summary, theme, { clipped });
      const expandedBody = (): Component =>
        completionExpandedBody(text, page, markdown, theme) ??
        (clipped || previewSource !== text ? markdown(text) : summary);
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
            const expanded = isExpanded();
            const short = !clipped && (span?.start ?? 0) === 0 && !collapsed.overflows(width);
            const hint = short
              ? ""
              : ` · ${options.keyHint("app.tools.expand", expanded ? "to collapse" : "to expand")}`;
            const senderTitle = expanded ? undefined : sender;
            const title =
              senderTitle === undefined ? `[${type}]` : fitPlainLine(senderTitle, width);
            const label = theme.fg("customMessageLabel", theme.bold(title));
            if (short) {
              this.addChild(new Text(label, 0, 0));
            } else {
              const fitsHint =
                senderTitle === undefined || visibleWidth(senderTitle + hint) <= width;
              const header = `${label}${fitsHint ? hint : ""}`;
              if (nativeClick) {
                this.addChild(new Text(header, 0, 0));
              } else {
                this.addChild(
                  actionText(header, () => {
                    toggle();
                    body.invalidate();
                  }),
                );
              }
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
  readonly renderIntercomCall: typeof renderIntercomCall;
  readonly agentTools: ReturnType<typeof createAgentToolCards>;
}
