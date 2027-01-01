import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Component, Input } from "@earendil-works/pi-tui";
import { plainText } from "./journal-tail.ts";
import { activityFields, FIELD_SEPARATOR } from "./observe-label.ts";
import {
  actionRow,
  actionText,
  fitLabel,
  HStack,
  packedHints,
  TruncatedText,
  truncateToWidth,
  visibleWidth,
  VStack,
} from "./observe-layout.ts";
import {
  formatAgeOrDuration,
  formatCost,
  formatModelLabel,
  formatThinkingBadge,
  displayStatusLabel,
  shortenCwd,
  statusGlyph,
  type ObserverFilter,
  type ObserverRow,
  type ObserverTheme,
  type TabCounts,
} from "./observe-model.ts";

export type PaneFocus = "roster" | "inspector" | "details" | "search";
export type LayoutMode = "split" | "zoom-roster" | "zoom-inspector";

export type FooterActionId =
  | "select-down"
  | "focus-inspector"
  | "focus-roster"
  | "cycle-filter"
  | "open-search"
  | "toggle-details"
  | "toggle-zoom"
  | "next-agent"
  | "scroll-down"
  | "scroll-details-down"
  | "expand-tool"
  | "follow-live"
  | "toggle-thinking"
  | "apply-search"
  | "clear-search"
  | "escape";

export interface ActivityLabelOptions {
  readonly row: ObserverRow | undefined;
  readonly client: { readonly connected: boolean; readonly activity: string } | undefined;
  readonly connecting: boolean;
}

export interface TopBarOptions {
  readonly width: number;
  readonly theme: ObserverTheme;
  readonly tab: ObserverFilter;
  readonly counts: TabCounts;
  readonly usageSummary?: string | undefined;
  readonly checking: boolean;
  readonly searching: boolean;
  readonly searchQuery: string;
  readonly searchInput: Input;
  readonly onSelectTab: (tab: ObserverFilter) => void;
  readonly onOpenSearch: () => void;
}

export interface InspectorHeaderOptions {
  readonly width: number;
  readonly theme: ObserverTheme;
  readonly row: ObserverRow;
  readonly position: { readonly index: number; readonly total: number } | undefined;
  readonly activity: string;
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly thinking: string | undefined;
  readonly drawerOpen: boolean;
  readonly zoomed: boolean;
  readonly compactHeight: boolean;
  readonly focused?: boolean | undefined;
  readonly duplicateName?: boolean | undefined;
  readonly hasBanner?: boolean | undefined;
  readonly now: number;
  readonly onToggleDetails: () => void;
  readonly onToggleZoom: () => void;
}

export interface StatusBannerOptions {
  readonly theme: ObserverTheme;
  readonly row: ObserverRow;
}

export interface FollowStripOptions {
  readonly theme: ObserverTheme;
  readonly row: ObserverRow | undefined;
  readonly following: boolean;
  readonly pending: boolean;
  readonly onFollow: () => void;
}

export interface FooterHintsOptions {
  readonly width: number;
  readonly theme: ObserverTheme;
  readonly paneFocus: PaneFocus;
  readonly layoutMode: LayoutMode;
  readonly rowCount: number;
  readonly live: boolean;
  readonly following: boolean;
  readonly drawerOpen: boolean;
  readonly hasQuery: boolean;
  readonly expandKey: string;
  readonly thinkingKey?: string | undefined;
  readonly onAction: (action: FooterActionId) => void;
}

export interface WatchedSummaryBarOptions {
  readonly theme: ObserverTheme;
  readonly row: ObserverRow;
  readonly activity: string;
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly thinking: string | undefined;
  readonly now: number;
  readonly onOpenInspector: () => void;
}

export interface VerticalDividerOptions {
  readonly theme: ObserverTheme;
  readonly height: number;
  readonly focused: boolean;
}

export interface HorizontalDividerOptions {
  readonly theme: ObserverTheme;
  readonly label: string;
  readonly focused: boolean;
}

interface HintSpec {
  readonly key: string;
  readonly label: string;
  readonly priority: number;
  readonly action: () => void;
}

/** Header activity label: a live connection wins over the last known row status. */
export function activityLabel(options: ActivityLabelOptions): string {
  const { row, client } = options;
  if (row?.live !== true) {
    return row === undefined ? "checking" : displayStatusLabel(row.status);
  }
  if (client !== undefined) {
    return client.connected ? client.activity : "Reconnecting";
  }
  return options.connecting ? "Connecting" : (row.activity ?? row.status);
}

function effectiveRow(
  row: ObserverRow,
  overrides: {
    readonly provider: string | undefined;
    readonly model: string | undefined;
    readonly thinking: string | undefined;
  },
): ObserverRow {
  const liveProvider =
    overrides.provider !== undefined && overrides.provider.length > 0
      ? overrides.provider
      : row.liveProvider;
  const liveModel =
    overrides.model !== undefined && overrides.model.length > 0 ? overrides.model : row.liveModel;
  const liveThinking =
    overrides.thinking !== undefined && overrides.thinking.length > 0
      ? overrides.thinking
      : row.liveThinking;
  return {
    ...row,
    liveProvider,
    liveModel,
    liveThinking,
  };
}

function activityColor(row: ObserverRow): ThemeColor {
  if (row.status === "failed" || row.status === "unavailable") {
    return "error";
  }
  if (row.status === "completed") {
    return "success";
  }
  return row.live ? "muted" : "dim";
}

function formatReasoningSegment(row: ObserverRow, theme: ObserverTheme, now: number): string {
  if (row.persistent === true) {
    const elapsed = formatAgeOrDuration(row, now);
    const label = row.mode ?? (elapsed.length > 0 ? `persistent · ${elapsed}` : "persistent");
    return theme.fg("accent", label);
  }
  const badge = formatThinkingBadge(row);
  return badge !== undefined ? theme.fg(badge.color, badge.text) : "";
}

interface MetadataSegment {
  readonly text: string;
  readonly width: number;
  readonly truncatable: boolean;
}

function buildMetadataSegments(
  row: ObserverRow,
  theme: ObserverTheme,
  now: number,
  overrides: {
    readonly provider: string | undefined;
    readonly model: string | undefined;
    readonly thinking: string | undefined;
  },
): readonly MetadataSegment[] {
  const resolved = effectiveRow(row, overrides);
  const segments: MetadataSegment[] = [];
  const push = (text: string, truncatable = false): void => {
    const width = visibleWidth(text);
    if (width > 0) {
      segments.push({ text, width, truncatable });
    }
  };
  const model = formatModelLabel(resolved, { compact: false, forceProvider: true });
  if (model.length > 0) {
    push(theme.fg("muted", model), true);
  }
  push(formatReasoningSegment(resolved, theme, now));
  if (resolved.readOnly === true) {
    push(theme.fg("dim", "read-only"));
  }
  if (resolved.context === "fork") {
    push(theme.fg("dim", "fork"));
  }
  if (resolved.turns !== undefined && resolved.turns > 0) {
    push(theme.fg("muted", `${resolved.turns}t`));
  }
  const cost = formatCost(resolved.costUsd);
  if (cost.length > 0) {
    push(theme.fg("muted", cost));
  }
  const cwd = shortenCwd(resolved.cwd);
  if (cwd.length > 0) {
    push(theme.fg("dim", cwd));
  }
  return segments;
}

class MetadataLine implements Component {
  private readonly segments: readonly MetadataSegment[];
  private readonly separator: string;
  constructor(segments: readonly MetadataSegment[], separator: string) {
    this.segments = segments;
    this.separator = separator;
  }
  invalidate(): void {
    // Derived from immutable metadata props.
  }
  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, Math.floor(width));
    const separatorWidth = visibleWidth(this.separator);
    let remaining = safeWidth;
    let line = "";
    for (const segment of this.segments) {
      const required = segment.width + (line === "" ? 0 : separatorWidth);
      if (required > remaining) {
        if (line === "" && segment.truncatable) {
          return [truncateToWidth(segment.text, safeWidth, "…", true)];
        }
        break;
      }
      line += (line === "" ? "" : this.separator) + segment.text;
      remaining -= required;
    }
    return [line + " ".repeat(remaining)];
  }
}

function buildMetadataLine(
  row: ObserverRow,
  theme: ObserverTheme,
  now: number,
  overrides: {
    readonly provider: string | undefined;
    readonly model: string | undefined;
    readonly thinking: string | undefined;
  },
): Component {
  return new MetadataLine(
    buildMetadataSegments(row, theme, now, overrides),
    theme.fg("dim", " · "),
  );
}

type TopBarTab = {
  readonly id: ObserverFilter;
  readonly component: Component;
  readonly width: number;
};

function buildTabComponents(options: TopBarOptions): readonly TopBarTab[] {
  const specs: readonly { readonly id: ObserverFilter; readonly label: string }[] = [
    { id: "active", label: `Active ${options.counts.active}` },
    { id: "issues", label: `Issues ${options.counts.issues}` },
    { id: "all", label: `All ${options.counts.all}` },
  ];
  return specs.map((spec) => {
    const active = options.tab === spec.id;
    const display = active
      ? options.theme.bold(options.theme.fg("accent", `◉ ${spec.label}`))
      : options.theme.fg("muted", spec.label);
    return {
      id: spec.id,
      component: actionText(display, () => options.onSelectTab(spec.id)),
      width: visibleWidth(display),
    };
  });
}

function usageCandidates(usageSummary: string | undefined): readonly string[] {
  const trimmed = usageSummary?.trim() ?? "";
  if (trimmed.length === 0) {
    return [];
  }
  const split = trimmed.indexOf(" · ");
  return split > 0 ? [trimmed, trimmed.slice(0, split)] : [trimmed];
}

function buildTopBarSuffix(options: TopBarOptions, available: number): string {
  if (available <= 0) {
    return "";
  }
  const checking = options.checking ? options.theme.fg("dim", "checking…") : "";
  for (const usage of usageCandidates(options.usageSummary)) {
    const scoped = options.theme.fg("muted", `All runs: ${usage}`);
    const joined =
      checking === "" ? scoped : `${scoped}${options.theme.fg("dim", " · ")}${checking}`;
    if (visibleWidth(joined) <= available) {
      return joined;
    }
  }
  return visibleWidth(checking) <= available ? checking : "";
}

function buildSearchTrigger(options: TopBarOptions): {
  readonly component: Component;
  readonly width: number;
} {
  const query = options.searchQuery.trim();
  const queryWidth = Math.min(16, Math.floor(options.width * 0.2), options.width - 3);
  const label =
    query.length > 0 && queryWidth > 0
      ? options.theme.fg("accent", `[/${truncateToWidth(query, queryWidth, "")}]`)
      : options.theme.fg("muted", options.width >= 3 ? "[/]" : "/");
  return {
    component: actionText(label, options.onOpenSearch),
    width: visibleWidth(label),
  };
}

function topBarTabsWidth(tabs: readonly TopBarTab[], withSeparators: boolean): number {
  return (
    tabs.reduce((sum, tab) => sum + tab.width + 1, 0) +
    (withSeparators ? Math.max(0, tabs.length - 1) * 2 : 0)
  );
}

function appendTopBarTabs(
  row: InstanceType<typeof HStack>,
  tabs: readonly { readonly component: Component; readonly width: number }[],
  theme: ObserverTheme,
  withSeparators: boolean,
): void {
  for (let index = 0; index < tabs.length; index += 1) {
    const tab = tabs[index];
    if (tab === undefined) {
      continue;
    }
    if (withSeparators && index > 0) {
      row.addChild(new TruncatedText(theme.fg("dim", "·"), 0, 0), { basis: 1, shrink: 0 });
    }
    row.addChild(tab.component, { basis: tab.width, shrink: 0 });
  }
}

/** Single-row workbench top bar with clickable filter tabs and inline search. */
export function buildTopBar(options: TopBarOptions): Component {
  const { theme, width } = options;
  if (options.searching) {
    if (width < 10) {
      return options.searchInput;
    }
    const row = new HStack([], { gap: 1 });
    const titleText =
      width >= 108
        ? `${theme.bold(theme.fg("accent", "Agents"))}${theme.fg("dim", " · read-only")}`
        : theme.bold(theme.fg("accent", "Agents"));
    row.addChild(new TruncatedText(titleText, 0, 0), {
      basis: visibleWidth(titleText),
      shrink: 0,
    });
    if (width >= 72) {
      const tabs = buildTabComponents(options);
      if (visibleWidth(titleText) + topBarTabsWidth(tabs, true) + 4 <= width) {
        appendTopBarTabs(row, tabs, theme, true);
      }
    }
    row.addChild(options.searchInput, { basis: 0, grow: 1, minSize: 1 });
    return row;
  }

  const showTabSeparators = width >= 72;
  const titleText = showTabSeparators
    ? `${theme.bold(theme.fg("accent", "Agents"))}${theme.fg("dim", " · read-only")}`
    : theme.bold(theme.fg("accent", "Agents"));
  const titleWidth = visibleWidth(titleText);
  const tabs = buildTabComponents(options);
  const trigger = buildSearchTrigger(options);
  const tabBudget = width - titleWidth - trigger.width - 1;
  if (tabBudget < 0) {
    return trigger.component;
  }
  const shownTabs =
    topBarTabsWidth(tabs, showTabSeparators) <= tabBudget
      ? tabs
      : tabs.filter((tab) => tab.id === options.tab && tab.width + 1 <= tabBudget);
  const spare = tabBudget - topBarTabsWidth(shownTabs, showTabSeparators);
  const suffix = buildTopBarSuffix(options, spare - 2);

  const row = new HStack([], { gap: 1 });
  row.addChild(new TruncatedText(titleText, 0, 0), {
    basis: titleWidth,
    shrink: 0,
  });
  appendTopBarTabs(row, shownTabs, theme, showTabSeparators);
  if (spare > 0) {
    row.addChild(new TruncatedText("", 0, 0), { basis: 0, grow: 1, minSize: 0 });
  }
  if (suffix !== "") {
    row.addChild(new TruncatedText(suffix, 0, 0), {
      basis: visibleWidth(suffix),
      shrink: 0,
    });
  }
  row.addChild(trigger.component, { basis: trigger.width, shrink: 0 });
  return row;
}

function inspectorControls(options: InspectorHeaderOptions, compact: boolean) {
  const { drawerOpen, zoomed } = options;
  const details = drawerOpen ? "▾ details" : "▸ details";
  const zoom = zoomed ? "▾ split" : "▸ full";
  return [
    {
      label: compact ? "[i]" : details,
      active: drawerOpen,
      action: options.onToggleDetails,
    },
    {
      label: compact ? "[z]" : zoom,
      active: zoomed,
      action: options.onToggleZoom,
    },
  ];
}

function inspectorTitle(options: InspectorHeaderOptions) {
  const { theme, row, position } = options;
  const glyph = statusGlyph(row);
  const posText =
    position !== undefined
      ? theme.fg("dim", `[${position.index + 1}/${position.total}] `)
      : theme.fg("dim", "[filtered] ");
  const suffix = options.duplicateName === true ? theme.fg("dim", ` ${row.id.slice(0, 8)}`) : "";
  const focus = options.focused === true ? theme.fg("accent", "◉ ") : "";
  const marker = `${theme.fg(glyph.color, glyph.glyph)} `;
  const activity =
    options.hasBanner === true && (!row.live || (row.waitingCount ?? 0) > 0)
      ? []
      : activityFields(options.activity).map((field) => theme.fg(activityColor(row), field));
  const activityWidth =
    activity.length === 0
      ? 0
      : visibleWidth(FIELD_SEPARATOR) + Math.min(...activity.map(visibleWidth));
  const candidate = (compact: boolean, withPosition: boolean) => {
    const controls = inspectorControls(options, compact);
    const prefix = `${focus}${withPosition ? posText : ""}${marker}`;
    const available =
      options.width - controls.reduce((used, { label }) => used + visibleWidth(label) + 1, 0);
    return {
      controls,
      prefix,
      available,
      identityWidth: visibleWidth(`${prefix}${row.name}${suffix}`),
    };
  };
  const fallback = candidate(true, false);
  const layouts = [
    candidate(false, true),
    candidate(true, true),
    candidate(false, false),
    fallback,
  ];
  const layout =
    layouts.find(({ available, identityWidth }) => available >= identityWidth + activityWidth) ??
    layouts.find(({ available, identityWidth }) => available >= identityWidth) ??
    fallback;
  let available = options.width - 1;
  const controls = layout.controls.filter(({ label }) => {
    const needed = visibleWidth(label) + 1;
    if (needed > available) {
      return false;
    }
    available -= needed;
    return true;
  });
  const width = available + 1;
  const leadingWidth = visibleWidth(layout.prefix);
  const id = leadingWidth + visibleWidth(suffix) < width ? suffix : "";
  const name = truncateToWidth(row.name, Math.max(0, width - leadingWidth - visibleWidth(id)), "…");
  const identity = `${layout.prefix}${theme.bold(name)}${id}`;
  return {
    leftText: fitLabel(identity, activity, width, theme.fg("dim", FIELD_SEPARATOR)),
    controls,
  };
}

/** Sticky 2-row (or 1-row when compactHeight) Inspector header with fixed right-aligned controls. */
export function buildInspectorHeader(options: InspectorHeaderOptions): Component {
  const { theme, row } = options;
  const { leftText, controls } = inspectorTitle(options);
  const row1 = new HStack([], { gap: 1 });
  row1.addChild(new TruncatedText(leftText, 0, 0), {
    basis: 0,
    grow: 1,
    shrink: 1,
    minSize: 0,
  });
  for (const { label, active, action } of controls) {
    row1.addChild(actionText(theme.fg(active ? "accent" : "muted", label), action), {
      basis: visibleWidth(label),
      shrink: 0,
    });
  }

  if (options.compactHeight) {
    return row1;
  }

  const metaLine = buildMetadataLine(row, theme, options.now, {
    provider: options.provider,
    model: options.model,
    thinking: options.thinking,
  });
  const header = new VStack();
  header.addChild(row1, { basis: 1 });
  header.addChild(metaLine, { basis: 1 });
  return header;
}

function buildErrorBanner(theme: ObserverTheme, row: ObserverRow): Component | undefined {
  const status = displayStatusLabel(row.status);
  if (
    (row.status === "failed" || row.status === "interrupted") &&
    row.completedContinuationId !== undefined
  ) {
    const error = row.error === undefined ? "" : ` · ${row.error}`;
    return new TruncatedText(
      theme.fg(
        "dim",
        `${status} · Completed on retry ${row.completedContinuationId.slice(0, 8)}${error}`,
      ),
      0,
      0,
    );
  }
  if (row.error !== undefined && row.error.length > 0) {
    const continuation =
      row.continuedBy === undefined ? "" : ` · Continued as ${row.continuedBy.slice(0, 8)}`;
    return new TruncatedText(theme.fg("error", `${status}${continuation}: ${row.error}`), 0, 0);
  }
  if (row.status === "unavailable") {
    return new TruncatedText(
      theme.fg("error", `${displayStatusLabel(row.status)}: metadata unavailable`),
      0,
      0,
    );
  }
  return undefined;
}

function buildWaitingBanner(theme: ObserverTheme, row: ObserverRow): Component | undefined {
  const waitingCount = row.waitingCount;
  if (waitingCount === undefined || waitingCount <= 0) {
    return undefined;
  }
  const summary =
    row.waitingSummary !== undefined && row.waitingSummary.length > 0
      ? `: ${row.waitingSummary}`
      : "";
  return new TruncatedText(theme.fg("muted", `Waiting (${waitingCount})${summary}`), 0, 0);
}

/** Conditional 1-row outcome or waiting banner; undefined when normal. */
export function buildStatusBanner(options: StatusBannerOptions): Component | undefined {
  const { theme, row } = options;
  const status = buildErrorBanner(theme, row) ?? buildWaitingBanner(theme, row);
  if (status !== undefined) {
    return status;
  }
  if (row.continuedBy !== undefined) {
    return new TruncatedText(theme.fg("dim", `Continued as ${row.continuedBy.slice(0, 8)}`), 0, 0);
  }
  if (row.predecessorId === undefined) {
    return undefined;
  }
  return new TruncatedText(
    theme.fg("dim", `Continues ${plainText(row.predecessorId, 8)} · includes earlier context`),
    0,
    0,
  );
}

/** Truthful 1-row Follow / Terminal strip that never claims Following live on settled runs. */
export function buildFollowStrip(options: FollowStripOptions): Component {
  const { theme, row, following, pending, onFollow } = options;
  if (row?.live === true) {
    if (following) {
      return new TruncatedText(theme.fg("dim", "… Following live"), 0, 0);
    }
    const text = pending
      ? theme.fg("accent", "New activity below · End to follow live")
      : theme.fg("muted", "Reading earlier · End to follow live");
    return actionText(text, onFollow);
  }
  if (!following) {
    return actionText(theme.fg("muted", "Reading earlier · End for latest"), onFollow);
  }
  if (row === undefined) {
    return new TruncatedText(theme.fg("dim", "End of transcript"), 0, 0);
  }
  const glyph = statusGlyph(row);
  return new TruncatedText(
    `${theme.fg(glyph.color, `${glyph.glyph} ${displayStatusLabel(row.status)}`)}${theme.fg("dim", " · end of transcript")}`,
    0,
    0,
  );
}

function escapeHintLabel(options: FooterHintsOptions): string {
  if (options.drawerOpen && options.layoutMode !== "zoom-roster") {
    return options.width < 72 ? "back" : "hide details";
  }
  if (options.layoutMode !== "split") {
    return "split";
  }
  if (options.hasQuery) {
    return "clear";
  }
  return "close";
}

function escapeHintSpec(options: FooterHintsOptions): HintSpec {
  if (options.paneFocus === "search") {
    return {
      key: "esc",
      label: "clear",
      priority: 0,
      action: () => options.onAction("clear-search"),
    };
  }
  const label = options.paneFocus === "details" ? "close" : escapeHintLabel(options);
  return { key: "esc", label, priority: 0, action: () => options.onAction("escape") };
}

function rosterHintSpecs(options: FooterHintsOptions): readonly HintSpec[] {
  const zoomHints: readonly HintSpec[] =
    options.layoutMode === "split"
      ? [{ key: "z", label: "zoom", priority: 2, action: () => options.onAction("toggle-zoom") }]
      : [];
  if (options.width < 72) {
    return [
      { key: "tab", label: "read", priority: 1, action: () => options.onAction("focus-inspector") },
      { key: "⇧tab", label: "filter", priority: 1, action: () => options.onAction("cycle-filter") },
      { key: "↑↓", label: "select", priority: 1, action: () => options.onAction("select-down") },
      ...zoomHints,
      { key: "i", label: "details", priority: 2, action: () => options.onAction("toggle-details") },
      { key: "/", label: "find", priority: 3, action: () => options.onAction("open-search") },
    ];
  }
  return [
    { key: "↑↓", label: "select", priority: 3, action: () => options.onAction("select-down") },
    {
      key: "enter",
      label: "read",
      priority: 1,
      action: () => options.onAction("focus-inspector"),
    },
    {
      key: "⇧tab",
      label: "filter",
      priority: 1,
      action: () => options.onAction("cycle-filter"),
    },
    { key: "/", label: "search", priority: 2, action: () => options.onAction("open-search") },
    { key: "i", label: "details", priority: 1, action: () => options.onAction("toggle-details") },
    ...zoomHints,
  ];
}

function endHintSpec(options: FooterHintsOptions): HintSpec {
  return {
    key: "end",
    label: options.live ? "live" : "latest",
    priority: 1,
    action: () => options.onAction("follow-live"),
  };
}

function inspectorNarrowHints(options: FooterHintsOptions): readonly HintSpec[] {
  const specs: HintSpec[] = [
    { key: "tab", label: "list", priority: 1, action: () => options.onAction("focus-roster") },
    { key: "⇧tab", label: "filter", priority: 2, action: () => options.onAction("cycle-filter") },
  ];
  if (options.layoutMode === "split") {
    specs.push({
      key: "z",
      label: "full",
      priority: 2,
      action: () => options.onAction("toggle-zoom"),
    });
  }
  specs.push({
    key: "i",
    label: "details",
    priority: 2,
    action: () => options.onAction("toggle-details"),
  });
  if (!options.following) {
    specs.push(endHintSpec(options));
  }
  if (options.rowCount >= 2) {
    specs.push({
      key: "←→",
      label: "agent",
      priority: 3,
      action: () => options.onAction("next-agent"),
    });
  }
  return specs;
}

function inspectorWideHints(options: FooterHintsOptions): readonly HintSpec[] {
  const expand = options.expandKey.length > 0 ? options.expandKey : "enter";
  const specs: HintSpec[] = [];
  if (options.rowCount >= 2) {
    specs.push({
      key: "←→",
      label: "agent",
      priority: 2,
      action: () => options.onAction("next-agent"),
    });
  }
  specs.push(
    { key: "↑↓", label: "scroll", priority: 4, action: () => options.onAction("scroll-down") },
    { key: expand, label: "expand", priority: 2, action: () => options.onAction("expand-tool") },
  );
  if (!options.following) {
    specs.push(endHintSpec(options));
  }
  if (options.live && options.thinkingKey !== undefined && options.thinkingKey.length > 0) {
    specs.push({
      key: options.thinkingKey,
      label: "thinking",
      priority: 3,
      action: () => options.onAction("toggle-thinking"),
    });
  }
  specs.push(
    { key: "i", label: "details", priority: 1, action: () => options.onAction("toggle-details") },
    { key: "tab", label: "list", priority: 1, action: () => options.onAction("focus-roster") },
  );
  return specs;
}

function detailsHintSpecs(options: FooterHintsOptions): readonly HintSpec[] {
  return [
    {
      key: options.width < 72 ? "↑↓" : "↑↓/pgdn",
      label: "scroll",
      priority: 1,
      action: () => options.onAction("scroll-details-down"),
    },
    endHintSpec(options),
    { key: "tab", label: "pane", priority: 2, action: () => options.onAction("focus-roster") },
  ];
}

function searchHintSpecs(options: FooterHintsOptions): readonly HintSpec[] {
  return [
    { key: "↑↓", label: "match", priority: 1, action: () => options.onAction("select-down") },
    { key: "enter", label: "apply", priority: 1, action: () => options.onAction("apply-search") },
  ];
}

function selectHintSpecs(options: FooterHintsOptions): readonly HintSpec[] {
  if (options.paneFocus === "search") {
    return searchHintSpecs(options);
  }
  if (options.paneFocus === "details") {
    return detailsHintSpecs(options);
  }
  if (options.paneFocus === "roster") {
    return rosterHintSpecs(options);
  }
  return options.width < 72 ? inspectorNarrowHints(options) : inspectorWideHints(options);
}

function totalSpecsWidth(specs: readonly HintSpec[], sepWidth: number): number {
  let width = 0;
  for (let index = 0; index < specs.length; index++) {
    const spec = specs[index];
    if (spec === undefined) {
      continue;
    }
    if (index > 0) {
      width += sepWidth;
    }
    width += visibleWidth(`${spec.key} ${spec.label}`);
  }
  return width;
}

function pruneHintsToWidth(
  specs: readonly HintSpec[],
  budget: number,
  sepWidth: number,
): readonly HintSpec[] {
  const active = [...specs];
  while (active.length > 1 && totalSpecsWidth(active, sepWidth) > budget) {
    let dropIndex = active.length - 1;
    let worstPriority = -1;
    for (let index = active.length - 1; index >= 0; index--) {
      const candidate = active[index];
      if (candidate !== undefined && candidate.priority > worstPriority) {
        worstPriority = candidate.priority;
        dropIndex = index;
      }
    }
    active.splice(dropIndex, 1);
  }
  return active;
}

/** Context-sensitive footer hints packed without mid-word clipping and with exact click hitboxes. */
export function buildFooterHints(options: FooterHintsOptions): Component {
  const { width, theme } = options;
  const specs: readonly HintSpec[] = [escapeHintSpec(options), ...selectHintSpecs(options)];
  const narrow = width < 72;
  const separator = narrow ? "  " : " · ";
  const separatorDisplay = narrow ? "  " : theme.fg("dim", " · ");
  const fitted = pruneHintsToWidth(specs, width, visibleWidth(separator));
  return packedHints(
    fitted.map((spec) => ({
      text: `${spec.key} ${spec.label}`,
      display: `${theme.fg("dim", spec.key)}${theme.fg("muted", ` ${spec.label}`)}`,
      action: spec.action,
    })),
    { width, separator, separatorDisplay },
  );
}

/** Compact 2-row pinned watched-child footer shown while browsing a zoomed roster. */
export function buildWatchedSummaryBar(options: WatchedSummaryBarOptions): Component {
  const { theme, row, onOpenInspector } = options;
  const glyph = statusGlyph(row);
  const leftText = `${theme.fg("dim", "Watching")} ${theme.fg(glyph.color, glyph.glyph)} ${theme.bold(row.name)}${theme.fg("dim", " · ")}${theme.fg(activityColor(row), options.activity)}`;
  const openLabel = theme.fg("accent", "▸ open");

  const row1 = new HStack([], { gap: 1 });
  row1.addChild(actionText(leftText, onOpenInspector), {
    basis: 0,
    grow: 1,
    shrink: 1,
    minSize: 0,
  });
  row1.addChild(actionText(openLabel, onOpenInspector), {
    basis: visibleWidth(openLabel),
    shrink: 0,
  });

  const bar = new VStack();
  bar.addChild(row1, { basis: 1 });
  bar.addChild(
    actionRow(
      buildMetadataLine(row, theme, options.now, {
        provider: options.provider,
        model: options.model,
        thinking: options.thinking,
      }),
      { onClick: onOpenInspector },
    ),
    { basis: 1 },
  );
  return bar;
}

class VerticalDivider implements Component {
  private readonly line: string;
  private readonly height: number;
  constructor(line: string, height: number) {
    this.line = line;
    this.height = Math.max(1, height);
  }
  invalidate(): void {
    // Derived from constructor props.
  }
  render(_width: number): readonly string[] {
    return Array.from({ length: this.height }, () => this.line);
  }
}

class HorizontalDivider implements Component {
  private readonly theme: ObserverTheme;
  private readonly label: string;
  private readonly focused: boolean;
  constructor(theme: ObserverTheme, label: string, focused: boolean) {
    this.theme = theme;
    this.label = label;
    this.focused = focused;
  }
  invalidate(): void {
    // Pure width-dependent rule.
  }
  render(width: number): readonly string[] {
    const safeWidth = Math.max(1, width);
    const borderColor: ThemeColor = this.focused ? "borderAccent" : "borderMuted";
    if (this.label.length === 0 || safeWidth < this.label.length + 6) {
      return [this.theme.fg(borderColor, "─".repeat(safeWidth))];
    }
    const prefix = "── ";
    const suffix = " ";
    const labelText = truncateToWidth(this.label, Math.max(1, safeWidth - 6), "");
    const used = visibleWidth(prefix) + visibleWidth(labelText) + visibleWidth(suffix);
    const tail = "─".repeat(Math.max(0, safeWidth - used));
    return [
      `${this.theme.fg(borderColor, prefix)}${this.theme.fg(this.focused ? "accent" : "dim", labelText)}${this.theme.fg(borderColor, `${suffix}${tail}`)}`,
    ];
  }
}

/** 1-column hairline vertical divider between wide split panes. */
export function buildVerticalDivider(options: VerticalDividerOptions): Component {
  const color: ThemeColor = options.focused ? "borderAccent" : "borderMuted";
  return new VerticalDivider(options.theme.fg(color, "│"), options.height);
}

/** 1-row hairline horizontal divider with optional focus label. */
export function buildHorizontalDivider(options: HorizontalDividerOptions): Component {
  return new HorizontalDivider(options.theme, options.label, options.focused);
}
