import type { RemoteDevices } from "../devices.ts";
import { executeExternalIntercomTool } from "../harness/peer-tools.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import type { IntercomTransport } from "../transport.ts";

export interface AgyToolPeer {
  readonly ensureConnected: () => Promise<IntercomTransport>;
  readonly devices: RemoteDevices;
  readonly wakeReady: () => boolean;
  readonly queuedInboundCount: () => number;
  readonly setWorkingOn: (value: string | undefined) => void;
  readonly markActivity: () => void;
  readonly syncPresence: () => void;
}

export function executeAgyIntercomTool(
  peer: AgyToolPeer,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  return executeExternalIntercomTool(
    {
      ensureConnected: peer.ensureConnected,
      devices: peer.devices,
      wakeStatusNote: () =>
        peer.wakeReady()
          ? "Idle wake: Ready (agentapi)"
          : "Idle wake: Pending first shell command (active-turn hook delivery active)",
      queuedInboundCount: peer.queuedInboundCount,
      setWorkingOn: peer.setWorkingOn,
      markActivity: peer.markActivity,
      syncPresence: peer.syncPresence,
    },
    params,
    signal,
  );
}
