import { intercomConfigPath, readIntercomConfig } from "../config.ts";
import { closeSync, fstatSync, openSync, statSync, type BigIntStats } from "node:fs";
import { setImmediate as yieldToBroker } from "node:timers/promises";
import type { Socket } from "node:net";
import {
  listDeviceLeads,
  publishDeviceLeads,
  PUBLISH_LIVENESS_STALE_MS,
  PUBLISH_PROBE_TIMEOUT_MS,
} from "../devices.ts";
import { isLeadSignals, LEAD_REFRESH_MS, overlap, type LeadSignals } from "../lead-signals.ts";
import { normalizeSessionInfo, type SessionInfo } from "../types.ts";
import { isAddressName } from "../validation.ts";
import { hasErrorCode, type UnknownRecord } from "../../shared/unknown.ts";
import { intercomMessageSizeBytes, writeMessage } from "./framing.ts";
import { reachable, writableSocket, type ParkablePeer } from "./parked.ts";
import { exportLeads } from "./project-leads.ts";

interface RemoteLead {
  readonly id: string;
  readonly name?: string | undefined;
  readonly signals: LeadSignals;
}
type LeadReader = Pick<ParkablePeer, "lead">;
interface Snapshot {
  readonly rows: readonly RemoteLead[];
  readonly refreshed: number;
  readonly pending: boolean;
  readonly retryMs: number;
}
const HANDOFF_BACKOFF_MS = 2500;
const HANDOFF_DELAYS = [250, 1000, HANDOFF_BACKOFF_MS];
const PASSIVE_RETRY_MS = 60_000;
const MAX_BACKOFF_MS = 300_000;
function currentRows(snapshot: Snapshot | undefined): readonly RemoteLead[] {
  return snapshot && Date.now() - snapshot.refreshed < 2 * LEAD_REFRESH_MS ? snapshot.rows : [];
}
function passiveRetryMs(answered: boolean, previousRetryMs: number): number {
  if (answered) {
    return Number.POSITIVE_INFINITY;
  }
  if (previousRetryMs < PASSIVE_RETRY_MS) {
    return PASSIVE_RETRY_MS;
  }
  return previousRetryMs < MAX_BACKOFF_MS ? MAX_BACKOFF_MS : Number.POSITIVE_INFINITY;
}
interface Publication {
  readonly socket: Socket;
  rows: readonly RemoteLead[];
  pending: RemoteLead[];
  lastHeardAt: number;
  deadline?: NodeJS.Timeout | undefined;
}

function heard(publication: Publication): void {
  clearTimeout(publication.deadline);
  publication.deadline = undefined;
  publication.lastHeardAt = Date.now();
}

function lead(row: SessionInfo): RemoteLead[] {
  if (!("leadSignals" in row) || !isLeadSignals(row.leadSignals)) {
    return [];
  }
  return [{ id: row.id, name: row.name, signals: row.leadSignals }];
}

function stampOf({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): string {
  return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

function configStamp(path: string): string | undefined {
  try {
    return stampOf(statSync(path, { bigint: true }));
  } catch (error) {
    return hasErrorCode(error, "ENOENT") || hasErrorCode(error, "ENOTDIR") ? "missing" : undefined;
  }
}

function readDeviceConfig(path: string, stamp: string | undefined) {
  if (stamp === "missing" || stamp === undefined) {
    return { config: readIntercomConfig(path), verified: configStamp(path) === "missing" };
  }
  try {
    const fd = openSync(path, "r");
    try {
      const before = stampOf(fstatSync(fd, { bigint: true }));
      const config = readIntercomConfig(path, undefined, fd);
      if (
        before === stamp &&
        stampOf(fstatSync(fd, { bigint: true })) === stamp &&
        configStamp(path) === stamp
      ) {
        return { config, verified: true };
      }
    } finally {
      closeSync(fd);
    }
  } catch {
    // The file may have moved between stat and open. Read the current path below.
  }
  return { config: readIntercomConfig(path), verified: false };
}

// Allow coarse filesystem timestamps to tick before treating an unchanged stamp as stable.
const CONFIG_STAMP_SETTLE_NS = 10_000_000n;

/** Shared across requesting mains. No polling or SSH on the session's prompt path. */
export class DeviceLeads {
  private config = readIntercomConfig(intercomConfigPath());
  private configObservation?:
    | {
        readonly path: string;
        readonly stamp: string;
        readonly since: bigint;
        readonly stable: boolean;
      }
    | undefined;
  private readonly cache = new Map<string, Snapshot>();
  private readonly incoming = new Map<string, Publication>();
  private readonly outgoing = new Map<string, ReturnType<typeof publishDeviceLeads>>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly backoff = new Map<string, { at: number; delay: number }>();
  private readonly targets = new Set<string>();
  private scheduled?: NodeJS.Immediate | undefined;
  private readonly abort = new AbortController();
  private readonly peers: ReadonlyMap<string, ParkablePeer>;

  constructor(peers: ReadonlyMap<string, ParkablePeer>) {
    this.peers = peers;
  }

  stop(): void {
    this.abort.abort();
    clearImmediate(this.scheduled);
    for (const publication of this.incoming.values()) {
      clearTimeout(publication.deadline);
    }
    this.incoming.clear();
    for (const stream of this.outgoing.values()) {
      stream.stop();
    }
    this.outgoing.clear();
    for (const timer of this.retries.values()) {
      clearTimeout(timer);
    }
    this.retries.clear();
    this.backoff.clear();
    this.targets.clear();
  }

  changed(): void {
    this.schedulePublication(true);
  }
  bootstrap(origin: string): void {
    this.schedulePublication(false, origin);
  }

  private updatedConfig() {
    const path = intercomConfigPath();
    const stamp = configStamp(path);
    const observed = this.configObservation;
    const same = observed !== undefined && observed.path === path && observed.stamp === stamp;
    if (same && observed.stable) {
      return;
    }
    const now = process.hrtime.bigint();
    const since = same ? observed.since : now;
    const { config: next, verified } = readDeviceConfig(path, stamp);
    this.configObservation =
      verified && stamp !== undefined
        ? { path, stamp, since, stable: now - since >= CONFIG_STAMP_SETTLE_NS }
        : undefined;
    return next;
  }

  /** A running broker follows profile edits without keeping old streams or
   * letting a queued lookup contact an alias that was just removed. */
  private reload(): void {
    const next = this.updatedConfig();
    if (next === undefined) {
      return;
    }
    const previous = this.config;
    this.config = next;
    for (const target of previous.otherDevices) {
      const removed = next.device !== previous.device || !next.otherDevices.includes(target);
      if (
        removed ||
        previous.passiveDevices?.includes(target) !== next.passiveDevices?.includes(target)
      ) {
        this.cache.delete(target);
        const live = this.incoming.get(target);
        if (live) {
          clearTimeout(live.deadline);
          this.incoming.delete(target);
          live.socket.destroy();
          this.notify(target, live.rows);
        }
      }
      if (removed || (previous.publishLeads === true && next.publishLeads !== true)) {
        this.targets.delete(target);
        clearTimeout(this.retries.get(target));
        this.retries.delete(target);
        this.backoff.delete(target);
        this.outgoing.get(target)?.stop();
        this.outgoing.delete(target);
      }
    }
  }

  private waitingForRetry(target: string): boolean {
    return this.retries.has(target) || Date.now() < (this.backoff.get(target)?.at ?? 0);
  }

  private schedulePublication(changed: boolean, subscriber?: string): void {
    this.reload();
    const { device, publishLeads, otherDevices } = this.config;
    if (device === undefined || publishLeads !== true || this.abort.signal.aborted) {
      return;
    }
    for (const target of otherDevices) {
      if (subscriber !== undefined && subscriber !== target) {
        continue;
      }
      const stream = this.outgoing.get(target);
      if (stream && !changed) {
        stream.probe();
        continue;
      }
      // A subscription proves that this one receiver is online and supports
      // publication. Ordinary edits and turns must respect failed attempts.
      if (subscriber === undefined && this.waitingForRetry(target)) {
        continue;
      }
      this.targets.add(target);
    }
    if (this.targets.size === 0) {
      return;
    }
    this.scheduled ??= setImmediate(() => {
      this.scheduled = undefined;
      this.reload();
      const origin = this.config.device;
      if (origin === undefined || this.targets.size === 0) {
        return;
      }
      const frames = this.publicationFrames(origin);
      for (const target of this.targets) {
        this.publish(target, origin, frames);
      }
      this.targets.clear();
    });
  }

  private publicationFrames(origin: string) {
    const header = { type: "publish-leads", version: 1, origin };
    const rows = exportLeads(this.peers, intercomMessageSizeBytes({ ...header, row: null }));
    const commit = JSON.stringify(header);
    return { commit, frames: [...rows.map((row) => JSON.stringify({ ...header, row })), commit] };
  }

  private publish(
    device: string,
    origin: string,
    { commit, frames }: ReturnType<DeviceLeads["publicationFrames"]>,
    retry?: number,
  ): void {
    const current = this.outgoing.get(device);
    clearTimeout(this.retries.get(device));
    this.retries.delete(device);
    const previous = this.backoff.get(device);
    this.backoff.delete(device);
    if (frames.length === 1) {
      current?.withdraw(commit);
      return;
    }
    const stream =
      current ??
      publishDeviceLeads(device, origin, (published, withdrawn) => {
        if (this.outgoing.get(device) === stream) {
          this.outgoing.delete(device);
          if (withdrawn) {
            return;
          }
          // Only a previously live connection gets a bounded handoff retry.
          // A longer outage waits for a natural turn, lead change or inbound query.
          const attempt = published ? 0 : retry;
          if (attempt !== undefined && attempt < HANDOFF_DELAYS.length) {
            this.retries.set(
              device,
              setTimeout(() => {
                this.reload();
                if (this.retries.has(device)) {
                  this.publish(device, origin, this.publicationFrames(origin), attempt + 1);
                }
              }, HANDOFF_DELAYS[attempt]).unref(),
            );
          } else {
            const delay =
              retry === undefined
                ? Math.min(MAX_BACKOFF_MS, Math.max(LEAD_REFRESH_MS, (previous?.delay ?? 0) * 2))
                : HANDOFF_BACKOFF_MS;
            this.backoff.set(device, { at: Date.now() + delay, delay });
          }
        }
      });
    this.outgoing.set(device, stream);
    stream.update(frames);
  }

  private accepts(socket: Socket, origin: string, commit: boolean): boolean {
    if (commit || this.incoming.get(origin)?.socket !== socket) {
      this.reload();
    }
    return (
      writableSocket(socket) &&
      this.config.otherDevices.includes(origin) &&
      this.config.passiveDevices?.includes(origin) === true
    );
  }

  /** A row per frame preserves large inventories. Publish only complete snapshots,
   * and let only the current connection withdraw one on EOF. */
  receive(socket: Socket, msg: UnknownRecord): void {
    const { origin, row } = msg;
    if (
      msg["version"] !== 1 ||
      !isAddressName(origin) ||
      !this.accepts(socket, origin, row === undefined)
    ) {
      if (writableSocket(socket)) {
        socket.end();
      }
      return;
    }
    if (msg["pong"] === true || msg["ping"] === true) {
      const current = this.incoming.get(origin);
      if (current?.socket === socket) {
        heard(current);
        if (msg["ping"] === true) {
          writeMessage(socket, { type: "published" });
        }
      }
      return;
    }
    if (row !== undefined) {
      const normalized = normalizeSessionInfo(row);
      const [item] = normalized ? lead(normalized) : [];
      if (!item) {
        socket.destroy();
        return;
      }
      this.publication(origin, socket).pending.push(item);
      socket.setTimeout(0);
      return;
    }
    const publication = this.publication(origin, socket);
    socket.setTimeout(0);
    heard(publication);
    const previous = publication.rows;
    publication.rows = publication.pending;
    publication.pending = [];
    if (publication.rows.length === 0) {
      this.cache.set(origin, {
        rows: [],
        refreshed: Date.now(),
        pending: false,
        retryMs: Number.POSITIVE_INFINITY,
      });
    } else {
      this.cache.delete(origin);
    }
    if (JSON.stringify(previous) !== JSON.stringify(publication.rows)) {
      this.notify(origin, [...previous, ...publication.rows]);
    }
    writeMessage(socket, { type: "published" });
  }

  private publication(origin: string, socket: Socket): Publication {
    const previous = this.incoming.get(origin);
    if (previous?.socket === socket) {
      return previous;
    }
    clearTimeout(previous?.deadline);
    previous?.socket.destroy();
    const rows = previous?.rows ?? currentRows(this.cache.get(origin));
    const publication: Publication = { socket, rows, pending: [], lastHeardAt: Date.now() };
    this.incoming.set(origin, publication);
    socket.once("close", () => {
      clearTimeout(publication.deadline);
      if (this.incoming.get(origin) === publication) {
        this.incoming.delete(origin);
        this.notify(origin, publication.rows);
      }
    });
    return publication;
  }

  matches(reader: LeadReader): SessionInfo[] {
    this.schedulePublication(false);
    const { device: self, otherDevices } = this.config;
    const matches: SessionInfo[] = [];
    const { lead: local } = reader;
    if (self === undefined || !local?.signals || local.devices.length === 0) {
      return matches;
    }
    for (const device of otherDevices) {
      // Only pull aliases configured by both the broker owner and the requesting main.
      if (!local.devices.includes(device)) {
        continue;
      }
      for (const row of this.snapshot(device)) {
        const leadMatch = overlap(local.signals, row.signals);
        if (leadMatch !== undefined) {
          const peer = {
            id: `${row.id}@${device}`,
            name: row.name,
            cwd: ".",
            model: "pi",
            leadMatch,
            leadPaths: [],
          };
          matches.push(peer);
        }
      }
    }
    return matches;
  }

  private snapshot(device: string): readonly RemoteLead[] {
    const live = this.incoming.get(device);
    if (live) {
      if (!reachable(live)) {
        return [];
      }
      if (!live.deadline && Date.now() - live.lastHeardAt >= PUBLISH_LIVENESS_STALE_MS) {
        writeMessage(live.socket, { type: "ping" });
        live.deadline = setTimeout(() => {
          if (this.incoming.get(device) !== live) {
            return;
          }
          // Back off a failed active stream like an unreachable bootstrap, while
          // preserving any parked empty cache across blackholed EOF or uncommitted drops.
          if (live.rows.length > 0 || !this.cache.has(device)) {
            this.cache.set(device, {
              rows: [],
              refreshed: Date.now(),
              pending: false,
              retryMs: PUBLISH_LIVENESS_STALE_MS,
            });
          }
          live.socket.destroy();
        }, PUBLISH_PROBE_TIMEOUT_MS).unref();
      }
      return live.socket.destroyed ? [] : live.rows;
    }
    const snapshot = this.cache.get(device) ?? {
      rows: [],
      refreshed: 0,
      pending: false,
      retryMs: 0,
    };
    const age = Date.now() - snapshot.refreshed;
    if (!snapshot.pending && age >= snapshot.retryMs) {
      const pending = { ...snapshot, pending: true };
      this.cache.set(device, pending);
      void this.refresh(device, pending).catch(() => {
        if (this.cache.get(device) === pending) {
          this.cache.delete(device);
        }
      });
    }
    return currentRows(snapshot);
  }

  private async refresh(device: string, snapshot: Snapshot): Promise<void> {
    // Flush local replies before starting even the SSH processes.
    await yieldToBroker(undefined, { signal: this.abort.signal });
    this.reload();
    const { device: self, otherDevices } = this.config;
    if (
      self === undefined ||
      !otherDevices.includes(device) ||
      this.cache.get(device) !== snapshot
    ) {
      return;
    }
    const passive = this.config.passiveDevices?.includes(device) === true;
    const result = await listDeviceLeads(device, self, this.abort.signal, passive).catch(
      () => undefined,
    );
    this.reload();
    if (this.abort.signal.aborted || this.cache.get(device) !== snapshot) {
      return;
    }
    const rows = result?.flatMap(lead) ?? [];
    // A one-way connection still needs the normal refresh cadence while there
    // are visible leads. Once empty, or after bounded offline retries, stay
    // silent until the passive device pushes active work.
    const retryMs =
      passive && rows.length === 0
        ? passiveRetryMs(result !== undefined, snapshot.retryMs)
        : LEAD_REFRESH_MS;
    this.cache.set(device, { rows, refreshed: Date.now(), pending: false, retryMs });
    if (
      Date.now() - snapshot.refreshed < 2 * LEAD_REFRESH_MS &&
      JSON.stringify(snapshot.rows) === JSON.stringify(rows)
    ) {
      return;
    }
    this.notify(device, [...snapshot.rows, ...rows]);
  }

  private notify(device: string, changed: readonly RemoteLead[]): void {
    for (const peer of this.peers.values()) {
      const local = peer.lead?.signals;
      if (
        local &&
        peer.lead?.devices.includes(device) === true &&
        reachable(peer) &&
        changed.some((row) => overlap(local, row.signals) !== undefined)
      ) {
        writeMessage(peer.socket, { type: "project_changed" });
      }
    }
  }
}
