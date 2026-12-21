import type { SessionInfo } from "../types.ts";
import { isUnknownArray, safeLabel } from "../validation.ts";
import { writeMessage } from "./framing.ts";
import { reachable, type ParkablePeer } from "./parked.ts";

type Peers = ReadonlyMap<string, ParkablePeer>;

function nativeProject(info: SessionInfo): string | undefined {
  return info.gitRepo !== undefined &&
    info.incarnation !== undefined &&
    info.parentSessionId === undefined &&
    !info.nativeSender &&
    !info.durableMailbox
    ? info.projectId
    : undefined;
}

/** Only sessions that opted in via a private active-presence patch understand this frame. */
export function projectChanged(peers: Peers, from: SessionInfo): void {
  const project = nativeProject(from);
  if (project === undefined) {
    return;
  }
  for (const peer of peers.values()) {
    if (
      peer.info.id !== from.id &&
      peer.leadPaths !== undefined &&
      nativeProject(peer.info) === project &&
      reachable(peer)
    ) {
      writeMessage(peer.socket, { type: "project_changed" });
    }
  }
}

export function projectLeads(peers: Peers, from: ParkablePeer): SessionInfo[] {
  const project = nativeProject(from.info);
  if (project === undefined || from.leadPaths === undefined) {
    return [];
  }
  const rows: SessionInfo[] = [];
  for (const peer of peers.values()) {
    if (
      peer !== from &&
      peer.leadPaths !== undefined &&
      nativeProject(peer.info) === project &&
      reachable(peer)
    ) {
      const { id, name, cwd, model, gitBranch, workingOn } = peer.info;
      const row = { id, name, cwd, model, gitBranch, workingOn, leadPaths: peer.leadPaths };
      rows.push(row);
    }
  }
  return rows;
}

function displayChanged(previous: SessionInfo, next: SessionInfo): boolean {
  return (
    previous.name !== next.name ||
    previous.gitBranch !== next.gitBranch ||
    previous.workingOn !== next.workingOn
  );
}

export function updateProjectLead(
  peers: Peers,
  peer: ParkablePeer,
  next: SessionInfo,
  paths: unknown,
): ParkablePeer["leadPaths"] {
  const previous = peer.info;
  let active = peer.leadPaths;
  if (active !== undefined && previous.projectId !== next.projectId) {
    projectChanged(peers, previous);
    active = undefined;
  }
  if (paths === null) {
    active = undefined;
  } else if (paths === "pending" || (isUnknownArray(paths) && paths.every(safeLabel))) {
    active = paths;
  } else if (active === undefined || !displayChanged(previous, next)) {
    return active;
  }
  projectChanged(peers, next);
  return active;
}
