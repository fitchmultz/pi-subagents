import { resolveConnectedTarget } from "./connected-target.ts";
import type { DeviceTarget, LocalDeviceTarget, RemoteDevices } from "./devices.ts";
import type { IntercomTransport } from "./transport.ts";

export function resolveLocalTarget(
  active: IntercomTransport,
  to: string,
  local?: LocalDeviceTarget,
): Promise<string | null> {
  return resolveConnectedTarget(active, local?.name ?? to, local?.suffix);
}

export async function resolveSendTarget(
  active: IntercomTransport,
  devices: Readonly<Pick<RemoteDevices, "address">>,
  to: string,
  replyTo: string | undefined,
): Promise<string | DeviceTarget | null> {
  // For a correlated answer, prefer the asker still connected to this broker.
  const asker = (replyTo ?? "") === "" ? null : await resolveConnectedTarget(active, to);
  if (asker !== null) {
    return asker;
  }
  const device = devices.address(to);
  if (device?.kind === "local") {
    return await resolveLocalTarget(active, to, device);
  }
  return device ?? (await resolveConnectedTarget(active, to)) ?? to;
}
