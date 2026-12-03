import { resolveConnectedTarget } from "./connected-target.ts";
import type { DeviceTarget, RemoteDevices } from "./devices.ts";
import type { IntercomTransport } from "./transport.ts";

export async function resolveSendTarget(
  active: IntercomTransport,
  devices: Readonly<Pick<RemoteDevices, "address">>,
  to: string,
): Promise<string | DeviceTarget | null> {
  const device = devices.address(to);
  if (device?.kind === "local") {
    return await resolveConnectedTarget(active, device.name, device.suffix);
  }
  return device ?? (await resolveConnectedTarget(active, to)) ?? to;
}
