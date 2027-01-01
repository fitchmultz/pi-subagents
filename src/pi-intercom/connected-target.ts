import {
  formatTargetOptions,
  resolveSessionAddress,
  type TargetIdentity,
} from "./session-targets.ts";
import { RecoveryError } from "./tool-results.ts";
import type { IntercomTransport } from "./transport.ts";
import { BROKER_RECOVERING, type RosterRecovery } from "./roster.ts";

type TargetLookup = Pick<IntercomTransport, "listSessions">;

/** A partial roster proves presence only for a case-sensitive literal ID. */
function confirmedTarget<T extends TargetIdentity>(sessions: readonly T[], name?: string): T {
  const match = sessions.find(({ id }) => id === name);
  if (match === undefined) {
    throw new Error(BROKER_RECOVERING);
  }
  return match;
}

export function resolveRosterTarget(
  roster: { readonly sessions: readonly TargetIdentity[]; readonly recovery?: RosterRecovery },
  name: string,
  at: string,
  exact: boolean,
): string | null {
  if (roster.recovery !== undefined) {
    return confirmedTarget(roster.sessions, name).id;
  }
  return exact
    ? (roster.sessions.find(({ id }) => id === name)?.id ?? null)
    : resolveListedTarget(roster.sessions, name, at);
}

/** Share one discovery snapshot without treating partial rows as a complete lookup. */
export function batchTargetLookup(
  active: Pick<IntercomTransport, "discoverSessions">,
): TargetLookup {
  let snapshot: ReturnType<IntercomTransport["discoverSessions"]> | undefined;
  return {
    async listSessions(target, options) {
      const { sessions, recovery } = await (snapshot ??= active.discoverSessions(options));
      return recovery === undefined ? sessions : [confirmedTarget(sessions, target)];
    },
  };
}

/** `at` is the `@device` ending that another device uses for this one's targets. */
export function resolveListedTarget(
  sessions: readonly TargetIdentity[],
  name: string,
  at = "",
): string | null {
  const resolution = resolveSessionAddress(sessions, name);
  if (resolution.status === "found" && resolution.target) {
    return resolution.target.id;
  }
  if (resolution.status === "ambiguous") {
    throw new RecoveryError(
      "ambiguous_target",
      `Target "${name}${at}" matches multiple sessions. Use one of these targets: ${formatTargetOptions(resolution.matches, sessions, at)}.`,
    );
  }
  if (resolution.status === "prefix_too_short") {
    throw new RecoveryError(
      "ambiguous_target",
      `Target "${name}${at}" is too short. Use the displayed target from intercom list, such as ${formatTargetOptions(resolution.matches, sessions, at)}.`,
    );
  }
  return null;
}

export async function resolveConnectedTarget(
  active: TargetLookup,
  name: string,
  at?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const sessions = await active.listSessions(
    name.trim(),
    signal === undefined ? undefined : { signal },
  );
  return resolveListedTarget(sessions, name, at);
}
