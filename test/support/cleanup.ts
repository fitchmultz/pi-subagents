import { rmSync } from "node:fs";
import type { TestContext } from "node:test";
import { hasErrorCode } from "../../src/shared/unknown.ts";

const stacks = new WeakMap<TestContext, AsyncDisposableStack>();

/**
 * Register a test cleanup callback in LIFO order via AsyncDisposableStack so
 * child processes, sockets, and clients close before directories created
 * earlier in the test are removed, and one cleanup error never skips the rest.
 */
export function deferCleanup(t: TestContext, cleanup: () => PromiseLike<void> | void): void {
  let stack = stacks.get(t);
  if (stack === undefined) {
    stack = new AsyncDisposableStack();
    stacks.set(t, stack);
    const active = stack;
    t.after(() => active.disposeAsync());
  }
  stack.defer(async () => {
    await cleanup();
  });
}

export function removeTempDir(directory: string): void {
  rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

export function killIfPresent(target: number, signal: NodeJS.Signals = "SIGKILL"): void {
  try {
    process.kill(target, signal);
  } catch (error) {
    if (!hasErrorCode(error, "ESRCH")) {
      throw error;
    }
  }
}
