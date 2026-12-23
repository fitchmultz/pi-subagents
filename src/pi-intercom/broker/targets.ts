import type { SessionInfo } from "../types.ts";
import { nativePeerId } from "../session-targets.ts";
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

export function canSeeSession(from: SessionInfo, target: SessionInfo): boolean {
  return (
    (from.rootSessionId ?? from.id) === (target.rootSessionId ?? target.id) ||
    (from.parentSessionId === undefined && target.parentSessionId === undefined)
  );
}

export function assertMainParent(
  session: Omit<SessionInfo, "id">,
  sessions: ReadonlyMap<string, { readonly info: SessionInfo }>,
): void {
  if (session.parentSessionId === undefined) {
    return;
  }
  const parent =
    sessions.get(nativePeerId(session.parentSessionId)) ?? sessions.get(session.parentSessionId);
  if (parent?.info.parentSessionId !== undefined) {
    throw new Error("Nested child sessions are not supported.");
  }
}

/** Preserve exact-ID precedence and case-insensitive duplicate-name ambiguity. */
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
  if (exact || from.info.nativeSender) {
    // A resolved ID must not become another peer's name if the recipient leaves.
    return [];
  }
  const lowerName = nameOrId.toLowerCase();
  return [...sessions.values()].filter(
    (session) =>
      canSeeSession(from.info, session.info) && session.info.name?.toLowerCase() === lowerName,
  );
}
