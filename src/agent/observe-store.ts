import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  successorSchema,
  wakeFailureSchema,
  type Launch,
  type Result,
  type RunTelemetry,
  type Waiting,
} from "./contracts.ts";
import { errorText } from "./host.ts";
import { plainText } from "./journal-tail.ts";
import {
  isActiveRow,
  isAttentionRow,
  type ObserverRow,
  type RunDetailsSnapshot,
} from "./observe-model.ts";
import { ObservationClient, type Watch } from "./observe-client.ts";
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

const DEFAULT_ACTIVITY_LIMIT = 4;
const USAGE_COOLDOWN_MS = 250;

function stripPriority(row: ObserverRow): number {
  if (isAttentionRow(row)) {
    return 0;
  }
  return (row.waitingCount ?? 0) > 0 ? 1 : 2;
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

function resultTotalTokens(result: Result | undefined): number | undefined {
  const contributions = result?.contributions;
  if (contributions === undefined || contributions.length === 0) {
    return undefined;
  }
  return contributions.reduce((sum, entry) => sum + entry.usage.totalTokens, 0);
}

function resultCostUsd(
  result: Result | undefined,
  telemetry: RunTelemetry | undefined,
): number | undefined {
  if (telemetry !== undefined) {
    return telemetry.costUsd;
  }
  const contributions = result?.contributions;
  if (contributions === undefined || contributions.length === 0) {
    return undefined;
  }
  return contributions.reduce((sum, entry) => sum + entry.usage.cost.total, 0);
}

function settledElapsedMs(launch: Launch, result: Result | undefined): number | undefined {
  if (result === undefined || launch.createdAt <= 0 || result.endedAt < launch.createdAt) {
    return undefined;
  }
  return result.endedAt - launch.createdAt;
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
    provider: launch.provider,
    model: launch.model,
    thinking: launch.thinking,
    persistent: launch.persistent,
    readOnly: launch.readOnly,
    context: launch.context,
    cwd: launch.cwd,
    endedAt: result?.endedAt,
    elapsedMs: settledElapsedMs(launch, result),
    turns: telemetry?.turns,
    compactions: telemetry?.compactions,
    costUsd: resultCostUsd(result, telemetry),
    totalTokens: resultTotalTokens(result),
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

export type InventoryPhase =
  | { readonly kind: "checking" | "ready" | "disposed" }
  | { readonly kind: "error"; readonly message: string };

/** Exact hints reuse known membership; ambiguous and membership wakes invalidate. */
export type ScanTrigger = "invalidate" | "continue" | { readonly runIds: ReadonlySet<string> };
type RunningScan = {
  readonly kind: "running";
  next?: "invalidate" | Set<string>;
  done: Promise<void>;
};
type ScanPhase = { readonly kind: "idle" } | RunningScan;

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
  private phase: InventoryPhase = { kind: "checking" };
  private scanning: ScanPhase = { kind: "idle" };
  private readonly rows = new Map<string, ObserverRow>();
  private readonly peers = new Map<string, { token: string; client: ObservationClient }>();
  private readonly launches = new Map<string, Launch>();
  private readonly finished = new Map<string, Launch>();
  private members = new Set<string>();
  private pending: string[] = [];
  private activityLimit = DEFAULT_ACTIVITY_LIMIT;
  private trackUsage = false;
  private usageText = "";
  private usageGeneration = 0;
  private usageInFlight = false;
  private usageRescan = false;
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

  get ready(): boolean {
    return this.phase.kind === "ready";
  }

  get needsRefresh(): boolean {
    return (
      this.trackUsage || this.pending.length > 0 || [...this.rows.values()].some((row) => row.live)
    );
  }

  get hasPendingBatch(): boolean {
    return this.pending.length > 0;
  }

  recoverActivity(): void {
    if (!this.disposed) {
      this.refreshActivity();
      if (this.trackUsage) {
        this.refreshUsage();
      }
    }
  }

  dispose(): void {
    if (this.phase.kind === "disposed") {
      return;
    }
    this.phase = { kind: "disposed" };
    this.scanning = { kind: "idle" };
    for (const peer of this.peers.values()) {
      peer.client.close();
    }
    this.peers.clear();
    this.rows.clear();
    this.launches.clear();
    this.finished.clear();
    this.members.clear();
    this.pending = [];
    this.trackUsage = false;
    this.usageText = "";
    this.clearUsageTimer();
    this.usageGeneration += 1;
    this.usageInFlight = false;
    this.usageRescan = false;
  }

  private launch(id: string): Launch {
    const cached = this.finished.get(id) ?? this.launches.get(id);
    if (cached !== undefined) {
      return cached;
    }
    const launch = launchAt(this.base, id, this.owner);
    this.launches.set(id, launch);
    return launch;
  }

  private launchName(id: string): string | undefined {
    return readOptional(() => this.launch(id).name);
  }

  private successorId(id: string): string | undefined {
    return read(path.join(runDirectory(this.base, id), "successor.json"), successorSchema)?.id;
  }

  /** Reads durable metadata now; unfinished rows commit after their root's batched liveness. */
  private load(id: string, roots: Roots): Commit | undefined {
    if (this.finished.has(id)) {
      return undefined;
    }
    const launch = this.launch(id);
    const result = readCanonicalResult(this.base, launch);
    const successorId = result === undefined ? this.successorId(id) : undefined;
    const finished = result !== undefined || successorId !== undefined;
    if (result === undefined ? successorId !== undefined : result.accountingPending === undefined) {
      this.finished.set(id, { ...launch, prompt: "" });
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
        this.rows.set(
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
      },
    };
  }

  private markUnavailable(id: string, error: unknown): void {
    this.rows.set(id, { id, name: id, status: "unavailable", live: false, createdAt: 0 });
    this.phase = { kind: "error", message: plainText(errorText(error)) };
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
      const pending = new Set(this.pending);
      let newIds: string[] = [];
      if (
        typeof trigger !== "string" &&
        this.phase.kind !== "error" &&
        this.members.isSupersetOf(trigger.runIds)
      ) {
        for (const id of trigger.runIds) {
          pending.add(id);
        }
      } else {
        const ids = list(this.base);
        this.members = new Set(ids);
        for (const id of this.rows.keys()) {
          if (!this.members.has(id)) {
            this.rows.delete(id);
            this.launches.delete(id);
            this.finished.delete(id);
          } else if (trigger !== "continue") {
            // Any loaded row may have changed; keep existing batch work ahead of it.
            pending.add(id);
          }
        }
        newIds = ids.filter((id) => !this.rows.has(id) && !pending.has(id));
      }
      this.pending = [...newIds, ...pending].filter(
        (id) => this.members.has(id) && !this.finished.has(id),
      );
      this.phase = { kind: this.rows.size < this.members.size ? "checking" : "ready" };
      return this.pending.splice(0, 50).flatMap((id) => this.loadVisible(id, roots) ?? []);
    } catch (error) {
      this.pending = [];
      this.phase = { kind: "error", message: plainText(errorText(error)) };
      return [];
    }
  }

  prioritize(runId: string): void {
    if (this.phase.kind === "disposed") {
      return;
    }
    if (!this.finished.has(runId)) {
      this.pending = [runId, ...this.pending.filter((id) => id !== runId)];
    }
  }

  setUsageTracking(enabled: boolean): void {
    const changed = this.trackUsage !== enabled;
    this.trackUsage = enabled;
    if (!enabled) {
      this.clearUsageTimer();
      this.usageText = "";
      this.usageGeneration += 1;
      this.usageRescan = false;
      if (changed && !this.disposed) {
        this.onUpdate();
      }
      return;
    }
    if (changed && !this.disposed) {
      this.onUpdate();
    }
    // Inventory owns the first refresh if the screen opens and starts a scan in this turn.
    queueMicrotask(() => {
      if (this.scanning.kind === "idle") {
        this.refreshUsage();
      }
    });
  }

  usageSummary(): string {
    return this.usageText;
  }

  private clearUsageTimer(): void {
    clearTimeout(this.usageTimer);
    this.usageTimer = undefined;
  }

  private scheduleUsageRefresh(): void {
    if (!this.trackUsage || this.usageTimer !== undefined) {
      return;
    }
    this.usageTimer = setTimeout(() => this.refreshUsage(), USAGE_COOLDOWN_MS).unref();
  }

  private refreshUsage(): void {
    this.clearUsageTimer();
    if (!this.trackUsage || this.phase.kind === "disposed") {
      return;
    }
    if (this.usageInFlight) {
      this.usageRescan = true;
      return;
    }
    const generation = ++this.usageGeneration;
    this.usageInFlight = true;
    void collectSubagentSessionUsage({
      base: this.base,
      owner: this.owner,
      sessionManager: this.sessionManager,
    })
      .then((result) => {
        if (
          this.phase.kind === "disposed" ||
          !this.trackUsage ||
          generation !== this.usageGeneration
        ) {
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
        if (this.usageRescan && this.trackUsage && this.phase.kind !== "disposed") {
          this.usageRescan = false;
          this.refreshUsage();
        }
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
    if (this.scanning.kind === "running") {
      if (trigger === "invalidate") {
        this.scanning.next = trigger;
      } else if (typeof trigger !== "string" && this.scanning.next !== "invalidate") {
        this.scanning.next ??= new Set();
        for (const id of trigger.runIds) {
          this.scanning.next.add(id);
        }
      }
      return this.scanning.done;
    }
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
          this.scan(typeof scanning.next === "string" ? scanning.next : { runIds: scanning.next });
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
    if (this.phase.kind !== "error") {
      this.phase = { kind: this.rows.size < this.members.size ? "checking" : "ready" };
    }
    this.refreshActivity();
    this.onUpdate();
    if (this.trackUsage) {
      this.refreshUsage();
    }
  }

  private refreshActivity(): void {
    const visible = this.sortedStripRows((row) => row.live).slice(0, this.activityLimit);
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
          this.scheduleUsageRefresh();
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
    return this.phase.kind === "checking" || this.rows.size < this.members.size;
  }

  error(): string {
    return this.phase.kind === "error" ? this.phase.message : "";
  }

  status(): string {
    const active = [...this.rows.values()].filter((row) => row.live).length;
    const checking = this.checking();
    const error = this.phase.kind === "error" ? " · inventory error" : "";
    return `Agents: ${active}${checking ? "+" : ""} active${checking ? " (checking…)" : ""} · ${this.members.size} runs${error} · /agents`;
  }

  allRows(): ObserverRow[] {
    return [...this.rows.values()].sort((a, b) =>
      a.live === b.live ? compareRecentRows(a, b) : Number(b.live) - Number(a.live),
    );
  }

  inventory(): ObserverRow[] {
    return this.allRows().filter((row) => row.status !== "completed");
  }

  /** The always-visible strip shows active work and unreadable runs; /agents keeps history. */
  strip(): ObserverRow[] {
    return this.sortedStripRows(isActiveRow);
  }

  private sortedStripRows(accept: (row: ObserverRow) => boolean): ObserverRow[] {
    return [...this.rows.values()].filter(accept).sort((a, b) => {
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
    const successorId = readOptional(() => this.successorId(id));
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
      identity: identity && {
        token: identity.token,
        rootId: launch.rootId,
        sessionId: launch.sessionId,
      },
    };
  }
}
