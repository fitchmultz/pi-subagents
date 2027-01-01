import type { Socket } from "node:net";
import type { SessionInfo } from "../types.ts";
import { nativePeerId, resolveSessionAddress } from "../session-targets.ts";
import { safeLabel } from "../validation.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";
import { encodeFrame, reachable } from "./framing.ts";

export interface BrokerTarget {
  readonly to: string;
  readonly exact?: true;
}

export function parseBrokerTarget({ to, toId, exact }: UnknownRecord): BrokerTarget | undefined {
  if (to === undefined && safeLabel(toId)) {
    return { to: toId, exact: true };
  }
  if (toId === undefined && exact === undefined && safeLabel(to)) {
    return { to };
  }
  return;
}

export type SessionScope = Pick<SessionInfo, "id" | "rootSessionId" | "parentSessionId">;

export function matchesParkedMain(candidate: SessionScope, child: SessionScope): boolean {
  if (candidate.parentSessionId !== undefined) {
    return false;
  }
  const candidateRoot = candidate.rootSessionId ?? candidate.id;
  const { rootSessionId: root, parentSessionId: parent } = child;
  return (
    (root !== undefined && root !== "" && candidateRoot === root) ||
    (parent !== undefined && parent !== "" && (candidate.id === parent || candidateRoot === parent))
  );
}

export function canSeeSession(from: SessionScope, target: SessionScope): boolean {
  return (
    (from.rootSessionId ?? from.id) === (target.rootSessionId ?? target.id) ||
    (from.parentSessionId === undefined && target.parentSessionId === undefined)
  );
}

export class DepartureObservers<
  T extends { readonly info: SessionScope; readonly socket?: Socket | undefined },
> {
  private readonly observers = new Map<string, T>();

  register(peer: T, observing: boolean): void {
    if (observing) {
      this.observers.set(peer.info.id, peer);
    } else {
      this.observers.delete(peer.info.id);
    }
  }

  delete(id: string): void {
    this.observers.delete(id);
  }

  clear(): void {
    this.observers.clear();
  }

  broadcast(from: SessionScope, group?: ReadonlyMap<string, T>): void {
    const observers = this.observers;
    const recipients = group !== undefined && group.size < observers.size ? group : observers;
    let frame: Buffer | undefined;
    for (const [id, session] of recipients) {
      if (observers.has(id) && reachable(session) && canSeeSession(session.info, from)) {
        frame ??= encodeFrame(JSON.stringify({ type: "session_left", sessionId: from.id }));
        session.socket.write(frame);
      }
    }
  }
}

/** Offline parents are allowed, but neither form of an existing child's parent can join as a child. */
export class ParentReferences {
  private readonly counts = new Map<string, number>();

  add({ parentSessionId }: SessionScope): void {
    if (parentSessionId !== undefined) {
      for (const key of [parentSessionId, nativePeerId(parentSessionId)]) {
        this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
      }
    }
  }

  delete({ parentSessionId }: SessionScope): void {
    if (parentSessionId !== undefined) {
      for (const key of [parentSessionId, nativePeerId(parentSessionId)]) {
        const count = this.counts.get(key) ?? 0;
        if (count > 1) {
          this.counts.set(key, count - 1);
        } else {
          this.counts.delete(key);
        }
      }
    }
  }

  clear(): void {
    this.counts.clear();
  }

  assertMainParent(
    { id, parentSessionId }: SessionScope,
    sessions: ReadonlyMap<string, { readonly info: SessionScope }>,
  ): void {
    if (parentSessionId === undefined) {
      return;
    }
    const parent = sessions.get(nativePeerId(parentSessionId)) ?? sessions.get(parentSessionId);
    if (
      this.counts.has(id) ||
      (parent !== undefined &&
        (parent.info.parentSessionId !== undefined ||
          (parent.info.rootSessionId ?? parent.info.id) !== parentSessionId))
    ) {
      throw new Error("Nested child sessions are not supported.");
    }
  }
}

/** Preserve literal ID precedence before resolving convenience targets among visible peers. */
export function findSessions<T extends { readonly info: SessionInfo }>(
  sessions: ReadonlyMap<string, T>,
  nameOrId: string,
  fromId: string,
  exact = false,
): T[] {
  const from = sessions.get(fromId);
  if (!from) {
    return [];
  }
  const byId = sessions.get(nameOrId);
  if (byId && canSeeSession(from.info, byId.info)) {
    return [byId];
  }
  if (exact) {
    return [];
  }
  const visible = [];
  for (const session of sessions.values()) {
    if (canSeeSession(from.info, session.info)) {
      const { id, name } = session.info;
      visible.push({ id, name, session });
    }
  }
  if (from.info.nativeSender) {
    // A resolved relay ID must not become another peer's alias if the recipient leaves.
    const lowerId = nameOrId.toLowerCase();
    return visible.filter(({ id }) => id.toLowerCase() === lowerId).map(({ session }) => session);
  }
  const { status, matches } = resolveSessionAddress(visible, nameOrId);
  return status === "found" || status === "ambiguous" ? matches.map(({ session }) => session) : [];
}
