import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  overseerNotesSchema,
  successorSchema,
  wakeFailureSchema,
  type Escalation,
  type JudgeCheckpoint,
  type Launch,
  type OverseerNote,
  type Result,
  type RunTelemetry,
  type Waiting,
} from "./contracts.ts";
import { errorText } from "./host.ts";
import { plainText } from "./journal-tail.ts";
import {
  isActiveRow,
  isAttentionRow,
  type JudgeCheckpointSummary,
  type ObserverRow,
  type RunDetailsSnapshot,
} from "./observe-model.ts";
import { ObservationClient, type Watch } from "./observe-client.ts";
import { judgeUnavailable, readJudgeCheckpoints } from "./overseer-evidence.ts";
import { actor, observeAlive } from "./process.ts";
import {
  elapsedTime,
  pauseLabel,
  persistentLabel,
  runEscalation,
  runStatusOf,
  runWaiting,
  type RunStatus,
} from "./run-state.ts";
import { conversation, launchAt, list, read, runDirectory, safeId } from "./storage.ts";
import { collectSubagentSessionUsage, formatSessionUsageSummary } from "./session-usage.ts";
import { readCanonicalResult, runTelemetry } from "./usage.ts";

const DEFAULT_ACTIVITY_LIMIT = 4;

function stripPriority(row: ObserverRow): number {
  if (row.paused !== undefined) {
    return 0;
  }
  if (isAttentionRow(row)) {
    return 1;
  }
  return (row.waitingCount ?? 0) > 0 ? 2 : 3;
}

function adoptedJournal(base: string, launch: Launch): boolean {
  const root = launchAt(base, launch.rootId, launch.owner);
  if (
    root.id !== root.rootId ||
    root.predecessor === undefined ||
    !path.isAbsolute(root.sessionFile) ||
    path.extname(root.sessionFile) !== ".jsonl" ||
    root.sessionFile !== launch.sessionFile ||
    root.sessionId !== launch.sessionId
  ) {
    return false;
  }
  return (
    read(path.join(base, `legacy-${safeId(root.predecessor)}.json`), successorSchema)?.id ===
    root.id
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

function pauseFields(
  escalation: Escalation | undefined,
): Pick<
  ObserverRow,
  "paused" | "pauseKind" | "pauseNumber" | "pauseSummary" | "pauseSteers" | "pauseFiles"
> {
  if (escalation === undefined) {
    return {};
  }
  return {
    paused: `paused: ${pauseLabel(escalation)}`,
    pauseKind: escalation.kind,
    pauseNumber: escalation.pauseNumber,
    pauseSummary: plainText(escalation.summary, 240),
    pauseSteers: escalation.steers,
    pauseFiles: escalation.changedFiles.length,
  };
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

function buildObserverRow(input: {
  readonly id: string;
  readonly launch: Launch;
  readonly status: RunStatus;
  readonly result: Result | undefined;
  readonly successorId: string | undefined;
  readonly escalation: Escalation | undefined;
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
    rootId: launch.rootId,
    predecessor: launch.predecessor,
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
    overseerEnabled: launch.overseer?.enabled,
    promptPreview: plainText(launch.prompt, 160),
    sessionFile: launch.sessionFile,
    ...pauseFields(input.escalation),
    ...waitingFields(input.waiting),
    ...peerFields(input.peer),
  };
}

function formatCheckpointSummary(entry: JudgeCheckpoint): string {
  const failed =
    entry.failed === undefined || entry.failed.length === 0
      ? ""
      : `failed: ${entry.failed.map((item) => `${item.model}: ${plainText(item.reason, 80)}`).join("; ")}`;
  if (entry.outcome === "unavailable") {
    const parts = [entry.error === undefined ? "" : plainText(entry.error, 160), failed].filter(
      (part) => part.length > 0,
    );
    return parts.length > 0 ? parts.join("; ") : "unavailable";
  }
  const counts = [
    entry.blockingCount > 0 ? `${entry.blockingCount} blocking` : "",
    entry.noteCount > 0 ? `${entry.noteCount} note` : "",
    entry.droppedUngrounded > 0 ? `${entry.droppedUngrounded} ungrounded dropped` : "",
  ].filter((part) => part.length > 0);
  const details = [counts.join(", "), failed].filter((part) => part.length > 0).join("; ");
  return details.length > 0 ? `${entry.model} (${details})` : entry.model;
}

function summarizeJudgeCheckpoints(
  base: string,
  id: string,
): readonly JudgeCheckpointSummary[] | undefined {
  const checkpoints = readJudgeCheckpoints(base, id).slice(-20);
  if (checkpoints.length === 0) {
    return undefined;
  }
  return checkpoints.map((entry, index) => ({
    id: `${entry.at}-${index}`,
    kind: entry.judge,
    verdict: entry.outcome,
    summary: formatCheckpointSummary(entry),
    at: entry.at,
  }));
}

function formatOverseerNote(note: OverseerNote): string {
  if (note.summary !== undefined && note.summary.length > 0) {
    return `[${note.model}] ${plainText(note.summary, 240)}`;
  }
  const findings = note.findings
    .map((finding) => `[${finding.kind}] ${finding.file}: ${plainText(finding.why, 160)}`)
    .join("; ");
  return findings.length > 0 ? `[${note.model}] ${findings}` : `[${note.model}]`;
}

function summarizeOverseerNotes(base: string, id: string): readonly string[] | undefined {
  const notes = read(
    path.join(runDirectory(base, id), "overseer-notes.json"),
    overseerNotesSchema,
  )?.notes;
  if (notes === undefined || notes.length === 0) {
    return undefined;
  }
  return notes.map(formatOverseerNote);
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

export type ScanTrigger = "invalidate" | "continue";
type ScanPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; rescan: boolean; readonly done: Promise<void> };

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
  private readonly finished = new Set<string>();
  private pending: string[] = [];
  private total = 0;
  private activityLimit = DEFAULT_ACTIVITY_LIMIT;
  private trackUsage = false;
  private usageText = "";
  private usageGeneration = 0;
  private usageInFlight = false;
  private usageRescan = false;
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
    this.pending = [];
    this.total = 0;
    this.trackUsage = false;
    this.usageText = "";
    this.usageGeneration += 1;
    this.usageInFlight = false;
    this.usageRescan = false;
  }

  private launch(id: string): Launch {
    const launch = this.launches.get(id) ?? launchAt(this.base, id, this.owner);
    this.launches.set(id, launch);
    return launch;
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
    if (finished) {
      this.finished.add(id);
    } else if (!roots.has(launch.rootId)) {
      roots.set(launch.rootId, actor(this.base, launch));
    }
    return {
      id,
      apply: (live) => {
        const status = runStatusOf(result, live.get(launch.rootId) === true, finished);
        const escalation = readOptional(() => runEscalation(this.base, launch, status));
        const waiting = readOptional(() => runWaiting(this.base, launch, status));
        const telemetry = loadTelemetry(this.base, launch, status, result);
        const peer = status === "running" ? this.peers.get(id)?.client : undefined;
        const actorToken = status === "running" ? roots.get(launch.rootId)?.token : undefined;
        this.rows.set(
          id,
          buildObserverRow({
            id,
            launch,
            status,
            result,
            successorId,
            escalation,
            waiting,
            telemetry,
            peer,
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
      const ids = list(this.base);
      const present = new Set(ids);
      for (const id of this.rows.keys()) {
        if (!present.has(id)) {
          this.rows.delete(id);
          this.launches.delete(id);
          this.finished.delete(id);
        }
      }
      this.total = ids.length;
      const pending = new Set(this.pending);
      const newIds = ids.filter((id) => !this.rows.has(id) && !pending.has(id));
      // A directory wake can concern any row, including one from an earlier batch.
      // Keep outstanding work first and enqueue each loaded unfinished row only once.
      if (trigger === "invalidate") {
        for (const id of this.rows.keys()) {
          pending.add(id);
        }
      }
      this.pending = [...newIds, ...pending].filter(
        (id) => present.has(id) && !this.finished.has(id),
      );
      this.phase = { kind: this.rows.size < this.total ? "checking" : "ready" };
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
    this.refreshUsage();
  }

  usageSummary(): string {
    return this.usageText;
  }

  private refreshUsage(): void {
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

  /** One scan at a time; triggers during a scan coalesce into one follow-up. */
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
      this.scanning.rescan ||= trigger === "invalidate";
      return this.scanning.done;
    }
    const scanning: { kind: "running"; rescan: boolean; done: Promise<void> } = {
      kind: "running",
      rescan: false,
      done: Promise.resolve(),
    };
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
        if (scanning.rescan) {
          this.scan();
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
      this.phase = { kind: this.rows.size < this.total ? "checking" : "ready" };
    }
    this.refreshActivity();
    this.onUpdate();
    if (this.trackUsage) {
      this.refreshUsage();
    }
  }

  private refreshActivity(): void {
    const visible = this.strip()
      .filter((entry) => entry.live)
      .slice(0, this.activityLimit);
    const ids = new Set(visible.map((entry) => entry.id));
    for (const [id, peer] of this.peers) {
      if (!ids.has(id) || peer.client.closed) {
        peer.client.close();
        this.peers.delete(id);
      }
    }
    for (const row of visible) {
      if (this.peers.has(row.id)) {
        continue;
      }
      this.connectActivityPeer(row.id);
    }
  }

  private connectActivityPeer(runId: string): void {
    try {
      const launch = this.launch(runId);
      const identity = actor(this.base, launch);
      if (!identity) {
        return;
      }
      const client = new ObservationClient(
        { token: identity.token, rootId: launch.rootId, sessionId: launch.sessionId },
        "activity",
        () => {
          if (this.peers.get(runId)?.client !== client) {
            return;
          }
          const current = this.rows.get(runId);
          if (current) {
            current.activity = client.connected ? client.activity : "Reconnecting";
            if (client.connected && client.activityDetail !== undefined) {
              current.runningTools = client.activityDetail.running;
              current.liveProvider = client.activityDetail.provider;
              current.liveModel = client.activityDetail.model;
              current.liveThinking = client.activityDetail.thinking;
            } else {
              current.runningTools = undefined;
              current.liveProvider = undefined;
              current.liveModel = undefined;
              current.liveThinking = undefined;
            }
          }
          this.onActivity?.();
          if (this.trackUsage) {
            this.refreshUsage();
          }
        },
      );
      this.peers.set(runId, { token: identity.token, client });
    } catch {
      // Older or not-yet-ready actors still have a known run status, but no live phase.
    }
  }

  row(id: string): ObserverRow | undefined {
    return this.rows.get(id);
  }

  totalCount(): number {
    return this.total;
  }

  checking(): boolean {
    return this.phase.kind === "checking" || this.rows.size < this.total;
  }

  error(): string {
    return this.phase.kind === "error" ? this.phase.message : "";
  }

  status(): string {
    const active = [...this.rows.values()].filter((row) => row.live).length;
    const checking = this.checking();
    const error = this.phase.kind === "error" ? " · inventory error" : "";
    return `Agents: ${active}${checking ? "+" : ""} active${checking ? " (checking…)" : ""} · ${this.total} runs${error} · /agents`;
  }

  allRows(): ObserverRow[] {
    return [...this.rows.values()].sort((a, b) => {
      const order = Number(b.live) - Number(a.live);
      if (order !== 0) {
        return order;
      }
      const created = b.createdAt - a.createdAt;
      return created !== 0 ? created : a.id.localeCompare(b.id);
    });
  }

  inventory(): ObserverRow[] {
    return this.allRows().filter((row) => row.status !== "completed");
  }

  /** The always-visible strip shows active work and unreadable runs; /agents keeps history. */
  strip(): ObserverRow[] {
    return this.allRows()
      .filter(isActiveRow)
      .sort((a, b) => stripPriority(a) - stripPriority(b));
  }

  private tryLaunch(id: string): Launch | undefined {
    try {
      return this.launch(id);
    } catch {
      return undefined;
    }
  }

  private resolveDetailsStatus(
    id: string,
    launch: Launch,
    result: Result | undefined,
    successorId: string | undefined,
  ): RunStatus {
    const existing = this.rows.get(id);
    if (existing !== undefined && existing.status !== "unavailable") {
      return existing.status;
    }
    const finished = result !== undefined || successorId !== undefined;
    const likelyLive =
      !finished &&
      (this.peers.has(id) ||
        (this.checking() && readOptional(() => actor(this.base, launch)) !== undefined));
    return runStatusOf(result, likelyLive, finished);
  }

  /** On-demand Level 2 details read; never invoked during inventory scans. */
  details(id: string): RunDetailsSnapshot | undefined {
    if (this.phase.kind === "disposed") {
      return undefined;
    }
    const launch = this.tryLaunch(id);
    if (launch === undefined) {
      return undefined;
    }
    const result = readOptional(() => readCanonicalResult(this.base, launch));
    const successorId = readOptional(() => this.successorId(id));
    const status = this.resolveDetailsStatus(id, launch, result, successorId);
    const escalation = readOptional(() => runEscalation(this.base, launch, status));
    const waiting = readOptional(() => runWaiting(this.base, launch, status));
    const row =
      this.rows.get(id) ??
      buildObserverRow({
        id,
        launch,
        status,
        result,
        successorId,
        escalation,
        waiting,
        telemetry: loadTelemetry(this.base, launch, status, result),
        peer: status === "running" ? this.peers.get(id)?.client : undefined,
      });
    const output = readOptional(() => readOutputInfo(this.base, id)) ?? {};
    return {
      launch,
      row,
      escalation,
      waiting,
      result,
      wakeFailure: readOptional(() => readWakeFailure(this.base, launch)),
      judgeUnavailable: readOptional(() => judgeUnavailable(this.base, id)?.summary),
      judgeCheckpoints: readOptional(() => summarizeJudgeCheckpoints(this.base, id)),
      overseerNotes: readOptional(() => summarizeOverseerNotes(this.base, id)),
      outputFile: output.outputFile,
      outputBytes: output.outputBytes,
      successorId,
    };
  }

  watch(id: string): Watch {
    const ids = list(this.base);
    if (ids.includes(id)) {
      return this.openJournal(id);
    }
    const matches = id.length >= 8 ? ids.filter((candidate) => candidate.startsWith(id)) : [];
    if (matches.length > 1) {
      throw new Error("Ambiguous child run prefix; use a longer ID from this parent session.");
    }
    const prefix = id.toLowerCase();
    const candidates =
      matches.length > 0 || prefix === ""
        ? []
        : ids.filter(
            (candidate) =>
              this.tryLaunch(candidate)?.name?.toLowerCase().startsWith(prefix) === true,
          );
    const exact = candidates.filter(
      (candidate) => this.launch(candidate).name?.toLowerCase() === prefix,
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
