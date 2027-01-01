import type { DeviceAddress, DeviceBatchResult, RemoteDevices } from "./devices.ts";
import type { ToolResultLike } from "./runtime-types.ts";
import { toolError, toolText } from "./tool-arguments.ts";
import type { IntercomTransport } from "./transport.ts";

export type TargetPlan<T> =
  | { readonly result: ToolResultLike }
  | { readonly local: string; readonly run: () => Promise<ToolResultLike> }
  | { readonly remote: T };
interface Planned<T> {
  readonly to: string;
  readonly plan: TargetPlan<T>;
}
interface RemoteItem<T> {
  readonly to: string;
  readonly target: T;
}

type ResolveRemote<T> = (targets: readonly T[]) => Promise<readonly DeviceBatchResult<T>[]>;

interface BatchRouting<T> {
  readonly active: Pick<IntercomTransport, "listSessions">;
  readonly devices: Pick<RemoteDevices, "destination">;
  readonly resolve: ResolveRemote<T> | undefined;
  readonly failed: (error: unknown) => ToolResultLike;
  readonly dispatch: (group: readonly RemoteItem<T>[]) => Promise<readonly ToolResultLike[]>;
  readonly confirm?:
    | ((sendable: readonly string[]) => Promise<ToolResultLike | undefined>)
    | undefined;
  readonly begin?: (() => void) | undefined;
}

function uniquePlans<T extends DeviceAddress>(planned: readonly Planned<T>[]): Planned<T>[] {
  const seen = new Set<string>();
  return planned.filter(({ plan }) => {
    if ("result" in plan) {
      return true;
    }
    const key =
      "local" in plan
        ? `local\0${plan.local}`
        : `remote\0${plan.remote.device.toLowerCase()}\0${plan.remote.name}`;
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function remoteGroups<T extends DeviceAddress>(planned: readonly Planned<T>[]) {
  const items = planned.flatMap(({ to, plan }) =>
    "remote" in plan ? [{ to, target: plan.remote }] : [],
  );
  return Map.groupBy(items, ({ target }) => target.device.toLowerCase());
}

async function resolveRemotePlans<T extends DeviceAddress>(
  planned: readonly Planned<T>[],
  resolve: ResolveRemote<T>,
  { confirm, failed }: BatchRouting<T>,
): Promise<readonly Planned<T>[]> {
  const resolved = new Map<string, TargetPlan<T>>();
  await Promise.all(
    Array.from(remoteGroups(planned).values(), async (group) => {
      if (group.length < 2 && confirm === undefined) {
        return;
      }
      try {
        const replies = await resolve(group.map(({ target }) => target));
        for (const [index, { to }] of group.entries()) {
          const reply = replies[index];
          resolved.set(
            to,
            reply?.ok === true ? { remote: reply.value } : { result: failed(reply?.error) },
          );
        }
      } catch (error) {
        for (const { to } of group) {
          resolved.set(to, { result: failed(error) });
        }
      }
    }),
  );
  return planned.map(({ to, plan }) => ({ to, plan: resolved.get(to) ?? plan }));
}

async function dispatchLocal<T>(
  { to, plan }: Planned<T>,
  results: Map<string, ToolResultLike>,
): Promise<void> {
  if ("result" in plan) {
    results.set(to, plan.result);
  } else if ("local" in plan) {
    results.set(to, await plan.run());
  }
}

export async function dispatchToolBatch<T extends DeviceAddress>(
  targets: readonly string[],
  plan: (
    to: string,
    lookup: Pick<IntercomTransport, "listSessions">,
  ) => TargetPlan<T> | Promise<TargetPlan<T>>,
  routing: BatchRouting<T>,
): Promise<ToolResultLike> {
  const { active, devices, resolve, confirm, dispatch } = routing;
  // Case can distinguish full IDs even when it doesn't distinguish names.
  const names = [...new Set(targets.map((to) => to.trim()))];
  const multipleLocal = names.filter((to) => devices.destination(to)?.kind !== "remote").length > 1;
  let snapshot: ReturnType<IntercomTransport["listSessions"]> | undefined;
  const lookup: BatchRouting<T>["active"] = multipleLocal
    ? {
        listSessions(_target, options) {
          snapshot ??= active.listSessions(undefined, options);
          return snapshot;
        },
      }
    : active;
  const initial = uniquePlans(
    await Promise.all(names.map(async (to) => ({ to, plan: await plan(to, lookup) }))),
  );
  let planned =
    resolve === undefined
      ? initial
      : uniquePlans(await resolveRemotePlans(initial, resolve, routing));
  const sendable = planned.filter(({ plan: item }) => !("result" in item));
  if (sendable.length > 0) {
    if (confirm !== undefined) {
      const refusal = await confirm(sendable.map(({ to }) => to));
      if (refusal !== undefined) {
        return refusal;
      }
    }
    try {
      routing.begin?.();
    } catch (error) {
      planned = planned.map(({ to, plan: item }) => ({
        to,
        plan: "result" in item ? item : { result: routing.failed(error) },
      }));
    }
  }
  const results = new Map<string, ToolResultLike>();
  const remote = Array.from(remoteGroups(planned).values(), async (group) => {
    const replies = await dispatch(group);
    for (const [index, { to }] of group.entries()) {
      const reply = replies[index];
      if (reply !== undefined) {
        results.set(to, reply);
      }
    }
  });
  await Promise.all([...remote, ...planned.map((target) => dispatchLocal(target, results))]);
  return formatToolBatch(planned.map(({ to }) => [to, results.get(to)]));
}

export function formatToolBatch(
  results: Iterable<readonly [string, ToolResultLike | undefined]>,
  heading?: string,
): ToolResultLike {
  const receipts = Array.from(results, ([to, value]) => {
    const result = value ?? toolError("No result returned.");
    return {
      to,
      isError: result.isError === true,
      text: result.content.map((part) => part.text).join("\n"),
      details: result.details ?? {},
    };
  });
  const sections = receipts.map((receipt) => `**${receipt.to}**\n${receipt.text}`);
  if (heading !== undefined) {
    sections.unshift(heading);
  }
  const text = sections.join("\n\n");
  const details = { results: receipts.map(({ text: _text, ...receipt }) => receipt) };
  return receipts.every(({ isError }) => isError)
    ? toolError(text, details)
    : toolText(text, details);
}
