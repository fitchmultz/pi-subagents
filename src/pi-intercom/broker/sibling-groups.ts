import { sessionBusyState, type SessionInfo } from "../types.ts";
import { encodeFrame, reachable } from "./framing.ts";
import type { ParkablePeer } from "./parked.ts";
import { RosterJournal, type RosterListing } from "./roster-journal.ts";

interface Group {
  readonly members: Map<string, ParkablePeer>;
  readonly watching: Set<string>;
  readonly active: Map<string, SessionInfo>;
  readonly changes: RosterJournal<string>;
  revision: number;
}

const EMPTY_GROUP: ReadonlyMap<string, ParkablePeer> = new Map();
const SIBLINGS_CHANGED_FRAME = encodeFrame(JSON.stringify({ type: "siblings_changed" }));

function root(info: SessionInfo): string {
  return info.rootSessionId ?? info.id;
}

function active(peer: ParkablePeer): boolean {
  return (
    peer.info.parentSessionId !== undefined &&
    peer.parked === undefined &&
    sessionBusyState(peer.info) === "busy"
  );
}

/** Active sibling notices only render id, name and workingOn; keep wire rows compact without fabricating mandatory SessionInfo fields. */
function activeSibling(info: SessionInfo): SessionInfo {
  const { id, cwd, model, name, workingOn } = info;
  return {
    id,
    cwd,
    model,
    ...(name !== undefined ? { name } : {}),
    ...(workingOn !== undefined ? { workingOn } : {}),
  };
}

/** A successful read arms one invalidation for each child, until its next read. */
export class SiblingGroups {
  private readonly groups = new Map<string, Group>();

  private group(info: SessionInfo): Group {
    const key = root(info);
    let group = this.groups.get(key);
    if (!group) {
      group = {
        members: new Map(),
        watching: new Set(),
        active: new Map(),
        changes: new RosterJournal(),
        revision: 0,
      };
      this.groups.set(key, group);
    }
    return group;
  }

  private invalidate(group: Group, id: string): void {
    for (const watcher of group.watching) {
      if (watcher === id) {
        continue;
      }
      group.watching.delete(watcher);
      const peer = group.members.get(watcher);
      if (reachable(peer)) {
        peer.socket.write(SIBLINGS_CHANGED_FRAME);
      }
    }
  }

  private activeChanged(group: Group, id: string, next?: SessionInfo): void {
    const before = group.active.get(id);
    if (
      before?.name === next?.name &&
      before?.workingOn === next?.workingOn &&
      before?.cwd === next?.cwd &&
      before?.model === next?.model
    ) {
      return;
    }
    if (next === undefined) {
      group.active.delete(id);
    } else {
      group.active.set(id, next);
    }
    group.changes.record(id, group.active.size);
    this.invalidate(group, id);
  }

  add(peer: ParkablePeer): void {
    const { id, parentSessionId } = peer.info;
    const group = this.group(peer.info);
    group.members.set(id, peer);
    group.watching.delete(id);
    if (parentSessionId !== undefined) {
      group.revision++;
      this.activeChanged(group, id, active(peer) ? activeSibling(peer.info) : undefined);
    }
  }

  unwatch(info: SessionInfo): void {
    this.group(info).watching.delete(info.id);
  }

  remove(peer: ParkablePeer): void {
    const { info } = peer;
    const group = this.group(info);
    group.members.delete(info.id);
    group.watching.delete(info.id);
    if (group.members.size === 0) {
      this.groups.delete(root(info));
    } else if (info.parentSessionId !== undefined) {
      group.revision++;
      this.activeChanged(group, info.id);
    }
  }

  presence(peer: ParkablePeer, next: SessionInfo): void {
    const { info } = peer;
    if (info.parentSessionId === undefined) {
      return;
    }
    const renamed = info.name !== next.name || info.workingOn !== next.workingOn;
    const statusChanged = info.status !== next.status;
    if (renamed || statusChanged) {
      this.group(info).revision++;
    }
    if (
      peer.parked === undefined &&
      (renamed || statusChanged || info.cwd !== next.cwd || info.model !== next.model)
    ) {
      this.activeChanged(
        this.group(info),
        info.id,
        sessionBusyState(next) === "busy" ? activeSibling(next) : undefined,
      );
    }
  }

  parkingChanged(peer: ParkablePeer, wasParked: boolean): void {
    const { info } = peer;
    if (
      info.parentSessionId !== undefined &&
      wasParked !== (peer.parked !== undefined) &&
      sessionBusyState(info) === "busy"
    ) {
      this.activeChanged(this.group(info), info.id, active(peer) ? activeSibling(info) : undefined);
    }
  }

  watch(info: SessionInfo): void {
    this.group(info).watching.add(info.id);
  }

  activeSiblings(info: SessionInfo): SessionInfo[] {
    const rows: SessionInfo[] = [];
    for (const peer of this.group(info).members.values()) {
      if (peer.info.id !== info.id && active(peer)) {
        rows.push(activeSibling(peer.info));
      }
    }
    return rows;
  }

  roster(info: SessionInfo, revision: number | undefined): RosterListing {
    const group = this.group(info);
    const ids = group.changes.since(revision);
    const version = { revision: group.changes.revision, delta: ids !== undefined };
    if (ids === undefined) {
      return { rows: this.activeSiblings(info), version };
    }
    const rows: Array<SessionInfo | string> = [];
    for (const id of new Set(ids)) {
      if (id !== info.id) {
        rows.push(group.active.get(id) ?? id);
      }
    }
    return { rows, version };
  }

  members(info: SessionInfo): ReadonlyMap<string, ParkablePeer> {
    return this.groups.get(root(info))?.members ?? EMPTY_GROUP;
  }

  revision(info: SessionInfo): string {
    return String(this.group(info).revision);
  }

  clear(): void {
    this.groups.clear();
  }
}
