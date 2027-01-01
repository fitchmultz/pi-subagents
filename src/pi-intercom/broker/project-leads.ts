import type { SessionInfo } from "../types.ts";
import { isAddressName, isUnknownArray, safeLabel } from "../validation.ts";
import {
  equalLeadLists,
  equalLeadSignals,
  fitLeadSignals,
  isLeadSignals,
  overlap,
  workReferences,
  type LeadSignals,
} from "../lead-signals.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import { intercomMessageSizeBytes, writeMessage } from "./framing.ts";
import { reachable, type ActiveLead, type ParkablePeer } from "./parked.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";
import type { DeviceLeads } from "./device-leads.ts";
import { RosterJournal, type RosterListing } from "./roster-journal.ts";

type Peers = ReadonlyMap<string, ParkablePeer>;

type LeadPresence = {
  readonly info: Pick<SessionInfo, "gitRepo" | "projectId" | "machineKey">;
  readonly lead?: Pick<ActiveLead, "signals"> | undefined;
};

function isMain(info: SessionInfo): boolean {
  return (
    info.incarnation !== undefined &&
    info.parentSessionId === undefined &&
    !info.nativeSender &&
    !info.durableMailbox
  );
}

export function isRemoteReader(info: SessionInfo): boolean {
  return (
    info.model === REMOTE_CLI_MODEL &&
    info.parentSessionId === undefined &&
    info.incarnation === undefined
  );
}

function signals(info: SessionInfo, request?: LeadSignals): LeadSignals | undefined {
  if (!request) {
    return;
  }
  const extra = workReferences(`${info.gitBranch ?? ""}\n${info.workingOn ?? ""}`, true);
  // Keep branch and claim references ahead of any inventory cropped for export.
  const refs = [...extra.refs, ...request.refs];
  const dependencies = [...extra.dependencies, ...request.dependencies];
  return request.repo === undefined &&
    refs.length === 0 &&
    dependencies.length === 0 &&
    !extra.hints
    ? undefined
    : { repo: request.repo, refs, dependencies, hints: extra.hints };
}

function match(a: LeadPresence, b: LeadPresence): string | undefined {
  if (!a.lead || !b.lead) {
    return;
  }
  if (
    a.info.gitRepo !== undefined &&
    b.info.gitRepo !== undefined &&
    a.info.projectId !== undefined &&
    a.info.projectId === b.info.projectId &&
    a.info.machineKey === b.info.machineKey
  ) {
    return "local";
  }
  return a.lead.signals && b.lead.signals ? overlap(a.lead.signals, b.lead.signals) : undefined;
}

export function matchesRecoveringLead(from: ParkablePeer, peer: LeadPresence): boolean {
  return isRemoteReader(from.info)
    ? peer.lead?.signals !== undefined
    : match(from, peer) !== undefined;
}

function referencesChanged(previous: SessionInfo, next: SessionInfo): boolean {
  return previous.gitBranch !== next.gitBranch || previous.workingOn !== next.workingOn;
}

const dirty = new WeakSet<ParkablePeer>();
const projectReaders = new WeakSet<ParkablePeer>();

/** Local and device changes share one invalidation until the next successful list. */
export function markProjectChanged(peer: ParkablePeer): void {
  if (!dirty.has(peer) && reachable(peer)) {
    dirty.add(peer);
    writeMessage(peer.socket, { type: "project_changed" });
  }
}

export function projectRead(peer: ParkablePeer): void {
  dirty.delete(peer);
  projectReaders.add(peer);
}

function equalPaths(
  a: ActiveLead["paths"] | undefined,
  b: ActiveLead["paths"] | undefined,
): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a !== "pending" &&
      b !== "pending" &&
      equalLeadLists(a, b))
  );
}

function sameMatching(a: LeadPresence | undefined, b: LeadPresence | undefined): boolean {
  return (
    a === b ||
    (a !== undefined &&
      b !== undefined &&
      a.info.projectId === b.info.projectId &&
      a.info.machineKey === b.info.machineKey &&
      (a.info.gitRepo !== undefined) === (b.info.gitRepo !== undefined) &&
      equalLeadSignals(a.lead?.signals, b.lead?.signals))
  );
}

function matchInputs(peer: ParkablePeer): LeadPresence {
  const { projectId, machineKey, gitRepo } = peer.info;
  return { info: { projectId, machineKey, gitRepo }, lead: { signals: peer.lead?.signals } };
}

type LeadRow = SessionInfo &
  (
    | { readonly leadPaths: ActiveLead["paths"] }
    | { readonly leadMatch: string; readonly leadPaths: readonly string[] }
  );

function localLeadRow(from: ParkablePeer, peer: ParkablePeer): LeadRow | undefined {
  if (peer.info.id === from.info.id || peer.lead === undefined || !reachable(peer)) {
    return;
  }
  const leadMatch = match(from, peer);
  const { id, name, cwd, model, gitBranch, workingOn } = peer.info;
  if (leadMatch === "local") {
    return { id, name, cwd, model, gitBranch, workingOn, leadPaths: peer.lead.paths };
  }
  if (leadMatch !== undefined) {
    return { id, name, cwd: ".", model: "pi", leadMatch, leadPaths: [] };
  }
  return;
}

function localLeadRows(peers: Peers, from: ParkablePeer): SessionInfo[] {
  if (from.lead === undefined) {
    return [];
  }
  const rows: SessionInfo[] = [];
  for (const peer of peers.values()) {
    const row = localLeadRow(from, peer);
    if (row !== undefined) {
      rows.push(row);
    }
  }
  return rows;
}

type LeadChange = { readonly id: string; readonly before: LeadPresence | undefined };

function localDetailsChanged(previous?: ParkablePeer, next?: ParkablePeer): boolean {
  return (
    previous === undefined ||
    next === undefined ||
    referencesChanged(previous.info, next.info) ||
    previous.info.cwd !== next.info.cwd ||
    previous.info.model !== next.info.model ||
    !equalPaths(previous.lead?.paths, next.lead?.paths)
  );
}

function projectReaderChanged(
  previous: ParkablePeer | undefined,
  next: ParkablePeer | undefined,
  audienceChanged: boolean,
): void {
  // The first publication is followed by the first read on the same socket.
  if (
    previous !== undefined &&
    next !== undefined &&
    projectReaders.has(previous) &&
    (audienceChanged ||
      referencesChanged(previous.info, next.info) ||
      !equalLeadLists(previous.lead?.devices ?? [], next.lead?.devices ?? []))
  ) {
    markProjectChanged(previous);
  }
}

/** Retain prior match inputs, not a list for each reader, so departures can remove just the old match. */
export class ProjectRoster {
  private readonly active = new Set<string>();
  private readonly journal = new RosterJournal<LeadChange>();
  private readonly viewChanged = new WeakMap<ParkablePeer, number>();
  private readonly peers: Peers;

  constructor(peers: Peers) {
    this.peers = peers;
  }

  changed(previous: ParkablePeer | undefined, next: ParkablePeer | undefined): void {
    const owner = next ?? previous;
    if (owner === undefined) {
      return;
    }
    const { id } = owner.info;
    const before = this.priorMatch(id, previous);
    const after = this.currentMatch(next);
    if (before === undefined && after === undefined) {
      return;
    }
    const nameChanged = previous?.info.name !== next?.info.name;
    const detailChanged = localDetailsChanged(previous, next);
    const audienceChanged = !sameMatching(before, after);
    projectReaderChanged(previous, next, audienceChanged);
    if (!audienceChanged && !nameChanged && !detailChanged) {
      return;
    }
    if (after === undefined) {
      this.active.delete(id);
    } else {
      this.active.add(id);
    }
    const revision = this.journal.record({ id, before }, this.active.size);
    // The reader itself may now match an arbitrary different set of peers.
    if (audienceChanged && previous !== undefined && next !== undefined) {
      this.viewChanged.set(previous, revision);
    }
    this.notify(id, before, after, nameChanged, detailChanged);
  }

  private priorMatch(id: string, peer: ParkablePeer | undefined): LeadPresence | undefined {
    return peer !== undefined && this.active.has(id) ? matchInputs(peer) : undefined;
  }

  private currentMatch(peer: ParkablePeer | undefined): LeadPresence | undefined {
    return peer?.lead !== undefined && reachable(peer) ? matchInputs(peer) : undefined;
  }

  private notify(
    id: string,
    before: LeadPresence | undefined,
    after: LeadPresence | undefined,
    nameChanged: boolean,
    detailChanged: boolean,
  ): void {
    for (const idOfReader of this.active) {
      if (idOfReader === id) {
        continue;
      }
      const reader = this.peers.get(idOfReader);
      if (!reader || dirty.has(reader)) {
        continue;
      }
      const oldMatch = before && match(reader, before);
      const newMatch = after && match(reader, after);
      if (
        oldMatch !== newMatch ||
        (newMatch !== undefined && (nameChanged || (newMatch === "local" && detailChanged)))
      ) {
        markProjectChanged(reader);
      }
    }
  }

  roster(from: ParkablePeer, revision: number | undefined): RosterListing {
    const changes =
      revision !== undefined && revision >= (this.viewChanged.get(from) ?? 0)
        ? this.journal.since(revision)
        : undefined;
    const rows: Array<SessionInfo | string> = [];
    if (changes === undefined) {
      for (const id of this.active) {
        const row = this.row(from, id);
        if (row !== undefined) {
          rows.push(row);
        }
      }
    } else {
      const visited = new Set<string>();
      for (const { id, before } of changes) {
        if (id === from.info.id || visited.has(id)) {
          continue;
        }
        visited.add(id);
        const row = this.row(from, id);
        if (row !== undefined) {
          rows.push(row);
        } else if (before && match(from, before) !== undefined) {
          rows.push(id);
        }
      }
    }
    return { rows, version: { revision: this.journal.revision, delta: changes !== undefined } };
  }

  private row(from: ParkablePeer, id: string): SessionInfo | undefined {
    const peer = this.peers.get(id);
    return peer && localLeadRow(from, peer);
  }
}

/** The SSH reader gets only local activity, never paths, claims, or remote discoveries. */
export function exportLeads(peers: Peers, overhead: number): SessionInfo[] {
  const rows: SessionInfo[] = [];
  for (const peer of peers.values()) {
    // Unregister can precede transport EOF. A parked lead belongs to its next connection.
    if (peer.lead?.signals && peer.parked?.kind !== "parked" && reachable(peer)) {
      const { id, name } = peer.info;
      const row = { id, name, cwd: ".", model: "pi", leadSignals: peer.lead.signals };
      const fitted = fitLeadSignals(row.leadSignals, overhead + intercomMessageSizeBytes(row));
      if (fitted) {
        row.leadSignals = fitted;
        rows.push(row);
      }
    }
  }
  return rows;
}

export function projectLeads(
  peers: Peers,
  from: ParkablePeer,
  devices: DeviceLeads,
  overhead: number,
  publishTo?: unknown,
): SessionInfo[] {
  if (isRemoteReader(from.info)) {
    // A newly started receiver can bootstrap a publisher that missed its startup.
    if (isAddressName(publishTo)) {
      devices.bootstrap(publishTo);
    }
    return exportLeads(peers, overhead);
  }
  return from.lead === undefined ? [] : [...localLeadRows(peers, from), ...devices.matches(from)];
}

export function publishedProjectLead(
  info: SessionInfo,
  msg: UnknownRecord,
): ActiveLead | undefined {
  const paths = msg["leadPaths"];
  if (
    !isMain(info) ||
    (paths !== "pending" && !(isUnknownArray(paths) && paths.every(safeLabel)))
  ) {
    return;
  }
  const request = isLeadSignals(msg["leadSignals"]) ? msg["leadSignals"] : undefined;
  const devices =
    isUnknownArray(msg["leadDevices"]) && msg["leadDevices"].every(isAddressName)
      ? msg["leadDevices"]
      : [];
  return { paths, request, devices, signals: signals(info, request) };
}

export function updateProjectLead(
  peer: ParkablePeer,
  next: SessionInfo,
  msg: UnknownRecord,
): ActiveLead | undefined {
  if (!isMain(next)) {
    return;
  }
  const previous = peer.info;
  let lead = peer.lead;
  if (msg["leadPaths"] !== undefined) {
    lead = publishedProjectLead(next, msg);
  } else if (previous.projectId !== next.projectId || previous.machineKey !== next.machineKey) {
    lead = undefined;
  } else if (lead && referencesChanged(previous, next)) {
    lead = { ...lead, signals: signals(next, lead.request) };
  }
  const prior = peer.lead;
  if (
    prior !== undefined &&
    lead !== undefined &&
    equalPaths(prior.paths, lead.paths) &&
    equalLeadLists(prior.devices, lead.devices) &&
    equalLeadSignals(prior.request, lead.request) &&
    equalLeadSignals(prior.signals, lead.signals)
  ) {
    return prior;
  }
  return lead;
}
