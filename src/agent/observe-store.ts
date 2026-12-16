import * as path from "node:path";
import { successorSchema, type Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import { plainText } from "./journal-tail.ts";
import type { ObserverRow } from "./observe-chrome.ts";
import { ObservationClient, type Watch } from "./observe-client.ts";
import { actor, observeAlive } from "./process.ts";
import {
  elapsedTime,
  pauseLabel,
  persistentLabel,
  runEscalation,
  runStatusOf,
} from "./run-state.ts";
import { launchAt, list, read, runDirectory, safeId } from "./storage.ts";
import { readCanonicalResult } from "./usage.ts";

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

type Roots = Map<string, ReturnType<typeof actor>>;
type Commit = (live: ReadonlyMap<string, boolean>) => void;

export type InventoryPhase =
  | { readonly kind: "checking" | "ready" | "disposed" }
  | { readonly kind: "error"; readonly message: string };

type ScanPhase =
  | { readonly kind: "idle" }
  | { readonly kind: "running"; rescan: boolean; readonly done: Promise<void> };

export interface ObserverStoreOptions {
  readonly owner: string;
  readonly base: string;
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
  private readonly onUpdate: () => void;
  private readonly onError: (() => void) | undefined;
  private readonly onActivity: (() => void) | undefined;

  constructor(options: ObserverStoreOptions) {
    this.owner = options.owner;
    this.base = options.base;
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
    return this.pending.length > 0 || [...this.rows.values()].some((row) => row.live);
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
  }

  private launch(id: string): Launch {
    const launch = this.launches.get(id) ?? launchAt(this.base, id, this.owner);
    this.launches.set(id, launch);
    return launch;
  }

  private hasSuccessor(id: string): boolean {
    return (
      read(path.join(runDirectory(this.base, id), "successor.json"), successorSchema) !== undefined
    );
  }

  /** Reads durable metadata now; unfinished rows commit after their root's batched liveness. */
  private load(id: string, roots: Roots): Commit | undefined {
    if (this.finished.has(id)) {
      return undefined;
    }
    const launch = this.launch(id);
    const result = readCanonicalResult(this.base, launch);
    const finished = result !== undefined || this.hasSuccessor(id);
    if (finished) {
      this.finished.add(id);
    } else if (!roots.has(launch.rootId)) {
      roots.set(launch.rootId, actor(this.base, launch));
    }
    return (live) => {
      const status = runStatusOf(result, live.get(launch.rootId) === true, finished);
      const escalation = runEscalation(this.base, launch, status);
      this.rows.set(id, {
        id,
        name: plainText(launch.name ?? id, 120),
        status,
        live: status === "running",
        createdAt: launch.createdAt,
        mode:
          launch.persistent === true
            ? persistentLabel(elapsedTime(launch.createdAt, status, result))
            : undefined,
        activity: this.peers.get(id)?.client.activity,
        paused: escalation === undefined ? undefined : `paused: ${pauseLabel(escalation)}`,
      });
    };
  }

  private loadVisible(id: string, roots: Roots): Commit | undefined {
    try {
      return this.load(id, roots);
    } catch (error) {
      this.rows.set(id, { id, name: id, status: "unavailable", live: false, createdAt: 0 });
      this.phase = { kind: "error", message: plainText(errorText(error)) };
      return undefined;
    }
  }

  private loadBatch(roots: Roots): Commit[] {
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
      this.pending = this.pending.filter((id) => present.has(id) && !this.finished.has(id));
      const newIds = ids.filter((id) => !this.rows.has(id) && !this.pending.includes(id));
      this.pending.unshift(...newIds);
      if (this.pending.length === 0) {
        this.pending = ids.filter((id) => !this.finished.has(id));
      }
      this.phase = { kind: this.rows.size < this.total ? "checking" : "ready" };
      return this.pending.splice(0, 50).flatMap((id) => this.loadVisible(id, roots) ?? []);
    } catch (error) {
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

  /** One scan at a time; triggers during a scan coalesce into one follow-up. */
  scan(): void {
    this.scanNow().catch(() => {
      // scanNow() already records failures through onError.
    });
  }

  scanNow(): Promise<void> {
    if (this.phase.kind === "disposed") {
      return Promise.resolve();
    }
    if (this.scanning.kind === "running") {
      this.scanning.rescan = true;
      return this.scanning.done;
    }
    const scanning: { kind: "running"; rescan: boolean; done: Promise<void> } = {
      kind: "running",
      rescan: false,
      done: Promise.resolve(),
    };
    this.scanning = scanning;
    const task = this.update()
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

  private async update(): Promise<void> {
    const roots: Roots = new Map();
    const commits = this.loadBatch(roots);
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
      commit(live);
    }
    if (this.phase.kind !== "error") {
      this.phase = { kind: this.rows.size < this.total ? "checking" : "ready" };
    }
    this.refreshActivity();
    this.onUpdate();
  }

  private refreshActivity(): void {
    const visible = this.strip()
      .filter((entry) => entry.live)
      .slice(0, 4);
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
          }
          this.onActivity?.();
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

  inventory(): ObserverRow[] {
    return [...this.rows.values()]
      .filter((row) => row.status !== "completed")
      .sort((a, b) => {
        const order = Number(b.live) - Number(a.live);
        if (order !== 0) {
          return order;
        }
        const created = b.createdAt - a.createdAt;
        return created !== 0 ? created : a.id.localeCompare(b.id);
      });
  }

  /** The always-visible strip shows active work and unreadable runs; /agents keeps history. */
  strip(): ObserverRow[] {
    return this.inventory().filter((row) => row.live || row.status === "unavailable");
  }

  watch(id: string): Watch {
    const matches = list(this.base).filter((candidate) => candidate.startsWith(id));
    const exact = matches.includes(id);
    if (!exact && id.length < 8) {
      throw new Error("Use a full child run ID or a unique prefix of at least 8 characters.");
    }
    if (!exact && matches.length > 1) {
      throw new Error("Ambiguous child run prefix; use a longer ID from this parent session.");
    }
    const resolved = exact ? id : matches.at(0);
    if (resolved === undefined) {
      throw new Error("No child run matches that ID in this parent session.");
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
