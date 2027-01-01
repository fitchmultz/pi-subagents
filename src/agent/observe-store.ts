import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  terminalEntryId,
  wakeFailureSchema,
  type Launch,
  type Result,
  type RunTelemetry,
  type Waiting,
} from "./contracts.ts";
import { errorText } from "./host.ts";
import { plainText } from "./journal-tail.ts";
import { rowResultFields, type ObserverRow, type RunDetailsSnapshot } from "./observe-model.ts";
import type { WidgetSnapshot } from "./observe-strip.ts";
import { ObservationClient, type Watch } from "./observe-client.ts";
import {
  continues,
  lineageChanged,
  readSuccessorId,
  reconcileLineage,
  watchTranscriptEnd,
} from "./observe-lineage.ts";
import { actor, observeAlive } from "./process.ts";
import {
  elapsedTime,
  persistentLabel,
  runStatusOf,
  runWaiting,
  type RunStatus,
} from "./run-state.ts";
import {
  conversation,
  hasSavedLaunch,
  launchAt,
  list,
  read,
  runDirectory,
  verifiedAdoptedJournal,
} from "./storage.ts";
import { collectSubagentSessionUsage, formatSessionUsageSummary } from "./session-usage.ts";
import { readCanonicalResult, runTelemetry } from "./usage.ts";
import { pathStamp } from "./wake.ts";

const DEFAULT_ACTIVITY_LIMIT = 4;
const USAGE_COOLDOWN_MS = 250;

function stripPriority(row: ObserverRow): number {
  return Number((row.waitingCount ?? 0) === 0);
}

function compareRecentRows(a: ObserverRow, b: ObserverRow): number {
  const created = b.createdAt - a.createdAt;
  return created !== 0 ? created : a.id.localeCompare(b.id);
}

function adoptedJournal(base: string, launch: Launch): boolean {
  const adopted = verifiedAdoptedJournal(base, launch.rootId, launch.owner);
  return (
    adopted !== undefined &&
    adopted.sessionFile === launch.sessionFile &&
    adopted.sessionId === launch.sessionId
  );
}

function readOptional<T>(load: () => T | undefined): T | undefined {
  try {
    return load();
  } catch {
    return undefined;
  }
}

function loadTelemetry(
  base: string,
  launch: Launch,
  status: RunStatus,
  result: Result | undefined,
): RunTelemetry | undefined {
  if (result !== undefined) {
    return result.telemetry;
  }
  return status === "running"
    ? readOptional(() => runTelemetry(base, launch, undefined))
    : undefined;
}

function waitingFields(
  waiting: Waiting | undefined,
): Pick<ObserverRow, "waitingCount" | "waitingSummary"> {
  const first = waiting?.work[0];
  if (waiting === undefined || first === undefined) {
    return {};
  }
  return {
    waitingCount: waiting.work.length,
    waitingSummary: plainText(first.description, 160),
  };
}

function peerFields(
  peer: ObservationClient | undefined,
): Pick<ObserverRow, "activity" | "runningTools" | "liveProvider" | "liveModel" | "liveThinking"> {
  if (peer === undefined) {
    return {};
  }
  const detail = peer.connected ? peer.activityDetail : undefined;
  return {
    activity: peer.closed ? "Reconnecting" : peer.activity,
    runningTools: detail?.running,
    liveProvider: detail?.provider,
    liveModel: detail?.model,
    liveThinking: detail?.thinking,
  };
}

function clearPeerFields(row: ObserverRow): void {
  row.activity = undefined;
  row.runningTools = undefined;
  row.liveProvider = undefined;
  row.liveModel = undefined;
  row.liveThinking = undefined;
}

function buildObserverRow(input: {
  readonly id: string;
  readonly launch: Launch;
  readonly status: RunStatus;
  readonly result: Result | undefined;
  readonly successorId: string | undefined;
  readonly waiting: Waiting | undefined;
  readonly telemetry: RunTelemetry | undefined;
  readonly peer: ObservationClient | undefined;
  readonly actorToken?: string | undefined;
}): ObserverRow {
  const { id, launch, status, result, telemetry } = input;
  const mode =
    launch.persistent === true
      ? persistentLabel(elapsedTime(launch.createdAt, status, result))
      : undefined;
  return {
    id,
    name: plainText(launch.name ?? id, 120),
    status,
    live: status === "running",
    ...(input.actorToken === undefined ? {} : { actorToken: input.actorToken }),
    createdAt: launch.createdAt,
    mode,
    successorId: input.successorId,
    predecessorId: launch.predecessor,
    terminalEntryId: terminalEntryId(result),
    provider: launch.provider,
    model: launch.model,
    thinking: launch.thinking,
    persistent: launch.persistent,
    readOnly: launch.readOnly,
    context: launch.context,
    cwd: launch.cwd,
    ...rowResultFields(launch.createdAt, result, telemetry),
    error: result?.error === undefined ? undefined : plainText(result.error, 240),
    promptPreview: plainText(launch.prompt, 160),
    ...waitingFields(input.waiting),
    ...peerFields(input.peer),
  };
}

function readWakeFailure(base: string, launch: Launch): string | undefined {
  const dir = conversation(base, launch);
  const direct = read(path.join(dir, "wake-failure.json"), wakeFailureSchema);
  if (direct !== undefined) {
    return direct.reason;
  }
  const identity = actor(base, launch);
  if (identity === undefined) {
    return undefined;
  }
  return read(path.join(dir, `wake-failure-${identity.token}.json`), wakeFailureSchema)?.reason;
}

function readOutputInfo(
  base: string,
  id: string,
): { readonly outputFile?: string | undefined; readonly outputBytes?: number | undefined } {
  const outputPath = path.join(runDirectory(base, id), "output.txt");
  const stat = fs.statSync(outputPath, { throwIfNoEntry: false });
  if (stat?.isFile() !== true) {
    return {};
  }
  return { outputFile: outputPath, outputBytes: stat.size };
}

type Roots = Map<string, ReturnType<typeof actor>>;
type Commit = { readonly id: string; readonly apply: (live: ReadonlyMap<string, boolean>) => void };
type CachedObserverLaunch = { readonly launch: Launch; readonly directoryStamp: string };

export type InventoryPhase =
  | { readonly kind: "ready" | "disposed" }
  | { readonly kind: "error"; readonly message: string };

/** Exact hints reuse known membership; only ambiguous wakes relist the owner. */
type ExactScan = {
  readonly runIds: ReadonlySet<string>;
  readonly membershipIds?: ReadonlySet<string>;
};
export type ScanTrigger = "invalidate" | "continue" | ExactScan;
type RunningScan = {
  readonly kind: "running";
  next?: "invalidate" | { readonly runIds: Set<string>; readonly membershipIds: Set<string> };
  done: Promise<void>;
};
type ScanPhase = { readonly kind: "idle" } | RunningScan;
type UsageRefresh = "all" | Set<string>;

export interface ObserverStoreOptions {
  readonly owner: string;
  readonly base: string;
  readonly sessionManager?: ExtensionContext["sessionManager"] | undefined;
  readonly onUpdate: () => void;
  readonly onError?: (() => void) | undefined;
  readonly onActivity?: (() => void) | undefined;
}

/** Pure read-only inventory and live-observation store shared by Pi's /agents and standalone viewers. */
export class ObserverStore {
  readonly owner: string;
  readonly base: string;
  private phase: InventoryPhase = { kind: "ready" };
  private scanning: ScanPhase = { kind: "idle" };
  private batch?: NodeJS.Immediate | undefined;
  private readonly rows = new Map<string, ObserverRow>();
  private readonly liveRows = new Map<string, ObserverRow>();
  private readonly unavailableErrors = new Map<string, string>();
  private readonly lineageChanges = new Set<string>();
  private readonly peers = new Map<string, { token: string; client: ObservationClient }>();
  private readonly launches = new Map<string, CachedObserverLaunch>();
  private readonly finished = new Map<string, CachedObserverLaunch>();
  private members = new Set<string>();
  private listed = false;
  private pending: string[] = [];
  private requestedRows = new Set<string>();
  private activityLimit = DEFAULT_ACTIVITY_LIMIT;
  private trackUsage = false;
  private usageText = "";
  private usageGeneration = 0;
  private usageInFlight = false;
  private pendingUsage: UsageRefresh | undefined;
  private usageTimer: NodeJS.Timeout | undefined;
  private readonly sessionManager: ExtensionContext["sessionManager"] | undefined;
  private readonly onUpdate: () => void;
  private readonly onError: (() => void) | undefined;
  private readonly onActivity: (() => void) | undefined;

  constructor(options: ObserverStoreOptions) {
    this.owner = options.owner;
    this.base = options.base;
    this.sessionManager = options.sessionManager;
    this.onUpdate = options.onUpdate;
    this.onError = options.onError;
    this.onActivity = options.onActivity;
  }

  get disposed(): boolean {
    return this.phase.kind === "disposed";
  }

  get inventoryFailed(): boolean {
    return this.phase.kind === "error";
  }

  get needsRefresh(): boolean {
    return this.trackUsage || this.hasPendingBatch || this.liveRows.size > 0;
  }

  get hasPendingBatch(): boolean {
    return this.pending.length > 0;
  }

  recoverActivity(inventoryChanged = false): void {
    if (!this.disposed && !inventoryChanged) {
      this.refreshActivity();
    }
    this.requestUsage("all");
  }

  dispose(): void {
    if (this.phase.kind === "disposed") {
      return;
    }
    this.phase = { kind: "disposed" };
    this.scanning = { kind: "idle" };
    clearImmediate(this.batch);
    for (const peer of this.peers.values()) {
      peer.client.close();
    }
    this.peers.clear();
    this.rows.clear();
    this.liveRows.clear();
    this.unavailableErrors.clear();
    this.lineageChanges.clear();
    this.launches.clear();
    this.finished.clear();
    this.members.clear();
    this.pending = [];
    this.requestedRows.clear();
    this.setUsageTracking(false);
  }

  private launch(id: string): Launch {
    return this.cachedLaunch(id).launch;
  }

  private cachedLaunch(id: string): CachedObserverLaunch {
    const cached = this.finished.get(id) ?? this.launches.get(id);
    if (cached !== undefined) {
      return cached;
    }
    // The directory identity covers replacement at the same name. Take its
    // stamp before reading files so a concurrent atomic publication stays visible.
    const directoryStamp = pathStamp(runDirectory(this.base, id));
    const entry = { launch: launchAt(this.base, id, this.owner), directoryStamp };
    this.launches.set(id, entry);
    return entry;
  }

  private launchName(id: string): string | undefined {
    return readOptional(() => this.launch(id).name);
  }

  private commitRow(id: string, row: ObserverRow | undefined): void {
    const previous = this.rows.get(id);
    if (lineageChanged(previous, row)) {
      this.lineageChanges.add(id);
      if (previous?.predecessorId !== undefined && previous.predecessorId !== row?.predecessorId) {
        this.lineageChanges.add(previous.predecessorId);
      }
    }
    if (row !== undefined) {
      row.continuedBy = previous?.continuedBy;
      row.completedContinuationId = previous?.completedContinuationId;
      row.transcriptEnd = previous?.transcriptEnd;
    }
    this.setRow(id, row);
  }

  private acceptSuccessor(launch: Launch): void {
    const id = launch.predecessor;
    if (id === undefined) {
      return;
    }
    const row = this.rows.get(id);
    const previous = (this.finished.get(id) ?? this.launches.get(id))?.launch;
    if (
      row !== undefined &&
      row.successorId !== launch.id &&
      previous !== undefined &&
      continues(previous, launch) &&
      readOptional(() => readSuccessorId(this.base, id)) === launch.id
    ) {
      this.commitRow(id, { ...row, successorId: launch.id });
      if (row.endedAt === undefined) {
        // Recheck liveness only for an unfinished predecessor sharing the same actor.
        this.prioritize(id);
      }
    }
  }

  /** Reads durable metadata now; unfinished rows commit after their root's batched liveness. */
  private load(id: string, roots: Roots): Commit | undefined {
    if (this.finished.has(id)) {
      return undefined;
    }
    const entry = this.cachedLaunch(id);
    const { launch } = entry;
    const result = readCanonicalResult(this.base, launch);
    const successorId =
      result === undefined
        ? readSuccessorId(this.base, id)
        : readOptional(() => readSuccessorId(this.base, id));
    const finished = result !== undefined || successorId !== undefined;
    if (result === undefined ? successorId !== undefined : result.accountingPending === undefined) {
      this.finished.set(id, { ...entry, launch: { ...launch, prompt: "" } });
      this.launches.delete(id);
    }
    if (!finished && !roots.has(launch.rootId)) {
      roots.set(launch.rootId, actor(this.base, launch));
    }
    return {
      id,
      apply: (live) => {
        const status = runStatusOf(result, live.get(launch.rootId) === true, finished);
        const waiting = readOptional(() => runWaiting(this.base, launch, status));
        const telemetry = loadTelemetry(this.base, launch, status, result);
        const actorToken = status === "running" ? roots.get(launch.rootId)?.token : undefined;
        const peer = this.peers.get(id);
        this.commitRow(
          id,
          buildObserverRow({
            id,
            launch,
            status,
            result,
            successorId,
            waiting,
            telemetry,
            peer: peer !== undefined && peer.token === actorToken ? peer.client : undefined,
            actorToken,
          }),
        );
        this.acceptSuccessor(launch);
      },
    };
  }

  private markUnavailable(id: string, error: unknown): void {
    this.commitRow(id, { id, name: id, status: "unavailable", live: false, createdAt: 0 });
    this.unavailableErrors.set(id, plainText(errorText(error)));
  }

  private setRow(id: string, row?: ObserverRow): void {
    if (row === undefined) {
      this.rows.delete(id);
    } else {
      this.rows.set(id, row);
      this.requestedRows.delete(id);
    }
    // The widget and activity paths never traverse historical rows.
    if (row?.live === true) {
      this.liveRows.set(id, row);
    } else {
      this.liveRows.delete(id);
    }
    if (row?.status !== "unavailable") {
      this.unavailableErrors.delete(id);
    }
  }

  private loadVisible(id: string, roots: Roots): Commit | undefined {
    try {
      return this.load(id, roots);
    } catch (error) {
      this.markUnavailable(id, error);
      return undefined;
    }
  }

  private loadBatch(roots: Roots, trigger: ScanTrigger): Commit[] {
    try {
      if (!this.listed || trigger === "invalidate") {
        this.refreshMembership();
      } else if (typeof trigger !== "string") {
        this.queueExact(trigger);
      }
      this.phase = { kind: "ready" };
      if (this.requestedRows.size > 0) {
        this.requestedRows = this.requestedRows.intersection(this.members);
      }
      const ids = this.pending.splice(0, 50);
      return ids.flatMap((id) => (this.members.has(id) ? (this.loadVisible(id, roots) ?? []) : []));
    } catch (error) {
      this.pending = [];
      this.listed = false;
      this.phase = { kind: "error", message: plainText(errorText(error)) };
      return [];
    }
  }

  private refreshMembership(): void {
    const members = new Set(list(this.base));
    const pending = new Set(this.pending);
    for (const cache of [this.launches, this.finished]) {
      for (const [id, { directoryStamp }] of cache) {
        if (
          !members.has(id) ||
          directoryStamp === "unreadable" ||
          pathStamp(runDirectory(this.base, id)) !== directoryStamp
        ) {
          cache.delete(id);
          this.lineageChanges.add(id);
        }
      }
    }
    for (const id of this.rows.keys()) {
      if (members.has(id)) {
        // Keep existing batch work ahead of previously loaded rows.
        pending.add(id);
      } else {
        this.commitRow(id, undefined);
      }
    }
    const newIds = [...members].filter((id) => !this.rows.has(id) && !pending.has(id));
    this.pending = [...newIds, ...pending].filter(
      (id) => members.has(id) && !this.finished.has(id),
    );
    this.members = members;
    this.listed = true;
  }

  private queueExact({ runIds, membershipIds }: ExactScan): void {
    const pending = new Set(this.pending);
    for (const id of membershipIds ? runIds.union(membershipIds) : runIds) {
      if (!this.members.has(id) || membershipIds?.has(id) === true) {
        const directory = readOptional(() => runDirectory(this.base, id));
        if (directory === undefined) {
          continue;
        }
        const exists =
          fs.lstatSync(directory, { throwIfNoEntry: false })?.isDirectory() === true &&
          hasSavedLaunch(this.base, id);
        this.launches.delete(id);
        this.lineageChanges.add(id);
        if (exists) {
          this.members.add(id);
        } else {
          this.members.delete(id);
          this.commitRow(id, undefined);
        }
      }
      this.finished.delete(id);
      if (this.members.has(id)) {
        pending.add(id);
      } else {
        pending.delete(id);
      }
    }
    this.pending = [...pending];
  }

  prioritize(runId: string): void {
    if (!this.disposed && !this.finished.has(runId)) {
      this.pending = [runId, ...this.pending.filter((id) => id !== runId)];
    }
  }

  /** Load a resolved selection ahead of history; keep checking until its row or absence is known. */
  requestRow(runId: string): void {
    if (this.disposed || this.rows.has(runId)) {
      return;
    }
    this.requestedRows.add(runId);
    this.prioritize(runId);
    this.scanInventory({ runIds: new Set([runId]) }).catch(() => undefined);
  }

  setUsageTracking(enabled: boolean): void {
    if (this.trackUsage === enabled || (enabled && this.disposed)) {
      return;
    }
    this.trackUsage = enabled;
    if (enabled) {
      this.requestUsage("all");
    } else {
      this.clearUsageTimer();
      this.usageText = "";
      this.usageGeneration += 1;
      this.pendingUsage = undefined;
    }
    if (!this.disposed) {
      this.onUpdate();
    }
  }

  usageSummary(): string {
    return this.usageText;
  }

  private clearUsageTimer(): void {
    clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
  }

  private requestUsage(refresh: "all" | "activity" | ReadonlySet<string>): void {
    if (!this.trackUsage) {
      return;
    }
    const pending = this.pendingUsage;
    if (refresh === "all") {
      this.pendingUsage = "all";
    } else if (pending !== "all") {
      const ids = pending ?? new Set<string>();
      this.pendingUsage = ids;
      if (refresh !== "activity") {
        for (const id of refresh) {
          ids.add(id);
        }
      }
    }
    if (refresh === "activity") {
      if (pending === undefined) {
        this.usageTimer = setTimeout(() => {
          this.usageTimer = undefined;
          this.collectUsage();
        }, USAGE_COOLDOWN_MS).unref();
      }
    } else {
      const delayed = this.usageTimer !== undefined;
      this.clearUsageTimer();
      if (!this.usageInFlight && (pending === undefined || delayed)) {
        queueMicrotask(() => this.collectUsage());
      }
    }
  }

  private collectUsage(): void {
    const refreshDirectories = this.pendingUsage;
    if (this.usageInFlight || this.usageTimer !== undefined || refreshDirectories === undefined) {
      return;
    }
    this.pendingUsage = undefined;
    const generation = this.usageGeneration;
    this.usageInFlight = true;
    void collectSubagentSessionUsage({
      base: this.base,
      owner: this.owner,
      sessionManager: this.sessionManager,
      refreshDirectories,
    })
      .then((result) => {
        if (generation !== this.usageGeneration) {
          return;
        }
        const next = formatSessionUsageSummary(result.sources[0]);
        if (next !== this.usageText) {
          this.usageText = next;
          this.onUpdate();
        }
      })
      .catch(() => {
        // Usage rollup is display-only and must never interrupt inventory updates.
      })
      .finally(() => {
        this.usageInFlight = false;
        this.collectUsage();
      });
  }

  setActivityLimit(limit: number): void {
    const normalized = Math.max(0, Math.floor(limit));
    if (this.activityLimit === normalized) {
      return;
    }
    this.activityLimit = normalized;
    if (this.phase.kind !== "disposed") {
      this.refreshActivity();
    }
  }

  /** One scan at a time; exact hints union until a full invalidation supersedes them. */
  scan(trigger: ScanTrigger = "invalidate"): void {
    this.scanNow(trigger).catch(() => {
      // scanNow() already records failures through onError.
    });
  }

  scanNow(trigger: ScanTrigger = "invalidate"): Promise<void> {
    if (this.phase.kind === "disposed") {
      return Promise.resolve();
    }
    if (trigger === "invalidate" || !this.listed) {
      this.requestUsage("all");
    } else if (typeof trigger !== "string") {
      this.requestUsage(
        trigger.membershipIds === undefined
          ? trigger.runIds
          : trigger.runIds.union(trigger.membershipIds),
      );
    }
    return this.scanInventory(trigger);
  }

  private scanInventory(trigger: ScanTrigger): Promise<void> {
    if (this.scanning.kind === "running") {
      if (trigger === "invalidate") {
        this.scanning.next = trigger;
      } else if (typeof trigger !== "string" && this.scanning.next !== "invalidate") {
        this.scanning.next ??= { runIds: new Set(), membershipIds: new Set() };
        for (const id of trigger.runIds) {
          this.scanning.next.runIds.add(id);
        }
        for (const id of trigger.membershipIds ?? []) {
          this.scanning.next.membershipIds.add(id);
        }
      }
      return this.scanning.done;
    }
    clearImmediate(this.batch);
    this.batch = undefined;
    const scanning: RunningScan = { kind: "running", done: Promise.resolve() };
    this.scanning = scanning;
    const task = this.update(trigger)
      .catch((error: unknown) => {
        if (this.phase.kind === "disposed") {
          return;
        }
        this.phase = { kind: "error", message: plainText(errorText(error)) };
        this.onError?.();
      })
      .finally(() => {
        if (this.scanning !== scanning) {
          return;
        }
        this.scanning = { kind: "idle" };
        if (scanning.next !== undefined) {
          this.scanInventory(scanning.next).catch(() => {
            // The inventory scan already records failures through onError.
          });
        } else if (this.hasPendingBatch) {
          // An unref'ed immediate can wait for unrelated I/O when the terminal is idle.
          this.batch = setImmediate(() => this.scan("continue"));
        }
      });
    scanning.done = task;
    return task;
  }

  private async update(trigger: ScanTrigger): Promise<void> {
    const roots: Roots = new Map();
    const commits = this.loadBatch(roots, trigger);
    const claims = [...roots].flatMap(([root, identity]) => (identity ? [{ root, identity }] : []));
    const verdicts = await observeAlive(claims.map(({ identity }) => identity));
    if (this.phase.kind === "disposed") {
      return;
    }
    const live = new Map(
      claims.flatMap(({ root }, index) => {
        const verdict = verdicts[index];
        return verdict === undefined ? [] : ([[root, verdict]] as const);
      }),
    );
    for (const commit of commits) {
      try {
        commit.apply(live);
      } catch (error) {
        this.markUnavailable(commit.id, error);
      }
    }
    reconcileLineage(
      this.lineageChanges,
      this.rows,
      (id) => (this.finished.get(id) ?? this.launches.get(id))?.launch,
      (row) => this.setRow(row.id, row),
    );
    this.lineageChanges.clear();
    this.refreshActivity();
    this.onUpdate();
  }

  private refreshActivity(): void {
    const visible = this.sortedLiveRows().slice(0, this.activityLimit);
    const tokens = new Map(visible.map((row) => [row.id, row.actorToken]));
    for (const [id, peer] of this.peers) {
      if (peer.token !== tokens.get(id) || peer.client.closed) {
        peer.client.close();
        this.peers.delete(id);
        const row = this.rows.get(id);
        if (row !== undefined) {
          clearPeerFields(row);
        }
      }
    }
    for (const row of visible) {
      if (this.peers.has(row.id)) {
        continue;
      }
      this.connectActivityPeer(row);
    }
  }

  private connectActivityPeer(row: ObserverRow): void {
    const { id: runId, actorToken: token } = row;
    clearPeerFields(row);
    if (token === undefined) {
      return;
    }
    try {
      const launch = this.launch(runId);
      const client = new ObservationClient(
        { token, rootId: launch.rootId, sessionId: launch.sessionId },
        "activity",
        () => {
          if (this.peers.get(runId)?.client !== client) {
            return;
          }
          const current = this.rows.get(runId);
          if (current !== undefined) {
            Object.assign(current, peerFields(client));
          }
          this.onActivity?.();
          this.requestUsage("activity");
        },
      );
      this.peers.set(runId, { token, client });
    } catch {
      // Older or not-yet-ready actors still have a known run status, but no live phase.
    }
  }

  row(id: string): ObserverRow | undefined {
    return this.rows.get(id);
  }

  totalCount(): number {
    return this.members.size;
  }

  checking(): boolean {
    return (
      this.phase.kind === "ready" &&
      (!this.listed || this.rows.size < this.members.size || this.requestedRows.size > 0)
    );
  }

  error(): string {
    return this.phase.kind === "error"
      ? this.phase.message
      : (this.unavailableErrors.values().next().value ?? "");
  }

  allRows(): ObserverRow[] {
    return [...this.rows.values()].sort((a, b) =>
      a.live === b.live ? compareRecentRows(a, b) : Number(b.live) - Number(a.live),
    );
  }

  inventory(): ObserverRow[] {
    return this.allRows().filter((row) => row.status !== "completed");
  }

  /** A scan failure cannot verify cached liveness; unreadable rows make only the count incomplete. */
  strip(): WidgetSnapshot {
    if (this.phase.kind === "error") {
      return { liveness: "unavailable", activeCount: 0, rows: [] };
    }
    const progress = this.checking() ? "checking" : "ready";
    const liveness = this.unavailableErrors.size > 0 ? "unavailable" : progress;
    return {
      liveness,
      activeCount: this.liveRows.size,
      rows: this.sortedLiveRows()
        .slice(0, DEFAULT_ACTIVITY_LIMIT)
        .map(({ id, name, status, waitingCount, activity, mode }) => ({
          id,
          name,
          status,
          waitingCount,
          activity,
          mode,
        })),
    };
  }

  private sortedLiveRows(): ObserverRow[] {
    return [...this.liveRows.values()].sort((a, b) => {
      const priority = stripPriority(a) - stripPriority(b);
      return priority !== 0 ? priority : compareRecentRows(a, b);
    });
  }

  private resolveDetailsStatus(
    id: string,
    launch: Launch,
    result: Result | undefined,
    successorId: string | undefined,
  ): RunStatus {
    const finished = result !== undefined || successorId !== undefined;
    if (finished) {
      return runStatusOf(result, false, true);
    }
    const existing = this.rows.get(id);
    if (existing !== undefined && existing.status !== "unavailable") {
      return existing.status;
    }
    const likelyLive =
      this.peers.has(id) ||
      (this.checking() && readOptional(() => actor(this.base, launch)) !== undefined);
    return runStatusOf(result, likelyLive, false);
  }

  /** On-demand Level 2 details read; never invoked during inventory scans. */
  details(id: string): RunDetailsSnapshot | undefined {
    if (this.phase.kind === "disposed") {
      return undefined;
    }
    const launch = readOptional(() =>
      this.finished.has(id) ? launchAt(this.base, id, this.owner) : this.launch(id),
    );
    if (launch === undefined) {
      return undefined;
    }
    const result = readOptional(() => readCanonicalResult(this.base, launch));
    const successorId = readOptional(() => readSuccessorId(this.base, id));
    const status = this.resolveDetailsStatus(id, launch, result, successorId);
    const waiting = readOptional(() => runWaiting(this.base, launch, status));
    const existing = this.rows.get(id);
    const row =
      existing === undefined ||
      existing.status !== status ||
      existing.successorId !== successorId ||
      (result !== undefined && existing.endedAt !== result.endedAt)
        ? buildObserverRow({
            id,
            launch,
            status,
            result,
            successorId,
            waiting,
            telemetry: loadTelemetry(this.base, launch, status, result),
            peer: status === "running" ? this.peers.get(id)?.client : undefined,
          })
        : existing;
    const output = readOptional(() => readOutputInfo(this.base, id)) ?? {};
    return {
      launch,
      row,
      waiting,
      result,
      wakeFailure: readOptional(() => readWakeFailure(this.base, launch)),
      outputFile: output.outputFile,
      outputBytes: output.outputBytes,
      successorId,
    };
  }

  watch(id: string): Watch {
    const exists = readOptional(
      () =>
        fs.lstatSync(runDirectory(this.base, id), { throwIfNoEntry: false })?.isDirectory() ===
          true && hasSavedLaunch(this.base, id),
    );
    if (exists === true) {
      const watch = readOptional(() => this.openJournal(id));
      if (watch !== undefined) {
        return watch;
      }
    }
    const ids = list(this.base);
    if (ids.includes(id)) {
      return this.openJournal(id);
    }
    const prefix = id.toLowerCase();
    const matches =
      prefix.length >= 8
        ? ids.filter((candidate) => candidate.toLowerCase().startsWith(prefix))
        : [];
    if (matches.length > 1) {
      throw new Error("Ambiguous child run prefix; use a longer ID from this parent session.");
    }
    const candidates =
      matches.length > 0 || prefix === ""
        ? []
        : ids.filter(
            (candidate) => this.launchName(candidate)?.toLowerCase().startsWith(prefix) === true,
          );
    const exact = candidates.filter(
      (candidate) => this.launchName(candidate)?.toLowerCase() === prefix,
    );
    const names = exact.length > 0 ? exact : candidates;
    if (names.length > 1) {
      throw new Error(
        "Ambiguous child name; use a longer name or a run ID from this parent session.",
      );
    }
    const resolved = matches[0] ?? names[0];
    if (resolved === undefined) {
      throw new Error(
        "No child run matches that ID or name. Use a unique name prefix or at least 8 characters of the ID.",
      );
    }
    return this.openJournal(resolved);
  }

  private openJournal(id: string): Watch {
    let launch: Launch;
    try {
      launch = this.launch(id);
    } catch {
      throw new Error("Saved child metadata is unavailable or belongs to another parent.");
    }
    const directory = runDirectory(this.base, launch.rootId);
    if (
      path.dirname(path.resolve(launch.sessionFile)) !== path.resolve(directory) &&
      !adoptedJournal(this.base, launch)
    ) {
      throw new Error("Child journal path is outside its saved conversation.");
    }
    const identity = actor(this.base, launch);
    return {
      launch,
      transcriptEnd: readOptional(() =>
        watchTranscriptEnd(this.base, launch, this.rows.get(id), () =>
          readOptional(() => readCanonicalResult(this.base, launch)),
        ),
      ),
      identity: identity && {
        token: identity.token,
        rootId: launch.rootId,
        sessionId: launch.sessionId,
      },
    };
  }
}
