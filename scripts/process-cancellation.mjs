import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { trySignalChildTree } from "../src/shared/post-exit-stdio-guard.ts";

export { installProcessCancellation } from "./typescript.mjs";

/**
 * @template T
 * @param {AbortSignal} signal
 * @param {() => Promise<T>} work
 */
export async function raceWithAbort(signal, work) {
  signal.throwIfAborted();
  /** @type {PromiseWithResolvers<never>} */
  const { promise: aborted, reject } = Promise.withResolvers();
  using _listener = addAbortListener(signal, () => reject(signal.reason));
  return await Promise.race([aborted, work()]);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @param {import("node:child_process").SpawnOptions & { signal: AbortSignal, timeout: number, maxBuffer?: number }} options
 */
export async function runDetached(
  command,
  args,
  { signal, timeout, maxBuffer = 10 * 1024 * 1024, ...options },
) {
  signal.throwIfAborted();
  const child = spawn(command, args, { ...options, detached: process.platform !== "win32" });
  /** @type {Promise<{ status: number | null, signal: NodeJS.Signals | null }>} */
  const result = new Promise((resolve, reject) => {
    /** @type {Error | undefined} */
    let spawnError;
    child.once("error", (error) => {
      spawnError = error;
    });
    child.once("close", (status, exitSignal) => {
      if (spawnError !== undefined) {
        reject(spawnError);
      } else {
        resolve({ status, signal: exitSignal });
      }
    });
  });
  /** @type {NodeJS.Timeout | undefined} */
  let escalation;
  const terminate = () => {
    if (escalation === undefined) {
      trySignalChildTree(child, "SIGTERM");
      escalation = setTimeout(() => trySignalChildTree(child, "SIGKILL"), 3000);
    }
  };
  const state = { failure: /** @type {Error | null} */ (null) };
  /** @type {{ stdout: Buffer[], stderr: Buffer[] }} */
  const output = { stdout: [], stderr: [] };
  const bytes = { stdout: 0, stderr: 0 };
  for (const stream of /** @type {const} */ (["stdout", "stderr"])) {
    child[stream]?.on("data", (/** @type {Buffer} */ chunk) => {
      if (state.failure !== null) {
        return; // Keep draining during shutdown, but do not buffer any more output.
      }
      const nextSize = bytes[stream] + chunk.length;
      if (nextSize > maxBuffer) {
        state.failure = new Error(
          `${command}: ${stream} exceeded the output limit (${maxBuffer} bytes)`,
        );
        terminate();
        return;
      }
      bytes[stream] = nextSize;
      output[stream].push(chunk);
    });
  }
  const watchdog = setTimeout(() => {
    state.failure ??= new Error(`${command} timed out after ${timeout}ms`);
    terminate();
  }, timeout);
  using _listener = addAbortListener(signal, terminate);
  try {
    const closed = await result;
    signal.throwIfAborted();
    if (state.failure !== null) {
      throw state.failure;
    }
    return {
      ...closed,
      stdout: Buffer.concat(output.stdout, bytes.stdout).toString("utf8"),
      stderr: Buffer.concat(output.stderr, bytes.stderr).toString("utf8"),
    };
  } finally {
    clearTimeout(watchdog);
    clearTimeout(escalation);
    if (escalation !== undefined) {
      trySignalChildTree(child, "SIGKILL");
    }
  }
}
