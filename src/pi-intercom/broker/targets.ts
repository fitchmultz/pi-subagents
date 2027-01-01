import type { SessionInfo } from "../types.ts";
import { nativePeerId, resolveSessionAddress } from "../session-targets.ts";
import { safeLabel } from "../validation.ts";
import type { UnknownRecord } from "../../shared/unknown.ts";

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

export function canSeeSession(from: SessionScope, target: SessionScope): boolean {
  return (
    (from.rootSessionId ?? from.id) === (target.rootSessionId ?? target.id) ||
    (from.parentSessionId === undefined && target.parentSessionId === undefined)
  );
}

export function assertMainParent(
  session: SessionInfo,
  sessions: ReadonlyMap<string, { readonly info: SessionInfo }>,
): void {
  if (session.parentSessionId === undefined) {
    return;
  }
  const parent =
    sessions.get(nativePeerId(session.parentSessionId)) ?? sessions.get(session.parentSessionId);
  if (
    parent !== undefined &&
    (parent.info.parentSessionId !== undefined ||
      (parent.info.rootSessionId ?? parent.info.id) !== session.parentSessionId)
  ) {
    throw new Error("Nested child sessions are not supported.");
  }
  for (const { info } of sessions.values()) {
    const named = info.parentSessionId;
    // Other children can share this root, but cannot name this child as their main.
    if (named !== undefined && (named === session.id || nativePeerId(named) === session.id)) {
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
