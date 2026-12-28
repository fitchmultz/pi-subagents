import { loadConfig } from "../config.ts";
import { setImmediate as yieldToBroker } from "node:timers/promises";
import { listDeviceLeads } from "../devices.ts";
import { isLeadSignals, LEAD_REFRESH_MS, overlap, type LeadSignals } from "../lead-signals.ts";
import type { SessionInfo } from "../types.ts";
import { writeMessage } from "./framing.ts";
import { reachable, type ParkablePeer } from "./parked.ts";

interface RemoteLead {
  readonly id: string;
  readonly name?: string | undefined;
  readonly signals: LeadSignals;
}
interface Snapshot {
  readonly rows: readonly RemoteLead[];
  readonly refreshed: number;
  readonly pending: boolean;
}

function lead(row: SessionInfo): RemoteLead[] {
  if (!("leadSignals" in row) || !isLeadSignals(row.leadSignals)) {
    return [];
  }
  return [{ id: row.id, name: row.name, signals: row.leadSignals }];
}

/** Shared across requesting mains. No polling or SSH on the session's prompt path. */
export class DeviceLeads {
  private readonly cache = new Map<string, Snapshot>();
  private readonly abort = new AbortController();
  private readonly peers: ReadonlyMap<string, ParkablePeer>;

  constructor(peers: ReadonlyMap<string, ParkablePeer>) {
    this.peers = peers;
  }

  stop(): void {
    this.abort.abort();
  }

  matches(local: LeadSignals, requested: readonly string[]): SessionInfo[] {
    const { device: self, otherDevices } = loadConfig();
    const matches: SessionInfo[] = [];
    if (self === undefined) {
      return matches;
    }
    for (const device of otherDevices) {
      // Only contact aliases configured by the broker owner and the requesting main.
      if (!requested.includes(device)) {
        continue;
      }
      for (const row of this.snapshot(device)) {
        const leadMatch = overlap(local, row.signals);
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
    const snapshot = this.cache.get(device) ?? { rows: [], refreshed: 0, pending: false };
    const age = Date.now() - snapshot.refreshed;
    if (!snapshot.pending && age >= LEAD_REFRESH_MS) {
      this.cache.set(device, { ...snapshot, pending: true });
      void this.refresh(device, snapshot).catch(() => {
        this.cache.set(device, { rows: [], refreshed: Date.now(), pending: false });
      });
    }
    return age < 2 * LEAD_REFRESH_MS ? snapshot.rows : [];
  }

  private async refresh(device: string, snapshot: Snapshot): Promise<void> {
    // Flush local replies before starting even the SSH processes.
    await yieldToBroker(undefined, { signal: this.abort.signal });
    const { device: self, otherDevices } = loadConfig();
    if (self === undefined || !otherDevices.includes(device)) {
      this.cache.set(device, { rows: [], refreshed: 0, pending: false });
      return;
    }
    const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(LEAD_REFRESH_MS)]);
    const rows = (await listDeviceLeads(device, self, signal)).flatMap(lead);
    this.cache.set(device, { rows, refreshed: Date.now(), pending: false });
    if (
      Date.now() - snapshot.refreshed < 2 * LEAD_REFRESH_MS &&
      JSON.stringify(snapshot.rows) === JSON.stringify(rows)
    ) {
      return;
    }
    const changed = [...snapshot.rows, ...rows];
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
