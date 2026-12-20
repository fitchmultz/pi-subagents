import type { Container, KeybindingsManager, TUI, TuiMouseEvent } from "@earendil-works/pi-tui";
import { errorMessage } from "../shared/unknown.ts";
import { plainText } from "./journal-tail.ts";
import type { LayoutMode, PaneFocus } from "./observe-chrome.ts";
import { ObservationChannel, type ObservationClient, type Watch } from "./observe-client.ts";
import { DetailsDrawer } from "./observe-details.ts";
import {
  buildObservedSignature,
  buildVisibleRoster,
  cacheReading,
  chooseInitialTab,
  findGroupKeyForRow,
  nextFilterTab,
  nextFocusAfterCloseDetails,
  nextFocusAfterOpen,
  nextPaneAfterTab,
  nextStateAfterZoom,
  pauseAllReadings,
  planAttentionJump,
  resolveAttentionCursor,
  resolveEscapeOutcome,
  resolveRosterOutcome,
  resolveScreenInput,
  runDetailsIntent,
  runInspectorIntent,
  selectTabTarget,
  setHideThinkingAll,
  syncLiveSets,
  type GlobalIntent,
  type RosterIntent,
  type ScreenIntent,
  type VisibleRoster,
} from "./observe-keymap.ts";
import {
  dispatchLayoutMouse,
  Input,
  setKeybindings,
  VStack,
  type LayoutFrame,
} from "./observe-layout.ts";
import { RosterList } from "./observe-list.ts";
import {
  isActiveRow,
  type ObserverFilter,
  type ObserverRow,
  type ObserverTheme,
  type RunDetailsSnapshot,
} from "./observe-model.ts";
import { Reading } from "./observe-reading.ts";
import { composeWorkbenchScreen, renderWorkbenchFrame } from "./observe-workbench-layout.ts";

const MAX_SAVED_READINGS = 16;
const SCRUB_DEBOUNCE_MS = 100;

export interface ObserverData {
  readonly inventory: () => ObserverRow[];
  readonly allRows?: (() => ObserverRow[]) | undefined;
  readonly totalCount?: (() => number) | undefined;
  readonly checking: () => boolean;
  readonly row: (id: string) => ObserverRow | undefined;
  readonly status: () => string;
  readonly error: () => string;
  readonly watch: (id: string) => Watch;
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
}

type ScreenView = "empty" | "visible" | "hidden" | "failed";

/** Native Live Split Workbench; all controls affect local reading state only. */
export class ObserverScreen extends VStack {
  readonly capturesViewportInput = true;
  private paneFocus: PaneFocus = "roster";
  private focusBeforeDetails: "roster" | "inspector" = "inspector";
  private layoutMode: LayoutMode = "split";
  private filterTab: ObserverFilter = "active";
  private userSelectedTab = false;
  private drawerOpen = false;
  private hideThinking: boolean;
  private searchQuery = "";
  private readonly searchInput: InstanceType<typeof Input>;
  private readonly collapsedGroups = new Set<string>();
  private readonly seenLiveIds = new Set<string>();
  private readonly pinnedSettledIds = new Set<string>();
  private selected = "";
  private lastAttentionTarget?: string | undefined;
  private pendingRevealId?: string | undefined;
  private readonly roster: RosterList;
  private readonly detailsDrawer: DetailsDrawer;
  private reading?: Reading | undefined;
  private attached?: { readonly reading: Reading; readonly view: ScreenView } | undefined;
  private readonly connection = new ObservationChannel(() => this.schedule());
  private observed = "";
  private readonly saved = new Map<string, Reading>();
  private failure = "";
  private selectionFailure = "";
  private openTimer?: ReturnType<typeof setTimeout> | undefined;
  private timer?: ReturnType<typeof setTimeout> | undefined;
  private indexer?: NodeJS.Immediate | undefined;
  private lastFlush = -Infinity;
  private lastWidth = 0;
  private lastHeight = 0;
  private closed = false;
  private frame?: LayoutFrame | undefined;
  private readonly options: ScreenOptions;

  constructor(options: ScreenOptions) {
    super();
    this.options = options;
    this.hideThinking = options.hideThinking === true;
    setKeybindings(options.keys);
    this.searchInput = new Input({
      prompt: "/ ",
      placeholder: "filter…",
      placeholderStyle: (text) => options.theme.fg("dim", text),
    });
    this.roster = new RosterList({
      theme: options.theme,
      onSelect: (id) => this.openSelected(id, false),
      onFocusInspector: (id) => this.openSelected(id, true),
      onToggleGroup: (groupKey) => this.toggleGroup(groupKey),
    });
    this.detailsDrawer = new DetailsDrawer({ theme: options.theme });
    this.initializeSelection();
    this.structure();
  }

  private get client(): ObservationClient | undefined {
    return this.connection.current;
  }

  isCapturingText(): boolean {
    return this.paneFocus === "search";
  }

  private sourceRows(): ObserverRow[] {
    return this.options.data.allRows ? this.options.data.allRows() : this.options.data.inventory();
  }

  private visibleRoster(now: number): VisibleRoster {
    return buildVisibleRoster({
      rows: this.sourceRows(),
      tab: this.filterTab,
      query: this.searchQuery,
      now,
      seenLiveIds: this.seenLiveIds,
      pinnedSettledIds: this.pinnedSettledIds,
      collapsedGroups: this.collapsedGroups,
    });
  }

  private openRequested(requested: string, rows: readonly ObserverRow[]): void {
    this.openNow(requested);
    const targetId = this.reading?.watch.launch.id ?? requested;
    const targetRow = this.options.data.row(targetId) ?? rows.find((row) => row.id === targetId);
    this.filterTab = targetRow !== undefined && isActiveRow(targetRow) ? "active" : "all";
    this.userSelectedTab = true;
    this.paneFocus = this.reading !== undefined ? "inspector" : "roster";
    this.pendingRevealId = this.selected;
  }

  private initializeSelection(): void {
    const rows = this.sourceRows();
    syncLiveSets(rows, this.seenLiveIds, this.pinnedSettledIds);
    const requested = this.options.selected?.trim() ?? "";
    if (requested.length > 0) {
      this.openRequested(requested, rows);
      return;
    }
    this.filterTab = chooseInitialTab(rows);
    const first = this.visibleRoster(Date.now()).orderedIds[0];
    if (first !== undefined) {
      this.selected = first;
      this.pendingRevealId = first;
      this.openNow(first);
    }
  }

  private cancelOpenTimer(): void {
    clearTimeout(this.openTimer);
    this.openTimer = undefined;
  }

  private openSelected(id: string | undefined, focusInspector: boolean): void {
    this.cancelOpenTimer();
    this.searchInput.focused = false;
    const next = nextFocusAfterOpen({
      focusInspector,
      layoutMode: this.layoutMode,
      paneFocus: this.paneFocus,
    });
    this.layoutMode = next.layoutMode;
    this.paneFocus = next.paneFocus;
    if (id !== undefined) {
      this.selected = id;
      this.pendingRevealId = id;
      this.openNow(id);
      return;
    }
    this.reconcileVisibility();
    this.paint();
  }

  private toggleGroup(groupKey: string): void {
    if (!this.collapsedGroups.delete(groupKey)) {
      this.collapsedGroups.add(groupKey);
    }
    this.paint();
  }

  private scheduleOpen(id: string): void {
    this.cancelOpenTimer();
    if (id.length === 0) {
      return;
    }
    if (this.saved.has(id) || this.reading?.watch.launch.id === id) {
      this.openNow(id);
      return;
    }
    this.openTimer = setTimeout(() => {
      this.openTimer = undefined;
      if (!this.closed && this.selected === id) {
        this.openNow(id);
      }
    }, SCRUB_DEBOUNCE_MS);
    this.openTimer.unref();
  }

  private createReading(watch: Watch): Reading {
    const reading: Reading = new Reading(watch, {
      tui: this.options.tui,
      hideThinking: this.hideThinking,
      initiallyPaused: this.layoutMode === "zoom-roster",
      changed: () => {
        if (this.reading === reading) {
          this.paint();
        }
      },
      loaded: () => {
        if (this.activeReading() === reading) {
          this.schedule();
        }
      },
    });
    if (this.lastWidth > 0) {
      reading.width = this.lastWidth;
    }
    return reading;
  }

  private openNow(id: string): void {
    this.cancelOpenTimer();
    if (id.length === 0) {
      return;
    }
    if (this.reading?.watch.launch.id === id && this.failure.length === 0) {
      this.selectionFailure = "";
      this.reconcileVisibility();
      this.paint();
      return;
    }
    try {
      const watch = this.options.data.watch(id);
      const reading = this.saved.get(watch.launch.id) ?? this.createReading(watch);
      cacheReading(this.saved, watch.launch.id, reading, MAX_SAVED_READINGS);
      this.reading = reading;
      this.selected = watch.launch.id;
      this.failure = "";
      this.selectionFailure = "";
      this.reconcileVisibility();
    } catch (error) {
      this.selectionFailure = plainText(errorMessage(error));
    }
    this.paint();
  }

  private view(): ScreenView {
    if (this.reading === undefined) {
      return "empty";
    }
    if (this.failure.length > 0) {
      return "failed";
    }
    return this.layoutMode === "zoom-roster" ? "hidden" : "visible";
  }

  private activeReading(): Reading | undefined {
    return this.view() === "visible" ? this.reading : undefined;
  }

  private clearActiveTimers(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    clearImmediate(this.indexer);
    this.indexer = undefined;
  }

  private failReading(readingId: string, error: unknown): void {
    const message = plainText(errorMessage(error));
    this.failure = message.length > 0 ? message : "Unable to read child transcript.";
    this.saved.delete(readingId);
    this.reconcileVisibility();
  }

  private resumeVisibleReading(visible: Reading): boolean {
    try {
      visible.transcript.resume();
      return true;
    } catch (error) {
      this.failReading(visible.watch.launch.id, error);
      return false;
    }
  }

  private reconcileVisibility(): void {
    const previous = this.attached;
    const reading = this.reading;
    const view = this.view();
    const replaced = previous?.reading !== reading;
    if (previous?.view === "visible" && (replaced || view !== "visible")) {
      previous.reading.transcript.pause();
      this.clearActiveTimers();
      this.connection.pause();
    }
    if (replaced) {
      this.connection.clear();
    }
    this.attached = reading !== undefined ? { reading, view } : undefined;
    const visible = this.activeReading();
    if (visible !== undefined && this.resumeVisibleReading(visible)) {
      this.connect();
      this.index();
    }
  }

  private connect(): void {
    const reading = this.activeReading();
    if (reading === undefined) {
      return;
    }
    try {
      const id = reading.watch.launch.id;
      const watch = this.options.data.watch(id);
      if (watch.identity !== undefined && this.options.data.row(id)?.live === true) {
        this.connection.connect(watch.identity);
      }
    } catch {
      /* Owner refresh retries; preserve the last confirmed conversation meanwhile. */
    }
  }

  private index(): void {
    const reading = this.activeReading();
    if (
      reading === undefined ||
      reading.transcript.journal.native.indexed ||
      this.indexer !== undefined ||
      this.closed
    ) {
      return;
    }
    this.indexer = setImmediate(() => {
      this.indexer = undefined;
      if (this.activeReading() !== reading) {
        return;
      }
      try {
        reading.transcript.journal.native.refresh();
        this.index();
      } catch (error) {
        this.failReading(reading.watch.launch.id, error);
      }
      this.schedule();
    });
    this.indexer.unref();
  }

  private schedule(): void {
    if (this.closed || this.timer !== undefined) {
      return;
    }
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.flush();
      },
      Math.max(0, this.lastFlush + 250 - performance.now()),
    );
    this.timer.unref();
  }

  private snapshot(): string {
    const watchedId = this.reading?.watch.launch.id ?? this.selected;
    return buildObservedSignature({
      statusText: this.options.data.status(),
      checking: this.options.data.checking(),
      storeError: this.options.data.error(),
      rows: this.sourceRows(),
      client: this.client,
      selected: this.selected,
      watchedId,
      failure: this.failure,
      selectionFailure: this.selectionFailure,
      transcriptVersion: this.reading?.transcript.version,
    });
  }

  private scheduleIfWaiting(): void {
    const reading = this.activeReading();
    if (
      reading?.transcript.waiting === true &&
      this.options.data.row(reading.watch.launch.id)?.live === true
    ) {
      this.schedule();
    }
  }

  private flush(force = false): void {
    if (this.closed) {
      return;
    }
    const before = this.observed;
    this.observed = this.snapshot();
    const pendingBefore = this.reading?.pending;
    const applied = this.apply();
    this.lastFlush = performance.now();
    if (force || applied || before !== this.observed || pendingBefore !== this.reading?.pending) {
      this.paint();
    }
    this.index();
    this.scheduleIfWaiting();
  }

  private apply(): boolean {
    try {
      return this.refreshReading();
    } catch (error) {
      this.failReading(this.reading?.watch.launch.id ?? "", error);
      return true;
    }
  }

  private refreshReading(): boolean {
    const reading = this.activeReading();
    if (reading === undefined) {
      return false;
    }
    reading.observeScroll();
    const client =
      this.options.data.row(reading.watch.launch.id)?.live === true ? this.client : undefined;
    if (!reading.following) {
      reading.transcript.observe(client);
      if (reading.transcript.hasNewerActivity(client)) {
        reading.markPending();
      }
      return false;
    }
    const applied = reading.transcript.sync(client);
    reading.scroll.scrollToEnd();
    return applied;
  }

  update(): void {
    const visible = this.visibleRoster(Date.now());
    const autoOpen =
      this.reading === undefined && this.selectionFailure.length === 0 && visible.rows.length > 0;
    if (autoOpen) {
      if (!this.userSelectedTab && visible.orderedIds.length === 0) {
        this.filterTab = chooseInitialTab(visible.rows);
      }
      const next = this.visibleRoster(Date.now()).orderedIds[0];
      if (next !== undefined) {
        this.openSelected(next, false);
      }
    }
    this.reconcileVisibility();
    this.flush();
  }

  private setFilterTab(next: ObserverFilter): void {
    this.cancelOpenTimer();
    this.userSelectedTab = true;
    if (next !== this.filterTab) {
      this.pinnedSettledIds.clear();
      this.filterTab = next;
    }
    const target = selectTabTarget(
      this.visibleRoster(Date.now()).orderedIds,
      this.reading?.watch.launch.id,
      this.selected,
    );
    if (target !== undefined) {
      this.selected = target;
      this.pendingRevealId = target;
    }
    this.paint();
  }

  private clearSearch(): void {
    this.cancelOpenTimer();
    this.searchQuery = "";
    this.searchInput.setValue("");
    this.searchInput.focused = false;
    if (this.paneFocus === "search") {
      this.paneFocus = this.layoutMode === "zoom-inspector" ? "inspector" : "roster";
    }
    this.paint();
  }

  private feedSearchInput(data: string): void {
    this.searchInput.handleInput(data);
    const nextQuery = this.searchInput.getValue();
    if (nextQuery !== this.searchQuery) {
      this.cancelOpenTimer();
      this.searchQuery = nextQuery;
      const { orderedIds } = this.visibleRoster(Date.now());
      const first = orderedIds[0];
      if (first !== undefined && !orderedIds.includes(this.selected)) {
        this.selected = first;
        this.pendingRevealId = first;
        this.scheduleOpen(first);
      }
    }
    this.paint();
  }

  private toggleThinking(): void {
    this.hideThinking = !this.hideThinking;
    setHideThinkingAll(this.reading, this.saved, this.hideThinking);
    this.paint();
  }

  private closeDetails(): void {
    this.drawerOpen = false;
    this.paneFocus = nextFocusAfterCloseDetails(
      this.paneFocus,
      this.focusBeforeDetails,
      this.layoutMode,
    );
    this.paint();
  }

  private handleEscape(): void {
    const outcome = resolveEscapeOutcome({
      drawerVisible: this.drawerOpen && this.view() === "visible",
      layoutMode: this.layoutMode,
      hasQuery: this.searchQuery.length > 0,
    });
    if (outcome === "close-drawer") {
      this.closeDetails();
    } else if (outcome === "unzoom") {
      this.cancelOpenTimer();
      this.layoutMode = "split";
      this.reconcileVisibility();
      this.paint();
    } else if (outcome === "clear-search") {
      this.clearSearch();
    } else {
      this.options.done();
    }
  }

  private followLive(): void {
    if (this.reading === undefined) {
      return;
    }
    if (this.layoutMode === "zoom-roster") {
      this.layoutMode = "split";
    }
    if (this.paneFocus !== "details") {
      this.paneFocus = "inspector";
    }
    this.reconcileVisibility();
    this.reading.follow();
    this.flush(true);
  }

  private selectRosterId(id: string | undefined): void {
    if (id === undefined) {
      return;
    }
    this.selected = id;
    this.pendingRevealId = id;
    this.roster.reveal(id);
    this.scheduleOpen(id);
    this.paint();
  }

  private jumpNextAttention(): void {
    const now = Date.now();
    const visible = this.visibleRoster(now);
    const plan = planAttentionJump({
      rows: visible.rows,
      visibleOrderedIds: visible.orderedIds,
      currentId: resolveAttentionCursor({
        lastAttentionTarget: this.lastAttentionTarget,
        selected: this.selected,
        watchedId: this.reading?.watch.launch.id,
        hasSelectionFailure: this.selectionFailure.length > 0,
      }),
      currentTab: this.filterTab,
      now,
    });
    if (plan === undefined) {
      return;
    }
    if (plan.clearSearch) {
      this.searchQuery = "";
      this.searchInput.setValue("");
    }
    if (plan.switchTab !== undefined) {
      this.pinnedSettledIds.clear();
      this.filterTab = plan.switchTab;
      this.userSelectedTab = true;
    }
    const groupKey = findGroupKeyForRow(this.visibleRoster(now).groups, plan.nextId);
    if (groupKey !== undefined) {
      this.collapsedGroups.delete(groupKey);
    }
    this.lastAttentionTarget = plan.nextId;
    this.openSelected(plan.nextId, this.layoutMode === "zoom-roster");
  }

  private applyModeChange(next: {
    readonly layoutMode: LayoutMode;
    readonly paneFocus: PaneFocus;
  }): void {
    this.cancelOpenTimer();
    this.layoutMode = next.layoutMode;
    this.paneFocus = next.paneFocus;
    this.reconcileVisibility();
    this.paint();
  }

  private toggleDetails(): void {
    if (this.reading === undefined) {
      return;
    }
    if (this.drawerOpen) {
      this.closeDetails();
      return;
    }
    if (this.paneFocus === "roster" || this.paneFocus === "inspector") {
      this.focusBeforeDetails = this.paneFocus;
    }
    this.drawerOpen = true;
    if (this.layoutMode === "zoom-roster") {
      this.layoutMode = "split";
      this.reconcileVisibility();
    }
    this.paneFocus = "details";
    this.paint();
  }

  private applyGlobalIntent(intent: GlobalIntent): void {
    const actions: Readonly<
      Record<
        Exclude<GlobalIntent["kind"], "set-filter" | "feed-search" | "toggle-zoom">,
        () => void
      >
    > = {
      escape: () => this.handleEscape(),
      "cycle-filter": () => this.setFilterTab(nextFilterTab(this.filterTab)),
      "toggle-pane": () =>
        this.applyModeChange(nextPaneAfterTab(this.layoutMode, this.paneFocus, this.drawerOpen)),
      "open-search": () => {
        this.cancelOpenTimer();
        this.paneFocus = "search";
        this.searchInput.focused = true;
        this.paint();
      },
      "apply-search": () => {
        const { orderedIds } = this.visibleRoster(Date.now());
        this.openSelected(
          orderedIds.includes(this.selected) ? this.selected : orderedIds[0],
          false,
        );
      },
      "clear-search": () => this.clearSearch(),
      "toggle-details": () => this.toggleDetails(),
      "toggle-thinking": () => this.toggleThinking(),
      "jump-attention": () => this.jumpNextAttention(),
    };
    if (intent.kind === "set-filter") {
      this.setFilterTab(intent.tab);
    } else if (intent.kind === "feed-search") {
      this.feedSearchInput(intent.data);
    } else if (intent.kind === "toggle-zoom") {
      this.applyModeChange(nextStateAfterZoom(this.layoutMode, this.paneFocus, intent.preferred));
    } else {
      actions[intent.kind]();
    }
  }

  private applyRosterIntent(intent: RosterIntent): void {
    const outcome = resolveRosterOutcome({
      intent,
      visible: this.visibleRoster(Date.now()),
      selected: this.selected,
      watchedId: this.reading?.watch.launch.id ?? this.selected,
      roster: this.roster,
    });
    if (outcome === undefined) {
      return;
    }
    if (outcome.kind === "select") {
      this.selectRosterId(outcome.id);
    } else if (outcome.kind === "focus-inspector") {
      this.openSelected(outcome.id, true);
    } else {
      this.toggleGroup(outcome.groupKey);
    }
  }

  private executeIntent(intent: ScreenIntent): void {
    if (intent.scope === "global") {
      this.applyGlobalIntent(intent);
      return;
    }
    if (intent.scope === "roster") {
      this.applyRosterIntent(intent);
      return;
    }
    if (intent.scope === "details") {
      runDetailsIntent(intent, this.detailsDrawer);
      this.paint();
      return;
    }
    const effect = runInspectorIntent(intent, this.reading, this.activeReading());
    if (effect === "follow-live") {
      this.followLive();
    } else if (effect === "paint") {
      this.paint();
    }
  }

  handleInput(data: string): void {
    const followFromRoster =
      this.drawerOpen && this.reading !== undefined && !this.reading.following;
    const intent = resolveScreenInput(data, this.paneFocus, this.options.keys, followFromRoster);
    if (intent !== undefined) {
      this.executeIntent(intent);
    }
  }

  private structure(): void {
    const now = Date.now();
    const { data, theme, keys, tui } = this.options;
    const width = Math.max(20, this.lastWidth > 0 ? this.lastWidth : tui.terminal.columns);
    const height = Math.max(8, this.lastHeight > 0 ? this.lastHeight : tui.terminal.rows);
    const visible = this.visibleRoster(now);
    const storedRow =
      this.reading !== undefined ? data.row(this.reading.watch.launch.id) : undefined;
    composeWorkbenchScreen(this, {
      width,
      height,
      now,
      theme,
      layoutMode: this.layoutMode,
      paneFocus: this.paneFocus,
      filterTab: this.filterTab,
      drawerOpen: this.drawerOpen,
      checking: data.checking(),
      searchQuery: this.searchQuery,
      searchInput: this.searchInput,
      storeError: data.error(),
      selectionFailure: this.selectionFailure,
      failure: this.failure,
      selected: this.selected,
      collapsedGroups: this.collapsedGroups,
      pinnedSettledIds: this.pinnedSettledIds,
      rows: visible.rows,
      totalCount: data.totalCount ? data.totalCount() : visible.rows.length,
      groups: visible.groups,
      orderedIds: visible.orderedIds,
      roster: this.roster,
      detailsDrawer: this.detailsDrawer,
      reading: this.reading,
      storedRow,
      client: this.client,
      connecting: this.connection.connecting,
      expandKey: keys.getKeys("app.tools.expand")[0] ?? "enter",
      detailsSnapshot: (id) => data.details?.(id),
      onIntent: (intent) => this.executeIntent(intent),
      onOpenInspectorFromZoom: () => this.openSelected(undefined, true),
    });
    if (this.pendingRevealId !== undefined) {
      const revealId = this.pendingRevealId;
      this.pendingRevealId = undefined;
      this.roster.reveal(revealId);
    }
  }

  private paint(): void {
    if (!this.closed) {
      this.structure();
      this.options.tui.requestRender();
    }
  }

  override render(width: number): string[] {
    const height = Math.max(1, this.options.tui.terminal.rows);
    const anchor = this.reading?.anchor();
    const resized =
      this.reading?.resize(width) === true ||
      width !== this.lastWidth ||
      height !== this.lastHeight;
    this.lastWidth = width;
    this.lastHeight = height;
    this.reconcileVisibility();
    if (resized) {
      this.structure();
    }
    this.frame = renderWorkbenchFrame({
      root: this,
      width,
      height,
      requestRender: () => this.options.tui.requestRender(),
      visibleReading: this.activeReading(),
      anchor,
    });
    return this.frame.lines;
  }

  override handleMouse(event: TuiMouseEvent): ReturnType<Container["handleMouse"]> {
    const result =
      this.frame !== undefined ? dispatchLayoutMouse(this, this.frame, event) : undefined;
    if (this.activeReading()?.observeScroll() === true) {
      this.paint();
    }
    return result;
  }

  dispose(): void {
    this.closed = true;
    this.cancelOpenTimer();
    pauseAllReadings(this.reading, this.saved);
    this.reading = undefined;
    this.reconcileVisibility();
    this.clearActiveTimers();
    this.saved.clear();
  }
}
