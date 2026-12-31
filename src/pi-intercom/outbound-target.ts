import type { BrokerTarget } from "./broker/targets.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { DeviceTarget, RemoteDevices } from "./devices.ts";
import type { IntercomTransport } from "./transport.ts";

export type SendTarget = DeviceTarget | (BrokerTarget & { readonly kind: "local" });

export function targetsSelf(target: SendTarget, sessionId: string | null): boolean {
  return target.kind === "local" && target.to === sessionId;
}

export async function resolveSendTarget(
  active: Pick<IntercomTransport, "listSessions">,
  devices: Readonly<Pick<RemoteDevices, "address">>,
  to: string,
  isReply: (address: string) => boolean,
): Promise<SendTarget | null> {
  const device = devices.address(to);
  if (device?.kind === "remote") {
    return isReply(`${device.name}@${device.device}`) ? { ...device, exact: true } : device;
  }
  const name = (device?.name ?? to).trim();
  const resolved = await resolveConnectedTarget(active, name, device?.suffix ?? "");
  // A departed peer's exact ID must not become another peer's name or prefix.
  if (resolved !== name && isReply(name)) {
    return null;
  }
  if (resolved !== null) {
    return { kind: "local", to: resolved, exact: true };
  }
  return device === undefined ? { kind: "local", to } : null;
}
