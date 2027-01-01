import type { Component, Input, KeybindingsManager, TUI } from "@earendil-works/pi-tui";
import { plainText } from "./journal-tail.ts";
import {
  activityLabel,
  buildFollowStrip,
  buildFooterHints,
  buildHorizontalDivider,
  buildInspectorHeader,
  buildStatusBanner,
  buildTopBar,
  buildVerticalDivider,
  buildWatchedSummaryBar,
  type LayoutMode,
  type PaneFocus,
} from "./observe-chrome.ts";
import type { ObservationClient, Watch } from "./observe-client.ts";
import type { DetailsDrawer } from "./observe-details.ts";
import { FOOTER_INTENTS, type ScreenIntent } from "./observe-keymap.ts";
import {
  HStack,
  renderLayoutFrame,
  Text,
  TruncatedText,
  VStack,
  type LayoutFrame,
} from "./observe-layout.ts";
import { checkingRosterText, type RosterList } from "./observe-list.ts";
import {
  breakpointOf,
  nonEmpty,
  tabCounts,
  type ObserverFilter,
  type ObserverGroup,
  type ObserverRow,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "./observe-model.ts";
import type { Reading } from "./observe-reading.ts";
import type { CompactTimeline } from "./observe-activity.ts";

export interface ObserverData {
  readonly inventory: () => ObserverRow[];
  readonly allRows?: (() => ObserverRow[]) | undefined;
  readonly totalCount?: (() => number) | undefined;
  readonly usageSummary?: (() => string) | undefined;
  readonly checking: () => boolean;
  readonly inventoryFailed: () => boolean;
  readonly row: (id: string) => ObserverRow | undefined;
  readonly error: () => string;
  readonly watch: (id: string) => Watch;
  readonly requestRow: (id: string) => void;
  readonly details?: ((id: string) => RunDetailsSnapshot | undefined) | undefined;
}

export interface ScreenOptions {
  readonly data: ObserverData;
  readonly tui: TUI;
  readonly theme: ObserverTheme;
  readonly keys: KeybindingsManager;
  readonly done: () => void;
  readonly selected?: string | undefined;
  readonly hideThinking?: boolean | undefined;
  readonly compactTimeline?: CompactTimeline | undefined;
}

export interface LiveClientMetadata {
  readonly provider: string | undefined;
  readonly model: string | undefined;
  readonly thinking: string | undefined;
}

export interface WorkbenchScreenLayout {
  readonly width: number;
  readonly height: number;
  readonly now: number;
  readonly theme: ObserverTheme;
  readonly layoutMode: LayoutMode;
  readonly paneFocus: PaneFocus;
  readonly filterTab: ObserverFilter;
  readonly drawerOpen: boolean;
  readonly usageSummary?: string | undefined;
  readonly checking: boolean;
  readonly searchQuery: string;
  readonly searchInput: Input;
  readonly storeError: string;
  readonly selectionFailure: string;
  readonly checkingSelection: boolean;
  readonly failure: string;
  readonly selected: string;
  readonly collapsedGroups: ReadonlySet<string>;
  readonly rows: readonly ObserverRow[];
  readonly totalCount: number;
  readonly groups: readonly ObserverGroup[];
  readonly orderedIds: readonly string[];
  readonly roster: RosterList;
  readonly detailsDrawer: DetailsDrawer;
  readonly reading: Reading | undefined;
  readonly storedRow: ObserverRow | undefined;
  readonly client: ObservationClient | undefined;
  readonly connecting: boolean;
  readonly expandKey: string;
  readonly thinkingKey: string;
  readonly detailsSnapshot: RunDetailsSnapshot | undefined;
  readonly onIntent: (intent: ScreenIntent) => void;
  readonly onOpenInspectorFromZoom: () => void;
}

export function clientMetadata(
  row: ObserverRow | undefined,
  client: ObservationClient | undefined,
): LiveClientMetadata {
  if (row?.live !== true || client?.connected !== true) {
    return { provider: undefined, model: undefined, thinking: undefined };
  }
  const detail = client.activityDetail;
  return {
    provider: nonEmpty(detail?.provider),
    model: nonEmpty(detail?.model) ?? nonEmpty(client.model),
    thinking: nonEmpty(detail?.thinking) ?? nonEmpty(client.thinking),
  };
}

function fallbackWatchedRow(launch: Watch["launch"], connected: boolean): ObserverRow {
  return {
    id: launch.id,
    name: plainText(launch.name ?? launch.id, 120),
    status: connected ? "running" : "completed",
    live: connected,
    createdAt: launch.createdAt,
    provider: launch.provider,
    model: launch.model,
    thinking: launch.thinking,
    persistent: launch.persistent,
    readOnly: launch.readOnly,
    context: launch.context,
    cwd: launch.cwd,
  };
}

function emptyRosterMessage(options: {
  readonly checking: boolean;
  readonly storeError: string;
  readonly query: string;
  readonly tab: ObserverFilter;
}): string {
  if (options.checking) {
    return "Checking saved child runs…";
  }
  const query = options.query.trim();
  if (query.length > 0) {
    return `No matches for "${query}"`;
  }
  if (options.tab === "active") {
    return options.storeError !== "" ? "No confirmed active child runs." : "No active child runs.";
  }
  return options.tab === "issues" ? "No run issues found." : "No saved child runs in this session.";
}

function mediumRosterHeight(bodyHeight: number): number {
  const target = Math.min(12, Math.max(6, Math.floor(bodyHeight * 0.3)));
  return bodyHeight >= 17
    ? Math.min(target, Math.max(4, bodyHeight - 11))
    : Math.max(3, Math.floor(bodyHeight * 0.35));
}

function groupLineCount(
  group: ObserverGroup,
  collapsed: boolean,
  singleGroupPeek: boolean,
): number {
  const skipHeader = singleGroupPeek && !collapsed && group.showHeader !== true;
  const headerLines = skipHeader ? 0 : 1;
  return headerLines + (collapsed ? 0 : group.rows.length);
}

function verticalRosterLines(options: WorkbenchScreenLayout, peek: boolean): number {
  const width = Math.max(1, options.width);
  if (options.groups.length === 0) {
    const message = emptyRosterMessage({
      checking: options.checking,
      storeError: options.storeError,
      query: options.searchQuery,
      tab: options.filterTab,
    });
    return Math.max(1, new Text(message, 0, 0).render(width).length);
  }
  const singleGroupPeek = peek && options.groups.length === 1;
  let lines = 0;
  for (const group of options.groups) {
    lines += groupLineCount(group, options.collapsedGroups.has(group.key), singleGroupPeek);
  }
  if (options.checking && options.totalCount > options.rows.length) {
    const footer = checkingRosterText(options.rows.length, options.totalCount);
    lines += new Text(footer, 0, 0).render(width).length;
  }
  return Math.max(1, lines);
}

function verticalSplitRosterRows(
  options: WorkbenchScreenLayout,
  bodyHeight: number,
  bp: "medium" | "narrow",
): number {
  const maxRows =
    bp === "medium" ? mediumRosterHeight(bodyHeight) : Math.min(4, Math.max(2, bodyHeight - 6));
  return Math.min(maxRows, verticalRosterLines(options, bp === "narrow"));
}

function stackedRosterRows(
  options: WorkbenchScreenLayout,
  bodyHeight: number,
  bp: "medium" | "narrow",
): number {
  const rows = verticalSplitRosterRows(options, bodyHeight, bp);
  if (options.reading === undefined) {
    return rows;
  }
  const display =
    options.storedRow ??
    fallbackWatchedRow(options.reading.watch.launch, options.client?.connected === true);
  const hasBanner = buildStatusBanner({ theme: options.theme, row: display }) !== undefined;
  // Header, optional banner, reading, follow strip, plus Details divider and row when open.
  const minimumInspectorRows = 1 + (hasBanner ? 1 : 0) + 1 + 1 + (options.drawerOpen ? 2 : 0);
  return Math.min(rows, Math.max(0, bodyHeight - 1 - minimumInspectorRows));
}

function resolveRosterBodyHeight(options: WorkbenchScreenLayout, bodyHeight: number): number {
  if (options.layoutMode === "zoom-roster") {
    return Math.max(3, bodyHeight - (options.reading !== undefined ? 2 : 0));
  }
  const bp = breakpointOf(options.width);
  if (bp === "wide") {
    return bodyHeight;
  }
  return stackedRosterRows(options, bodyHeight, bp);
}

function appendDetailsDrawer(
  pane: InstanceType<typeof VStack>,
  options: WorkbenchScreenLayout,
  availableRows: number,
  preferredHeight: number,
): void {
  if (!options.drawerOpen) {
    return;
  }
  options.detailsDrawer.update(options.detailsSnapshot, options.now);
  const drawerHeight = Math.min(preferredHeight, Math.max(1, availableRows));
  const focused = options.paneFocus === "details";
  pane.addChild(
    buildHorizontalDivider({
      theme: options.theme,
      label: "Details",
      focused,
    }),
    { basis: 1, shrink: 0 },
  );
  pane.addChild(options.detailsDrawer, {
    maxSize: drawerHeight,
    shrink: 0,
  });
}

function buildInspectorPane(
  options: WorkbenchScreenLayout,
  paneWidth: number,
  paneHeight: number,
): Component {
  const pane = new VStack();
  const reading = options.reading;
  if (reading === undefined) {
    const message = options.checkingSelection
      ? "Checking the requested run…"
      : "Select a child run to inspect its transcript.";
    pane.addChild(new Text(options.theme.fg("dim", message), 0, 0), {
      basis: 0,
      grow: 1,
      minSize: 1,
    });
    return pane;
  }
  const display =
    options.storedRow ??
    fallbackWatchedRow(reading.watch.launch, options.client?.connected === true);
  const index = options.orderedIds.indexOf(display.id);
  const liveMeta = clientMetadata(options.storedRow, options.client);
  const compactHeight = paneHeight < 12;
  const banner = buildStatusBanner({ theme: options.theme, row: display });
  const headerRows = compactHeight ? 1 : 2;
  pane.addChild(
    buildInspectorHeader({
      width: paneWidth,
      theme: options.theme,
      row: display,
      position: index >= 0 ? { index, total: options.orderedIds.length } : undefined,
      activity: activityLabel({
        row: options.storedRow,
        client: options.client,
        connecting: options.connecting,
      }),
      provider: liveMeta.provider,
      model: liveMeta.model,
      thinking: liveMeta.thinking,
      drawerOpen: options.drawerOpen,
      zoomed: options.layoutMode === "zoom-inspector",
      compactHeight,
      focused: options.paneFocus === "inspector",
      duplicateName: options.rows.some((row) => row.id !== display.id && row.name === display.name),
      hasBanner: banner !== undefined,
      now: options.now,
      onToggleDetails: () => options.onIntent({ scope: "global", kind: "toggle-details" }),
      onToggleZoom: () =>
        options.onIntent({ scope: "global", kind: "toggle-zoom", preferred: "zoom-inspector" }),
    }),
    { basis: headerRows, shrink: 0 },
  );
  if (banner !== undefined) {
    pane.addChild(banner, { basis: 1, shrink: 0 });
  }
  const drawerRoom = paneHeight - (headerRows + (banner !== undefined ? 1 : 0) + 1 + 1);
  const readingMinimum = options.drawerOpen && drawerRoom < 2 ? 0 : 1;
  const fixedRows = headerRows + (banner !== undefined ? 1 : 0) + readingMinimum + 1;
  const preferredDrawerHeight = Math.max(4, Math.floor(paneHeight * 0.4));
  appendDetailsDrawer(pane, options, paneHeight - fixedRows - 1, preferredDrawerHeight);
  pane.addChild(
    options.failure.length > 0
      ? new Text(options.theme.fg("error", options.failure), 0, 0)
      : reading.scroll,
    { basis: 0, grow: 1, minSize: readingMinimum },
  );
  pane.addChild(
    buildFollowStrip({
      theme: options.theme,
      row: options.storedRow ?? display,
      following: reading.following,
      pending: reading.pending,
      onFollow: () => options.onIntent({ scope: "inspector", kind: "follow-live" }),
    }),
    { basis: 1, shrink: 0 },
  );
  return pane;
}

function appendSplitBody(
  target: InstanceType<typeof VStack>,
  options: WorkbenchScreenLayout,
  bodyHeight: number,
): void {
  const bp = breakpointOf(options.width);
  if (bp === "wide") {
    const rosterWidth = Math.min(58, Math.max(42, Math.floor(options.width * 0.38)));
    const gap = 1;
    const inspector = buildInspectorPane(
      options,
      options.width - rosterWidth - 1 - 2 * gap,
      bodyHeight,
    );
    target.addChild(
      new HStack(
        [
          { component: options.roster, basis: rosterWidth, shrink: 0 },
          {
            component: buildVerticalDivider({
              theme: options.theme,
              height: bodyHeight,
              focused: options.paneFocus === "inspector" || options.paneFocus === "details",
            }),
            basis: 1,
            shrink: 0,
          },
          { component: inspector, basis: 0, grow: 1, minSize: 1 },
        ],
        { gap },
      ),
      { basis: 0, grow: 1, minSize: 1 },
    );
    return;
  }
  const rosterRows = stackedRosterRows(options, bodyHeight, bp);
  if (rosterRows === 0) {
    target.addChild(buildInspectorPane(options, options.width, bodyHeight), {
      basis: 0,
      grow: 1,
      minSize: 1,
    });
    return;
  }
  const inspectorHeight = Math.max(1, bodyHeight - rosterRows - 1);
  const inspector = buildInspectorPane(options, options.width, inspectorHeight);
  target.addChild(options.roster, { basis: rosterRows, shrink: 0 });
  target.addChild(
    buildHorizontalDivider({
      theme: options.theme,
      label: "Inspector",
      focused: options.paneFocus === "inspector" || options.paneFocus === "details",
    }),
    { basis: 1, shrink: 0 },
  );
  target.addChild(inspector, { basis: 0, grow: 1, minSize: 1 });
}

function appendZoomRosterBody(
  target: InstanceType<typeof VStack>,
  options: WorkbenchScreenLayout,
): void {
  target.addChild(options.roster, { basis: 0, grow: 1, minSize: 1 });
  const reading = options.reading;
  if (reading === undefined) {
    return;
  }
  const display =
    options.storedRow ??
    fallbackWatchedRow(reading.watch.launch, options.client?.connected === true);
  const liveMeta = clientMetadata(options.storedRow, options.client);
  target.addChild(
    buildWatchedSummaryBar({
      theme: options.theme,
      row: display,
      activity: activityLabel({
        row: options.storedRow,
        client: options.client,
        connecting: options.connecting,
      }),
      provider: liveMeta.provider,
      model: liveMeta.model,
      thinking: liveMeta.thinking,
      now: options.now,
      onOpenInspector: options.onOpenInspectorFromZoom,
    }),
    { basis: 2, shrink: 0 },
  );
}

function appendWorkbenchBody(
  target: InstanceType<typeof VStack>,
  options: WorkbenchScreenLayout,
  bodyHeight: number,
): void {
  if (options.reading === undefined && options.rows.length === 0) {
    target.addChild(options.roster, { basis: 0, grow: 1, minSize: 1 });
    return;
  }
  if (options.layoutMode === "zoom-roster") {
    appendZoomRosterBody(target, options);
    return;
  }
  if (options.layoutMode === "zoom-inspector") {
    target.addChild(buildInspectorPane(options, options.width, bodyHeight), {
      basis: 0,
      grow: 1,
      minSize: 1,
    });
    return;
  }
  appendSplitBody(target, options, bodyHeight);
}

/** Composes top bar, roster, responsive body, inline error, and footer hints into `target`. */
export function composeWorkbenchScreen(
  target: InstanceType<typeof VStack>,
  options: WorkbenchScreenLayout,
): void {
  target.clear();
  target.addChild(
    buildTopBar({
      width: options.width,
      theme: options.theme,
      tab: options.filterTab,
      counts: tabCounts(options.rows, options.totalCount),
      usageSummary: options.usageSummary,
      checking: options.checking,
      searching: options.paneFocus === "search",
      searchQuery: options.searchQuery,
      searchInput: options.searchInput,
      onSelectTab: (tab) => options.onIntent({ scope: "global", kind: "set-filter", tab }),
      onOpenSearch: () => options.onIntent({ scope: "global", kind: "open-search" }),
    }),
    { basis: 1 },
  );
  const inlineError =
    options.selectionFailure.length > 0 ? options.selectionFailure : options.storeError;
  const bodyHeight = Math.max(4, options.height - (inlineError.length > 0 ? 3 : 2));
  options.roster.update({
    groups: options.groups,
    selected: options.selected,
    collapsedGroups: options.collapsedGroups,
    focused: options.paneFocus === "roster",
    checking: options.checking,
    loadedCount: options.rows.length,
    totalCount: options.totalCount,
    now: options.now,
    breakpoint: breakpointOf(options.width),
    zoomed: options.layoutMode === "zoom-roster",
    bodyHeight: resolveRosterBodyHeight(options, bodyHeight),
    emptyMessage: emptyRosterMessage({
      checking: options.checking,
      storeError: options.storeError,
      query: options.searchQuery,
      tab: options.filterTab,
    }),
  });
  appendWorkbenchBody(target, options, bodyHeight);
  if (inlineError.length > 0) {
    target.addChild(new TruncatedText(options.theme.fg("warning", inlineError), 0, 0), {
      basis: 1,
    });
  }
  target.addChild(
    buildFooterHints({
      width: options.width,
      theme: options.theme,
      paneFocus: options.paneFocus,
      layoutMode: options.layoutMode,
      rowCount: options.orderedIds.length,
      live: options.storedRow?.live ?? options.client?.connected === true,
      following: options.reading?.following ?? true,
      drawerOpen: options.drawerOpen,
      hasQuery: options.searchQuery.length > 0,
      expandKey: options.expandKey,
      thinkingKey: options.thinkingKey,
      onAction: (action) => options.onIntent(FOOTER_INTENTS[action]),
    }),
    { basis: 1 },
  );
}

/** Renders the screen frame, syncing tool selection and restoring any frozen reading anchor. */
export function renderWorkbenchFrame(options: {
  readonly root: Component;
  readonly width: number;
  readonly height: number;
  readonly requestRender: () => void;
  readonly visibleReading: Reading | undefined;
  readonly anchor: ReturnType<Reading["anchor"]>;
}): LayoutFrame {
  const buildFrame = (reusableOutput?: LayoutFrame["renderCache"]): LayoutFrame =>
    renderLayoutFrame(
      options.root,
      options.width,
      options.height,
      options.requestRender,
      reusableOutput,
    );
  const frame = buildFrame();
  const visible = options.visibleReading;
  if (visible === undefined) {
    return frame;
  }
  const revealed =
    visible.revealDisclosure() || (options.anchor !== undefined && visible.reveal(options.anchor));
  const selected = visible.transcript.select(
    visible.scroll.scrollTop,
    visible.scroll.viewportHeight,
  );
  return selected || revealed ? buildFrame(selected ? undefined : frame.renderCache) : frame;
}
