import { stripVTControlCharacters } from "node:util";
import type {
  Theme,
  ToolDefinition,
  truncateToVisualLines as truncateToVisualLinesFn,
} from "@earendil-works/pi-coding-agent";
import type {
  Component,
  Text as TextComponent,
  truncateToWidth as truncateToWidthFn,
  visibleWidth as visibleWidthFn,
} from "@earendil-works/pi-tui";
import { COMPACT_PREVIEW_LINES, omittedLinesHint } from "./compact-card-preview.ts";
import { sanitizeTerminalInline, sanitizeTerminalText } from "./intercom-text.ts";
import { isRecord, isUnknownArray, recordAt } from "./unknown.ts";

export interface IntercomCardPrimitives {
  readonly Text: typeof TextComponent;
  readonly truncateToWidth: typeof truncateToWidthFn;
  readonly visibleWidth: typeof visibleWidthFn;
  readonly truncateToVisualLines: typeof truncateToVisualLinesFn;
}

const CALL_PREVIEW_LINES = 2;
const SHORT_ID_PREFIX = 8;
const PREFIXED_ID_RE =
  /^(pi|agy|claude|codex)-([0-9a-f]{16,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu;
const BARE_ID_RE =
  /^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})$/iu;

function shortenRoutingId(target: string): string {
  const at = target.lastIndexOf("@");
  const hasDevice = at > 0 && at < target.length - 1;
  const local = hasDevice ? target.slice(0, at) : target;
  const device = hasDevice ? target.slice(at) : "";
  const prefixed = PREFIXED_ID_RE.exec(local);
  if (prefixed !== null) {
    const [, kind = "", id = ""] = prefixed;
    return `${kind}-${id.slice(0, SHORT_ID_PREFIX)}…${device}`;
  }
  if (BARE_ID_RE.test(local)) {
    return `${local.slice(0, SHORT_ID_PREFIX)}…${device}`;
  }
  return target;
}

function extractTargets(to: unknown): readonly string[] {
  if (typeof to === "string") {
    const cleaned = sanitizeTerminalInline(to);
    return cleaned === undefined ? [] : [cleaned];
  }
  if (!Array.isArray(to)) {
    return [];
  }
  return to
    .filter((item): item is string => typeof item === "string")
    .map((item) => sanitizeTerminalInline(item))
    .filter((item): item is string => item !== undefined);
}

interface CallHeader {
  readonly title: string;
  readonly arrow?: "→" | "←";
  readonly count?: string;
  readonly target?: string;
  readonly meta?: string;
}

function targetFields(to: unknown): Pick<CallHeader, "count" | "target"> {
  const targets = extractTargets(to);
  const [first] = targets;
  if (first === undefined) {
    return {};
  }
  const preview = shortenRoutingId(first);
  return targets.length === 1
    ? { target: preview }
    : { count: `${targets.length} peers`, target: preview };
}

function buildListHeader(args: Readonly<Record<string, unknown>>): CallHeader {
  const device = sanitizeTerminalInline(args["device"]);
  const filter = typeof args["to"] === "string" ? sanitizeTerminalInline(args["to"]) : undefined;
  let target: string | undefined;
  if (device !== undefined) {
    target = `@${device}`;
  } else if (filter !== undefined) {
    target = `"${filter}"`;
  }
  const flags: string[] = [];
  if (device !== undefined && filter !== undefined) {
    flags.push(`"${filter}"`);
  }
  if (args["scope"] === "project") {
    flags.push("project");
  }
  if (args["children"] === true) {
    flags.push("+children");
  }
  return {
    title: "intercom list",
    ...(target !== undefined ? { target } : {}),
    ...(flags.length > 0 ? { meta: flags.join(" · ") } : {}),
  };
}

function buildSendHeader(args: Readonly<Record<string, unknown>>): CallHeader {
  const targets = targetFields(args["to"]);
  const count = Array.isArray(args["attachments"]) ? args["attachments"].length : 0;
  const meta = count > 0 ? `${count} ${count === 1 ? "attachment" : "attachments"}` : undefined;
  return {
    title: "intercom send",
    ...(targets.target !== undefined ? { arrow: "→" as const, ...targets } : {}),
    ...(meta !== undefined ? { meta } : {}),
  };
}

function buildCallHeader(args: unknown): CallHeader {
  if (!isRecord(args)) {
    return { title: "intercom" };
  }
  const action = sanitizeTerminalInline(args["action"]);
  if (action === undefined) {
    return { title: "intercom" };
  }
  if (action === "send") {
    return buildSendHeader(args);
  }
  if (action === "last") {
    const targets = targetFields(args["to"]);
    return {
      title: "intercom last",
      ...(targets.target !== undefined ? { arrow: "←" as const, ...targets } : {}),
    };
  }
  if (action === "list") {
    return buildListHeader(args);
  }
  if (action === "status" && args["scope"] === "project") {
    return { title: "intercom status", meta: "project" };
  }
  if (action === "claim" && args["message"] === "") {
    return { title: "intercom claim", meta: "clear" };
  }
  return { title: `intercom ${action}` };
}

function formatExpandedArgs(args: unknown): string {
  if (args === null || args === undefined) {
    return "";
  }
  const entries = isRecord(args)
    ? Object.entries(args).filter(([, value]) => value !== undefined)
    : ([["args", args]] as const);
  return entries
    .map(([key, value]) => {
      const safeKey = sanitizeTerminalInline(key) ?? "(key)";
      const serialized = typeof value === "string" ? value : JSON.stringify(value, null, 2);
      const text = sanitizeTerminalText(serialized);
      return `  ${safeKey}: ${text.split("\n").join("\n    ")}`;
    })
    .join("\n");
}

function collapsedMessagePreview(args: unknown): string | undefined {
  if (!isRecord(args)) {
    return undefined;
  }
  const action = sanitizeTerminalInline(args["action"]);
  if (action !== "send" && action !== "claim") {
    return undefined;
  }
  if (typeof args["message"] !== "string") {
    return undefined;
  }
  const trimmed = sanitizeTerminalText(args["message"]).replace(/^\n+|\n+$/gu, "");
  return trimmed.trim() === "" ? undefined : trimmed;
}

/** Structured receipt label for completed single-target Intercom sends. */
export function compactSendReceipt(details: unknown, args?: unknown): string | undefined {
  if (!isRecord(details) || details["accepted"] !== true) {
    return undefined;
  }
  let status: string | undefined;
  if (details["reasonCode"] === "message_queued") {
    status = "Queued";
  } else if (details["reasonCode"] === "message_accepted") {
    status = "Sent";
  }
  if (status === undefined) {
    return undefined;
  }
  const resolved = sanitizeTerminalInline(details["recipient"]);
  const requested =
    isRecord(args) && typeof args["to"] === "string"
      ? sanitizeTerminalInline(args["to"])
      : undefined;
  if (resolved !== undefined && resolved !== requested) {
    return `${status} → ${shortenRoutingId(resolved)}`;
  }
  return status;
}

function compactPeerList(
  details: unknown,
  theme: Theme,
  expandHint: string,
  truncateToWidth: typeof truncateToWidthFn,
): Component | undefined {
  const peerList = recordAt(details, "peerListPreview");
  const count = peerList?.["count"];
  const rows = peerList?.["rows"];
  if (
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count <= 0 ||
    !isUnknownArray(rows) ||
    rows.length === 0 ||
    !rows.every((row): row is string => typeof row === "string")
  ) {
    return undefined;
  }
  const lines = [
    `${count} ${count === 1 ? "peer" : "peers"} listed`,
    ...rows.slice(0, COMPACT_PREVIEW_LINES - 1).map((row) => sanitizeTerminalInline(row) ?? ""),
  ];
  const fit = (text: string, width: number): string =>
    stripVTControlCharacters(truncateToWidth(text, Math.max(1, width), "…"));
  return {
    render(width) {
      return [
        ...lines.map((line) => theme.fg("toolOutput", fit(line, width))),
        theme.fg("dim", fit(`… ${expandHint}`, width)),
      ];
    },
    invalidate() {
      // The preview is immutable; lines are fitted at render time.
    },
  };
}

function cached(renderAtWidth: (width: number) => readonly string[]): Component {
  let cache: { width: number; lines: readonly string[] } | undefined;
  return {
    render(width) {
      if (cache?.width !== width) {
        cache = { width, lines: renderAtWidth(Math.max(1, Math.floor(width))) };
      }
      return cache.lines;
    },
    invalidate() {
      cache = undefined;
    },
  };
}

function renderBatchTail(
  count: string,
  target: string | undefined,
  meta: string,
  remaining: number,
  theme: Theme,
  visibleWidth: typeof visibleWidthFn,
  fitPlain: (text: string, width: number) => string,
): string {
  const countWidth = visibleWidth(count);
  const mandatoryWidth = countWidth + visibleWidth(meta);
  if (mandatoryWidth > remaining) {
    if (countWidth > remaining) {
      return theme.fg("accent", fitPlain(count, remaining));
    }
    const metaBudget = remaining - countWidth;
    return metaBudget >= 4
      ? theme.fg("accent", count) + theme.fg("dim", fitPlain(meta, metaBudget))
      : theme.fg("accent", count);
  }
  let tail = theme.fg("accent", count) + (meta === "" ? "" : theme.fg("dim", meta));
  const after = remaining - mandatoryWidth;
  if (target !== undefined && after >= 5) {
    tail += theme.fg("dim", " · ") + theme.fg("accent", fitPlain(target, after - 3));
  }
  return tail;
}

function renderSingleTail(
  target: string,
  meta: string,
  remaining: number,
  theme: Theme,
  visibleWidth: typeof visibleWidthFn,
  fitPlain: (text: string, width: number) => string,
): string {
  if (meta === "") {
    return theme.fg("accent", fitPlain(target, remaining));
  }
  const targetBudget = remaining - visibleWidth(meta);
  if (targetBudget >= 4) {
    return theme.fg("accent", fitPlain(target, targetBudget)) + theme.fg("dim", meta);
  }
  return theme.fg("dim", fitPlain(meta.slice(3), remaining));
}

/** Shared Intercom tool call renderer bound to a specific Pi host's TUI primitives. */
export function createIntercomCallRenderer(
  primitives: IntercomCardPrimitives,
): NonNullable<ToolDefinition["renderCall"]> {
  const { Text, truncateToWidth, visibleWidth, truncateToVisualLines } = primitives;
  const fitPlain = (text: string, width: number): string =>
    width <= 0
      ? ""
      : // Truncation inserts ANSI resets. Apply color only afterward to keep the card background.
        stripVTControlCharacters(truncateToWidth(text, width, "…"));

  const renderHeader = (header: CallHeader, theme: Theme, width: number): string => {
    if (visibleWidth(header.title) >= width) {
      return theme.fg("toolTitle", theme.bold(fitPlain(header.title, width)));
    }
    let out = theme.fg("toolTitle", theme.bold(header.title));
    const used = visibleWidth(header.title);
    const meta = header.meta === undefined ? "" : ` · ${header.meta}`;
    if (header.count !== undefined || header.target !== undefined) {
      const sep = header.arrow === undefined ? " " : ` ${header.arrow} `;
      const remaining = width - used - visibleWidth(sep);
      if (remaining < 1) {
        return out;
      }
      out += header.arrow === undefined ? " " : theme.fg("dim", sep);
      if (header.count !== undefined) {
        return (
          out +
          renderBatchTail(
            header.count,
            header.target,
            meta,
            remaining,
            theme,
            visibleWidth,
            fitPlain,
          )
        );
      }
      if (header.target !== undefined) {
        return (
          out + renderSingleTail(header.target, meta, remaining, theme, visibleWidth, fitPlain)
        );
      }
    }
    if (meta !== "") {
      const remaining = width - used;
      if (visibleWidth(meta) <= remaining) {
        out += theme.fg("dim", meta);
      } else if (remaining > 3) {
        out += theme.fg("dim", fitPlain(meta, remaining));
      }
    }
    return out;
  };

  return (args, theme, context) => {
    // Official Pi HTML exports call renderCall once with expanded: false, lastComponent: undefined,
    // and executionStarted/argsComplete/isPartial all true. Expanding that static export call keeps
    // every raw argument in HTML exports while live cards stay collapsed on first render.
    const isStaticExport =
      context.lastComponent === undefined &&
      context.executionStarted &&
      context.argsComplete &&
      context.isPartial;
    const expanded = context.expanded || isStaticExport;
    const header = buildCallHeader(args);
    const expandedText = expanded ? formatExpandedArgs(args) : "";
    const message = expanded ? undefined : collapsedMessagePreview(args);
    return cached((width) => {
      const lines = [renderHeader(header, theme, width)];
      if (expandedText !== "") {
        const styled = expandedText
          .split("\n")
          .map((line) => theme.fg("muted", line))
          .join("\n");
        lines.push(...new Text(styled, 0, 0).render(width));
      } else if (message !== undefined) {
        const { visualLines, skippedCount } = truncateToVisualLines(
          message,
          CALL_PREVIEW_LINES,
          width,
          0,
          "start",
        );
        for (const [index, line] of visualLines.entries()) {
          let body = line.trimEnd();
          if (skippedCount > 0 && index === visualLines.length - 1) {
            body = visibleWidth(body) + 1 <= width ? `${body}…` : fitPlain(`${body}…`, width);
          }
          lines.push(theme.fg("toolOutput", body));
        }
      }
      return lines;
    });
  };
}

/** Shared compact tool result renderer used by both main-session tools and `/agents` observer cards. */
export function createCompactResultRenderer(
  primitives: Pick<IntercomCardPrimitives, "Text" | "truncateToWidth" | "truncateToVisualLines">,
  extraReceipt?: (details: unknown) => string | undefined,
): NonNullable<ToolDefinition["renderResult"]> {
  const { Text, truncateToWidth, truncateToVisualLines } = primitives;
  return (result, { expanded, isPartial }, theme, context) => {
    const expandHint = context.keyHint("app.tools.expand", "to expand");
    if (!expanded && !isPartial && !context.isError) {
      const receipt =
        extraReceipt?.(result.details) ?? compactSendReceipt(result.details, context.args);
      if (receipt !== undefined) {
        return new Text(
          `${theme.fg("toolOutput", receipt)} ${theme.fg("dim", `· ${expandHint}`)}`,
          0,
          0,
        );
      }
      const peers = compactPeerList(result.details, theme, expandHint, truncateToWidth);
      if (peers !== undefined) {
        return peers;
      }
    }
    const rawText = sanitizeTerminalText(
      result.content
        .filter((block) => block.type === "text")
        .map((block) => block.text)
        .join("\n"),
    );
    const content = new Text(theme.fg("toolOutput", rawText), 0, 0);
    if (expanded) {
      return content;
    }
    return cached((width) => {
      const { visualLines, skippedCount } = truncateToVisualLines(
        content.render(width).join("\n"),
        COMPACT_PREVIEW_LINES,
        width,
        0,
        "start",
      );
      if (skippedCount <= 0) {
        return visualLines;
      }
      const hint = theme.fg("dim", omittedLinesHint(skippedCount, expandHint));
      return [...visualLines, truncateToWidth(hint, width)];
    });
  };
}
