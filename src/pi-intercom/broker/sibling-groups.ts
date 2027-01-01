import { sessionBusyState, type SessionInfo } from "../types.ts";
import { encodeFrame, reachable } from "./framing.ts";
import type { ParkablePeer } from "./parked.ts";

interface Group {
  readonly members: Map<string, ParkablePeer>;
  readonly watching: Set<string>;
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
function activeSibling(peer: ParkablePeer): SessionInfo {
  const { id, cwd, model, name, workingOn } = peer.info;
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
      group = { members: new Map(), watching: new Set(), revision: 0 };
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

  add(peer: ParkablePeer): void {
    const { id, parentSessionId } = peer.info;
    const group = this.group(peer.info);
    group.members.set(id, peer);
    group.watching.delete(id);
    if (parentSessionId !== undefined) {
      group.revision++;
      if (active(peer)) {
        this.invalidate(group, id);
      }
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
      if (active(peer)) {
        this.invalidate(group, info.id);
      }
    }
  }

  presence(peer: ParkablePeer, next: SessionInfo): void {
    const { info } = peer;
    if (info.parentSessionId === undefined) {
      return;
    }
    const renamed = info.name !== next.name || info.workingOn !== next.workingOn;
    if (!renamed && info.status === next.status) {
      return;
    }
    const group = this.group(info);
    group.revision++;
    if (peer.parked !== undefined) {
      return;
    }
    const busy = sessionBusyState(info) === "busy";
    const nextBusy = sessionBusyState(next) === "busy";
    if (busy !== nextBusy || (busy && renamed)) {
      this.invalidate(group, info.id);
    }
  }

  parkingChanged(peer: ParkablePeer, wasParked: boolean): void {
    const { info } = peer;
    if (
      info.parentSessionId !== undefined &&
      wasParked !== (peer.parked !== undefined) &&
      sessionBusyState(info) === "busy"
    ) {
      this.invalidate(this.group(info), info.id);
    }
  }

  watch(info: SessionInfo): void {
    this.group(info).watching.add(info.id);
  }

  activeSiblings(info: SessionInfo): SessionInfo[] {
    const rows: SessionInfo[] = [];
    for (const peer of this.group(info).members.values()) {
      if (peer.info.id !== info.id && active(peer)) {
        rows.push(activeSibling(peer));
      }
    }
    return rows;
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
