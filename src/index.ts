import type {
  ExtensionAPI,
  MessageRenderer,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import agents from "./agent/index.ts";
import { hasRememberedSDK, isChild, rememberSDK } from "./agent/host.ts";
import intercom from "./pi-intercom/index.ts";
import type * as CompactCardsMod from "./shared/compact-cards.ts";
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

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// InteractiveMode awaits session_start (ensureLoaded()) before renderInitialMessages(), so
// wrapPlainLines only serves direct SDK/unit renderResult calls invoked before session_start,
// trading wide-grapheme column accuracy there to avoid eager @earendil-works/pi-tui startup cost.
function wrapPlainLines(text: string, width: number): string[] {
  const maxWidth = Math.max(1, width);
  const lines: string[] = [];
  for (const rawLine of text.split("\n")) {
    const graphemes = Array.from(graphemeSegmenter.segment(rawLine), (part) => part.segment);
    if (graphemes.length <= maxWidth) {
      lines.push(rawLine);
      continue;
    }
    for (let offset = 0; offset < graphemes.length; offset += maxWidth) {
      lines.push(graphemes.slice(offset, offset + maxWidth).join(""));
    }
  }
  return lines;
}

function createCompactCardsBridge(): {
  readonly compactCards: CompactCards;
  readonly ensureLoaded: () => Promise<void>;
} {
  let loaded: typeof CompactCardsMod | undefined;
  let loading: Promise<void> | undefined;
  const registeredTypes: string[] = [];
  const delegatedRenderers = new Map<string, MessageRenderer>();

  const populateRenderers = (cards: typeof CompactCardsMod, types: readonly string[]): void => {
    for (const [type, renderer] of cards.createCompactMessageRenderers(types)) {
      delegatedRenderers.set(type, renderer);
    }
  };

  const ensureLoaded = (): Promise<void> => {
    if (loaded !== undefined) {
      return Promise.resolve();
    }
    loading ??= (async () => {
      try {
        const cards = await import("./shared/compact-cards.ts");
        loaded = cards;
        if (registeredTypes.length > 0) {
          populateRenderers(cards, registeredTypes);
        }
      } catch (error) {
        loading = undefined;
        throw error;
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
        return wrapPlainLines(textContent(result.content), width).map((line) =>
          theme.fg("toolOutput", line),
        );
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
      targetPi.registerMessageRenderer(type, (message, options, theme) =>
        delegatedRenderers.get(type)?.(message, options, theme),
      );
    }
    if (loaded !== undefined) {
      populateRenderers(loaded, types);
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
  const { compactCards, ensureLoaded } = createCompactCardsBridge();
  // Start preloading compact-cards in the background while keeping extension() synchronous;
  // session_start awaits ensureLoaded() so initial renders get full preview cards and load errors surface natively.
  void ensureLoaded().catch(() => undefined);
  pi.on("session_start", () => {
    if (!hasRememberedSDK()) {
      rememberSDK(import("@earendil-works/pi-coding-agent"));
    }
    return ensureLoaded();
  });
  agents(pi, { compactCards });
  intercom(pi, compactCards);
}
