import { setTimeout as delay } from "node:timers/promises";

/** Bound the wait, not the operation: a later prompt may still need its result. */
export async function settleWithin<T>(
  operation: () => Promise<T>,
  timeoutMs: number,
): Promise<T | null> {
  const timer = new AbortController();
  try {
    return await Promise.race([
      Promise.resolve().then(operation),
      delay(timeoutMs, null, { ref: false, signal: timer.signal }),
    ]);
  } catch {
    return null;
  } finally {
    timer.abort();
  }
}
