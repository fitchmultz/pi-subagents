import type { BrokerTarget } from "./broker/targets.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { DeviceTarget, RemoteDevices } from "./devices.ts";
import type { IntercomTransport } from "./transport.ts";

export type SendTarget = DeviceTarget | (Required<BrokerTarget> & { readonly kind: "local" });

export interface SendTargetIntent {
  readonly exact?: true | undefined;
  readonly isReply?: (address: string) => boolean;
}

export function targetsSelf(target: SendTarget, sessionId: string | null): boolean {
  return target.kind === "local" && target.to === sessionId;
}

export async function resolveSendTarget(
  active: Pick<IntercomTransport, "listSessions">,
  devices: Readonly<Pick<RemoteDevices, "address">>,
  to: string,
  { exact, isReply }: SendTargetIntent,
  signal?: AbortSignal,
): Promise<SendTarget | null> {
  const device = devices.address(to);
  if (device?.kind === "remote") {
    return exact === true || isReply?.(`${device.name}@${device.device}`) === true
      ? { ...device, exact: true }
      : device;
  }
  const name = (device === undefined ? to : device.name).trim();
  if (exact === true || isReply?.(name) === true) {
    // Only a case-sensitive ID match can pin a send, even if a name now matches.
    const sessions = await active.listSessions(name, signal === undefined ? undefined : { signal });
    return sessions.some(({ id }) => id === name) ? { kind: "local", to: name, exact: true } : null;
  }
  const resolved = await resolveConnectedTarget(active, name, device?.suffix ?? "", signal);
  return resolved === null ? null : { kind: "local", to: resolved, exact: true };
}
