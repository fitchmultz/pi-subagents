import { stripVTControlCharacters } from "node:util";
import type { MessageRenderer, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import {
  completionDisposition,
  type CompletionDisposition,
} from "../agent/completion-disposition.ts";
import type { RunTelemetry } from "../agent/contracts.ts";
import { formatHumanUsd } from "../durable/usage-format.ts";
import { normalizeLine, previewText } from "../pi-intercom/message-format.ts";
import { sanitizeTerminalInline, sanitizeTerminalText } from "./intercom-text.ts";
import { messageTextSpan } from "./message-text.ts";
import { isRecord, recordAt } from "./unknown.ts";

export interface TextGap {
  readonly start: number;
  readonly end: number;
}

export interface CompletionProjection {
  readonly actor: string;
  readonly status: CompletionDisposition;
  readonly telemetry: RunTelemetry | undefined;
  readonly compactError: string | undefined;
  readonly fullError: string | undefined;
  readonly errorClipped: boolean;
  readonly bodyText: string;
  readonly suffixText: string;
  readonly gap: TextGap | undefined;
  readonly truncated: boolean;
  readonly replyUnavailable: boolean;
  readonly outputFile: string | undefined;
  readonly pageNextOffset: number | undefined;
  readonly pageSize: number | undefined;
}

export function fitPlainLine(text: string, width: number): string {
  // Truncation inserts ANSI resets. Apply color only afterward to keep the card background.
  return stripVTControlCharacters(truncateToWidth(text, Math.max(1, width), "…"));
}

function shortId(value: unknown): string | undefined {
  const id = sanitizeTerminalInline(value);
  return id === undefined || id.length <= 8 ? id : id.slice(0, 8);
}

function readTelemetry(result: Record<string, unknown> | undefined): RunTelemetry | undefined {
  const telemetry = recordAt(result, "telemetry");
  if (telemetry === undefined) {
    return undefined;
  }
  const { turns, compactions, costUsd } = telemetry;
  if (
    typeof turns !== "number" ||
    !Number.isInteger(turns) ||
    turns < 0 ||
    typeof compactions !== "number" ||
    !Number.isInteger(compactions) ||
    compactions < 0 ||
    typeof costUsd !== "number" ||
    !Number.isFinite(costUsd) ||
    costUsd < 0
  ) {
    return undefined;
  }
  return { turns, compactions, costUsd };
}

function addSentenceStop(text: string): string {
  return /[.!?…]["'’”)]*$/u.test(text) ? text : `${text}.`;
}

function readError(result: Record<string, unknown> | undefined) {
  const raw = result?.["error"];
  if (typeof raw !== "string") {
    return { compactError: undefined, fullError: undefined, errorClipped: false };
  }
  const sanitized = sanitizeTerminalText(raw).trim();
  if (sanitized === "") {
    return { compactError: undefined, fullError: undefined, errorClipped: false };
  }
  const preview = previewText(sanitized, 4096);
  const compactError = preview === undefined ? undefined : addSentenceStop(preview);
  const fullError = sanitized.includes("\n") ? sanitized : addSentenceStop(sanitized);
  return {
    compactError,
    fullError,
    errorClipped:
      sanitized.includes("\n") ||
      (compactError !== undefined && fullError.length > compactError.length),
  };
}

export function completionOmissionGap(
  text: string,
  page: Record<string, unknown>,
  span: { readonly start: number; readonly end: number },
): TextGap | undefined {
  if (
    page["truncated"] !== true ||
    typeof page["nextOffset"] !== "number" ||
    typeof page["tailOffset"] !== "number"
  ) {
    return undefined;
  }
  const marker = `\n\n[Omitted middle bytes ${page["nextOffset"]}-${page["tailOffset"] - 1} (`;
  const start = text.indexOf(marker, span.start);
  const end = start < 0 ? -1 : text.indexOf("]\n\n", start + marker.length);
  return end >= 0 && end + 3 <= span.end ? { start, end } : undefined;
}

function extractBody(
  text: string,
  page: Record<string, unknown> | undefined,
  replyUnavailable: boolean,
): { readonly bodyText: string; readonly suffixText: string; readonly gap: TextGap | undefined } {
  const span = messageTextSpan(text, page);
  if (span !== undefined) {
    const rawGap = page === undefined ? undefined : completionOmissionGap(text, page, span);
    return {
      bodyText: text.slice(span.start, span.end),
      suffixText: text.slice(span.end).replace(/^\n+/u, ""),
      gap:
        rawGap === undefined
          ? undefined
          : { start: rawGap.start - span.start, end: rawGap.end - span.start },
    };
  }
  if (replyUnavailable) {
    return { bodyText: "", suffixText: "", gap: undefined };
  }
  return {
    bodyText: text,
    suffixText: "",
    gap:
      page === undefined
        ? undefined
        : completionOmissionGap(text, page, { start: 0, end: text.length }),
  };
}

function readPageMeta(
  details: Record<string, unknown>,
  result: Record<string, unknown> | undefined,
) {
  const page = recordAt(details, "page");
  const outputFile = sanitizeTerminalInline(details["outputFile"]);
  const pageNextOffset = typeof page?.["nextOffset"] === "number" ? page["nextOffset"] : undefined;
  const pageSize = typeof page?.["size"] === "number" ? page["size"] : undefined;
  const truncated =
    page?.["truncated"] === true ||
    (pageNextOffset !== undefined && pageSize !== undefined && pageNextOffset < pageSize);
  const replyUnavailable = result !== undefined && page === undefined && outputFile !== undefined;
  return { page, outputFile, pageNextOffset, pageSize, truncated, replyUnavailable };
}

export function readCompletionProjection(
  message: Parameters<MessageRenderer>[0],
  text: string,
): CompletionProjection | undefined {
  const { details } = message;
  if (!isRecord(details)) {
    return undefined;
  }
  const result = recordAt(details, "result");
  const status = completionDisposition(result === undefined ? details["status"] : result["status"]);
  const name = sanitizeTerminalInline(details["name"]);
  const fallbackId = shortId(details["id"]) ?? shortId(result?.["id"]);
  const actor = name ?? (fallbackId === undefined ? undefined : `Agent ${fallbackId}`);
  if (status === undefined || actor === undefined) {
    return undefined;
  }
  const { page, outputFile, pageNextOffset, pageSize, truncated, replyUnavailable } = readPageMeta(
    details,
    result,
  );
  return {
    actor,
    status,
    telemetry: readTelemetry(result),
    ...readError(result),
    ...extractBody(text, page, replyUnavailable),
    truncated,
    replyUnavailable,
    outputFile,
    pageNextOffset,
    pageSize,
  };
}

export function completionErrorColor(status: CompletionDisposition): "error" | "warning" {
  return status === "failed" ? "error" : "warning";
}

function statusStyle(status: CompletionDisposition): {
  readonly glyph: string;
  readonly color: "success" | "error" | "warning";
} {
  switch (status) {
    case "completed":
      return { glyph: "✓", color: "success" };
    case "failed":
      return { glyph: "✗", color: "error" };
    case "stopped":
      return { glyph: "⊘", color: "warning" };
    case "interrupted":
      return { glyph: "✗", color: "warning" };
  }
}

function telemetryVariants(telemetry: RunTelemetry | undefined) {
  if (telemetry === undefined) {
    return { long: undefined, short: undefined, costOnly: undefined };
  }
  const { turns, compactions, costUsd } = telemetry;
  const formatted = formatHumanUsd(costUsd);
  const cost = formatted === "" ? "$0.00" : formatted;
  return {
    long: [
      `${turns} ${turns === 1 ? "turn" : "turns"}`,
      `${compactions} ${compactions === 1 ? "compaction" : "compactions"}`,
      cost,
    ].join(" · "),
    short: `${turns}t · ${compactions}c · ${cost}`,
    costOnly: cost,
  };
}

function headerLine(
  theme: Theme,
  data: Pick<CompletionProjection, "status" | "truncated">,
  actor: string,
  telemetry: string | undefined,
  hint: string,
): string {
  const { glyph, color } = statusStyle(data.status);
  return [
    `${theme.fg(color, glyph)} ${theme.fg("toolTitle", theme.bold(actor))}`,
    theme.fg(color, data.status),
    ...(telemetry === undefined ? [] : [theme.fg("muted", telemetry)]),
    ...(data.truncated ? [theme.fg("warning", "truncated")] : []),
    ...(hint === "" ? [] : [hint]),
  ].join(theme.fg("dim", " · "));
}

function fitActorLine(
  data: CompletionProjection,
  theme: Theme,
  safeWidth: number,
  meta: string | undefined,
): string | undefined {
  const tail = headerLine(theme, data, "", meta, "");
  const budget = safeWidth - visibleWidth(tail);
  return budget >= 2
    ? headerLine(theme, data, fitPlainLine(data.actor, budget), meta, "")
    : undefined;
}

function formatExpandedTwoLineHeader(
  data: CompletionProjection,
  theme: Theme,
  safeWidth: number,
  longTelemetry: string,
  hint: string,
): {
  readonly line: string;
  readonly statsLine: string;
  readonly includesHint: boolean;
  readonly abbreviated: false;
} {
  const { color } = statusStyle(data.status);
  const withHint = hint === "" ? undefined : headerLine(theme, data, data.actor, undefined, hint);
  const withoutHint = headerLine(theme, data, data.actor, undefined, "");
  let line: string;
  let includesHint = false;
  if (withHint !== undefined && visibleWidth(withHint) <= safeWidth) {
    line = withHint;
    includesHint = true;
  } else if (visibleWidth(withoutHint) <= safeWidth) {
    line = withoutHint;
  } else {
    const plainStatus = data.truncated ? `${data.status} · truncated` : data.status;
    line =
      fitActorLine(data, theme, safeWidth, undefined) ??
      theme.fg(color, fitPlainLine(plainStatus, safeWidth));
  }
  const styledStats = theme.fg("muted", longTelemetry);
  if (!includesHint && hint !== "") {
    const statsWithHint = `${styledStats}${theme.fg("dim", " · ")}${hint}`;
    if (visibleWidth(statsWithHint) <= safeWidth) {
      return { line, statsLine: statsWithHint, includesHint: true, abbreviated: false };
    }
  }
  return { line, statsLine: styledStats, includesHint, abbreviated: false };
}

export function formatCompletionHeader(
  data: CompletionProjection,
  theme: Theme,
  width: number,
  hint: string,
  expanded = false,
): {
  readonly line: string;
  readonly statsLine?: string | undefined;
  readonly includesHint: boolean;
  readonly abbreviated: boolean;
} {
  const safeWidth = Math.max(1, Math.floor(width));
  const { color } = statusStyle(data.status);
  const telemetry = telemetryVariants(data.telemetry);
  // Keep full readable stats ahead of key hints so narrow cards never abbreviate stats for a hint.
  for (const activeHint of hint === "" ? [""] : [hint, ""]) {
    const line = headerLine(theme, data, data.actor, telemetry.long, activeHint);
    if (visibleWidth(line) <= safeWidth) {
      return { line, includesHint: activeHint !== "", abbreviated: false };
    }
  }
  if (expanded && telemetry.long !== undefined) {
    return formatExpandedTwoLineHeader(data, theme, safeWidth, telemetry.long, hint);
  }
  if (telemetry.short !== undefined) {
    for (const activeHint of hint === "" ? [""] : [hint, ""]) {
      const line = headerLine(theme, data, data.actor, telemetry.short, activeHint);
      if (visibleWidth(line) <= safeWidth) {
        return { line, includesHint: activeHint !== "", abbreviated: true };
      }
    }
  }
  for (const meta of [telemetry.short, telemetry.costOnly, undefined]) {
    const fitted = fitActorLine(data, theme, safeWidth, meta);
    if (fitted !== undefined) {
      return { line: fitted, includesHint: false, abbreviated: telemetry.long !== undefined };
    }
  }
  const plainStatus = data.truncated ? `${data.status} · truncated` : data.status;
  return {
    line: theme.fg(color, fitPlainLine(plainStatus, safeWidth)),
    includesHint: false,
    abbreviated: telemetry.long !== undefined,
  };
}

export function compactCompletionSummaryLine(
  data: CompletionProjection,
  bodyPrefix: string,
  theme: Theme,
): string | undefined {
  if (data.compactError !== undefined) {
    return theme.fg(completionErrorColor(data.status), data.compactError);
  }
  if (data.replyUnavailable) {
    return theme.fg("muted", "Reply unavailable.");
  }
  const output = normalizeLine(bodyPrefix);
  return output === undefined ? undefined : theme.fg("text", output);
}

export function hasCompletionBody(data: CompletionProjection): boolean {
  return (
    data.compactError !== undefined ||
    data.replyUnavailable ||
    data.bodyText.trim() !== "" ||
    data.suffixText.length > 0 ||
    data.truncated
  );
}

export function formatTruncatedFooter(data: CompletionProjection): string {
  const lead =
    data.pageNextOffset !== undefined && data.pageSize !== undefined
      ? `Truncated (${data.pageNextOffset} of ${data.pageSize} bytes)`
      : "Truncated";
  return data.outputFile === undefined ? lead : `${lead} · Full file: ${data.outputFile}`;
}
