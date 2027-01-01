import { isDeepStrictEqual } from "node:util";
import type { Container, TuiMouseEvent } from "@earendil-works/pi-tui";
import { errorMessage } from "../shared/unknown.ts";
import { plainText } from "./journal-tail.ts";
import type { LayoutMode, PaneFocus } from "./observe-chrome.ts";
import { ObservationChannel, type Watch } from "./observe-client.ts";
import { DetailsDrawer } from "./observe-details.ts";
import * as keymap from "./observe-keymap.ts";
import * as layout from "./observe-layout.ts";
import { RosterList } from "./observe-list.ts";
import {
  filterAndGroupRows,
  type ObserverFilter,
  type ObserverRow,
  type RunDetailsSnapshot,
} from "./observe-model.ts";
import { Reading } from "./observe-reading.ts";
import {
  composeWorkbenchScreen,
  renderWorkbenchFrame,
  type ObserverData,
  type ScreenOptions,
} from "./observe-workbench-layout.ts";

export type { ObserverData };
export { timelineSettings } from "./observe-activity.ts";

const MAX_SAVED_READINGS = 16;
const SCRUB_DEBOUNCE_MS = 100;
const CONNECTION_RETRY_MS = 5000;

type ScreenView = "empty" | "visible" | "hidden" | "failed";
type DetailsCache = { readonly id: string; readonly snapshot: RunDetailsSnapshot | undefined };
type ModeState = { readonly layoutMode: LayoutMode; readonly paneFocus: PaneFocus };
type ConnectionTarget = Pick<Watch["launch"], "id" | "rootId" | "sessionId"> & {
  readonly token: string | undefined;
};
type ConnectionAttempt = ConnectionTarget & {
  readonly retryAt: number;
  activityReady: boolean;
};
type SimpleGlobalKind = Exclude<
  keymap.GlobalIntent["kind"],
  "set-filter" | "feed-search" | "toggle-zoom"
>;

/** Native Live Split Workbench; all controls affect local reading state only. */
export class ObserverScreen extends layout.VStack {
  readonly capturesViewportInput = true;
  private paneFocus: PaneFocus = "roster";
  private focusBeforeDetails: "roster" | "inspector" = "inspector";
  private layoutMode: LayoutMode = "split";
  private filterTab: ObserverFilter = "active";
  private userSelectedTab = false;
  private drawerOpen = false;
  private hideThinking: boolean;
  private searchQuery = "";
  private readonly searchInput: InstanceType<typeof layout.Input>;
  private readonly collapsedGroups = new Set<string>();
  private readonly seenLiveIds = new Set<string>();
  private readonly pinnedSettledIds = new Set<string>();
  private selected = "";
  private pendingRequest?: string | Watch | undefined;
  private lastIssueTarget?: string | undefined;
  private pendingRevealId?: string | undefined;
  private readonly roster: RosterList;
  private readonly detailsDrawer: DetailsDrawer;
  private detailsCache?: DetailsCache | undefined;
  private reading?: Reading | undefined;
  private attached?: { readonly reading: Reading; readonly view: ScreenView } | undefined;
  private readonly connection = new ObservationChannel(() => this.connectionChanged());
  private connectionAttempt?: ConnectionAttempt | undefined;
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
  private frame?: layout.LayoutFrame | undefined;
  private readonly options: ScreenOptions;

  constructor(options: ScreenOptions) {
    super();
    this.options = options;
    this.hideThinking = options.hideThinking === true;
    layout.setKeybindings(options.keys);
    this.searchInput = new layout.Input({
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
    const requested = options.selected?.trim() ?? "";
    this.pendingRequest = requested === "" ? undefined : requested;
    this.selectInitial(Date.now(), this.sourceRows());
    this.structure();
  }

  isCapturingText(): boolean {
    return this.paneFocus === "search";
  }

  private sourceRows(): ObserverRow[] {
    return this.options.data.allRows ? this.options.data.allRows() : this.options.data.inventory();
  }

  private visibleRoster(
    now: number,
    rows: readonly ObserverRow[] = this.sourceRows(),
  ): keymap.VisibleRoster {
    return keymap.buildVisibleRoster({
      rows,
      tab: this.filterTab,
      query: this.searchQuery,
      now,
      seenLiveIds: this.seenLiveIds,
      pinnedSettledIds: this.pinnedSettledIds,
      collapsedGroups: this.collapsedGroups,
    });
  }

  private openPendingRequest(request: string | Watch): void {
    const { data } = this.options;
    if (data.inventoryFailed()) {
      this.pendingRequest = typeof request === "string" ? request : request.launch.id;
      return;
    }
    let watch: Watch;
    if (typeof request === "string") {
      try {
        watch = data.watch(request);
        this.pendingRequest = watch;
        data.requestRow(watch.launch.id);
      } catch (error) {
        this.pendingRequest = undefined;
        this.selectionFailure = plainText(errorMessage(error));
        return;
      }
    } else {
      watch = request;
    }
    const row = data.row(watch.launch.id);
    if (row === undefined) {
      if (typeof request !== "string" && !data.checking()) {
        this.pendingRequest = undefined;
        this.selectionFailure = "The requested child run is no longer available.";
      }
      return;
    }
    this.pendingRequest = undefined;
    if (!this.userSelectedTab) {
      this.filterTab = row.live ? "active" : "all";
    }
    if (this.layoutMode !== "zoom-roster") {
      this.paneFocus = "inspector";
    }
    this.pendingRevealId = row.id;
    this.openNow(row.id, watch);
    if (this.reading === undefined) {
      this.paneFocus = "roster";
    }
  }

  private selectInitial(now: number, rows: readonly ObserverRow[]): void {
    const { data } = this.options;
    if (
      this.reading !== undefined ||
      this.selected !== "" ||
      this.selectionFailure !== "" ||
      this.paneFocus === "search"
    ) {
      return;
    }
    if (this.pendingRequest !== undefined) {
      this.openPendingRequest(this.pendingRequest);
      return;
    }
    if (data.inventoryFailed()) {
      return;
    }
    if (!this.userSelectedTab) {
      // A partial archive cannot prove the session is idle. Keep Active open until
      // a live run appears, or the scan completes and All becomes the default.
      this.filterTab = data.checking() ? "active" : keymap.chooseInitialTab(rows);
    }
    const first = this.visibleRoster(now, rows).orderedIds[0];
    if (first !== undefined) {
      this.selected = first;
      this.pendingRevealId = first;
      this.openNow(first);
    }
  }

  private clearPendingOpen(): void {
    clearTimeout(this.openTimer);
    this.openTimer = undefined;
  }

  private flushPendingOpen(): void {
    if (this.openTimer === undefined) {
      return;
    }
    this.clearPendingOpen();
    if (this.selected.length > 0 && this.selected !== this.reading?.watch.launch.id) {
      this.openNow(this.selected);
    }
  }

  private refreshDetailsCache(): void {
    if (!this.drawerOpen || this.reading === undefined) {
      this.detailsCache = undefined;
      return;
    }
    const id = this.reading.watch.launch.id;
    this.detailsCache = { id, snapshot: this.options.data.details?.(id) };
  }

  private cachedDetails(): RunDetailsSnapshot | undefined {
    const readingId = this.reading?.watch.launch.id;
    return this.drawerOpen && readingId !== undefined && this.detailsCache?.id === readingId
      ? this.detailsCache.snapshot
      : undefined;
  }

  private openSelected(id: string | undefined, focusInspector: boolean): void {
    this.searchInput.focused = false;
    const next = keymap.nextFocusAfterOpen({
      focusInspector,
      layoutMode: this.layoutMode,
      paneFocus: this.paneFocus,
    });
    this.layoutMode = next.layoutMode;
    this.paneFocus = next.paneFocus;
    if (id !== undefined) {
      this.pendingRequest = undefined;
      this.clearPendingOpen();
      this.selected = id;
      this.pendingRevealId = id;
      this.openNow(id);
      return;
    }
    if (focusInspector) {
      this.flushPendingOpen();
    } else {
      this.clearPendingOpen();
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
    this.clearPendingOpen();
    if (id.length === 0) {
      return;
    }
    this.pendingRequest = undefined;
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
      theme: this.options.theme,
      hideThinking: this.hideThinking,
      compactTimeline: this.options.compactTimeline,
      initiallyPaused: this.layoutMode === "zoom-roster",
      width: this.lastWidth,
      readEnd: () => this.options.data.row(watch.launch.id)?.transcriptEnd ?? watch.transcriptEnd,
      changed: (kind) => {
        if (this.reading === reading) {
          if (kind === "disclosure" && this.paneFocus === "roster") {
            this.paneFocus = "inspector";
          }
          this.paint();
        }
      },
      loaded: () => {
        if (this.activeReading() === reading) {
          this.schedule();
        }
      },
    });
    return reading;
  }

  private openNow(id: string, resolved?: Watch): void {
    this.clearPendingOpen();
    this.connectionAttempt = undefined;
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
      const watch = resolved ?? this.options.data.watch(id);
      const reading = this.saved.get(watch.launch.id) ?? this.createReading(watch);
      keymap.cacheReading(this.saved, watch.launch.id, reading, MAX_SAVED_READINGS);
      this.reading = reading;
      this.selected = watch.launch.id;
      this.failure = "";
      this.selectionFailure = "";
      this.reconcileVisibility(watch);
      if (this.drawerOpen) {
        this.refreshDetailsCache();
      }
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
      const client = this.connection.current;
      return visible.resume(client?.connected === true ? client : undefined);
    } catch (error) {
      this.failReading(visible.watch.launch.id, error);
      return false;
    }
  }

  private reconcileVisibility(opened?: Watch): void {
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
    const resumed = visible !== undefined ? this.resumeVisibleReading(visible) : false;
    if (visible !== undefined && this.failure.length === 0 && this.activeReading() === visible) {
      this.connect(opened);
      this.index();
      if (resumed) {
        this.schedule();
      }
    }
  }

  private connect(opened?: Watch): void {
    const reading = this.activeReading();
    if (reading === undefined) {
      return;
    }
    const { id, rootId, sessionId } = reading.watch.launch;
    const row = this.options.data.row(id);
    if (row?.live !== true) {
      this.connection.clear();
      this.connectionAttempt = undefined;
      return;
    }
    const target = { id, rootId, sessionId, token: row.actorToken };
    if (!this.beginConnectionAttempt(target, row.runningTools !== undefined)) {
      return;
    }
    try {
      const watch = opened ?? this.options.data.watch(id);
      if (watch.identity !== undefined) {
        this.connection.connect(watch.identity);
        this.schedule();
      }
    } catch {
      /* Keep the last confirmed conversation while this actor is unavailable. */
    }
  }

  private beginConnectionAttempt(target: ConnectionTarget, activityReady: boolean): boolean {
    const previous = this.connectionAttempt;
    const attempt =
      previous?.id === target.id &&
      previous.rootId === target.rootId &&
      previous.sessionId === target.sessionId &&
      previous.token === target.token
        ? previous
        : undefined;
    const becameReady = activityReady && attempt?.activityReady === false;
    if (attempt !== undefined) {
      attempt.activityReady = activityReady;
    }
    if (this.connection.isActive(target)) {
      return false;
    }
    const now = performance.now();
    if (attempt !== undefined && now < attempt.retryAt && !becameReady) {
      return false;
    }
    this.connectionAttempt = { ...target, retryAt: now + CONNECTION_RETRY_MS, activityReady };
    return true;
  }

  private connectionChanged(): void {
    if (!this.connection.connecting && this.connection.isActive(this.connectionAttempt)) {
      this.connectionAttempt = undefined;
    }
    this.schedule();
  }

  private index(): void {
    const reading = this.activeReading();
    if (
      reading === undefined ||
      reading.transcript.indexed ||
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
        if (!reading.transcript.indexed) {
          reading.transcript.journal.native.refresh();
        }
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
    const { data } = this.options;
    const rows = this.sourceRows();
    const watchedId = this.reading?.watch.launch.id ?? this.selected;
    return keymap.buildObservedSignature({
      totalCount: data.totalCount?.() ?? rows.length,
      usageSummary: data.usageSummary?.() ?? "",
      checking: data.checking(),
      storeError: data.error(),
      rows,
      client: this.connection.current,
      connecting: this.connection.connecting,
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
    this.connect();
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
    const reading = this.activeReading();
    if (reading === undefined) {
      return false;
    }
    try {
      const live = this.options.data.row(reading.watch.launch.id)?.live === true;
      const client = this.connection.current;
      return reading.syncClient(live && client?.connected === true ? client : undefined);
    } catch (error) {
      this.failReading(reading.watch.launch.id, error);
      return true;
    }
  }

  refreshActivity(): void {
    this.schedule();
  }

  private pruneCollapsedGroups(rows: readonly ObserverRow[], now: number): void {
    if (this.collapsedGroups.size === 0) {
      return;
    }
    const keys = new Set(
      keymap.FILTER_CYCLE.flatMap((tab) =>
        filterAndGroupRows({
          rows,
          tab,
          query: "",
          now,
          pinnedSettledIds: this.pinnedSettledIds,
        }).map((group) => group.key),
      ),
    );
    for (const key of this.collapsedGroups) {
      if (!keys.has(key)) {
        this.collapsedGroups.delete(key);
      }
    }
  }

  update(): void {
    const now = Date.now();
    const visible = this.visibleRoster(now);
    this.pruneCollapsedGroups(visible.rows, now);
    this.selectInitial(now, visible.rows);
    this.reconcileVisibility();
    const previousDetails = this.detailsCache;
    if (this.drawerOpen) {
      this.refreshDetailsCache();
    }
    this.flush(!isDeepStrictEqual(previousDetails, this.detailsCache));
  }

  private setFilterTab(next: ObserverFilter): void {
    this.pendingRequest = undefined;
    this.clearPendingOpen();
    this.userSelectedTab = true;
    if (next !== this.filterTab) {
      this.pinnedSettledIds.clear();
      this.filterTab = next;
    }
    const visible = this.visibleRoster(Date.now());
    const candidateIds = visible.groups.flatMap((group) => group.rows.map((row) => row.id));
    const target = keymap.selectTabTarget(
      visible.orderedIds,
      this.reading?.watch.launch.id,
      this.selected,
      candidateIds,
    );
    if (target !== undefined) {
      this.selected = target;
      this.pendingRevealId = target;
      this.scheduleOpen(target);
    }
    this.paint();
  }

  private clearSearch(): void {
    this.clearPendingOpen();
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
      this.clearPendingOpen();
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
    keymap.setHideThinkingAll(this.reading, this.saved, this.hideThinking);
    this.paint();
  }

  private closeDetails(flushPending = false): void {
    this.drawerOpen = false;
    this.detailsCache = undefined;
    if (flushPending) {
      this.flushPendingOpen();
    }
    this.paneFocus = keymap.nextFocusAfterCloseDetails(
      this.paneFocus,
      this.focusBeforeDetails,
      this.layoutMode,
    );
    this.paint();
  }

  private handleEscape(): void {
    const outcome = keymap.resolveEscapeOutcome({
      drawerVisible: this.drawerOpen,
      layoutMode: this.layoutMode,
      hasQuery: this.searchQuery.length > 0,
    });
    if (outcome === "close-drawer") {
      this.closeDetails();
    } else if (outcome === "unzoom") {
      this.clearPendingOpen();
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
    this.flushPendingOpen();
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

  private selectRosterId(id: string): void {
    this.selected = id;
    this.pendingRevealId = id;
    this.roster.reveal(id);
    this.scheduleOpen(id);
    this.paint();
  }

  private jumpNextIssue(): void {
    const now = Date.now();
    const visible = this.visibleRoster(now);
    const plan = keymap.planIssueJump({
      rows: visible.rows,
      visibleOrderedIds: visible.orderedIds,
      currentId: keymap.resolveIssueCursor({
        lastIssueTarget: this.lastIssueTarget,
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
    const groupKey = keymap.findGroupKeyForRow(this.visibleRoster(now).groups, plan.nextId);
    if (groupKey !== undefined) {
      this.collapsedGroups.delete(groupKey);
    }
    this.lastIssueTarget = plan.nextId;
    this.openSelected(plan.nextId, this.layoutMode === "zoom-roster");
  }

  private applyModeChange(next: ModeState, flushPending = false): void {
    this.layoutMode = next.layoutMode;
    this.paneFocus = next.paneFocus;
    if (this.layoutMode === "zoom-roster") {
      this.drawerOpen = false;
      this.detailsCache = undefined;
    }
    if (flushPending) {
      this.flushPendingOpen();
    } else {
      this.clearPendingOpen();
    }
    this.reconcileVisibility();
    this.paint();
  }

  private toggleDetails(): void {
    if (this.drawerOpen) {
      this.closeDetails(true);
      return;
    }
    this.flushPendingOpen();
    if (this.reading === undefined) {
      return;
    }
    if (this.paneFocus === "roster" || this.paneFocus === "inspector") {
      this.focusBeforeDetails = this.paneFocus;
    }
    this.drawerOpen = true;
    this.refreshDetailsCache();
    if (this.layoutMode === "zoom-roster") {
      this.layoutMode = "split";
      this.reconcileVisibility();
    }
    this.paneFocus = "details";
    this.paint();
  }

  private applyGlobalIntent(intent: keymap.GlobalIntent): void {
    const actions: Readonly<Record<SimpleGlobalKind, () => void>> = {
      escape: () => this.handleEscape(),
      "cycle-filter": () => this.setFilterTab(keymap.nextFilterTab(this.filterTab)),
      "toggle-pane": () =>
        this.applyModeChange(
          keymap.nextPaneAfterTab(this.layoutMode, this.paneFocus, this.drawerOpen),
          true,
        ),
      "open-search": () => {
        this.pendingRequest = undefined;
        this.clearPendingOpen();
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
      "jump-issue": () => this.jumpNextIssue(),
    };
    if (intent.kind === "set-filter") {
      this.setFilterTab(intent.tab);
    } else if (intent.kind === "feed-search") {
      this.feedSearchInput(intent.data);
    } else if (intent.kind === "toggle-zoom") {
      const next = keymap.nextStateAfterZoom(this.layoutMode, this.paneFocus, intent.preferred);
      this.applyModeChange(next, next.layoutMode !== "zoom-roster");
    } else {
      actions[intent.kind]();
    }
  }

  private applyRosterIntent(intent: keymap.RosterIntent): void {
    const outcome = keymap.resolveRosterOutcome({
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

  private executeIntent(intent: keymap.ScreenIntent): void {
    if (intent.scope === "global") {
      this.applyGlobalIntent(intent);
      return;
    }
    if (intent.scope === "roster") {
      this.applyRosterIntent(intent);
      return;
    }
    this.flushPendingOpen();
    if (intent.scope === "details") {
      keymap.runDetailsIntent(intent, this.detailsDrawer);
      this.paint();
      return;
    }
    const effect = keymap.runInspectorIntent(intent, this.activeReading());
    if (effect === "follow-live") {
      this.followLive();
    } else if (effect === "paint") {
      this.paint();
    }
  }

  handleInput(data: string): void {
    const intent = keymap.resolveScreenInput(data, this.paneFocus, this.options.keys);
    if (intent !== undefined) {
      this.executeIntent(intent);
    }
  }

  private structure(): void {
    const now = Date.now();
    const { data, theme, keys, tui } = this.options;
    const width = Math.max(1, this.lastWidth > 0 ? this.lastWidth : tui.terminal.columns);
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
      usageSummary: data.usageSummary?.() ?? "",
      checking: data.checking(),
      searchQuery: this.searchQuery,
      searchInput: this.searchInput,
      storeError: data.error(),
      selectionFailure: this.selectionFailure,
      checkingSelection: this.pendingRequest !== undefined && !data.inventoryFailed(),
      failure: this.failure,
      selected: this.selected,
      collapsedGroups: this.collapsedGroups,
      rows: visible.rows,
      totalCount: data.totalCount ? data.totalCount() : visible.rows.length,
      groups: visible.groups,
      orderedIds: visible.orderedIds,
      roster: this.roster,
      detailsDrawer: this.detailsDrawer,
      reading: this.reading,
      storedRow,
      client: this.connection.current,
      connecting: this.connection.connecting,
      expandKey: keys.getKeys("app.tools.expand")[0] ?? "enter",
      thinkingKey: keys.getKeys("app.thinking.toggle")[0] ?? "",
      detailsSnapshot: this.cachedDetails(),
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
    const widthChanged = width !== this.lastWidth;
    const anchor = widthChanged ? undefined : this.reading?.anchor();
    const resized =
      this.reading?.resize(width) === true || widthChanged || height !== this.lastHeight;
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
    const { frame } = this;
    const result = frame !== undefined ? layout.dispatchLayoutMouse(this, frame, event) : undefined;
    const reading = this.activeReading();
    const selecting =
      frame !== undefined &&
      this.options.compactTimeline !== false &&
      result === undefined &&
      reading !== undefined &&
      event.type === "drag" &&
      event.button === "left" &&
      layout.scrollViewUnderMouse(frame, event) === reading.scroll;
    if ((selecting && reading.holdForSelection()) || reading?.observeScroll() === true) {
      this.paint();
    }
    return result;
  }

  dispose(): void {
    this.closed = true;
    this.clearPendingOpen();
    this.detailsCache = undefined;
    keymap.pauseAllReadings(this.reading, this.saved);
    this.reading = undefined;
    this.reconcileVisibility();
    this.clearActiveTimers();
    this.saved.clear();
  }
}
