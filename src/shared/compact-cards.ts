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
  truncateToWidth,
  type Component,
} from "@earendil-works/pi-tui";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./compact-card-preview.ts";
import { actionText } from "./tui-action.ts";
import { isRecord, recordAt } from "./unknown.ts";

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
