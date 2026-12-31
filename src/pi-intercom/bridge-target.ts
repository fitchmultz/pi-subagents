import { resolveSessionTarget, sessionTargetFormatter, nativePeerId } from "./session-targets.ts";
import { Fault } from "./bridge-protocol.ts";
import type { SessionInfo } from "./types.ts";

export function bridgeSessionList(
  peers: readonly SessionInfo[],
): readonly (SessionInfo & { readonly target: string })[] {
  const target = sessionTargetFormatter(peers);
  return peers.map((entry) => ({
    ...entry,
    target: target(entry),
  }));
}

export function resolveBridgeTarget(
  peers: readonly SessionInfo[],
  to: string,
  self: string,
): SessionInfo {
  const mains = peers.filter((peer) => peer.parentSessionId === undefined);
  const exactNative = mains.find((peer) => peer.id === nativePeerId(to));
  const resolution = resolveSessionTarget(mains, exactNative?.id ?? to);
  if (resolution.status === "none") {
    throw new Fault(404, "peer_offline", "Peer is not connected.");
  }
  if (resolution.status !== "found" || !resolution.target) {
    throw new Fault(
      409,
      "ambiguous_target",
      "Use an unambiguous peer name or session ID (prefixes need at least 8 characters).",
    );
  }
  if (resolution.target.id === self) {
    throw new Fault(400, "self_target", "Choose another peer.");
  }
  return resolution.target;
}
