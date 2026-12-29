import { setImmediate as yieldToInput } from "node:timers/promises";

/** Batched recovery and delivery leave room for input between records. */
export async function runCooperatively<T>(
  steps: Generator<void, T> | Generator<undefined | "yield", T>,
): Promise<T> {
  let step = steps.next();
  for (let count = 0; step.done !== true; step = steps.next()) {
    // ponytail: one recovery record remains atomic; move a demonstrated
    // single-record stall off-thread rather than increasing this batch size.
    if (++count === 32 || step.value === "yield") {
      // Yield between ordered atomic recovery records; concurrency would reorder delivery.
      await yieldToInput();
      count = 0;
    }
  }
  return step.value;
}
