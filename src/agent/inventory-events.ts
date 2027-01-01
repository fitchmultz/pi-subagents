import * as path from "node:path";

const ENROLLED = Symbol.for("@fitchmultz/pi-subagents/inventory-enrolled");
type InventoryListener = ((runId?: string) => void) & {
  readonly [ENROLLED]?: (runId: string) => void;
};
type ListenerRegistry = Map<string, Set<InventoryListener>>;

const REGISTRY_KEY = Symbol.for("@fitchmultz/pi-subagents/inventory-events");

function registry(): ListenerRegistry {
  const host: Record<symbol, unknown> = globalThis;
  const existing = host[REGISTRY_KEY];
  if (existing instanceof Map) {
    return existing;
  }
  const created: ListenerRegistry = new Map();
  host[REGISTRY_KEY] = created;
  return created;
}

/** Subscribes to in-process run lifecycle updates for one owner directory. */
export function subscribeInventory(
  base: string,
  listener: (runId?: string) => void,
  enrolled?: (runId: string) => void,
): () => void {
  // The shared registry can also contain listeners from a previously loaded package.
  const subscription =
    enrolled === undefined
      ? listener
      : Object.assign((runId?: string) => listener(runId), { [ENROLLED]: enrolled });
  const key = path.resolve(base);
  const listeners = registry();
  let bucket = listeners.get(key);
  if (bucket === undefined) {
    bucket = new Set();
    listeners.set(key, bucket);
  }
  bucket.add(subscription);
  return () => {
    if (bucket.delete(subscription) && bucket.size === 0 && listeners.get(key) === bucket) {
      listeners.delete(key);
    }
  };
}

/** Names a local directory addition without waking consumers before launch publication. */
export function enrollInventory(base: string, runId: string): void {
  const bucket = registry().get(path.resolve(base));
  if (bucket !== undefined) {
    for (const listener of new Set(bucket)) {
      listener[ENROLLED]?.(runId);
    }
  }
}

/** Wakes in-process observers for one owner directory without waiting on OS file watches. */
export function notifyInventory(base: string, runId?: string): void {
  const bucket = registry().get(path.resolve(base));
  if (bucket === undefined) {
    return;
  }
  for (const listener of new Set(bucket)) {
    listener(runId);
  }
}
