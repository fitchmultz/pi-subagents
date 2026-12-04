import type {
  ExtensionAPI,
  MessageRenderOptions,
  Theme,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import agents from "./agent/index.ts";
import { hasRememberedSDK, isChild, rememberSDK } from "./agent/host.ts";
import intercom from "./pi-intercom/index.ts";
import type { CompactCards } from "./shared/compact-cards.ts";

function textContent(
  content: string | ReadonlyArray<{ readonly type: string; readonly text?: string }>,
): string {
  if (typeof content === "string") {
    return content;
  }
  return content
    .filter(
      (block): block is { readonly type: "text"; readonly text: string } =>
        block.type === "text" && typeof block.text === "string",
    )
    .map((block) => block.text)
    .join("\n");
}

function wrapFallbackLines(text: string, width: number): string[] {
  const maxWidth = Math.max(1, width);
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    if (rawLine.length <= maxWidth) {
      lines.push(rawLine);
      continue;
    }
    for (let offset = 0; offset < rawLine.length; offset += maxWidth) {
      lines.push(rawLine.slice(offset, offset + maxWidth));
    }
  }
  return lines;
}

function createCompactCardsBridge(pi: ExtensionAPI): {
  readonly compactCards: CompactCards;
  readonly ensureLoaded: () => Promise<void>;
} {
  let loaded: CompactCards | undefined;
  let loading: Promise<void> | undefined;
  const registeredTypes: string[] = [];

  const ensureLoaded = (): Promise<void> => {
    if (loaded !== undefined) {
      return Promise.resolve();
    }
    loading ??= (async () => {
      try {
        const cards = await import("./shared/compact-cards.ts");
        loaded = cards;
        if (registeredTypes.length > 0) {
          try {
            cards.registerCompactMessages(pi, registeredTypes);
          } catch {
            // Short-lived loader instances may already be invalidated before preload completes.
          }
        }
      } catch {
        loading = undefined;
      }
    })();
    return loading;
  };

  const renderCompactResult: NonNullable<ToolDefinition["renderResult"]> = (
    result,
    options,
    theme,
    context,
  ) => {
    if (loaded !== undefined) {
      return loaded.renderCompactResult(result, options, theme, context);
    }
    let upgraded: Component | undefined;
    const resolve = (): Component | undefined => {
      if (upgraded === undefined && loaded !== undefined) {
        upgraded = loaded.renderCompactResult(result, options, theme, context);
      }
      return upgraded;
    };
    return {
      render(width) {
        const component = resolve();
        if (component !== undefined) {
          return component.render(width);
        }
        return wrapFallbackLines(theme.fg("toolOutput", textContent(result.content)), width);
      },
      invalidate() {
        resolve()?.invalidate();
      },
    };
  };

  const registerCompactMessages: CompactCards["registerCompactMessages"] = (targetPi, types) => {
    for (const type of types) {
      if (!registeredTypes.includes(type)) {
        registeredTypes.push(type);
      }
      targetPi.registerMessageRenderer(
        type,
        (message, _options: MessageRenderOptions, theme: Theme): Component => {
          const header = theme.fg("customMessageLabel", theme.bold(`[${type}]`));
          const body = theme.fg("customMessageText", textContent(message.content));
          return {
            render(width) {
              return [header, ...wrapFallbackLines(body, width)];
            },
            invalidate() {
              // Stateless fallback until compact-cards finishes preloading.
            },
          };
        },
      );
    }
  };

  return {
    compactCards: {
      registerCompactMessages,
      renderCompactResult,
    },
    ensureLoaded,
  };
}

export default function extension(pi: ExtensionAPI): void {
  if (isChild()) {
    agents(pi);
    intercom(pi);
    return;
  }
  const { compactCards, ensureLoaded } = createCompactCardsBridge(pi);
  // Start loading compact-cards in the background while keeping extension() synchronous,
  // and await completion on session_start so initial --resume / --working-session renders use full cards.
  ensureLoaded().catch(() => {
    // Fallback text renderer remains functional if preload fails.
  });
  pi.on("session_start", () => {
    if (!hasRememberedSDK()) {
      rememberSDK(import("@earendil-works/pi-coding-agent"));
    }
    return ensureLoaded();
  });
  agents(pi, { compactCards });
  intercom(pi, compactCards);
}
