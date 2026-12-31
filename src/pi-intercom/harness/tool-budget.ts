import {
  BROKER_CONNECT_TIMEOUT_MS,
  BROKER_DISCONNECT_TIMEOUT_MS,
  BROKER_REGISTRATION_TIMEOUT_MS,
} from "../broker/connection.ts";
import { MAX_TIMER_MS, type IntercomConfig } from "../config.ts";
import { SSH_TIMEOUT_MS, type RemoteDevices } from "../devices.ts";
import type { IntercomToolParams } from "../runtime-types.ts";

// A cold registration, or a registration on either side of a broker replacement.
const TOOL_TRANSPORT_ALLOWANCE_MS =
  2 * (BROKER_CONNECT_TIMEOUT_MS + BROKER_REGISTRATION_TIMEOUT_MS + BROKER_DISCONNECT_TIMEOUT_MS) +
  10_000;

function classifyToolTargets(
  targets: readonly string[],
  devices: Pick<RemoteDevices, "destination">,
) {
  const remote = new Set<string>();
  let local = false;
  let sharedRemoteLookup = false;
  for (const target of new Set(targets.map((name) => name.trim()))) {
    const address = devices.destination(target);
    if (address?.kind === "remote") {
      sharedRemoteLookup ||= remote.has(address.device);
      remote.add(address.device);
    } else {
      local = true;
    }
  }
  return { local, remote: remote.size > 0, sharedRemoteLookup };
}

function actionBudget(
  { action, to, exact, device }: IntercomToolParams,
  { listTimeoutMs, sendTimeoutMs }: IntercomConfig,
  devices: Pick<RemoteDevices, "destination">,
): number {
  switch (action) {
    case "claim":
      return 0;
    case "status":
      return listTimeoutMs;
    case "list":
      return device === undefined || device === "all" ? listTimeoutMs : SSH_TIMEOUT_MS;
    case "last":
    case "send": {
      const targets = typeof to === "string" ? [to] : (to ?? []);
      const { local, remote, sharedRemoteLookup } = classifyToolTargets(targets, devices);
      // Batch lookups run locally first, then in parallel across remote groups.
      // The final local and SSH dispatches also run in parallel.
      const localLookup = local && (action === "send" || exact !== true) ? listTimeoutMs : 0;
      const remoteLookup = sharedRemoteLookup ? SSH_TIMEOUT_MS : 0;
      const localDispatch = action === "send" ? sendTimeoutMs : listTimeoutMs;
      return (
        localLookup +
        remoteLookup +
        Math.max(local ? localDispatch : 0, remote ? SSH_TIMEOUT_MS : 0)
      );
    }
  }
}

export function externalIntercomToolTimeout(
  params: IntercomToolParams,
  config: IntercomConfig,
  devices: Pick<RemoteDevices, "destination">,
): number {
  return Math.min(
    MAX_TIMER_MS,
    actionBudget(params, config, devices) + TOOL_TRANSPORT_ALLOWANCE_MS,
  );
}
