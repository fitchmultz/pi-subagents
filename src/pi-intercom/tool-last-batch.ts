import { hasVisibleText } from "../shared/intercom-text.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { DeviceAddress, DeviceBatchResult, RemoteDevices } from "./devices.ts";
import type { ToolResultLike } from "./runtime-types.ts";
import { intercomCancelled, toolError, toolText } from "./tool-arguments.ts";
import { formatToolBatch } from "./tool-batch.ts";
import type { IntercomTransport } from "./transport.ts";
import type { LastMessageQuery, LastMessageResult } from "./types.ts";

interface LastBatch {
  readonly active: Pick<IntercomTransport, "last" | "listSessions">;
  readonly devices: Pick<RemoteDevices, "destination" | "resolveBatch" | "lastBatch">;
  readonly query: LastMessageQuery;
  readonly exact: boolean;
  readonly firstReply: boolean;
  readonly signal: AbortSignal | undefined;
  readonly onUpdate: ((result: ToolResultLike) => void) | undefined;
  readonly render: (result: LastMessageResult, device?: string) => ToolResultLike;
  readonly failed: (error: unknown, remote?: boolean) => ToolResultLike;
}

interface LocalItem {
  readonly to: string;
  readonly name: string;
  readonly suffix: string | undefined;
}

interface RemoteItem {
  readonly to: string;
  readonly target: DeviceAddress;
}

function routeTargets(
  names: readonly string[],
  devices: Pick<RemoteDevices, "destination">,
  exact: boolean,
) {
  const local: LocalItem[] = [];
  const remote: RemoteItem[] = [];
  for (const to of names) {
    const address = devices.destination(to);
    if (address?.kind === "remote") {
      remote.push({ to, target: exact ? { ...address, exact: true } : address });
    } else {
      local.push({ to, name: address?.name ?? to, suffix: address?.suffix });
    }
  }
  return { local, groups: Map.groupBy(remote, ({ target }) => target.device.toLowerCase()) };
}

export async function executeLastBatch(
  targets: readonly string[],
  { active, devices, query, exact, firstReply, signal, onUpdate, render, failed }: LastBatch,
): Promise<ToolResultLike> {
  const names = [...new Set(targets.map((to) => to.trim()))];
  const stop = firstReply ? new AbortController() : undefined;
  const readSignal =
    stop === undefined || signal === undefined
      ? (stop?.signal ?? signal)
      : AbortSignal.any([signal, stop.signal]);
  const results = new Map<string, ToolResultLike>();
  const duplicates = new Set<string>();
  const pending = () => names.length - results.size - duplicates.size;
  let winnerFound = false;

  function settle(to: string, result: ToolResultLike): boolean {
    if (readSignal?.aborted === true || results.has(to)) {
      return false;
    }
    results.set(to, result);
    const waiting = pending();
    if (waiting > 0 && onUpdate !== undefined) {
      // Pi replaces the previous update. Put the latest row in the collapsed preview and retain the rest.
      const summary = `${results.size} finished, ${waiting} waiting`;
      onUpdate({ ...formatToolBatch([...results].reverse(), summary), isError: false });
    }
    return true;
  }

  function settleRead(to: string, result: LastMessageResult, device?: string): void {
    if (
      settle(to, render(result, device)) &&
      stop !== undefined &&
      !winnerFound &&
      !("error" in result) &&
      result.entryId !== null &&
      (query.offset ?? 0) <= result.totalLength &&
      hasVisibleText(result.text)
    ) {
      winnerFound = true;
      // Keep synchronous bursts, including all outcomes from an older device's aggregate reply.
      queueMicrotask(() => {
        if (pending() > 0 && signal?.aborted !== true) {
          stop.abort();
        }
      });
    }
  }

  function unique(to: string, id: string, seen: Set<string>): boolean {
    if (seen.has(id)) {
      duplicates.add(to);
      return false;
    }
    seen.add(id);
    return true;
  }

  async function readLocal(group: readonly LocalItem[]): Promise<void> {
    let snapshot: ReturnType<IntercomTransport["listSessions"]> | undefined;
    const options = readSignal === undefined ? undefined : { signal: readSignal };
    const lookup: Pick<IntercomTransport, "listSessions"> =
      group.length > 1
        ? {
            listSessions() {
              snapshot ??= active.listSessions(undefined, options);
              return snapshot;
            },
          }
        : active;
    const seen = new Set<string>();
    await Promise.all(
      group.map(async ({ to, name, suffix }) => {
        try {
          readSignal?.throwIfAborted();
          const id = exact ? name : await resolveConnectedTarget(lookup, name, suffix, readSignal);
          readSignal?.throwIfAborted();
          if (id === null) {
            settle(to, toolError("Session not found"));
          } else if (unique(to, id, seen)) {
            settleRead(to, await active.last({ to: id, exact: true }, query, readSignal));
          }
        } catch (error) {
          settle(to, failed(error));
        }
      }),
    );
  }

  async function readRemote(group: readonly RemoteItem[]): Promise<void> {
    const requested = new Set<string>();
    let items = group.filter(({ to, target }) => unique(to, target.name, requested));
    try {
      readSignal?.throwIfAborted();
      if (!exact && items.length > 1) {
        const replies = await devices.resolveBatch(
          items.map(({ target }) => target),
          readSignal,
        );
        readSignal?.throwIfAborted();
        const resolved = new Set<string>();
        items = items.flatMap(({ to }, index) => {
          const reply = replies[index];
          if (reply?.ok !== true) {
            settle(to, failed(reply?.error, true));
            return [];
          }
          return unique(to, reply.value.name, resolved) ? [{ to, target: reply.value }] : [];
        });
      }
      if (items.length === 0) {
        return;
      }
      function collect(index: number, item: DeviceBatchResult<LastMessageResult> | undefined) {
        const slot = items[index];
        if (slot === undefined || results.has(slot.to) || readSignal?.aborted === true) {
          return;
        }
        if (item?.ok === true) {
          settleRead(slot.to, item.value, slot.target.device);
        } else {
          settle(slot.to, failed(item?.error, true));
        }
      }
      const replies = await devices.lastBatch(
        items.map(({ target }) => target),
        query,
        readSignal,
        collect,
      );
      // Legacy transports and implementations that don't publish callbacks return only this array.
      for (const index of items.keys()) {
        collect(index, replies[index]);
      }
    } catch (error) {
      for (const { to } of items) {
        settle(to, failed(error, true));
      }
    }
  }

  const { local, groups } = routeTargets(names, devices, exact);
  // Each destination owns its lookup and starts its reads without waiting for others.
  await Promise.all([readLocal(local), ...Array.from(groups.values(), readRemote)]);

  let unfinished: ToolResultLike | undefined;
  if (stop?.signal.aborted === true) {
    unfinished = toolText("Skipped after first reply.", { skipped: true });
  } else if (signal?.aborted === true) {
    unfinished = intercomCancelled();
  }
  return formatToolBatch(
    names.flatMap((to) => (duplicates.has(to) ? [] : [[to, results.get(to) ?? unfinished]])),
  );
}
