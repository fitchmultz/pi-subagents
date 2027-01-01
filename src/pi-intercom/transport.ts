import type { IntercomClient } from "./broker/client.ts";
import type { SessionInfo } from "./types.ts";

/** Consumer operations deliberately omit the socket owner's EventEmitter mutation surface. */
export type IntercomTransport = Readonly<
  Pick<
    IntercomClient,
    | "send"
    | "last"
    | "isConnected"
    | "sessionId"
    | "listSessions"
    | "discoverSessions"
    | "updatePresence"
    | "brokerVersion"
    | "brokerCommit"
    | "brokerRoot"
  >
>;

export type PresencePatch = Parameters<IntercomClient["updatePresence"]>[0];
type PresenceValue = string | number | null;

const PRESENCE_FIELDS = [
  "name",
  "cwd",
  "status",
  "model",
  "projectId",
  "machineKey",
  "repoKey",
  "startedAt",
  "lastIntercomActivity",
  "lastTurnError",
  "gitRepo",
  "gitBranch",
  "workingOn",
  "workingOnUpdatedAt",
  "applicationGuard",
  "activeSubagents",
  "activeBackgroundJobs",
] as const;

const NULLABLE_PRESENCE_FIELDS: ReadonlySet<(typeof PRESENCE_FIELDS)[number]> = new Set([
  "projectId",
  "machineKey",
  "repoKey",
  "lastTurnError",
  "gitRepo",
  "gitBranch",
  "workingOn",
  "workingOnUpdatedAt",
  "applicationGuard",
  "activeSubagents",
  "activeBackgroundJobs",
]);

function withPresenceField<K extends (typeof PRESENCE_FIELDS)[number]>(
  base: PresencePatch,
  field: K,
  value: PresencePatch[K],
): PresencePatch {
  return { ...base, [field]: value };
}

/** Tracks last-sent broker presence fields so identical updates skip redundant wire traffic. */
export class PresenceDeduper {
  private sent: Map<(typeof PRESENCE_FIELDS)[number], PresenceValue> | null = null;

  seed(registration: Omit<SessionInfo, "id">): void {
    const sent = new Map<(typeof PRESENCE_FIELDS)[number], PresenceValue>();
    for (const field of PRESENCE_FIELDS) {
      const value = registration[field];
      if (value !== undefined) {
        sent.set(field, value);
      } else if (NULLABLE_PRESENCE_FIELDS.has(field)) {
        sent.set(field, null);
      }
    }
    this.sent = sent;
  }

  reset(): void {
    this.sent = null;
  }

  /** Return only the fields that changed since the last seed/delta, or `null` if unchanged. */
  delta(patch: PresencePatch): PresencePatch | null {
    const sent = this.sent;
    if (sent === null) {
      const next = new Map<(typeof PRESENCE_FIELDS)[number], PresenceValue>();
      for (const field of PRESENCE_FIELDS) {
        const value = patch[field];
        if (value !== undefined) {
          next.set(field, value);
        }
      }
      this.sent = next;
      return patch;
    }
    let changes: PresencePatch =
      patch.lastReader === undefined ? {} : { lastReader: patch.lastReader };
    let changed = patch.lastReader !== undefined;
    for (const field of PRESENCE_FIELDS) {
      const value = patch[field];
      if (value !== undefined && !Object.is(sent.get(field), value)) {
        changes = withPresenceField(changes, field, value);
        sent.set(field, value);
        changed = true;
      }
    }
    return changed ? changes : null;
  }
}
