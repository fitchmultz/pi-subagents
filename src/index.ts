import type {
  ExtensionAPI,
  MessageRenderer,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import agents from "./agent/index.ts";
import { isChild, preloadSDK, rememberSDK } from "./agent/host.ts";
import intercom from "./pi-intercom/index.ts";
import { createAgentToolCards, type AgentToolCardLayout } from "./shared/agent-tool-card.ts";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./shared/compact-card-preview.ts";
import type * as CompactCardsMod from "./shared/compact-cards.ts";
import type { CompactCards } from "./shared/compact-cards.ts";
import { sanitizeTerminalText } from "./shared/intercom-text.ts";
import { queryHostCapabilities } from "./shared/tool-host.ts";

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

const RGI_EMOJI = /^\p{RGI_Emoji}$/v;

let graphemeSegmenter: Intl.Segmenter | undefined;

function upperBoundColumns(grapheme: string): number {
  if (RGI_EMOJI.test(grapheme)) {
    return 2;
  }
  // Pi can charge for several code points in one cluster (e.g. Indic conjuncts).
  // Outside RGI emoji, each code point contributes at most two columns.
  let columns = 0;
  for (const char of grapheme) {
    const code = char.charCodeAt(0);
    if (code > 0x7f) {
      columns += 2;
    } else if (code >= 0x20 && code < 0x7f) {
      columns += 1;
    }
  }
  return columns;
}

// Direct SDK renders can run before session_start loads Pi's TUI components.
function wrapPlainLines(text: string, width: number, maxLines = Infinity): string[] {
  if (width < 1) {
    return [];
  }
  graphemeSegmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  const lines: string[] = [];
  for (const rawLine of sanitizeTerminalText(text).split("\n")) {
    let line = "";
    let columns = 0;
    for (const { segment } of graphemeSegmenter.segment(rawLine)) {
      const segmentWidth = upperBoundColumns(segment);
      const fits = segmentWidth <= width;
      const cells = fits ? segmentWidth : 1;
      if (columns + cells > width) {
        lines.push(line);
        if (lines.length >= maxLines) {
          return lines;
        }
        line = "";
        columns = 0;
      }
      line += fits ? segment : "…";
      columns += cells;
    }
    lines.push(line);
    if (lines.length >= maxLines) {
      break;
    }
  }
  return lines;
}

const coldAgentToolLayout: AgentToolCardLayout = {
  wrap: wrapPlainLines,
  prompt: (text, width, theme) => wrapPlainLines(text, width).map((line) => theme.fg("text", line)),
  fit(text, width) {
    const lines = wrapPlainLines(text, width, 2);
    if (lines.length > 1) {
      return `${wrapPlainLines(text, width - 1, 1)[0] ?? ""}…`;
    }
    return lines[0] ?? "";
  },
};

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
    // Retain rejected promises instead of retrying: under Jiti's moduleCache:false loader,
    // re-importing a module that threw mid-evaluation returns a partially evaluated module
    // with undefined exports instead of rethrowing (unjs/jiti#487).
    loading ??= (async () => {
      const cards = await import("./shared/compact-cards.ts");
      // The main renderer already imports the running Pi namespace. Bind it before
      // the first branch capture, without another import or startup barrier.
      rememberSDK(cards.hostSDK);
      loaded = cards;
      if (registeredTypes.length > 0) {
        populateRenderers(cards, registeredTypes);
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
        const lines = wrapPlainLines(textContent(result.content), width);
        const preview = (options.expanded ? lines : lines.slice(0, COMPACT_PREVIEW_LINES)).map(
          (line) => theme.fg("toolOutput", line),
        );
        if (preview.length < lines.length) {
          const hint = omittedLinesHint(lines.length - preview.length);
          preview.push(
            theme.fg("dim", hint.length > width ? `${hint.slice(0, width - 1)}…` : hint),
          );
        }
        return preview;
      },
      invalidate() {
        resolve()?.invalidate();
      },
    };
  };

  const renderIntercomCall: NonNullable<ToolDefinition["renderCall"]> = (args, theme, context) => {
    if (loaded !== undefined) {
      return loaded.renderIntercomCall(args, theme, context);
    }
    let upgraded: Component | undefined;
    const resolve = (): Component | undefined => {
      if (upgraded === undefined && loaded !== undefined) {
        upgraded = loaded.renderIntercomCall(args, theme, context);
      }
      return upgraded;
    };
    return {
      render(width) {
        const component = resolve();
        if (component !== undefined) {
          return component.render(width);
        }
        const raw =
          args !== null && typeof args === "object"
            ? Object.entries(args)
                .filter(([, value]) => value !== undefined)
                .map(([key, value]) => {
                  const serialized =
                    typeof value === "string" ? value : JSON.stringify(value, null, 2);
                  return `  ${key}: ${serialized}`;
                })
                .join("\n")
            : "";
        return [
          theme.fg("toolTitle", theme.bold("intercom")),
          ...(raw === "" ? [] : wrapPlainLines(raw, width).map((line) => theme.fg("muted", line))),
        ];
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
      renderIntercomCall,
      agentTools: createAgentToolCards(
        () => loaded?.agentToolCardLayout ?? coldAgentToolLayout,
        renderCompactResult,
      ),
    },
    ensureLoaded,
  };
}

export default function extension(pi: ExtensionAPI): void {
  if (queryHostCapabilities(pi).toolHost === true) {
    return;
  }
  if (isChild()) {
    intercom(pi);
    agents(pi);
    return;
  }
  const { compactCards, ensureLoaded } = createCompactCardsBridge();
  // Keep the bare SDK import in Pi's extension loader: a production-only install can
  // load host.ts through native Node, where Pi's virtual peer modules aren't visible.
  pi.on("session_start", (_event, ctx) =>
    ctx.mode === "tui"
      ? ensureLoaded()
      : preloadSDK(() => import("@earendil-works/pi-coding-agent")),
  );
  intercom(pi, compactCards);
  agents(pi, { compactCards });
}

extension.supportsLiveSteering = true as const;
