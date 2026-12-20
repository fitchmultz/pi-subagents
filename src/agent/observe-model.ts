import { homedir } from "node:os";
import * as path from "node:path";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Escalation, Launch, Result, Waiting } from "./contracts.ts";
import type { RunStatus } from "./run-state.ts";

export type ObserverTheme = Pick<Theme, "fg" | "bg" | "bold" | "italic" | "inverse">;
export type ObserverBreakpoint = "narrow" | "medium" | "wide";
export type ObserverFilter = "active" | "attention" | "all";
export type WaitingWork = Waiting;

export interface ObserverRow {
  id: string;
  name: string;
  status: RunStatus | "unavailable";
  live: boolean;
  createdAt: number;
  mode?: string | undefined;
  activity?: string | undefined;
  paused?: string | undefined;
  rootId?: string | undefined;
  predecessor?: string | undefined;
  successorId?: string | undefined;
  provider?: string | undefined;
  model?: string | undefined;
  thinking?: string | undefined;
  persistent?: boolean | undefined;
  readOnly?: boolean | undefined;
  context?: "fresh" | "fork" | undefined;
  cwd?: string | undefined;
  endedAt?: number | undefined;
  elapsedMs?: number | undefined;
  turns?: number | undefined;
  compactions?: number | undefined;
  costUsd?: number | undefined;
  totalTokens?: number | undefined;
  error?: string | undefined;
  pauseKind?: string | undefined;
  pauseNumber?: number | undefined;
  pauseSummary?: string | undefined;
  pauseSteers?: number | undefined;
  pauseFiles?: number | undefined;
  waitingCount?: number | undefined;
  waitingSummary?: string | undefined;
  runningTools?: number | undefined;
  liveModel?: string | undefined;
  liveProvider?: string | undefined;
  liveThinking?: string | undefined;
  overseerEnabled?: boolean | undefined;
  promptPreview?: string | undefined;
  sessionFile?: string | undefined;
}

export interface JudgeCheckpointSummary {
  readonly id: string;
  readonly kind: string;
  readonly verdict: string;
  readonly summary: string;
  readonly at?: number | undefined;
}

export interface RunDetailsSnapshot {
  readonly launch: Launch;
  readonly row: ObserverRow;
  readonly escalation?: Escalation | undefined;
  readonly waiting?: WaitingWork | undefined;
  readonly result?: Result | undefined;
  readonly wakeFailure?: string | undefined;
  readonly judgeUnavailable?: string | undefined;
  readonly judgeCheckpoints?: readonly JudgeCheckpointSummary[] | undefined;
  readonly overseerNotes?: readonly string[] | undefined;
  readonly outputFile?: string | undefined;
  readonly outputBytes?: number | undefined;
  readonly successorId?: string | undefined;
}

export interface ObserverGroup {
  readonly key: string;
  readonly label: string;
  readonly attention?: boolean | undefined;
  readonly rows: readonly ObserverRow[];
}

export interface FilterAndGroupOptions {
  readonly rows: readonly ObserverRow[];
  readonly tab: ObserverFilter;
  readonly pinnedSettledIds: ReadonlySet<string>;
  readonly query: string;
  readonly now: number;
  readonly fuzzyMatch?:
    | ((items: readonly ObserverRow[], query: string) => readonly ObserverRow[])
    | undefined;
}

export interface TabCounts {
  readonly active: number;
  readonly attention: number;
  readonly all: number;
}

export interface FormatModelOptions {
  readonly compact: boolean;
  readonly forceProvider: boolean;
}

export interface FormatModelBudgetOptions extends FormatModelOptions {
  readonly maxWidth: number;
  readonly peerProviders?: ReadonlySet<string> | undefined;
}

export interface ThinkingBadge {
  readonly text: string;
  readonly color: ThemeColor;
}

export interface StatusGlyph {
  readonly glyph: string;
  readonly color: ThemeColor;
  readonly label: string;
}

export function breakpointOf(width: number): ObserverBreakpoint {
  if (width < 72) {
    return "narrow";
  }
  return width < 120 ? "medium" : "wide";
}

export function isAttentionRow(row: ObserverRow): boolean {
  return (
    row.paused !== undefined ||
    row.status === "unavailable" ||
    row.status === "failed" ||
    row.status === "interrupted"
  );
}

export function isActiveRow(row: ObserverRow): boolean {
  return row.live || row.status === "unavailable";
}

function nonEmpty(value: string | undefined): string | undefined {
  return value !== undefined && value.length > 0 ? value : undefined;
}

export function effectiveProvider(row: ObserverRow): string | undefined {
  return nonEmpty(row.liveProvider) ?? nonEmpty(row.provider);
}

export function effectiveModel(row: ObserverRow): string | undefined {
  return nonEmpty(row.liveModel) ?? nonEmpty(row.model);
}

export function effectiveThinking(row: ObserverRow): string | undefined {
  return nonEmpty(row.liveThinking) ?? nonEmpty(row.thinking);
}

export function rowSearchText(row: ObserverRow): string {
  return [
    row.name,
    row.id,
    row.status,
    row.mode,
    nonEmpty(formatModelLabel(row, { compact: false, forceProvider: true })),
    effectiveThinking(row),
    row.paused,
    row.pauseSummary,
    row.activity,
    row.waitingSummary,
    row.error,
    row.cwd,
    row.promptPreview,
  ]
    .filter((part): part is string => part !== undefined && part.length > 0)
    .join(" ");
}

function defaultQueryMatch(rows: readonly ObserverRow[], query: string): readonly ObserverRow[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/u)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return rows;
  }
  return rows.filter((row) => {
    const haystack = rowSearchText(row).toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

function compareNewest(a: ObserverRow, b: ObserverRow): number {
  const created = b.createdAt - a.createdAt;
  return created !== 0 ? created : a.id.localeCompare(b.id);
}

function compareSettledNewest(a: ObserverRow, b: ObserverRow): number {
  const timeA = a.endedAt ?? a.createdAt;
  const timeB = b.endedAt ?? b.createdAt;
  if (timeA !== timeB) {
    return timeB - timeA;
  }
  return compareNewest(a, b);
}

function compareLongestWaiting(a: ObserverRow, b: ObserverRow): number {
  const created = a.createdAt - b.createdAt;
  return created !== 0 ? created : a.id.localeCompare(b.id);
}

function activeAttentionTier(row: ObserverRow): number {
  if (row.paused !== undefined) {
    return 0;
  }
  return row.status === "unavailable" ? 1 : 2;
}

function compareActiveAttention(a: ObserverRow, b: ObserverRow): number {
  const tierDiff = activeAttentionTier(a) - activeAttentionTier(b);
  if (tierDiff !== 0) {
    return tierDiff;
  }
  if (a.paused !== undefined) {
    return compareLongestWaiting(a, b);
  }
  return a.status === "unavailable" ? a.id.localeCompare(b.id) : compareSettledNewest(a, b);
}

type ActiveBucket = "attention" | "running" | "pinned-running" | "waiting";

function classifyActiveRow(
  row: ObserverRow,
  pinnedSettledIds: ReadonlySet<string>,
): ActiveBucket | undefined {
  const active = isActiveRow(row);
  if (!active && !pinnedSettledIds.has(row.id)) {
    return undefined;
  }
  if (row.paused !== undefined || row.status === "unavailable") {
    return "attention";
  }
  if (!active) {
    return isAttentionRow(row) ? "attention" : "pinned-running";
  }
  return (row.waitingCount ?? 0) > 0 ? "waiting" : "running";
}

function groupActiveTab(
  rows: readonly ObserverRow[],
  pinnedSettledIds: ReadonlySet<string>,
  preserveOrder: boolean,
): readonly ObserverGroup[] {
  const buckets: Readonly<Record<ActiveBucket, ObserverRow[]>> = {
    attention: [],
    running: [],
    "pinned-running": [],
    waiting: [],
  };
  for (const row of rows) {
    const bucket = classifyActiveRow(row, pinnedSettledIds);
    if (bucket !== undefined) {
      buckets[bucket].push(row);
    }
  }
  if (!preserveOrder) {
    buckets.attention.sort(compareActiveAttention);
    buckets.running.sort(compareNewest);
    buckets["pinned-running"].sort(compareSettledNewest);
    buckets.waiting.sort(compareNewest);
  }
  const combinedRunning = [...buckets.running, ...buckets["pinned-running"]];
  const groups: ObserverGroup[] = [];
  if (buckets.attention.length > 0) {
    groups.push({
      key: "attention",
      label: "Needs attention",
      attention: true,
      rows: buckets.attention,
    });
  }
  if (combinedRunning.length > 0) {
    groups.push({ key: "running", label: "Running", rows: combinedRunning });
  }
  if (buckets.waiting.length > 0) {
    groups.push({ key: "waiting", label: "Waiting", rows: buckets.waiting });
  }
  return groups;
}

function groupAttentionTab(
  rows: readonly ObserverRow[],
  preserveOrder: boolean,
): readonly ObserverGroup[] {
  const buckets: {
    readonly paused: ObserverRow[];
    readonly unavailable: ObserverRow[];
    readonly failed: ObserverRow[];
    readonly interrupted: ObserverRow[];
  } = {
    paused: [],
    unavailable: [],
    failed: [],
    interrupted: [],
  };

  for (const row of rows) {
    if (row.paused !== undefined) {
      buckets.paused.push(row);
    } else if (row.status === "unavailable") {
      buckets.unavailable.push(row);
    } else if (row.status === "failed") {
      buckets.failed.push(row);
    } else if (row.status === "interrupted") {
      buckets.interrupted.push(row);
    }
  }

  const specs: readonly {
    readonly key: string;
    readonly label: string;
    readonly rows: ObserverRow[];
    readonly sort: (a: ObserverRow, b: ObserverRow) => number;
  }[] = [
    { key: "paused", label: "Paused", rows: buckets.paused, sort: compareLongestWaiting },
    { key: "unavailable", label: "Unavailable", rows: buckets.unavailable, sort: compareNewest },
    { key: "failed", label: "Failed", rows: buckets.failed, sort: compareNewest },
    { key: "interrupted", label: "Interrupted", rows: buckets.interrupted, sort: compareNewest },
  ];

  return specs
    .filter((spec) => spec.rows.length > 0)
    .map((spec) => ({
      key: spec.key,
      label: spec.label,
      attention: true,
      rows: preserveOrder ? spec.rows : spec.rows.toSorted(spec.sort),
    }));
}

function localDateKey(timestamp: number): string {
  const date = new Date(timestamp);
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function yesterdayDateKey(now: number): string {
  const date = new Date(now);
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - 1);
  return localDateKey(date.getTime());
}

function allTabActivePriority(row: ObserverRow): number {
  if (row.paused !== undefined) {
    return 0;
  }
  return row.status === "unavailable" ? 1 : 2;
}

function compareAllActive(a: ObserverRow, b: ObserverRow): number {
  const diff = allTabActivePriority(a) - allTabActivePriority(b);
  return diff !== 0 ? diff : compareNewest(a, b);
}

function dateBucketMeta(
  timestamp: number,
  todayKey: string,
  yesterdayKey: string,
): { readonly key: string; readonly label: string } {
  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    return { key: "earlier", label: "Earlier" };
  }
  const dayKey = localDateKey(timestamp);
  if (dayKey === todayKey) {
    return { key: "today", label: "Today" };
  }
  if (dayKey === yesterdayKey) {
    return { key: "yesterday", label: "Yesterday" };
  }
  return { key: dayKey, label: dayKey };
}

function dateBucketOrder(key: string): number {
  if (key === "today") {
    return 0;
  }
  if (key === "yesterday") {
    return 1;
  }
  return key === "earlier" ? 3 : 2;
}

function groupAllTab(
  rows: readonly ObserverRow[],
  now: number,
  preserveOrder: boolean,
): readonly ObserverGroup[] {
  const active: ObserverRow[] = [];
  const byDate = new Map<string, { readonly label: string; readonly rows: ObserverRow[] }>();
  const todayKey = localDateKey(now);
  const yesterdayKey = yesterdayDateKey(now);

  for (const row of rows) {
    if (isActiveRow(row)) {
      active.push(row);
      continue;
    }
    const bucket = dateBucketMeta(row.endedAt ?? row.createdAt, todayKey, yesterdayKey);
    const existing = byDate.get(bucket.key);
    if (existing !== undefined) {
      existing.rows.push(row);
    } else {
      byDate.set(bucket.key, { label: bucket.label, rows: [row] });
    }
  }

  const groups: ObserverGroup[] = [];
  if (active.length > 0) {
    groups.push({
      key: "active",
      label: "Active",
      ...(active.some(isAttentionRow) ? { attention: true } : {}),
      rows: preserveOrder ? active : active.toSorted(compareAllActive),
    });
  }

  const orderedDates = [...byDate.entries()].toSorted(([keyA], [keyB]) => {
    const orderDiff = dateBucketOrder(keyA) - dateBucketOrder(keyB);
    return orderDiff !== 0 ? orderDiff : keyB.localeCompare(keyA);
  });

  for (const [key, bucket] of orderedDates) {
    groups.push({
      key,
      label: bucket.label,
      rows: preserveOrder ? bucket.rows : bucket.rows.toSorted(compareSettledNewest),
    });
  }
  return groups;
}

function selectTabCandidates(
  rows: readonly ObserverRow[],
  tab: ObserverFilter,
  pinnedSettledIds: ReadonlySet<string>,
): readonly ObserverRow[] {
  switch (tab) {
    case "active":
      return rows.filter((row) => isActiveRow(row) || pinnedSettledIds.has(row.id));
    case "attention":
      return rows.filter(isAttentionRow);
    case "all":
      return rows;
  }
}

export function filterAndGroupRows(options: FilterAndGroupOptions): readonly ObserverGroup[] {
  const candidates = selectTabCandidates(options.rows, options.tab, options.pinnedSettledIds);
  const query = options.query.trim();
  const hasQuery = query.length > 0;
  let matched = candidates;
  if (hasQuery) {
    matched =
      options.fuzzyMatch !== undefined
        ? options.fuzzyMatch(candidates, query)
        : defaultQueryMatch(candidates, query);
  }
  const preserveOrder = hasQuery && options.fuzzyMatch !== undefined;
  switch (options.tab) {
    case "active":
      return groupActiveTab(matched, options.pinnedSettledIds, preserveOrder);
    case "attention":
      return groupAttentionTab(matched, preserveOrder);
    case "all":
      return groupAllTab(matched, options.now, preserveOrder);
  }
}

export function tabCounts(
  rows: readonly ObserverRow[],
  totalRuns: number,
  pinnedSettledIds: ReadonlySet<string>,
  activeTabSelected = true,
): TabCounts {
  let active = 0;
  let attention = 0;
  for (const row of rows) {
    if (isActiveRow(row) || (activeTabSelected && pinnedSettledIds.has(row.id))) {
      active += 1;
    }
    if (isAttentionRow(row)) {
      attention += 1;
    }
  }
  return {
    active,
    attention,
    all: Math.max(totalRuns, rows.length),
  };
}

export function duplicateNames(rows: readonly ObserverRow[]): ReadonlySet<string> {
  const counts = new Map<string, number>();
  for (const row of rows) {
    counts.set(row.name, (counts.get(row.name) ?? 0) + 1);
  }
  const duplicates = new Set<string>();
  for (const [name, count] of counts) {
    if (count > 1) {
      duplicates.add(name);
    }
  }
  return duplicates;
}

function splitModelId(row: ObserverRow): {
  readonly provider: string | undefined;
  readonly model: string | undefined;
} {
  const rawProvider = effectiveProvider(row);
  const rawModel = effectiveModel(row);
  if (rawModel === undefined) {
    return { provider: rawProvider, model: undefined };
  }
  if (rawProvider !== undefined) {
    const prefix = `${rawProvider}/`;
    const model = rawModel.startsWith(prefix) ? rawModel.slice(prefix.length) : rawModel;
    return { provider: rawProvider, model };
  }
  const slash = rawModel.indexOf("/");
  if (slash > 0 && slash < rawModel.length - 1) {
    return { provider: rawModel.slice(0, slash), model: rawModel.slice(slash + 1) };
  }
  return { provider: undefined, model: rawModel };
}

export function conflictingModels(rows: readonly ObserverRow[]): ReadonlySet<string> {
  const providersByModel = new Map<string, Set<string>>();
  for (const row of rows) {
    const { provider, model } = splitModelId(row);
    if (provider === undefined || model === undefined) {
      continue;
    }
    const existing = providersByModel.get(model);
    if (existing !== undefined) {
      existing.add(provider);
    } else {
      providersByModel.set(model, new Set([provider]));
    }
  }
  const conflicting = new Set<string>();
  for (const [model, providers] of providersByModel) {
    if (providers.size > 1) {
      conflicting.add(model);
    }
  }
  return conflicting;
}

export function formatModelLabel(row: ObserverRow, opts: FormatModelOptions): string {
  const { provider, model } = splitModelId(row);
  if (model === undefined) {
    return provider ?? "";
  }
  if (provider === undefined) {
    return model;
  }
  return !opts.compact || opts.forceProvider ? `${provider}/${model}` : model;
}

function truncateWithEllipsis(text: string, maxWidth: number): string {
  if (maxWidth <= 0) {
    return "";
  }
  if (text.length <= maxWidth) {
    return text;
  }
  return maxWidth === 1 ? text.slice(0, 1) : `${text.slice(0, maxWidth - 1)}…`;
}

function sharesFirstProviderToken(
  provider: string,
  first: string,
  peerProviders: ReadonlySet<string> | undefined,
): boolean {
  if (peerProviders === undefined) {
    return false;
  }
  for (const other of peerProviders) {
    if (other === provider) {
      continue;
    }
    if (other === first || other.startsWith(`${first}-`) || other.startsWith(`${first}_`)) {
      return true;
    }
  }
  return false;
}

function abbreviateProvider(
  provider: string,
  providerBudget: number,
  peerProviders: ReadonlySet<string> | undefined,
): string {
  if (provider.length <= providerBudget) {
    return provider;
  }
  const segments = provider.split(/[-_]+/u).filter((part) => part.length > 0);
  const first = segments[0] ?? provider;
  if (segments.length > 1 && sharesFirstProviderToken(provider, first, peerProviders)) {
    const initials = segments.map((part) => part[0]).join("");
    if (initials.length <= providerBudget) {
      return initials;
    }
  }
  if (first.length < provider.length && first.length <= providerBudget) {
    return first;
  }
  return truncateWithEllipsis(first, providerBudget);
}

/** Formats provider/model within `maxWidth`, abbreviating provider first so the model ID stays readable. */
export function formatModelForBudget(row: ObserverRow, opts: FormatModelBudgetOptions): string {
  const { provider, model } = splitModelId(row);
  if (model === undefined) {
    return provider ?? "";
  }
  if (provider === undefined || (opts.compact && !opts.forceProvider)) {
    return model;
  }
  const full = `${provider}/${model}`;
  if (full.length <= opts.maxWidth) {
    return full;
  }
  const providerBudget = opts.maxWidth - model.length - 1;
  if (providerBudget < 1) {
    return model;
  }
  return `${abbreviateProvider(provider, providerBudget, opts.peerProviders)}/${model}`;
}

const THINKING_COLORS: Readonly<Record<string, ThemeColor>> = {
  off: "thinkingOff",
  minimal: "thinkingMinimal",
  low: "thinkingLow",
  medium: "thinkingMedium",
  high: "thinkingHigh",
  xhigh: "thinkingXhigh",
  max: "thinkingMax",
};

export function formatThinkingBadge(row: ObserverRow): ThinkingBadge | undefined {
  if (row.persistent === true) {
    return { text: "pers", color: "accent" };
  }
  const level = effectiveThinking(row);
  if (level === undefined) {
    return undefined;
  }
  const color = Object.hasOwn(THINKING_COLORS, level) ? THINKING_COLORS[level] : undefined;
  return { text: level, color: color ?? "muted" };
}

export function formatCompactDuration(ms: number): string {
  if (!Number.isFinite(ms)) {
    return "";
  }
  const totalSeconds = Math.floor(Math.max(0, ms) / 1000);
  if (totalSeconds < 60) {
    return `${totalSeconds}s`;
  }
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) {
    const seconds = totalSeconds % 60;
    return seconds > 0 ? `${totalMinutes}m${seconds}s` : `${totalMinutes}m`;
  }
  const totalHours = Math.floor(totalMinutes / 60);
  if (totalHours < 24) {
    const minutes = totalMinutes % 60;
    return minutes > 0 ? `${totalHours}h${minutes}m` : `${totalHours}h`;
  }
  const days = Math.floor(totalHours / 24);
  return `${days}d`;
}

function isPositiveTime(value: number): boolean {
  return Number.isFinite(value) && value > 0;
}

function settledDurationMs(row: ObserverRow): number | undefined {
  if (row.elapsedMs !== undefined && Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0) {
    return row.elapsedMs;
  }
  const endedAt = row.endedAt;
  if (
    endedAt !== undefined &&
    isPositiveTime(row.createdAt) &&
    isPositiveTime(endedAt) &&
    endedAt >= row.createdAt
  ) {
    return endedAt - row.createdAt;
  }
  return undefined;
}

export function formatAgeOrDuration(row: ObserverRow, now: number): string {
  if (row.live) {
    return isPositiveTime(row.createdAt) && Number.isFinite(now)
      ? formatCompactDuration(Math.max(0, now - row.createdAt))
      : "";
  }
  const duration = settledDurationMs(row);
  if (duration !== undefined) {
    return formatCompactDuration(duration);
  }
  return isPositiveTime(row.createdAt) && Number.isFinite(now)
    ? `${formatCompactDuration(Math.max(0, now - row.createdAt))} ago`
    : "";
}

export function formatCost(costUsd: number | undefined): string {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd <= 0) {
    return "";
  }
  return `$${costUsd.toFixed(2)}`;
}

export function statusGlyph(row: ObserverRow): StatusGlyph {
  if (row.status === "unavailable") {
    return { glyph: "✗", color: "error", label: "unavailable" };
  }
  if (row.paused !== undefined) {
    return { glyph: "…", color: "warning", label: "paused" };
  }
  switch (row.status) {
    case "running":
      return (row.waitingCount ?? 0) > 0
        ? { glyph: "…", color: "muted", label: "waiting" }
        : { glyph: "…", color: "warning", label: "running" };
    case "completed":
      return { glyph: "✓", color: "success", label: "done" };
    case "failed":
      return { glyph: "✗", color: "error", label: "failed" };
    case "interrupted":
      return { glyph: "✗", color: "warning", label: "interrupted" };
    case "stopped":
      return { glyph: "⊘", color: "muted", label: "cancelled" };
  }
}

function normalizeHomePrefix(home: string): string | undefined {
  const trimmed = home.length > 1 && /[\\/]$/.test(home) ? home.slice(0, -1) : home;
  return trimmed.length === 0 || trimmed === path.sep || trimmed === "/" ? undefined : trimmed;
}

export function shortenCwd(cwd: string | undefined, home: string = homedir()): string {
  if (cwd === undefined || cwd.length === 0) {
    return "";
  }
  const prefix = normalizeHomePrefix(home);
  if (prefix === undefined) {
    return cwd;
  }
  if (cwd === prefix) {
    return "~";
  }
  const tail = cwd.startsWith(prefix) ? cwd.slice(prefix.length) : "";
  return tail.startsWith("/") || tail.startsWith("\\") ? `~${tail}` : cwd;
}
