import { parseRosterRecovery, type RosterRecovery } from "./roster.ts";
import { normalizeSessionInfo, type SessionInfo } from "./types.ts";
import { errorMessage, finiteNumber, isUnknownArray } from "./validation.ts";

export type DeviceListing =
  | {
      readonly device: string;
      readonly sessions: readonly SessionInfo[];
      readonly now: number;
      readonly recovery?: RosterRecovery;
      readonly idle?: true;
    }
  | { readonly device: string; readonly failure: string; readonly cancelled?: true };

export function parseDeviceListing(
  device: string,
  reply: Readonly<Record<string, unknown>>,
  allowRecovery: boolean,
): DeviceListing | undefined {
  const { now, sessions: rows, recovery: hint, idle } = reply;
  if (!finiteNumber(now) || !isUnknownArray(rows)) {
    return;
  }
  const sessions = rows.map(normalizeSessionInfo);
  if (!sessions.every((session) => session !== null)) {
    return;
  }
  const recovery = parseRosterRecovery(hint);
  if (hint !== undefined && (!allowRecovery || recovery === undefined)) {
    return { device, failure: "not listed: invalid roster recovery" };
  }
  if (recovery !== undefined) {
    return { device, sessions, now, recovery };
  }
  return {
    device,
    sessions,
    now,
    ...(allowRecovery && sessions.length === 0 && idle === true ? { idle: true } : {}),
  };
}

export interface DeviceListResult {
  readonly listings: readonly DeviceListing[];
  readonly skippedDevices?: readonly string[];
  readonly cancelledDevices?: readonly string[];
}

export type DeviceListUpdate = (
  listings: readonly DeviceListing[],
  pending: readonly string[],
) => void;

export async function listDevicesConcurrently(
  devices: readonly string[],
  read: (device: string, signal?: AbortSignal) => Promise<DeviceListing>,
  signal?: AbortSignal,
  onUpdate?: DeviceListUpdate,
  matches?: (listing: DeviceListing) => boolean,
): Promise<DeviceListResult> {
  const stop = matches === undefined ? undefined : new AbortController();
  let searchSignal = signal;
  if (stop !== undefined) {
    searchSignal = signal === undefined ? stop.signal : AbortSignal.any([signal, stop.signal]);
  }
  const completed = new Map<number, DeviceListing>();
  function snapshot() {
    const listings: DeviceListing[] = [];
    const pending: string[] = [];
    for (const [position, alias] of devices.entries()) {
      const row = completed.get(position);
      if (row === undefined) {
        pending.push(alias);
      } else {
        listings.push(row);
      }
    }
    return { listings, pending };
  }

  // The transport resolves after closing SSH. Keep completed rows and reap only
  // this search's remaining reads before returning control to the model.
  await Promise.all(
    devices.map(async (device, index) => {
      if (searchSignal?.aborted === true) {
        return;
      }
      const result = await read(device, searchSignal).catch((error: unknown): DeviceListing => ({
        device,
        failure: `not listed: ${errorMessage(error)}`,
        ...(signal?.aborted === true ? { cancelled: true } : {}),
      }));
      if (stop?.signal.aborted === true || "cancelled" in result) {
        return;
      }
      completed.set(index, result);
      if (completed.size === devices.length || signal?.aborted === true) {
        return;
      }
      if (matches?.(result) === true) {
        stop?.abort();
      } else if (onUpdate !== undefined) {
        const { listings, pending } = snapshot();
        onUpdate(listings, pending);
      }
    }),
  );
  const { listings, pending } = snapshot();
  if (pending.length === 0) {
    return { listings };
  }
  return stop?.signal.aborted === true
    ? { listings, skippedDevices: pending }
    : { listings, cancelledDevices: pending };
}
