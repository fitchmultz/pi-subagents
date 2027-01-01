import { createIntercomConfigReader, type IntercomConfig } from "../config.ts";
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
import { isAddressName, nonNegativeInteger } from "../validation.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";
import { BROKER_REGISTRATION_TIMEOUT_MS } from "./connection.ts";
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
  readonly failedAt?: number;
  readonly pending: boolean;
  readonly retryMs: number;
}
const HANDOFF_BACKOFF_MS = 2500;
const HANDOFF_DELAYS = [250, 1000, HANDOFF_BACKOFF_MS];
const PASSIVE_RETRY_MS = 60_000;
const MAX_BACKOFF_MS = 300_000;
const PUBLISHED = { type: "published", leadHandoff: 1 };
function currentRows(snapshot: Snapshot | undefined): readonly RemoteLead[] {
  return snapshot && Date.now() - snapshot.refreshed < 2 * LEAD_REFRESH_MS ? snapshot.rows : [];
}
function passiveRetryMs(previousRetryMs: number): number {
  if (previousRetryMs < PASSIVE_RETRY_MS) {
    return PASSIVE_RETRY_MS;
  }
  return previousRetryMs < MAX_BACKOFF_MS ? MAX_BACKOFF_MS : Number.POSITIVE_INFINITY;
}
interface Publication {
  readonly socket: Socket;
  rows: readonly RemoteLead[];
  pending: RemoteLead[];
  committed: boolean;
  lastHeardAt: number;
  deadline?: NodeJS.Timeout | undefined;
}

interface HeldPublication {
  readonly rows: readonly RemoteLead[];
  readonly until: number;
  readonly timer: NodeJS.Timeout;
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

function canonicalAlias(
  aliases: readonly string[] | undefined,
  target: string,
): string | undefined {
  const lowered = target.toLowerCase();
  return aliases?.find((alias) => alias.toLowerCase() === lowered);
}

function isPassive(config: IntercomConfig, target: string): boolean {
  return canonicalAlias(config.passiveDevices, target) !== undefined;
}

/** Shared across requesting mains. No polling or SSH on the session's prompt path. */
export class DeviceLeads {
  private readonly readConfig = createIntercomConfigReader();
  private config = this.readConfig();
  private readonly cache = new Map<string, Snapshot>();
  private readonly incoming = new Map<string, Publication>();
  private readonly heldPublications = new Map<string, HeldPublication>();
  private readonly outgoing = new Map<string, ReturnType<typeof publishDeviceLeads>>();
  private readonly lifetimes = new Set<Promise<void>>();
  private readonly retries = new Map<string, NodeJS.Timeout>();
  private readonly backoff = new Map<string, { at: number; delay: number }>();
  private readonly targets = new Set<string>();
  private scheduled?: NodeJS.Immediate | undefined;
  private readonly abort = new AbortController();
  private readonly peers: ReadonlyMap<string, ParkablePeer>;
  private readonly exportPending: (() => boolean) | undefined;

  constructor(peers: ReadonlyMap<string, ParkablePeer>, exportPending?: () => boolean) {
    this.peers = peers;
    this.exportPending = exportPending;
  }

  stop(): void {
    this.abort.abort();
    clearImmediate(this.scheduled);
    for (const publication of this.incoming.values()) {
      clearTimeout(publication.deadline);
    }
    this.incoming.clear();
    for (const publication of this.heldPublications.values()) {
      clearTimeout(publication.timer);
    }
    this.heldPublications.clear();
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

  async [Symbol.asyncDispose](): Promise<void> {
    this.stop();
    await Promise.all(this.lifetimes);
  }

  handoff(until: number): void {
    this.reload();
    const origin = this.config.device;
    if (origin === undefined || this.outgoing.size === 0) {
      return;
    }
    const { frames } = this.publicationFrames(origin);
    if (frames.length > 1) {
      for (const stream of this.outgoing.values()) {
        stream.handoff(until, frames);
      }
      this.outgoing.clear();
    }
  }

  private track(lifetime: Promise<void>): void {
    this.lifetimes.add(lifetime);
    const release = () => this.lifetimes.delete(lifetime);
    void lifetime.then(release, release);
  }

  changed(): void {
    this.schedulePublication(true);
  }
  bootstrap(origin: string): void {
    this.schedulePublication(false, origin.toLowerCase());
  }

  /** A running broker follows profile edits without keeping old streams or
   * letting a queued lookup contact an alias that was just removed. */
  private reload(): void {
    const previous = this.config;
    const next = this.readConfig();
    if (next === previous) {
      return;
    }
    this.config = next;
    for (const target of previous.otherDevices) {
      const removed = next.device !== previous.device || !next.otherDevices.includes(target);
      if (removed || isPassive(previous, target) !== isPassive(next, target)) {
        this.removeIncoming(target);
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

  private removeIncoming(device: string): void {
    const live = this.incoming.get(device);
    // A new stream can still be committing while readers have seen a pulled snapshot.
    const held = this.takeHeldPublication(device);
    const rows = [
      ...(this.cache.get(device)?.rows ?? []),
      ...(live?.rows ?? []),
      ...(held?.rows ?? []),
    ];
    this.cache.delete(device);
    if (live) {
      clearTimeout(live.deadline);
      this.incoming.delete(device);
      live.socket.destroy();
    }
    this.notify(device, rows);
  }

  private waitingForRetry(target: string): boolean {
    return this.retries.has(target) || Date.now() < (this.backoff.get(target)?.at ?? 0);
  }

  private schedulePublication(changed: boolean, subscriber?: string): void {
    this.reload();
    if (this.exportPending?.() === true) {
      return;
    }
    const { device, publishLeads, otherDevices } = this.config;
    if (device === undefined || publishLeads !== true || this.abort.signal.aborted) {
      return;
    }
    for (const target of otherDevices) {
      if (subscriber !== undefined && subscriber !== target.toLowerCase()) {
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
    if (current === undefined) {
      this.track(stream.closed);
    }
    this.outgoing.set(device, stream);
    stream.update(frames);
  }

  private acceptedOrigin(socket: Socket, origin: string, commit: boolean): string | undefined {
    let device = canonicalAlias(this.config.otherDevices, origin);
    if (commit || device === undefined || this.incoming.get(device)?.socket !== socket) {
      this.reload();
      device = canonicalAlias(this.config.otherDevices, origin);
    }
    if (!writableSocket(socket) || device === undefined || !isPassive(this.config, device)) {
      return undefined;
    }
    return device;
  }

  private takeHeldPublication(device: string): HeldPublication | undefined {
    const held = this.heldPublications.get(device);
    if (held) {
      clearTimeout(held.timer);
      this.heldPublications.delete(device);
    }
    return held;
  }

  private expireHeldPublication(device: string): void {
    const held = this.takeHeldPublication(device);
    if (held) {
      this.notify(device, held.rows);
    }
  }

  private holdPublication(device: string, publication: Publication, budget: unknown): void {
    if (
      !nonNegativeInteger(budget) ||
      budget === 0 ||
      !publication.committed ||
      publication.rows.length === 0
    ) {
      return;
    }
    const duration = Math.min(budget, BROKER_REGISTRATION_TIMEOUT_MS);
    this.heldPublications.set(device, {
      rows: publication.rows,
      until: Date.now() + duration,
      timer: setTimeout(() => this.expireHeldPublication(device), duration).unref(),
    });
    // The closing stream and an uncommitted successor must not extend the hold.
    publication.rows = [];
    publication.pending = [];
  }

  private receiveControl(device: string, socket: Socket, msg: UnknownRecord): boolean {
    if (msg["pong"] !== true && msg["ping"] !== true) {
      return false;
    }
    const current = this.incoming.get(device);
    if (current?.socket === socket) {
      heard(current);
      if (msg["pong"] === true && msg["handoffMs"] !== undefined) {
        this.holdPublication(device, current, msg["handoffMs"]);
      }
      if (msg["ping"] === true) {
        writeMessage(socket, PUBLISHED);
      }
    }
    return true;
  }

  /** A row per frame preserves large inventories. Publish only complete snapshots,
   * and let only the current connection withdraw one on EOF. */
  receive(socket: Socket, msg: UnknownRecord): void {
    const { origin, row } = msg;
    const device =
      msg["version"] === 1 && isAddressName(origin)
        ? this.acceptedOrigin(socket, origin, row === undefined)
        : undefined;
    if (device === undefined) {
      if (writableSocket(socket)) {
        socket.end();
      }
      return;
    }
    if (this.receiveControl(device, socket, msg)) {
      return;
    }
    if (row !== undefined) {
      const normalized = normalizeSessionInfo(row);
      const [item] = normalized ? lead(normalized) : [];
      if (!item) {
        socket.destroy();
        return;
      }
      this.publication(device, socket).pending.push(item);
      socket.setTimeout(0);
      return;
    }
    const publication = this.publication(device, socket);
    socket.setTimeout(0);
    heard(publication);
    const previous = this.takeHeldPublication(device)?.rows ?? publication.rows;
    publication.rows = publication.pending;
    publication.pending = [];
    publication.committed = true;
    if (publication.rows.length === 0) {
      this.cache.set(device, {
        rows: [],
        refreshed: Date.now(),
        pending: false,
        retryMs: Number.POSITIVE_INFINITY,
      });
    } else {
      this.cache.delete(device);
    }
    if (JSON.stringify(previous) !== JSON.stringify(publication.rows)) {
      this.notify(device, [...previous, ...publication.rows]);
    }
    writeMessage(socket, PUBLISHED);
  }

  private publication(origin: string, socket: Socket): Publication {
    const previous = this.incoming.get(origin);
    if (previous?.socket === socket) {
      return previous;
    }
    clearTimeout(previous?.deadline);
    previous?.socket.destroy();
    const rows = previous?.rows ?? currentRows(this.cache.get(origin));
    const publication: Publication = {
      socket,
      rows,
      pending: [],
      committed: false,
      lastHeardAt: Date.now(),
    };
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
      if (canonicalAlias(local.devices, device) === undefined) {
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
    const held = this.heldPublications.get(device);
    if (held) {
      if (held.until > Date.now()) {
        return held.rows;
      }
      this.expireHeldPublication(device);
    }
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
    const age = Date.now() - (snapshot.failedAt ?? snapshot.refreshed);
    if (!snapshot.pending && age >= snapshot.retryMs) {
      const pending = { ...snapshot, pending: true };
      this.cache.set(device, pending);
      this.track(
        this.refresh(device, pending).catch(() => {
          if (this.cache.get(device) === pending) {
            this.cache.delete(device);
          }
        }),
      );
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
    const passive = isPassive(this.config, device);
    const result = await listDeviceLeads(device, self, this.abort.signal, passive).catch(
      () => undefined,
    );
    this.reload();
    if (this.abort.signal.aborted || this.cache.get(device) !== snapshot) {
      return;
    }
    const now = Date.now();
    if (result === undefined) {
      // An unavailable pull changes the retry schedule, not what was confirmed.
      // Keep prior positives only for the rest of their original lifetime.
      this.cache.set(device, {
        ...snapshot,
        rows: currentRows(snapshot),
        failedAt: now,
        pending: false,
        retryMs: passive ? passiveRetryMs(snapshot.retryMs) : LEAD_REFRESH_MS,
      });
      return;
    }
    const rows = result.flatMap(lead);
    // A complete empty answer parks a passive device until it pushes active work.
    const retryMs = passive && rows.length === 0 ? Number.POSITIVE_INFINITY : LEAD_REFRESH_MS;
    this.cache.set(device, { rows, refreshed: now, pending: false, retryMs });
    if (
      now - snapshot.refreshed < 2 * LEAD_REFRESH_MS &&
      JSON.stringify(snapshot.rows) === JSON.stringify(rows)
    ) {
      return;
    }
    this.notify(device, [...snapshot.rows, ...rows]);
  }

  private notify(device: string, changed: readonly RemoteLead[]): void {
    if (changed.length === 0) {
      return;
    }
    for (const peer of this.peers.values()) {
      const local = peer.lead?.signals;
      if (
        local &&
        canonicalAlias(peer.lead?.devices, device) !== undefined &&
        reachable(peer) &&
        changed.some((row) => overlap(local, row.signals) !== undefined)
      ) {
        writeMessage(peer.socket, { type: "project_changed" });
      }
    }
  }
}
