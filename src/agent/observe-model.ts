import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { formatHumanUsd } from "../durable/usage-format.ts";
import type { Launch, Result, RunTelemetry, Waiting } from "./contracts.ts";
import type { RunStatus } from "./run-state.ts";
import type { JournalPrefix } from "../shared/journal-prefix.ts";
import { fireworksModelLeaf } from "../shared/model-label.ts";

export { shortenCwd } from "../shared/path-label.ts";

export type ObserverTheme = Pick<Theme, "fg" | "bg" | "bold" | "italic" | "inverse">;
export type ObserverBreakpoint = "narrow" | "medium" | "wide";
export type ObserverFilter = "active" | "issues" | "all";
export type WaitingWork = Waiting;

export interface TranscriptEnd {
  readonly entryId: string | undefined;
  readonly before: number;
  readonly prefix?: JournalPrefix | undefined;
  readonly settledBefore?: number | undefined;
}

export function sameTranscriptEnd(
  a: TranscriptEnd | undefined,
  b: TranscriptEnd | undefined,
): boolean {
  if (a === undefined || b === undefined) {
    return a === b;
  }
  return (
    a.entryId === b.entryId &&
    a.before === b.before &&
    a.settledBefore === b.settledBefore &&
    a.prefix === b.prefix
  );
}

export interface ObserverRow {
  id: string;
  name: string;
  status: RunStatus | "unavailable";
  live: boolean;
  actorToken?: string | undefined;
  createdAt: number;
  mode?: string | undefined;
  activity?: string | undefined;
  successorId?: string | undefined;
  predecessorId?: string | undefined;
  continuedBy?: string | undefined;
  completedContinuationId?: string | undefined;
  terminalEntryId?: string | undefined;
  transcriptEnd?: TranscriptEnd | undefined;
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
  waitingCount?: number | undefined;
  waitingSummary?: string | undefined;
  runningTools?: number | undefined;
  liveModel?: string | undefined;
  liveProvider?: string | undefined;
  liveThinking?: string | undefined;
  promptPreview?: string | undefined;
}

export function rowResultFields(
  createdAt: number,
  result: Result | undefined,
  telemetry: RunTelemetry | undefined,
): Pick<
  ObserverRow,
  "endedAt" | "elapsedMs" | "turns" | "compactions" | "costUsd" | "totalTokens"
> {
  const endedAt = result?.endedAt;
  const contributions = result?.contributions;
  const hasContributions = contributions !== undefined && contributions.length > 0;
  return {
    endedAt,
    elapsedMs:
      endedAt === undefined || createdAt <= 0 || endedAt < createdAt
        ? undefined
        : endedAt - createdAt,
    turns: telemetry?.turns,
    compactions: telemetry?.compactions,
    costUsd:
      telemetry?.costUsd ??
      (hasContributions
        ? contributions.reduce((sum, entry) => sum + entry.usage.cost.total, 0)
        : undefined),
    totalTokens: hasContributions
      ? contributions.reduce((sum, entry) => sum + entry.usage.totalTokens, 0)
      : undefined,
  };
}

export interface RunDetailsSnapshot {
  readonly launch: Launch;
  readonly row: ObserverRow;
  readonly waiting?: WaitingWork | undefined;
  readonly result?: Result | undefined;
  readonly wakeFailure?: string | undefined;
  readonly outputFile?: string | undefined;
  readonly outputBytes?: number | undefined;
  readonly successorId?: string | undefined;
}

export interface ObserverGroup {
  readonly key: string;
  readonly label: string;
  readonly showHeader?: boolean | undefined;
  readonly rows: readonly ObserverRow[];
}

export interface FilterAndGroupOptions {
  readonly rows: readonly ObserverRow[];
  readonly tab: ObserverFilter;
  readonly pinnedSettledIds: ReadonlySet<string>;
  readonly query: string;
  readonly now: number;
}

export interface TabCounts {
  readonly active: number;
  readonly issues: number;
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

export function isIssueRow(row: ObserverRow): boolean {
  return (
    row.status === "unavailable" ||
    ((row.status === "failed" || row.status === "interrupted") &&
      row.completedContinuationId === undefined)
  );
}

export function nonEmpty(value: string | undefined): string | undefined {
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
    statusGlyph(row).label,
    row.completedContinuationId,
    (row.waitingCount ?? 0) > 0 ? "waiting" : undefined,
    row.mode,
    nonEmpty(joinModelId(splitModelId(row))),
    nonEmpty(formatModelLabel(row, { compact: false, forceProvider: true })),
    effectiveThinking(row),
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

type ActiveBucket = "unavailable" | "running" | "waiting" | "finished";

function classifyActiveRow(row: ObserverRow): ActiveBucket {
  if (row.status === "unavailable") {
    return "unavailable";
  }
  if (!row.live) {
    return "finished";
  }
  return (row.waitingCount ?? 0) > 0 ? "waiting" : "running";
}

function groupActiveTab(rows: readonly ObserverRow[]): readonly ObserverGroup[] {
  const buckets: Readonly<Record<ActiveBucket, ObserverRow[]>> = {
    unavailable: [],
    running: [],
    waiting: [],
    finished: [],
  };
  for (const row of rows) {
    buckets[classifyActiveRow(row)].push(row);
  }
  buckets.running.sort(compareNewest);
  buckets.waiting.sort(compareNewest);
  buckets.finished.sort(compareSettledNewest);
  const groups: ObserverGroup[] = [];
  if (buckets.running.length > 0) {
    groups.push({ key: "running", label: "Running", rows: buckets.running });
  }
  if (buckets.waiting.length > 0) {
    groups.push({ key: "waiting", label: "Waiting", rows: buckets.waiting });
  }
  if (buckets.unavailable.length > 0) {
    groups.push(unavailableGroup(buckets.unavailable));
  }
  if (buckets.finished.length > 0) {
    groups.push({ key: "finished", label: "Finished", showHeader: true, rows: buckets.finished });
  }
  return groups;
}

function unavailableGroup(rows: readonly ObserverRow[]): ObserverGroup {
  return {
    key: "unavailable",
    label: "Unavailable",
    showHeader: true,
    rows: rows.toSorted(compareNewest),
  };
}

function groupIssuesTab(rows: readonly ObserverRow[]): readonly ObserverGroup[] {
  const buckets: {
    readonly unavailable: ObserverRow[];
    readonly failed: ObserverRow[];
    readonly interrupted: ObserverRow[];
  } = {
    unavailable: [],
    failed: [],
    interrupted: [],
  };

  for (const row of rows) {
    if (row.status === "unavailable") {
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
  }[] = [
    { key: "unavailable", label: "Unavailable", rows: buckets.unavailable },
    { key: "failed", label: "Failed", rows: buckets.failed },
    { key: "interrupted", label: "Interrupted", rows: buckets.interrupted },
  ];

  return specs
    .filter((spec) => spec.rows.length > 0)
    .map((spec) => ({
      key: spec.key,
      label: spec.label,
      showHeader: true,
      rows: spec.rows.toSorted(compareNewest),
    }));
}

export function toPositiveDate(timestamp: number | undefined): Date | undefined {
  return timestamp !== undefined &&
    Number.isFinite(timestamp) &&
    timestamp > 0 &&
    timestamp <= 8_640_000_000_000_000
    ? new Date(timestamp)
    : undefined;
}

function localDateKey(date: Date): string {
  const year = String(date.getFullYear()).padStart(4, "0");
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function yesterdayDateKey(now: number): string {
  const date = new Date(now);
  date.setHours(12, 0, 0, 0);
  date.setDate(date.getDate() - 1);
  return localDateKey(date);
}

function dateBucketMeta(
  timestamp: number,
  todayKey: string,
  yesterdayKey: string,
): { readonly key: string; readonly label: string } {
  const date = toPositiveDate(timestamp);
  if (date === undefined) {
    return { key: "earlier", label: "Earlier" };
  }
  const dayKey = localDateKey(date);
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

function groupAllTab(rows: readonly ObserverRow[], now: number): readonly ObserverGroup[] {
  const active: ObserverRow[] = [];
  const unavailable: ObserverRow[] = [];
  const byDate = new Map<string, { readonly label: string; readonly rows: ObserverRow[] }>();
  const todayKey = localDateKey(new Date(now));
  const yesterdayKey = yesterdayDateKey(now);

  for (const row of rows) {
    if (row.live) {
      active.push(row);
      continue;
    }
    if (row.status === "unavailable") {
      unavailable.push(row);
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
      rows: active.toSorted(compareNewest),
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
      rows: bucket.rows.toSorted(compareSettledNewest),
    });
  }
  if (unavailable.length > 0) {
    groups.push(unavailableGroup(unavailable));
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
      return rows.filter((row) => row.live || pinnedSettledIds.has(row.id));
    case "issues":
      return rows.filter(isIssueRow);
    case "all":
      return rows;
  }
}

export function filterAndGroupRows(options: FilterAndGroupOptions): readonly ObserverGroup[] {
  const candidates = selectTabCandidates(options.rows, options.tab, options.pinnedSettledIds);
  const query = options.query.trim();
  const matched = query.length > 0 ? defaultQueryMatch(candidates, query) : candidates;
  switch (options.tab) {
    case "active":
      return groupActiveTab(matched);
    case "issues":
      return groupIssuesTab(matched);
    case "all":
      return groupAllTab(matched, options.now);
  }
}

export function tabCounts(rows: readonly ObserverRow[], totalRuns: number): TabCounts {
  let active = 0;
  let issues = 0;
  for (const row of rows) {
    if (row.live) {
      active += 1;
    }
    if (isIssueRow(row)) {
      issues += 1;
    }
  }
  return {
    active,
    issues,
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

interface ModelId {
  readonly provider: string | undefined;
  readonly model: string | undefined;
}

function splitModelId(row: ObserverRow): ModelId {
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
  if (fireworksModelLeaf(rawModel) !== undefined) {
    return { provider: "fireworks", model: rawModel };
  }
  const slash = rawModel.indexOf("/");
  if (slash > 0 && slash < rawModel.length - 1) {
    return { provider: rawModel.slice(0, slash), model: rawModel.slice(slash + 1) };
  }
  return { provider: undefined, model: rawModel };
}

function displayModelId(row: ObserverRow): ModelId {
  const { provider, model } = splitModelId(row);
  const leaf = model === undefined ? undefined : fireworksModelLeaf(model);
  return { provider, model: leaf ?? model };
}

function joinModelId({ provider, model }: ModelId): string {
  if (model === undefined) {
    return provider ?? "";
  }
  return provider === undefined ? model : `${provider}/${model}`;
}

export function conflictingModels(
  rows: readonly ObserverRow[],
): ReadonlyMap<string, ReadonlySet<string>> {
  const providersByModel = new Map<string, Set<string>>();
  for (const row of rows) {
    const { provider, model } = displayModelId(row);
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
  for (const [model, providers] of providersByModel) {
    if (providers.size <= 1) {
      providersByModel.delete(model);
    }
  }
  return providersByModel;
}

export function formatModelLabel(row: ObserverRow, opts: FormatModelOptions): string {
  const id = displayModelId(row);
  return opts.compact && !opts.forceProvider && id.model !== undefined ? id.model : joinModelId(id);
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

function providerTokens(provider: string): string[] {
  return provider.split(/[-_]+/u).filter((part) => part.length > 0);
}

interface ProviderSpelling {
  readonly first: string;
  readonly initials: string;
  readonly qualifier: string;
}

class ProviderHints {
  private readonly spellings = new Map<string, ProviderSpelling>();
  private readonly byBudget = new Map<number, ReadonlyMap<string, string>>();

  constructor(providers: ReadonlySet<string>) {
    // Only providers serving the same leaf share an abbreviation table.
    const parts = [...providers].map((provider) => ({
      provider,
      tokens: providerTokens(provider),
    }));
    for (const [first, group] of Map.groupBy(
      parts,
      ({ provider, tokens }) => tokens[0] ?? provider,
    )) {
      for (const { provider, tokens } of group) {
        this.spellings.set(provider, {
          first,
          initials:
            group.length > 1 && tokens.length > 1 ? tokens.map((token) => token[0]).join("") : "",
          qualifier: tokens.length > 1 ? tokens.slice(1).join("-") : provider,
        });
      }
    }
  }

  label(provider: string, room: number, limit: number): string | undefined {
    const preferred = room < 1 ? (this.spellings.get(provider)?.initials.length ?? 0) : 0;
    for (let budget = Math.min(limit, Math.max(2, room, preferred)); budget <= limit; budget++) {
      const label = this.labels(budget).get(provider);
      if (label !== undefined) {
        return label;
      }
    }
    return undefined;
  }

  private labels(budget: number): ReadonlyMap<string, string> {
    const cached = this.byBudget.get(budget);
    if (cached !== undefined) {
      return cached;
    }
    const labels = new Map<string, string>();
    for (const [provider, { first, initials }] of this.spellings) {
      if (provider.length <= budget) {
        labels.set(provider, provider);
      } else if (initials !== "" && initials.length <= budget) {
        labels.set(provider, initials);
      } else {
        labels.set(provider, truncateWithEllipsis(first, budget));
      }
    }
    const primary = Map.groupBy(labels, ([, label]) => label);
    if (primary.size === labels.size) {
      this.byBudget.set(budget, labels);
      return labels;
    }
    // Resolve only collisions between labels that would actually be displayed.
    for (const group of primary.values()) {
      if (group.length < 2) {
        continue;
      }
      for (const [provider] of group) {
        const qualifier = this.spellings.get(provider)?.qualifier ?? provider;
        labels.set(provider, truncateWithEllipsis(qualifier, budget));
      }
    }
    for (const group of Map.groupBy(labels, ([, label]) => label).values()) {
      if (group.length > 1) {
        for (const [provider] of group) {
          labels.delete(provider);
        }
      }
    }
    this.byBudget.set(budget, labels);
    return labels;
  }
}

const providerHintsByPeers = new WeakMap<ReadonlySet<string>, ProviderHints>();

function providerHints(peers: ReadonlySet<string>): ProviderHints {
  const existing = providerHintsByPeers.get(peers);
  if (existing !== undefined) {
    return existing;
  }
  const hints = new ProviderHints(peers);
  providerHintsByPeers.set(peers, hints);
  return hints;
}

/** Prefer the model leaf, but keep a provider hint when peers share that leaf. */
export function formatModelForBudget(row: ObserverRow, opts: FormatModelBudgetOptions): string {
  const { provider, model } = displayModelId(row);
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
  if (!opts.forceProvider) {
    return model;
  }
  // Grow the provider hint only as needed to distinguish it. Leave room for
  // the slash and model, which the roster truncates at the terminal boundary.
  const limit = opts.maxWidth - 2;
  if (limit < 1) {
    return model;
  }
  const room = opts.maxWidth - model.length - 1;
  const hints = opts.peerProviders === undefined ? undefined : providerHints(opts.peerProviders);
  const minBudget = Math.min(limit, Math.max(2, room));
  const label =
    hints?.label(provider, room, limit) ??
    truncateWithEllipsis(providerTokens(provider)[0] ?? provider, minBudget);
  return `${label}/${model}`;
}

const THINKING_COLORS: Readonly<Record<string, ThemeColor>> = {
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
  if (level === undefined || level === "off") {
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
  return costUsd === undefined ? "" : formatHumanUsd(costUsd);
}

export function displayStatusLabel(status: ObserverRow["status"]): string {
  switch (status) {
    case "running":
      return "Running";
    case "completed":
      return "Completed";
    case "failed":
      return "Failed";
    case "stopped":
      return "Cancelled";
    case "interrupted":
      return "Interrupted";
    case "unavailable":
      return "Unavailable";
  }
}

export function statusGlyph(row: ObserverRow): StatusGlyph {
  if (row.status === "unavailable") {
    return { glyph: "✗", color: "error", label: "unavailable" };
  }
  switch (row.status) {
    case "running":
      return (row.waitingCount ?? 0) > 0
        ? { glyph: "…", color: "muted", label: "waiting" }
        : { glyph: "…", color: "warning", label: "running" };
    case "completed":
      return { glyph: "✓", color: "success", label: "done" };
    case "failed":
      return row.completedContinuationId === undefined
        ? { glyph: "✗", color: "error", label: "failed" }
        : { glyph: "✗", color: "dim", label: "failed, then completed" };
    case "interrupted":
      return row.completedContinuationId === undefined
        ? { glyph: "✗", color: "warning", label: "interrupted" }
        : { glyph: "✗", color: "dim", label: "interrupted, then completed" };
    case "stopped":
      return { glyph: "⊘", color: "muted", label: "cancelled" };
  }
}
