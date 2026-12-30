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
 * @param {import("node:child_process").SpawnOptions & { signal: AbortSignal, timeout: number }} options
 */
export async function runDetached(command, args, { signal, timeout, ...options }) {
  signal.throwIfAborted();
  const child = spawn(command, args, { ...options, detached: process.platform !== "win32" });
  const output = { stdout: "", stderr: "" };
  for (const stream of /** @type {const} */ (["stdout", "stderr"])) {
    child[stream]?.setEncoding("utf8").on("data", (/** @type {string} */ chunk) => {
      output[stream] += chunk;
    });
  }
  /** @type {Promise<{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string }>} */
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
        resolve({ status, signal: exitSignal, ...output });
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
  const state = { timedOut: false };
  const watchdog = setTimeout(() => {
    state.timedOut = true;
    terminate();
  }, timeout);
  using _listener = addAbortListener(signal, terminate);
  try {
    const closed = await result;
    signal.throwIfAborted();
    if (state.timedOut) {
      throw new Error(`${command} timed out after ${timeout}ms`);
    }
    return closed;
  } finally {
    clearTimeout(watchdog);
    clearTimeout(escalation);
    if (escalation !== undefined) {
      trySignalChildTree(child, "SIGKILL");
    }
  }
}
