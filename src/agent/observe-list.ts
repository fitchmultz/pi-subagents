import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import { plainText } from "./journal-tail.ts";
import {
  actionRow,
  Container,
  ScrollView,
  Text,
  truncateToWidth,
  visibleWidth,
} from "./observe-layout.ts";
import {
  conflictingModels,
  duplicateNames,
  effectiveModel,
  effectiveProvider,
  formatAgeOrDuration,
  formatCost,
  formatModelForBudget,
  formatThinkingBadge,
  statusGlyph,
  type ObserverBreakpoint,
  type ObserverGroup,
  type ObserverRow,
  type ObserverTheme,
} from "./observe-model.ts";

export interface RosterListOptions {
  readonly theme: ObserverTheme;
  readonly onSelect: (id: string) => void;
  readonly onFocusInspector: (id: string) => void;
  readonly onToggleGroup: (groupKey: string) => void;
}

export interface RosterUpdate {
  readonly groups: readonly ObserverGroup[];
  readonly selected: string;
  readonly collapsedGroups: ReadonlySet<string>;
  readonly focused: boolean;
  readonly checking: boolean;
  readonly loadedCount: number;
  readonly totalCount: number;
  readonly now: number;
  readonly breakpoint: ObserverBreakpoint;
  readonly zoomed: boolean;
  readonly bodyHeight: number;
  readonly emptyMessage: string;
}

interface LineRange {
  readonly start: number;
  readonly end: number;
}

interface RowRenderContext {
  readonly theme: ObserverTheme;
  readonly row: ObserverRow;
  readonly selected: boolean;
  readonly focused: boolean;
  readonly now: number;
  readonly width: number;
  readonly duplicateName: boolean;
  readonly conflictModel: boolean;
  readonly peerProviders: ReadonlySet<string>;
  readonly mode: RosterMode;
}

type RosterMode = "two-line" | "tabular" | "peek";

interface Segment {
  readonly text: string;
  readonly width: number;
}

function oneLine(value: string): string {
  return plainText(value, value.length).replace(/\s+/gu, " ").trim();
}

function bareModelName(row: ObserverRow): string | undefined {
  const rawModel = effectiveModel(row);
  if (rawModel === undefined) {
    return undefined;
  }
  const rawProvider = effectiveProvider(row);
  if (rawProvider !== undefined) {
    return rawModel.startsWith(`${rawProvider}/`)
      ? rawModel.slice(rawProvider.length + 1)
      : rawModel;
  }
  const slash = rawModel.indexOf("/");
  return slash > 0 && slash < rawModel.length - 1 ? rawModel.slice(slash + 1) : rawModel;
}

function resolveMode(state: RosterUpdate): RosterMode {
  if (
    (state.breakpoint === "wide" && state.bodyHeight >= 20) ||
    (state.zoomed && state.bodyHeight >= 16)
  ) {
    return "two-line";
  }
  return state.breakpoint === "narrow" ? "peek" : "tabular";
}

function collectPeerProviders(rows: readonly ObserverRow[]): ReadonlySet<string> {
  const providers = new Set<string>();
  for (const row of rows) {
    const provider = effectiveProvider(row);
    if (provider !== undefined) {
      providers.add(provider);
    }
  }
  return providers;
}

const BG_RESET_SPLIT_RE = /(\u001b\[(?:0|49)?m)/u;
const URGENT_MIN_WIDTH = 12;

function styleSelectedLine(
  theme: ObserverTheme,
  text: string,
  width: number,
  selected: boolean,
): string {
  const fitted = truncateToWidth(text, width, "…", selected);
  if (!selected) {
    return fitted;
  }
  return fitted
    .split(BG_RESET_SPLIT_RE)
    .map((part, index) =>
      index % 2 === 0 && part.length > 0 ? theme.bg("selectedBg", part) : part,
    )
    .join("");
}

function makeSegment(text: string): Segment {
  return { text, width: visibleWidth(text) };
}

function statusPrefix(ctx: RowRenderContext): Segment {
  const { theme, row, selected, focused } = ctx;
  const glyph = statusGlyph(row);
  let gutter = "  ";
  if (selected) {
    gutter = focused ? theme.fg("accent", "◉ ") : theme.fg("muted", "○ ");
  }
  return makeSegment(`${gutter}${theme.fg(glyph.color, glyph.glyph)} `);
}

function buildRightMetrics(
  ctx: RowRenderContext,
  includeTurns: boolean,
  includeCost: boolean,
  budget: number,
): Segment {
  const { theme, row, now } = ctx;
  const age = formatAgeOrDuration(row, now);
  const turns = includeTurns && row.turns !== undefined ? `${row.turns}t` : "";
  const cost = includeCost ? formatCost(row.costUsd) : "";
  const candidates: string[] = [];
  if (age.length > 0) {
    candidates.push(theme.fg(row.live ? "muted" : "dim", age));
  }
  if (turns.length > 0) {
    candidates.push(theme.fg("dim", turns));
  }
  if (cost.length > 0) {
    candidates.push(theme.fg("dim", cost));
  }
  while (candidates.length > 0) {
    const joined = candidates.join(" ");
    const width = visibleWidth(joined);
    if (width <= budget) {
      return { text: joined, width };
    }
    candidates.pop();
  }
  return { text: "", width: 0 };
}

function identitySegment(ctx: RowRenderContext, maxWidth: number): Segment {
  const { theme, row, duplicateName } = ctx;
  const emphasize = row.live;
  if (maxWidth <= 0) {
    return { text: "", width: 0 };
  }
  const suffix = duplicateName ? ` · ${row.id.slice(0, 8)}` : "";
  const suffixWidth = suffix.length > 0 ? visibleWidth(suffix) : 0;
  const keepSuffix = suffixWidth > 0 && maxWidth >= suffixWidth + 4;
  const nameBudget = keepSuffix ? maxWidth - suffixWidth : maxWidth;
  const shownName = truncateToWidth(row.name, nameBudget, "…");
  const styledName = emphasize ? theme.bold(shownName) : shownName;
  const text = keepSuffix ? `${styledName}${theme.fg("dim", suffix)}` : styledName;
  return makeSegment(text);
}

function urgentStatusText(
  row: ObserverRow,
): { readonly text: string; readonly color: ThemeColor; readonly bold: boolean } | undefined {
  if (row.status === "unavailable") {
    return { text: "unavailable", color: "error", bold: true };
  }
  if (
    (row.status === "failed" || row.status === "interrupted") &&
    row.completedContinuationId !== undefined
  ) {
    return { text: statusGlyph(row).label, color: "dim", bold: false };
  }
  if (row.error !== undefined && row.error.length > 0) {
    return { text: oneLine(row.error), color: "error", bold: false };
  }
  return undefined;
}

function secondaryStatusText(row: ObserverRow, includeFallback: boolean): string | undefined {
  if ((row.waitingCount ?? 0) > 0) {
    return `waiting (${row.waitingCount ?? 0})`;
  }
  if (row.activity !== undefined && row.activity.length > 0) {
    return oneLine(row.activity);
  }
  return includeFallback ? statusGlyph(row).label : undefined;
}

function joinWithGap(left: string, right: Segment, width: number): string {
  if (right.width === 0) {
    return truncateToWidth(left, width, "…");
  }
  const leftWidth = visibleWidth(left);
  const gap = width - leftWidth - right.width;
  if (gap >= 1) {
    return `${left}${" ".repeat(gap)}${right.text}`;
  }
  return `${truncateToWidth(left, Math.max(0, width - right.width - 1), "…")} ${right.text}`;
}

function formatFlags(row: ObserverRow): string {
  const flags: string[] = [];
  if (row.readOnly === true) {
    flags.push("ro");
  }
  if (row.context === "fork") {
    flags.push("fk");
  }
  return flags.join(" ");
}

class SegmentPacker {
  private readonly parts: string[] = [];
  private readonly budget: number;
  private readonly sepWidth: number;
  private used = 0;

  constructor(budget: number, sepWidth: number) {
    this.budget = budget;
    this.sepWidth = sepWidth;
  }

  remaining(reserveAfter = 0): number {
    const sepCost = this.parts.length === 0 ? 0 : this.sepWidth;
    return Math.max(0, this.budget - this.used - sepCost - reserveAfter);
  }

  pushFit(item: Segment): void {
    if (item.width === 0) {
      return;
    }
    const extra = this.parts.length === 0 ? item.width : this.sepWidth + item.width;
    if (this.used + extra > this.budget) {
      return;
    }
    this.parts.push(item.text);
    this.used += extra;
  }

  pushTruncated(
    text: string,
    style: (value: string) => string,
    options?: {
      readonly cap?: number | undefined;
      readonly reserveAfter?: number | undefined;
      readonly minWidth?: number | undefined;
    },
  ): boolean {
    if (text.length === 0) {
      return false;
    }
    const minRoom = options?.minWidth ?? (this.parts.length === 0 ? 4 : 6);
    const rawRoom = this.remaining(options?.reserveAfter ?? 0);
    const available = options?.cap !== undefined ? Math.min(options.cap, rawRoom) : rawRoom;
    if (available <= 0 || (visibleWidth(text) > available && available < minRoom)) {
      return false;
    }
    const seg = makeSegment(style(truncateToWidth(text, available, "…")));
    this.parts.push(seg.text);
    this.used += this.parts.length === 1 ? seg.width : this.sepWidth + seg.width;
    return true;
  }

  join(separator: string): string {
    return this.parts.join(separator);
  }
}

function makeBadgeSegment(theme: ObserverTheme, row: ObserverRow): Segment | undefined {
  const thinking = formatThinkingBadge(row);
  return thinking === undefined ? undefined : makeSegment(theme.fg(thinking.color, thinking.text));
}

function modelReserveWidth(row: ObserverRow, sepWidth: number, maxCap = 24): number {
  const bare = bareModelName(row);
  return bare === undefined && effectiveProvider(row) === undefined
    ? 0
    : sepWidth + Math.min(maxCap, bare?.length ?? 12);
}

function pushModelForBudget(
  packer: SegmentPacker,
  ctx: RowRenderContext,
  options: {
    readonly compact: boolean;
    readonly forceProvider: boolean;
    readonly reserveAfter: number;
    readonly cap?: number | undefined;
  },
): void {
  const available = packer.remaining(options.reserveAfter);
  const maxWidth = options.cap === undefined ? available : Math.min(options.cap, available);
  const label = formatModelForBudget(ctx.row, {
    maxWidth,
    compact: options.compact,
    forceProvider: options.forceProvider,
    peerProviders: ctx.peerProviders,
  });
  packer.pushTruncated(label, (value) => ctx.theme.fg("muted", value), options);
}

function pushUrgentStatus(
  packer: SegmentPacker,
  ctx: RowRenderContext,
  reserveAfter: number,
): boolean {
  const urgent = urgentStatusText(ctx.row);
  if (urgent === undefined) {
    return false;
  }
  return packer.pushTruncated(
    urgent.text,
    (value) =>
      urgent.bold
        ? ctx.theme.bold(ctx.theme.fg(urgent.color, value))
        : ctx.theme.fg(urgent.color, value),
    { reserveAfter, minWidth: URGENT_MIN_WIDTH },
  );
}

function renderTwoLine(ctx: RowRenderContext): readonly string[] {
  const { theme, row, width, selected } = ctx;
  const prefix = statusPrefix(ctx);
  const rightBudget = Math.max(0, width - prefix.width - 8);
  const right = buildRightMetrics(ctx, true, true, rightBudget);
  const nameBudget = Math.max(1, width - prefix.width - (right.width > 0 ? right.width + 2 : 0));
  const identity = identitySegment(ctx, nameBudget);
  const line1 = joinWithGap(`${prefix.text}${identity.text}`, right, width);

  const indent = "    ";
  const sepWidth = 3;
  const sep = theme.fg("dim", " · ");
  const packer = new SegmentPacker(Math.max(0, width - indent.length), sepWidth);
  const badge = makeBadgeSegment(theme, row);
  const badgeReserve = badge !== undefined ? sepWidth + badge.width : 0;
  const modelReserve = modelReserveWidth(row, sepWidth);

  const urgentReserve = Math.min(
    modelReserve + badgeReserve,
    Math.max(0, packer.remaining() - URGENT_MIN_WIDTH),
  );
  pushUrgentStatus(packer, ctx, urgentReserve);
  pushModelForBudget(packer, ctx, {
    compact: false,
    forceProvider: ctx.conflictModel,
    reserveAfter: badgeReserve,
  });
  if (badge !== undefined) {
    packer.pushFit(badge);
  }

  const flags = formatFlags(row);
  if (flags.length > 0) {
    packer.pushFit(makeSegment(theme.fg("dim", flags)));
  }

  const activity = secondaryStatusText(row, false);
  if (activity !== undefined) {
    packer.pushTruncated(activity, (value) => theme.fg("dim", value));
  }

  const line2 = `${indent}${packer.join(sep)}`;
  return [
    styleSelectedLine(theme, line1, width, selected),
    styleSelectedLine(theme, line2, width, selected),
  ];
}

interface TabularMeta {
  readonly modelReserve: number;
  readonly badge: Segment | undefined;
  readonly flags: Segment;
}

function tabularMetaSegments(ctx: RowRenderContext, budget: number, sepWidth: number): TabularMeta {
  const { theme, row, width } = ctx;
  const badge = makeBadgeSegment(theme, row);
  const flagText = width >= 86 ? formatFlags(row) : "";
  const flags =
    flagText.length > 0 && budget >= 24 ? makeSegment(theme.fg("dim", flagText)) : makeSegment("");
  return { modelReserve: modelReserveWidth(row, sepWidth, 20), badge, flags };
}

function tabularReserve(meta: TabularMeta, hasUrgent: boolean, sepWidth: number): number {
  const badgeWidth = meta.badge !== undefined ? sepWidth + meta.badge.width : 0;
  const flagsWidth = meta.flags.width > 0 ? sepWidth + meta.flags.width : 0;
  return (
    (hasUrgent ? sepWidth + URGENT_MIN_WIDTH : 0) + meta.modelReserve + badgeWidth + flagsWidth
  );
}

function pushTabularStatus(
  packer: SegmentPacker,
  ctx: RowRenderContext,
  meta: TabularMeta,
  sepWidth: number,
): void {
  const badgeReserve = meta.badge !== undefined ? sepWidth + meta.badge.width : 0;
  const fullReserve = meta.modelReserve + badgeReserve;
  const room = packer.remaining();
  const urgentReserve = Math.min(fullReserve, Math.max(0, room - URGENT_MIN_WIDTH));
  if (pushUrgentStatus(packer, ctx, urgentReserve)) {
    return;
  }
  const fallback = secondaryStatusText(ctx.row, true);
  if (fallback === undefined) {
    return;
  }
  const reserveAfter = packer.remaining(fullReserve) >= 10 ? fullReserve : badgeReserve;
  packer.pushTruncated(fallback, (value) => ctx.theme.fg("dim", value), { reserveAfter });
}

function renderTabular(ctx: RowRenderContext): readonly string[] {
  const { theme, width, selected, conflictModel } = ctx;
  const prefix = statusPrefix(ctx);
  const rightBudget = Math.max(0, width - prefix.width - 12);
  const right = buildRightMetrics(ctx, true, width >= 88, rightBudget);
  const bodyBudget = Math.max(1, width - prefix.width - (right.width > 0 ? right.width + 2 : 0));
  const sepWidth = 3;

  const urgent = urgentStatusText(ctx.row);
  const meta = tabularMetaSegments(ctx, bodyBudget, sepWidth);
  const reserve = tabularReserve(meta, urgent !== undefined, sepWidth);
  const identity = identitySegment(ctx, Math.min(28, Math.max(8, bodyBudget - reserve)));

  const packer = new SegmentPacker(bodyBudget, sepWidth);
  packer.pushFit(identity);
  pushTabularStatus(packer, ctx, meta, sepWidth);

  const badgeReserve = meta.badge !== undefined ? sepWidth + meta.badge.width : 0;
  pushModelForBudget(packer, ctx, {
    compact: width < 104,
    forceProvider: conflictModel,
    cap: 24,
    reserveAfter: badgeReserve,
  });
  if (meta.badge !== undefined) {
    packer.pushFit(meta.badge);
  }
  packer.pushFit(meta.flags);

  const line = joinWithGap(`${prefix.text}${packer.join(theme.fg("dim", " · "))}`, right, width);
  return [styleSelectedLine(theme, line, width, selected)];
}

function pushPeekStatus(packer: SegmentPacker, ctx: RowRenderContext, reserveAfter: number): void {
  const { theme, row, width } = ctx;
  if (urgentStatusText(row) !== undefined) {
    const urgentReserve = Math.min(
      reserveAfter,
      Math.max(0, packer.remaining() - URGENT_MIN_WIDTH),
    );
    if (pushUrgentStatus(packer, ctx, urgentReserve)) {
      return;
    }
    const fallback = secondaryStatusText(row, true);
    if (fallback !== undefined) {
      packer.pushTruncated(fallback, (value) => theme.fg("dim", value), {
        reserveAfter,
        minWidth: 4,
      });
      return;
    }
  }
  const waitingCount = row.waitingCount ?? 0;
  if (waitingCount > 0 && width >= 50) {
    packer.pushTruncated(`wait (${waitingCount})`, (value) => theme.fg("dim", value), {
      reserveAfter,
    });
  }
}

function renderPeek(ctx: RowRenderContext): readonly string[] {
  const { theme, row, width, selected, conflictModel } = ctx;
  const prefix = statusPrefix(ctx);
  const rightBudget = Math.max(0, width - prefix.width - 10);
  const right = buildRightMetrics(ctx, false, false, rightBudget);
  const bodyBudget = Math.max(1, width - prefix.width - (right.width > 0 ? right.width + 1 : 0));
  const sepWidth = 3;
  const badge = makeBadgeSegment(theme, row);
  const badgeReserve = badge !== undefined ? sepWidth + badge.width : 0;

  const urgent = urgentStatusText(row);
  const identity = identitySegment(
    ctx,
    Math.min(20, Math.max(6, bodyBudget - badgeReserve - (urgent ? 12 : 0))),
  );
  const packer = new SegmentPacker(bodyBudget, sepWidth);
  packer.pushFit(identity);
  pushPeekStatus(packer, ctx, badgeReserve);

  if (width >= 48) {
    pushModelForBudget(packer, ctx, {
      compact: true,
      forceProvider: conflictModel,
      reserveAfter: badgeReserve,
    });
  }

  if (badge !== undefined) {
    packer.pushFit(badge);
  }

  const line = joinWithGap(`${prefix.text}${packer.join(theme.fg("dim", " · "))}`, right, width);
  return [styleSelectedLine(theme, line, width, selected)];
}

class GroupHeaderComponent {
  private readonly theme: ObserverTheme;
  private readonly group: ObserverGroup;
  private readonly collapsed: boolean;
  constructor(theme: ObserverTheme, group: ObserverGroup, collapsed: boolean) {
    this.theme = theme;
    this.group = group;
    this.collapsed = collapsed;
  }
  render(width: number): readonly string[] {
    if (width <= 0) {
      return [""];
    }
    const indicator = this.collapsed ? "▸" : "▾";
    const text = `${indicator} ${this.group.label} (${this.group.rows.length})`;
    const color: ThemeColor = this.group.attention === true ? "warning" : "muted";
    return [this.theme.bold(this.theme.fg(color, truncateToWidth(text, width, "…")))];
  }
  invalidate(): void {
    // Purely derived from constructor props.
  }
}

class RosterRowComponent {
  private readonly options: Omit<RowRenderContext, "width">;
  constructor(options: Omit<RowRenderContext, "width">) {
    this.options = options;
  }
  render(width: number): readonly string[] {
    const ctx: RowRenderContext = { ...this.options, width: Math.max(0, width) };
    if (ctx.mode === "two-line") {
      return renderTwoLine(ctx);
    }
    return ctx.mode === "peek" ? renderPeek(ctx) : renderTabular(ctx);
  }
  invalidate(): void {
    // Purely derived from constructor props.
  }
}

export function checkingRosterText(loaded: number, total: number): string {
  return `Checking saved child runs… (${loaded}/${total})`;
}

export class RosterList extends ScrollView {
  private readonly body: InstanceType<typeof Container>;
  private readonly options: RosterListOptions;
  private readonly rowRanges = new Map<string, LineRange>();
  private linesPerRow = 1;
  private lastBreakpoint: ObserverBreakpoint | undefined;
  private lastSelected: string | undefined;
  private lastWidth: number | undefined;
  private lastViewportHeight = 0;
  private layoutStale = true;
  private pendingRevealId: string | undefined;
  private rowContentHeight = 0;
  private checkingFooter?: InstanceType<typeof Text> | undefined;
  private selectedWasVisible = false;

  constructor(options: RosterListOptions) {
    const body = new Container();
    super(body, {
      follow: "none",
      primary: false,
      overscroll: "contain",
      scrollbar: "auto",
      scrollbarTrackStyle: (text) => options.theme.fg("scrollbarTrack", text),
      scrollbarThumbStyle: (text) => options.theme.fg("scrollbarThumb", text),
    });
    this.body = body;
    this.options = options;
  }

  private appendGroup(
    group: ObserverGroup,
    state: RosterUpdate,
    meta: {
      readonly mode: RosterMode;
      readonly dupNames: ReadonlySet<string>;
      readonly conflicts: ReadonlySet<string>;
      readonly peerProviders: ReadonlySet<string>;
    },
    startLine: number,
  ): number {
    let cursor = startLine;
    const collapsed = state.collapsedGroups.has(group.key);
    const skipHeader =
      meta.mode === "peek" && state.groups.length === 1 && !collapsed && group.attention !== true;
    if (!skipHeader) {
      const header = new GroupHeaderComponent(this.options.theme, group, collapsed);
      this.body.addChild(
        actionRow(header, { onClick: () => this.options.onToggleGroup(group.key) }),
      );
      cursor += 1;
    }
    if (collapsed) {
      return cursor;
    }
    for (const row of group.rows) {
      const selected = row.id === state.selected;
      const bare = bareModelName(row);
      const component = new RosterRowComponent({
        theme: this.options.theme,
        row,
        selected,
        focused: state.focused,
        now: state.now,
        duplicateName: meta.dupNames.has(row.name),
        conflictModel: bare !== undefined && meta.conflicts.has(bare),
        peerProviders: meta.peerProviders,
        mode: meta.mode,
      });
      this.body.addChild(
        actionRow(component, {
          onClick: () => {
            if (selected) {
              this.options.onFocusInspector(row.id);
            } else {
              this.options.onSelect(row.id);
            }
          },
        }),
      );
      this.rowRanges.set(row.id, { start: cursor, end: cursor + this.linesPerRow });
      cursor += this.linesPerRow;
    }
    return cursor;
  }

  override getContentWidth(width: number): number {
    if (
      this.lastWidth !== undefined &&
      this.lastWidth !== width &&
      this.lastSelected !== undefined &&
      this.selectedWasVisible
    ) {
      this.pendingRevealId = this.lastSelected;
    }
    this.lastWidth = width;
    const contentWidth = super.getContentWidth(width);
    const contentHeight =
      this.rowContentHeight + (this.checkingFooter?.render(contentWidth).length ?? 0);
    return this.viewportHeight > 0 && contentHeight > this.viewportHeight
      ? Math.max(1, contentWidth - 1)
      : contentWidth;
  }

  private syncLayoutState(state: RosterUpdate): {
    readonly mode: RosterMode;
    readonly shouldReveal: boolean;
    readonly nextSelected: string | undefined;
  } {
    const mode = resolveMode(state);
    const nextLinesPerRow = mode === "two-line" ? 2 : 1;
    const layoutChanged =
      nextLinesPerRow !== this.linesPerRow ||
      (this.lastBreakpoint !== undefined && this.lastBreakpoint !== state.breakpoint);
    const nextSelected = state.selected.length > 0 ? state.selected : undefined;
    const selectionChanged = nextSelected !== undefined && nextSelected !== this.lastSelected;
    this.linesPerRow = nextLinesPerRow;
    this.lastBreakpoint = state.breakpoint;
    this.lastSelected = nextSelected;
    this.layoutStale = true;
    return {
      mode,
      shouldReveal: selectionChanged || (layoutChanged && this.selectedWasVisible),
      nextSelected,
    };
  }

  private queuePostUpdateReveal(shouldReveal: boolean, nextSelected: string | undefined): void {
    if (shouldReveal && nextSelected !== undefined && this.rowRanges.has(nextSelected)) {
      this.pendingRevealId = nextSelected;
    }
  }

  private isRangeVisible(range: LineRange | undefined): boolean {
    if (range === undefined || this.viewportHeight <= 0) {
      return false;
    }
    return range.start < this.scrollTop + this.viewportHeight && range.end > this.scrollTop;
  }

  private queuePreservedSelectionReveal(id: string | undefined, previousVisible: boolean): void {
    if (!previousVisible || id === undefined) {
      return;
    }
    const range = this.rowRanges.get(id);
    if (range !== undefined && !this.isRangeVisible(range)) {
      this.pendingRevealId = id;
    }
  }

  update(state: RosterUpdate): void {
    const previousVisible = this.isRangeVisible(this.rowRanges.get(state.selected));
    this.body.clear();
    this.rowRanges.clear();
    this.checkingFooter = undefined;
    const { mode, shouldReveal, nextSelected } = this.syncLayoutState(state);

    if (state.groups.length === 0) {
      this.pendingRevealId = undefined;
      this.rowContentHeight = 0;
      this.selectedWasVisible = false;
      const message = state.checking ? "Checking saved child runs…" : state.emptyMessage;
      this.body.addChild(new Text(this.options.theme.fg("muted", message), 0, 0));
      return;
    }

    const visibleRows = state.groups.flatMap((group) =>
      state.collapsedGroups.has(group.key) ? [] : group.rows,
    );
    const meta = {
      mode,
      dupNames: duplicateNames(visibleRows),
      conflicts: conflictingModels(visibleRows),
      peerProviders: collectPeerProviders(visibleRows),
    };
    let lineCursor = 0;
    for (const group of state.groups) {
      lineCursor = this.appendGroup(group, state, meta, lineCursor);
    }
    this.rowContentHeight = lineCursor;
    this.queuePostUpdateReveal(shouldReveal, nextSelected);
    this.queuePreservedSelectionReveal(nextSelected, previousVisible);
    this.selectedWasVisible = previousVisible;

    if (state.checking && state.totalCount > state.loadedCount) {
      this.checkingFooter = new Text(
        this.options.theme.fg("dim", checkingRosterText(state.loadedCount, state.totalCount)),
        0,
        0,
      );
      this.body.addChild(this.checkingFooter);
    }
  }

  override updateLayout(
    contentHeight: number,
    viewportHeight: number,
    requestRender: () => void,
  ): void {
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    this.layoutStale = false;
    const viewportChanged =
      this.lastViewportHeight > 0 && viewportHeight !== this.lastViewportHeight;
    this.lastViewportHeight = viewportHeight;
    if (
      viewportChanged &&
      this.pendingRevealId === undefined &&
      this.lastSelected !== undefined &&
      this.selectedWasVisible
    ) {
      this.pendingRevealId = this.lastSelected;
    }
    if (this.pendingRevealId !== undefined && viewportHeight > 0) {
      const id = this.pendingRevealId;
      this.pendingRevealId = undefined;
      this.applyReveal(id, viewportHeight);
    }
    this.selectedWasVisible =
      this.lastSelected !== undefined && this.isRangeVisible(this.rowRanges.get(this.lastSelected));
  }

  reveal(id: string): void {
    if (!this.rowRanges.has(id)) {
      this.pendingRevealId = undefined;
      return;
    }
    if (this.layoutStale || this.viewportHeight <= 0) {
      this.pendingRevealId = id;
      return;
    }
    this.pendingRevealId = undefined;
    this.applyReveal(id, this.viewportHeight);
  }

  private applyReveal(id: string, viewportHeight: number): void {
    const range = this.rowRanges.get(id);
    if (range === undefined) {
      return;
    }
    if (range.start < this.scrollTop || range.end - range.start > viewportHeight) {
      this.scrollTo(range.start);
    } else if (range.end > this.scrollTop + viewportHeight) {
      this.scrollTo(range.end - viewportHeight);
    }
  }

  movePage(
    direction: -1 | 1,
    orderedIds: readonly string[],
    currentId: string,
  ): string | undefined {
    if (orderedIds.length === 0) {
      return undefined;
    }
    const step = Math.max(1, Math.floor(Math.max(1, this.viewportHeight) / this.linesPerRow));
    const currentIndex = orderedIds.indexOf(currentId);
    let targetIndex: number;
    if (currentIndex === -1) {
      targetIndex = direction > 0 ? 0 : orderedIds.length - 1;
    } else {
      targetIndex = Math.max(0, Math.min(orderedIds.length - 1, currentIndex + direction * step));
    }
    const nextId = orderedIds[targetIndex];
    if (nextId !== undefined) {
      this.reveal(nextId);
    }
    return nextId;
  }
}
