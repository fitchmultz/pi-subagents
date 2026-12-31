import { resolveSessionTarget, sessionTargetFormatter, nativePeerId } from "./session-targets.ts";
import { Fault } from "./bridge-protocol.ts";
import { withoutMachineKey, type SessionInfo } from "./types.ts";

export function bridgeSessionList(
  peers: readonly SessionInfo[],
): readonly (Omit<SessionInfo, "machineKey"> & { readonly target: string })[] {
  const target = sessionTargetFormatter(peers);
  return peers.map((entry) => ({
    ...withoutMachineKey(entry),
    target: target(entry),
  }));
}

export function resolveBridgeTarget(
  peers: readonly SessionInfo[],
  to: string,
  self: string,
  exact = false,
): SessionInfo {
  const mains = peers.filter((peer) => peer.parentSessionId === undefined);
  const target = exact ? mains.find((peer) => peer.id === to) : resolveBridgeAlias(mains, to);
  if (target === undefined) {
    throw new Fault(404, "peer_offline", "Peer is not connected.");
  }
  if (target.id === self) {
    throw new Fault(400, "self_target", "Choose another peer.");
  }
  return target;
}

function resolveBridgeAlias(mains: readonly SessionInfo[], to: string): SessionInfo | undefined {
  const exactNative = mains.find((peer) => peer.id === nativePeerId(to));
  const { status, target } = resolveSessionTarget(mains, exactNative?.id ?? to);
  if (status !== "none" && status !== "found") {
    throw new Fault(
      409,
      "ambiguous_target",
      "Use an unambiguous peer name or session ID (prefixes need at least 8 characters).",
    );
  }
  return target;
}
