import {
  formatTargetOptions,
  resolveSessionAddress,
  type TargetIdentity,
} from "./session-targets.ts";
import { RecoveryError } from "./tool-results.ts";
import type { IntercomTransport } from "./transport.ts";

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
  active: Pick<IntercomTransport, "listSessions">,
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
