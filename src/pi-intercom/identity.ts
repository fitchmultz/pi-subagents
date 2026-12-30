import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { normalizeLabel } from "./validation.ts";

export const WORKER_STARTED_AT = Math.floor(performance.timeOrigin);

export interface IntercomLineage {
  readonly rootSessionId: string;
  readonly parentSessionId: string;
}
// Launches set both variables to the parent's exact native session ID. Absence means a main;
// anything else is refused, never normalized into a different identity.
export function readIntercomLineage(): IntercomLineage | undefined {
  const rootSessionId = process.env["PI_INTERCOM_ROOT_SESSION_ID"];
  const parentSessionId = process.env["PI_INTERCOM_PARENT_SESSION_ID"];
  if (rootSessionId === undefined && parentSessionId === undefined) {
    return;
  }
  if (
    rootSessionId === undefined ||
    rootSessionId === "" ||
    rootSessionId !== rootSessionId.trim() ||
    rootSessionId !== parentSessionId
  ) {
    throw new Error(
      "Child launch requires identical, unpadded root and parent native session IDs.",
    );
  }
  return { rootSessionId, parentSessionId };
}

export function resolveIntercomPresenceName(
  sessionName: string | undefined,
  sessionId: string,
): string {
  const name = normalizeLabel(sessionName);
  if (name !== undefined) {
    return name;
  }
  const normalized = sessionId.startsWith("session-")
    ? sessionId.slice("session-".length)
    : sessionId;
  return `subagent-chat-${normalized.slice(0, 8)}`;
}
export function buildPresenceIdentity(
  pi: ExtensionAPI,
  sessionId: string,
): { readonly name: string } {
  const name = normalizeLabel(pi.getSessionName());
  if (name !== undefined) {
    return { name };
  }
  const normalized = sessionId.startsWith("session-")
    ? sessionId.slice("session-".length)
    : sessionId;
  // UUIDv7 session IDs share their leading timestamp hex within a 65.5s window;
  // derive unnamed mains from trailing random session-ID entropy instead.
  const suffix = normalized.replace(/[^a-zA-Z0-9]/gu, "").slice(-8);
  return { name: `pi-main-${suffix === "" ? "unknown" : suffix}` };
}
