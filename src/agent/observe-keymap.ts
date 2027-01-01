import type { KeybindingsManager } from "@earendil-works/pi-tui";
import type { FooterActionId, LayoutMode, PaneFocus } from "./observe-chrome.ts";
import type { ObservationClient } from "./observe-client.ts";
import { decodePrintableKey, matchesKey } from "./observe-layout.ts";
import type { RosterList } from "./observe-list.ts";
import {
  filterAndGroupRows,
  isActiveRow,
  isAttentionRow,
  type ObserverFilter,
  type ObserverGroup,
  type ObserverRow,
} from "./observe-model.ts";
import type { Reading } from "./observe-reading.ts";

export interface AttentionJumpPlan {
  readonly nextId: string;
  readonly switchTab: ObserverFilter | undefined;
  readonly clearSearch: boolean;
}

export interface VisibleRoster {
  readonly rows: readonly ObserverRow[];
  readonly groups: readonly ObserverGroup[];
  readonly orderedIds: readonly string[];
}

export type GlobalIntent =
  | { readonly scope: "global"; readonly kind: "escape" }
  | { readonly scope: "global"; readonly kind: "cycle-filter" }
  | { readonly scope: "global"; readonly kind: "set-filter"; readonly tab: ObserverFilter }
  | { readonly scope: "global"; readonly kind: "toggle-pane" }
  | { readonly scope: "global"; readonly kind: "open-search" }
  | { readonly scope: "global"; readonly kind: "apply-search" }
  | { readonly scope: "global"; readonly kind: "clear-search" }
  | { readonly scope: "global"; readonly kind: "feed-search"; readonly data: string }
  | { readonly scope: "global"; readonly kind: "toggle-details" }
  | { readonly scope: "global"; readonly kind: "toggle-thinking" }
  | {
      readonly scope: "global";
      readonly kind: "toggle-zoom";
      readonly preferred?: "zoom-roster" | "zoom-inspector";
    }
  | { readonly scope: "global"; readonly kind: "jump-attention" };

export type RosterIntent =
  | { readonly scope: "roster"; readonly kind: "cycle-child"; readonly delta: -1 | 1 }
  | { readonly scope: "roster"; readonly kind: "move-roster"; readonly delta: number }
  | { readonly scope: "roster"; readonly kind: "page-roster"; readonly direction: -1 | 1 }
  | { readonly scope: "roster"; readonly kind: "roster-edge"; readonly edge: "start" | "end" }
  | { readonly scope: "roster"; readonly kind: "focus-inspector" }
  | { readonly scope: "roster"; readonly kind: "toggle-group" };

export type InspectorIntent =
  | { readonly scope: "inspector"; readonly kind: "scroll-lines"; readonly lines: number }
  | { readonly scope: "inspector"; readonly kind: "page-inspector"; readonly direction: -1 | 1 }
  | { readonly scope: "inspector"; readonly kind: "scroll-top" }
  | { readonly scope: "inspector"; readonly kind: "follow-live" }
  | { readonly scope: "inspector"; readonly kind: "toggle-tool" };

export type DetailsIntent =
  | { readonly scope: "details"; readonly kind: "scroll-lines"; readonly lines: number }
  | { readonly scope: "details"; readonly kind: "page-details"; readonly direction: -1 | 1 }
  | { readonly scope: "details"; readonly kind: "scroll-top" };

export type ScreenIntent = GlobalIntent | RosterIntent | InspectorIntent | DetailsIntent;

export const FILTER_CYCLE: readonly ObserverFilter[] = ["active", "attention", "all"];

const PRINTABLE_INTENTS: Readonly<Record<string, ScreenIntent>> = {
  z: { scope: "global", kind: "toggle-zoom" },
  "[": { scope: "roster", kind: "cycle-child", delta: -1 },
  "]": { scope: "roster", kind: "cycle-child", delta: 1 },
  a: { scope: "global", kind: "jump-attention" },
  "1": { scope: "global", kind: "set-filter", tab: "active" },
  "2": { scope: "global", kind: "set-filter", tab: "attention" },
  "3": { scope: "global", kind: "set-filter", tab: "all" },
};

export const FOOTER_INTENTS: Readonly<Record<FooterActionId, ScreenIntent>> = {
  "select-down": { scope: "roster", kind: "move-roster", delta: 1 },
  "focus-inspector": { scope: "roster", kind: "focus-inspector" },
  "focus-roster": { scope: "global", kind: "toggle-pane" },
  "cycle-filter": { scope: "global", kind: "cycle-filter" },
  "open-search": { scope: "global", kind: "open-search" },
  "toggle-details": { scope: "global", kind: "toggle-details" },
  "toggle-zoom": { scope: "global", kind: "toggle-zoom" },
  "next-agent": { scope: "roster", kind: "cycle-child", delta: 1 },
  "scroll-down": { scope: "inspector", kind: "scroll-lines", lines: 1 },
  "scroll-details-down": { scope: "details", kind: "scroll-lines", lines: 1 },
  "expand-tool": { scope: "inspector", kind: "toggle-tool" },
  "follow-live": { scope: "inspector", kind: "follow-live" },
  "toggle-thinking": { scope: "global", kind: "toggle-thinking" },
  "apply-search": { scope: "global", kind: "apply-search" },
  "clear-search": { scope: "global", kind: "clear-search" },
  escape: { scope: "global", kind: "escape" },
};

export function printableKey(data: string): string | undefined {
  const decoded = decodePrintableKey(data);
  if (decoded !== undefined) {
    return decoded;
  }
  return data.length === 1 && data >= " " && data <= "~" ? data : undefined;
}

export function flattenOrderedIds(
  groups: readonly ObserverGroup[],
  collapsedGroups: ReadonlySet<string>,
): readonly string[] {
  const ids: string[] = [];
  for (const group of groups) {
    if (collapsedGroups.has(group.key)) {
      continue;
    }
    for (const row of group.rows) {
      ids.push(row.id);
    }
  }
  return ids;
}

export function syncLiveSets(
  rows: readonly ObserverRow[],
  seenLiveIds: Set<string>,
  pinnedSettledIds: Set<string>,
): void {
  const present = new Set(rows.map((row) => row.id));
  for (const ids of [seenLiveIds, pinnedSettledIds]) {
    for (const id of ids) {
      if (!present.has(id)) {
        ids.delete(id);
      }
    }
  }
  for (const row of rows) {
    if (row.live) {
      seenLiveIds.add(row.id);
      pinnedSettledIds.delete(row.id);
    } else if (seenLiveIds.has(row.id)) {
      pinnedSettledIds.add(row.id);
      seenLiveIds.delete(row.id);
    }
  }
}

export function buildVisibleRoster(options: {
  readonly rows: readonly ObserverRow[];
  readonly tab: ObserverFilter;
  readonly query: string;
  readonly now: number;
  readonly seenLiveIds: Set<string>;
  readonly pinnedSettledIds: Set<string>;
  readonly collapsedGroups: ReadonlySet<string>;
}): VisibleRoster {
  syncLiveSets(options.rows, options.seenLiveIds, options.pinnedSettledIds);
  const groups = filterAndGroupRows({
    rows: options.rows,
    tab: options.tab,
    pinnedSettledIds: options.pinnedSettledIds,
    query: options.query,
    now: options.now,
  });
  return {
    rows: options.rows,
    groups,
    orderedIds: flattenOrderedIds(groups, options.collapsedGroups),
  };
}

export function cacheLru<T>(cache: Map<string, T>, id: string, value: T, maxSize: number): T[] {
  cache.delete(id);
  cache.set(id, value);
  const evicted: T[] = [];
  while (cache.size > maxSize) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined || oldest === id) {
      break;
    }
    const existing = cache.get(oldest);
    cache.delete(oldest);
    if (existing !== undefined) {
      evicted.push(existing);
    }
  }
  return evicted;
}

export function chooseInitialTab(rows: readonly ObserverRow[]): ObserverFilter {
  if (rows.some(isActiveRow)) {
    return "active";
  }
  return rows.some(isAttentionRow) ? "attention" : "all";
}

export function nextMovedId(
  orderedIds: readonly string[],
  selected: string,
  delta: number,
): string | undefined {
  if (orderedIds.length === 0) {
    return undefined;
  }
  const current = orderedIds.indexOf(selected);
  if (current < 0) {
    return orderedIds[delta > 0 ? 0 : orderedIds.length - 1];
  }
  return orderedIds[Math.max(0, Math.min(orderedIds.length - 1, current + delta))];
}

export function nextCycleId(options: {
  readonly orderedIds: readonly string[];
  readonly selected: string;
  readonly watchedId: string;
  readonly delta: -1 | 1;
}): string | undefined {
  const { orderedIds, delta } = options;
  if (orderedIds.length === 0) {
    return undefined;
  }
  const selectedIndex = orderedIds.indexOf(options.selected);
  const baseIndex = selectedIndex >= 0 ? selectedIndex : orderedIds.indexOf(options.watchedId);
  if (baseIndex < 0) {
    return delta > 0 ? orderedIds[0] : orderedIds.at(-1);
  }
  return orderedIds[(baseIndex + delta + orderedIds.length) % orderedIds.length];
}

export function planAttentionJump(options: {
  readonly rows: readonly ObserverRow[];
  readonly visibleOrderedIds: readonly string[];
  readonly currentId: string;
  readonly currentTab: ObserverFilter;
  readonly now: number;
}): AttentionJumpPlan | undefined {
  const attentionIds = filterAndGroupRows({
    rows: options.rows,
    tab: "attention",
    pinnedSettledIds: new Set(),
    query: "",
    now: options.now,
  }).flatMap((group) => group.rows.map((row) => row.id));
  if (attentionIds.length === 0) {
    return undefined;
  }
  const nextId = attentionIds[(attentionIds.indexOf(options.currentId) + 1) % attentionIds.length];
  if (nextId === undefined) {
    return undefined;
  }
  if (options.visibleOrderedIds.includes(nextId)) {
    return { nextId, switchTab: undefined, clearSearch: false };
  }
  const nextRow = options.rows.find((row) => row.id === nextId);
  const targetTab: ObserverFilter =
    nextRow !== undefined && isActiveRow(nextRow) ? "active" : "attention";
  return {
    nextId,
    switchTab: targetTab === options.currentTab ? undefined : targetTab,
    clearSearch: true,
  };
}

export function buildObservedSignature(options: {
  readonly statusText: string;
  readonly usageSummary?: string | undefined;
  readonly checking: boolean;
  readonly storeError: string;
  readonly rows: readonly ObserverRow[];
  readonly client: ObservationClient | undefined;
  readonly connecting: boolean;
  readonly selected: string;
  readonly watchedId: string;
  readonly failure: string;
  readonly selectionFailure: string;
  readonly transcriptVersion: number | undefined;
}): string {
  const { client } = options;
  return JSON.stringify([
    options.statusText,
    options.usageSummary ?? "",
    options.checking,
    options.storeError,
    options.connecting,
    options.rows.map((row) => [
      row.id,
      row.name,
      row.status,
      row.continuedBy,
      row.completedContinuationId,
      row.predecessorId,
      row.activity,
      row.mode,
      row.waitingCount,
      row.waitingSummary,
      row.error,
      row.turns,
      row.costUsd,
      row.liveProvider,
      row.liveModel,
      row.liveThinking,
    ]),
    client !== undefined
      ? [
          client.activity,
          client.connected,
          client.model,
          client.thinking,
          client.activityDetail?.provider,
        ]
      : undefined,
    options.selected,
    options.watchedId,
    options.failure,
    options.selectionFailure,
    options.transcriptVersion,
  ]);
}

function resolveSearchKey(data: string, keys: KeybindingsManager): ScreenIntent {
  if (keys.matches(data, "tui.select.cancel")) {
    return { scope: "global", kind: "clear-search" };
  }
  if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.input.submit")) {
    return { scope: "global", kind: "apply-search" };
  }
  if (keys.matches(data, "tui.select.up")) {
    return { scope: "roster", kind: "move-roster", delta: -1 };
  }
  if (keys.matches(data, "tui.select.down")) {
    return { scope: "roster", kind: "move-roster", delta: 1 };
  }
  return { scope: "global", kind: "feed-search", data };
}

function resolveGlobalBinding(data: string, keys: KeybindingsManager): ScreenIntent | undefined {
  if (keys.matches(data, "tui.select.cancel")) {
    return { scope: "global", kind: "escape" };
  }
  if (matchesKey(data, "shift+tab")) {
    return { scope: "global", kind: "cycle-filter" };
  }
  if (keys.matches(data, "tui.input.tab")) {
    return { scope: "global", kind: "toggle-pane" };
  }
  return keys.matches(data, "app.thinking.toggle")
    ? { scope: "global", kind: "toggle-thinking" }
    : undefined;
}

function resolveGlobalKey(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const binding = resolveGlobalBinding(data, keys);
  if (binding !== undefined) {
    return binding;
  }
  if (keys.matches(data, "tui.altScreen.search") || matchesKey(data, "ctrl+f") || key === "/") {
    return { scope: "global", kind: "open-search" };
  }
  if (keys.matches(data, "app.session.togglePath") || key === "i") {
    return { scope: "global", kind: "toggle-details" };
  }
  return key !== undefined && Object.hasOwn(PRINTABLE_INTENTS, key)
    ? PRINTABLE_INTENTS[key]
    : undefined;
}

type VerticalScroll =
  | { readonly kind: "line"; readonly direction: -1 | 1 }
  | {
      readonly kind: "page";
      readonly direction: -1 | 1;
    };

function resolveVerticalScroll(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): VerticalScroll | undefined {
  if (keys.matches(data, "tui.select.up") || key === "k") {
    return { kind: "line", direction: -1 };
  }
  if (keys.matches(data, "tui.select.down") || key === "j") {
    return { kind: "line", direction: 1 };
  }
  if (keys.matches(data, "tui.select.pageUp")) {
    return { kind: "page", direction: -1 };
  }
  return keys.matches(data, "tui.select.pageDown") ? { kind: "page", direction: 1 } : undefined;
}

function resolveVerticalEdge(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): "top" | "bottom" | undefined {
  if (
    keys.matches(data, "tui.editor.cursorLineStart") ||
    keys.matches(data, "tui.altScreen.top") ||
    key === "g"
  ) {
    return "top";
  }
  if (
    keys.matches(data, "tui.editor.cursorLineEnd") ||
    keys.matches(data, "tui.altScreen.bottom") ||
    key === "G"
  ) {
    return "bottom";
  }
  return undefined;
}

function resolveRosterNav(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const scroll = resolveVerticalScroll(data, key, keys);
  if (scroll === undefined) {
    return undefined;
  }
  return scroll.kind === "line"
    ? { scope: "roster", kind: "move-roster", delta: scroll.direction }
    : { scope: "roster", kind: "page-roster", direction: scroll.direction };
}

function resolveRosterKey(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const nav = resolveRosterNav(data, key, keys);
  if (nav !== undefined) {
    return nav;
  }
  if (keys.matches(data, "tui.editor.cursorLineStart") || key === "g") {
    return { scope: "roster", kind: "roster-edge", edge: "start" };
  }
  if (keys.matches(data, "tui.editor.cursorLineEnd") || key === "G") {
    return { scope: "roster", kind: "roster-edge", edge: "end" };
  }
  if (keys.matches(data, "tui.select.confirm") || keys.matches(data, "tui.editor.cursorRight")) {
    return { scope: "roster", kind: "focus-inspector" };
  }
  return keys.matches(data, "tui.editor.cursorLeft")
    ? { scope: "roster", kind: "toggle-group" }
    : undefined;
}

function resolveInspectorScroll(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const scroll = resolveVerticalScroll(data, key, keys);
  if (scroll === undefined) {
    return undefined;
  }
  return scroll.kind === "line"
    ? { scope: "inspector", kind: "scroll-lines", lines: scroll.direction }
    : { scope: "inspector", kind: "page-inspector", direction: scroll.direction };
}

function resolveInspectorEdges(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const edge = resolveVerticalEdge(data, key, keys);
  if (edge === undefined) {
    return undefined;
  }
  return edge === "top"
    ? { scope: "inspector", kind: "scroll-top" }
    : { scope: "inspector", kind: "follow-live" };
}

function resolveInspectorKey(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  if (keys.matches(data, "tui.editor.cursorLeft")) {
    return { scope: "roster", kind: "cycle-child", delta: -1 };
  }
  if (keys.matches(data, "tui.editor.cursorRight")) {
    return { scope: "roster", kind: "cycle-child", delta: 1 };
  }
  const motion = resolveInspectorScroll(data, key, keys) ?? resolveInspectorEdges(data, key, keys);
  if (motion !== undefined) {
    return motion;
  }
  return keys.matches(data, "tui.select.confirm") || keys.matches(data, "app.tools.expand")
    ? { scope: "inspector", kind: "toggle-tool" }
    : undefined;
}

function resolveDetailsScroll(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  const scroll = resolveVerticalScroll(data, key, keys);
  if (scroll === undefined) {
    return undefined;
  }
  return scroll.kind === "line"
    ? { scope: "details", kind: "scroll-lines", lines: scroll.direction }
    : { scope: "details", kind: "page-details", direction: scroll.direction };
}

function resolveDetailsKey(
  data: string,
  key: string | undefined,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  if (keys.matches(data, "tui.editor.cursorLeft")) {
    return { scope: "roster", kind: "cycle-child", delta: -1 };
  }
  if (keys.matches(data, "tui.editor.cursorRight")) {
    return { scope: "roster", kind: "cycle-child", delta: 1 };
  }
  const scroll = resolveDetailsScroll(data, key, keys);
  if (scroll !== undefined) {
    return scroll;
  }
  const edge = resolveVerticalEdge(data, key, keys);
  if (edge === undefined) {
    return undefined;
  }
  return edge === "top"
    ? { scope: "details", kind: "scroll-top" }
    : { scope: "inspector", kind: "follow-live" };
}

export function nextFilterTab(current: ObserverFilter): ObserverFilter {
  return FILTER_CYCLE[(FILTER_CYCLE.indexOf(current) + 1) % FILTER_CYCLE.length] ?? "active";
}

export function nextStateAfterZoom(
  layoutMode: LayoutMode,
  paneFocus: PaneFocus,
  preferred?: "zoom-roster" | "zoom-inspector",
): { readonly layoutMode: LayoutMode; readonly paneFocus: PaneFocus } {
  const nextLayout = nextLayoutAfterZoom(layoutMode, paneFocus, preferred);
  if (nextLayout === "zoom-inspector" && paneFocus === "roster") {
    return { layoutMode: nextLayout, paneFocus: "inspector" };
  }
  if (nextLayout === "zoom-roster") {
    return { layoutMode: nextLayout, paneFocus: "roster" };
  }
  return { layoutMode: nextLayout, paneFocus };
}

export function nextFocusAfterCloseDetails(
  paneFocus: PaneFocus,
  focusBeforeDetails: "roster" | "inspector",
  layoutMode: LayoutMode,
): PaneFocus {
  if (paneFocus !== "details") {
    return paneFocus;
  }
  return focusBeforeDetails === "roster" && layoutMode === "split" ? "roster" : "inspector";
}

export function selectTabTarget(
  orderedIds: readonly string[],
  watchedId: string | undefined,
  selected: string,
  candidateIds: readonly string[] = orderedIds,
): string | undefined {
  if (
    watchedId !== undefined &&
    (orderedIds.includes(watchedId) || candidateIds.includes(watchedId))
  ) {
    return watchedId;
  }
  const first = orderedIds[0];
  return first !== undefined && !orderedIds.includes(selected) && !candidateIds.includes(selected)
    ? first
    : undefined;
}

export function resolveAttentionCursor(options: {
  readonly lastAttentionTarget: string | undefined;
  readonly selected: string;
  readonly watchedId: string | undefined;
  readonly hasSelectionFailure: boolean;
}): string {
  const reuseSelected =
    (options.lastAttentionTarget !== undefined &&
      options.selected === options.lastAttentionTarget) ||
    (options.hasSelectionFailure && options.selected.length > 0);
  return reuseSelected ? options.selected : (options.watchedId ?? options.selected);
}

export function runDetailsIntent(
  intent: DetailsIntent,
  drawer: {
    readonly viewportHeight: number;
    scrollBy: (lines: number) => number;
    scrollTo: (scrollTop: number) => void;
  },
): void {
  if (intent.kind === "scroll-lines") {
    drawer.scrollBy(intent.lines);
  } else if (intent.kind === "page-details") {
    drawer.scrollBy(intent.direction * Math.max(1, drawer.viewportHeight));
  } else {
    drawer.scrollTo(0);
  }
}

export function cacheReading(
  cache: Map<string, Reading>,
  id: string,
  reading: Reading,
  maxSize: number,
): void {
  for (const evicted of cacheLru(cache, id, reading, maxSize)) {
    evicted.transcript.pause();
  }
}

export function setHideThinkingAll(
  current: Reading | undefined,
  saved: ReadonlyMap<string, Reading>,
  hide: boolean,
): void {
  const targets = new Set<Reading>(saved.values());
  if (current !== undefined) {
    targets.add(current);
  }
  for (const reading of targets) {
    reading.setHideThinking(hide);
  }
}

export function pauseAllReadings(
  current: Reading | undefined,
  saved: ReadonlyMap<string, Reading>,
): void {
  current?.transcript.pause();
  for (const reading of saved.values()) {
    reading.transcript.pause();
  }
}

export function nextFocusAfterOpen(options: {
  readonly focusInspector: boolean;
  readonly layoutMode: LayoutMode;
  readonly paneFocus: PaneFocus;
}): { readonly layoutMode: LayoutMode; readonly paneFocus: PaneFocus } {
  if (options.focusInspector) {
    return {
      layoutMode: options.layoutMode === "zoom-roster" ? "split" : options.layoutMode,
      paneFocus: "inspector",
    };
  }
  if (options.paneFocus === "search") {
    return {
      layoutMode: options.layoutMode,
      paneFocus: options.layoutMode === "zoom-inspector" ? "inspector" : "roster",
    };
  }
  return { layoutMode: options.layoutMode, paneFocus: options.paneFocus };
}

export function nextLayoutAfterZoom(
  layoutMode: LayoutMode,
  paneFocus: PaneFocus,
  preferred?: "zoom-roster" | "zoom-inspector",
): LayoutMode {
  if (layoutMode !== "split") {
    return "split";
  }
  return preferred ?? (paneFocus === "roster" ? "zoom-roster" : "zoom-inspector");
}

export function nextPaneAfterTab(
  layoutMode: LayoutMode,
  paneFocus: PaneFocus,
  drawerOpen = false,
): { readonly layoutMode: LayoutMode; readonly paneFocus: PaneFocus } {
  if (paneFocus === "details") {
    return { layoutMode, paneFocus: "inspector" };
  }
  if (paneFocus === "inspector") {
    return {
      layoutMode: layoutMode === "split" ? "split" : "zoom-roster",
      paneFocus: "roster",
    };
  }
  const nextFocus: PaneFocus = drawerOpen ? "details" : "inspector";
  return {
    layoutMode: layoutMode === "split" ? "split" : "zoom-inspector",
    paneFocus: nextFocus,
  };
}

export type RosterOutcome =
  | { readonly kind: "select"; readonly id: string }
  | { readonly kind: "focus-inspector"; readonly id: string | undefined }
  | { readonly kind: "toggle-group"; readonly groupKey: string };

export function resolveRosterOutcome(options: {
  readonly intent: RosterIntent;
  readonly visible: VisibleRoster;
  readonly selected: string;
  readonly watchedId: string;
  readonly roster: RosterList;
}): RosterOutcome | undefined {
  const { intent, visible, selected } = options;
  switch (intent.kind) {
    case "cycle-child": {
      const id = nextCycleId({
        orderedIds: visible.orderedIds,
        selected,
        watchedId: options.watchedId,
        delta: intent.delta,
      });
      return id !== undefined ? { kind: "select", id } : undefined;
    }
    case "move-roster": {
      const id = nextMovedId(visible.orderedIds, selected, intent.delta);
      return id !== undefined ? { kind: "select", id } : undefined;
    }
    case "page-roster": {
      const id = options.roster.movePage(intent.direction, visible.orderedIds, selected);
      return id !== undefined ? { kind: "select", id } : undefined;
    }
    case "roster-edge": {
      const id = intent.edge === "start" ? visible.orderedIds[0] : visible.orderedIds.at(-1);
      return id !== undefined ? { kind: "select", id } : undefined;
    }
    case "focus-inspector":
      return {
        kind: "focus-inspector",
        id: visible.orderedIds.includes(selected) ? selected : visible.orderedIds[0],
      };
    case "toggle-group": {
      const owner =
        visible.groups.find((group) => group.rows.some((row) => row.id === selected)) ??
        visible.groups[0];
      return owner !== undefined ? { kind: "toggle-group", groupKey: owner.key } : undefined;
    }
  }
}

export type EscapeOutcome = "close-drawer" | "unzoom" | "clear-search" | "done";

export function resolveEscapeOutcome(options: {
  readonly drawerVisible: boolean;
  readonly layoutMode: LayoutMode;
  readonly hasQuery: boolean;
}): EscapeOutcome {
  if (options.drawerVisible) {
    return "close-drawer";
  }
  if (options.layoutMode !== "split") {
    return "unzoom";
  }
  return options.hasQuery ? "clear-search" : "done";
}

export function findGroupKeyForRow(
  groups: readonly ObserverGroup[],
  rowId: string,
): string | undefined {
  return groups.find((entry) => entry.rows.some((row) => row.id === rowId))?.key;
}

export function runInspectorIntent(
  intent: InspectorIntent,
  activeReading: Reading | undefined,
): "follow-live" | "paint" | "noop" {
  if (intent.kind === "follow-live") {
    return "follow-live";
  }
  if (activeReading === undefined) {
    return "noop";
  }
  switch (intent.kind) {
    case "scroll-lines":
      activeReading.scrollBy(intent.lines);
      activeReading.observeScroll();
      return "paint";
    case "page-inspector":
      activeReading.page(intent.direction);
      return "paint";
    case "scroll-top":
      activeReading.scrollToTop();
      return "paint";
    case "toggle-tool":
      activeReading.transcript.toggle();
      return "paint";
  }
}

export function resolveScreenInput(
  data: string,
  paneFocus: PaneFocus,
  keys: KeybindingsManager,
): ScreenIntent | undefined {
  if (paneFocus === "search") {
    return resolveSearchKey(data, keys);
  }
  const key = printableKey(data);
  const globalIntent = resolveGlobalKey(data, key, keys);
  if (globalIntent !== undefined) {
    return globalIntent;
  }
  if (paneFocus === "details") {
    return resolveDetailsKey(data, key, keys);
  }
  return paneFocus === "roster"
    ? resolveRosterKey(data, key, keys)
    : resolveInspectorKey(data, key, keys);
}
