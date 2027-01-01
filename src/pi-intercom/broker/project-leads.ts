import type { SessionInfo } from "../types.ts";
import { isAddressName, isUnknownArray, safeLabel } from "../validation.ts";
import {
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

function isRemoteReader(info: SessionInfo): boolean {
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

/** Invalidate both sides of a changed match, including a lead leaving the project. */
export function projectChanged(peers: Peers, from: ParkablePeer, next?: ParkablePeer): void {
  for (const peer of peers.values()) {
    if (!peer.lead || !reachable(peer)) {
      continue;
    }
    if (
      peer === from
        ? next !== undefined &&
          (referencesChanged(peer.info, next.info) ||
            // Git presence can arrive before the signals used for matching.
            (next.lead !== undefined && peer.lead.signals?.repo !== next.lead.signals?.repo))
        : match(peer, from) !== undefined || (next !== undefined && match(peer, next) !== undefined)
    ) {
      writeMessage(peer.socket, { type: "project_changed" });
    }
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
  if (!from.lead) {
    return [];
  }
  const rows: SessionInfo[] = [];
  for (const peer of peers.values()) {
    if (peer === from || !peer.lead || !reachable(peer)) {
      continue;
    }
    const { id, name, cwd, model, gitBranch, workingOn } = peer.info;
    const leadMatch = match(from, peer);
    if (leadMatch === "local") {
      const row = { id, name, cwd, model, gitBranch, workingOn, leadPaths: peer.lead.paths };
      rows.push(row);
    } else if (leadMatch !== undefined) {
      const row = { id, name, cwd: ".", model: "pi", leadMatch, leadPaths: [] };
      rows.push(row);
    }
  }
  rows.push(...devices.matches(from));
  return rows;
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
  peers: Peers,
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
  } else if (previous.name === next.name) {
    return lead;
  }
  if (lead || peer.lead) {
    projectChanged(peers, peer, { ...peer, info: next, lead });
  }
  return lead;
}
