import type { SessionInfo } from "./types.ts";
import { isRecord, nonNegativeInteger } from "./validation.ts";

export const BROKER_RECOVERING =
  "Intercom roster is reconnecting after a broker upgrade; retry shortly.";

/** A confirmed snapshot is incomplete while these registrations are outstanding. */
export interface RosterRecovery {
  readonly until: number;
  /** Omitted when the visible reconnecting cohort is unknown. */
  readonly reconnecting?: number;
}

export interface SessionRoster {
  readonly sessions: SessionInfo[];
  readonly recovery?: RosterRecovery;
}

export function parseRosterRecovery(value: unknown): RosterRecovery | undefined {
  if (!isRecord(value)) {
    return;
  }
  const { until, reconnecting } = value;
  if (
    !nonNegativeInteger(until) ||
    until === 0 ||
    (reconnecting !== undefined && (!nonNegativeInteger(reconnecting) || reconnecting === 0))
  ) {
    return;
  }
  return { until, ...(reconnecting === undefined ? {} : { reconnecting }) };
}
