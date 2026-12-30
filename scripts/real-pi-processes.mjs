import { execFile } from "node:child_process";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import {
  attachChildProcessLifecycle,
  isChildTreeAlive,
  trySignalChildTree,
} from "../src/shared/post-exit-stdio-guard.ts";
import { errorMessage, hasErrorCode } from "../src/shared/unknown.ts";

const execFileAsync = promisify(execFile);
const STOP_TIMEOUT_MS = 10_000;
const PS_COMMAND = process.platform === "darwin" ? "/bin/ps" : "ps";

/**
 * @param {string} cwd
 * @param {NodeJS.ProcessEnv} env
 * @returns {import("node:child_process").ExecFileOptionsWithStringEncoding & { detached: boolean }}
 */
function spawnOptions(cwd, env) {
  return { cwd, env, encoding: "utf8", detached: true, maxBuffer: 16 * 1024 * 1024 };
}

/**
 * A smoke-owned process: a direct execFile child or a discovered detached worker.
 * @typedef {object} ProcessEntry
 * @property {import("node:child_process").ChildProcess | { pid: number, kill(signal?: NodeJS.Signals | number): true }} child
 * @property {boolean | undefined} [broker]
 * @property {boolean | undefined} [exited]
 * @property {number | undefined} [stoppedAt]
 */
/**
 * @typedef {object} SmokeProcessOptions
 * @property {string} cwd
 * @property {NodeJS.ProcessEnv} env
 * @property {number} timeoutMs
 * @property {AbortSignal} signal
 * @property {string} root
 */

/**
 * @param {string} dir
 * @param {(error: unknown) => void} [onError]
 * @returns {Generator<string, void, void>}
 */
export function* filesIn(dir, onError) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!hasErrorCode(error, "ENOENT")) {
      if (onError === undefined) {
        throw error;
      }
      onError(error);
    }
    return;
  }
  for (const entry of entries) {
    const file = join(dir, entry.name);
    if (entry.isDirectory()) {
      yield* filesIn(file, onError);
    } else if (entry.isFile()) {
      yield file;
    }
  }
}

export function processRef(/** @type {number} */ pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid === process.pid) {
    throw new Error("Invalid smoke-owned process ID");
  }
  return {
    pid,
    kill: (/** @type {NodeJS.Signals | number | undefined} */ signal) => process.kill(pid, signal),
  };
}

// This attempt owns only PIDs discovered from private run files or known direct children.
// Credentials and artifacts must remain available until all owned workers and the broker exit.
export class SmokeProcesses {
  /** @readonly @type {Map<number, ProcessEntry>} */ #processes = new Map();
  /** @readonly @type {SmokeProcessOptions} */ #options;

  constructor(/** @type {SmokeProcessOptions} */ { cwd, env, timeoutMs, signal, root }) {
    this.#options = { cwd, env, timeoutMs, signal, root };
  }

  #remember(/** @type {number | undefined} */ pid, /** @type {boolean} */ broker = false) {
    if (pid === undefined) {
      return;
    }
    if (!this.#processes.has(pid)) {
      this.#processes.set(pid, { child: processRef(pid) });
    }
    if (broker) {
      const remembered = this.#processes.get(pid);
      if (remembered) {
        remembered.broker = true;
      }
    }
  }

  /**
   * @param {string} label
   * @param {string} command
   * @param {string[]} args
   * @param {string | ((child: import("node:child_process").ChildProcess) => void)} [input]
   * @returns {Promise<string>}
   */
  run(label, command, args, input) {
    const { cwd, env, timeoutMs, signal } = this.#options;
    signal.throwIfAborted();
    /** @type {PromiseWithResolvers<string>} */
    const completion = Promise.withResolvers();
    /** @type {Promise<void> | undefined} */ let discovery;
    /** @type {string | undefined} */ let discoveryError;
    let child;
    try {
      child = execFile(command, args, spawnOptions(cwd, env), (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (error === null) {
          completion.resolve(output);
        } else {
          completion.reject(
            new Error(
              `${label} failed with ${error.code ?? "spawn error"}\nCommand: ${command} ${args.join(" ")}\n${output}`,
            ),
          );
        }
      });
    } catch (error) {
      return Promise.reject(error);
    }
    attachChildProcessLifecycle(child);
    if (child.pid !== undefined) {
      /** @type {ProcessEntry} */ const entry = { child };
      this.#processes.set(child.pid, entry);
      child.once("close", () => {
        entry.exited = !isChildTreeAlive(child);
      });
    }
    // Discover detached startup children even if their parent's startup fails.
    const watcher = setInterval(() => {
      discovery ??= this.#collect()
        .catch((/** @type {unknown} */ error) => {
          const message = error instanceof Error ? error.message : JSON.stringify(error);
          if (message !== discoveryError) {
            console.error(`[real-pi-smoke] process discovery: ${message}`);
          }
          discoveryError = message;
        })
        .finally(() => {
          discovery = undefined;
        });
    }, 100);
    // The outer finally stops parents AND detached workers; rejecting must not kill parents first.
    const timer = setTimeout(() => {
      completion.reject(
        new Error(`${label} timed out after ${timeoutMs}ms\nCommand: ${command} ${args.join(" ")}`),
      );
    }, timeoutMs);
    const cancel = () => {
      /** @type {unknown} */ const reason = signal.reason;
      completion.reject(reason);
    };
    signal.addEventListener("abort", cancel, { once: true });
    child.stdin?.on("error", () => {
      // A command may exit without reading RPC input; execFile reports its exit failure.
    });
    // A function input owns a persistent RPC stdin and closes it to request orderly shutdown.
    try {
      if (typeof input === "function") {
        input(child);
      } else {
        child.stdin?.end(input);
      }
    } catch (error) {
      completion.reject(error);
    }
    async function waitForCompletion() {
      try {
        return await completion.promise;
      } finally {
        clearTimeout(timer);
        clearInterval(watcher);
        signal.removeEventListener("abort", cancel);
        await discovery;
      }
    }
    return waitForCompletion();
  }

  #readRunPids(/** @type {(error: unknown) => void} */ onError) {
    const { env } = this.#options;
    const agentDir = env["PI_CODING_AGENT_DIR"];
    const runtimeDir = env["PI_INTERCOM_RUNTIME_DIR"];
    if (agentDir === undefined || runtimeDir === undefined) {
      throw new Error(
        "PI_CODING_AGENT_DIR and PI_INTERCOM_RUNTIME_DIR are required for ownership discovery",
      );
    }
    const runs = join(agentDir, "sessions", "agent-runs");
    for (const file of filesIn(runs, onError)) {
      if (basename(file) === "process.json" && basename(dirname(file)) === "actor.lock") {
        try {
          /** @type {unknown} */
          const record = JSON.parse(readFileSync(file, "utf8"));
          assert.ok(typeof record === "object" && record !== null && "pid" in record);
          assert.ok(typeof record.pid === "number");
          this.#remember(record.pid);
        } catch (error) {
          onError(new Error(`${file}: ${errorMessage(error)}`, { cause: error }));
        }
      }
    }
    const brokerPid = join(runtimeDir, "broker.pid");
    if (existsSync(brokerPid)) {
      this.#remember(Number(readFileSync(brokerPid, "utf8").split("\n")[0]), true);
    }
  }

  async #processTable(/** @type {number} */ deadline) {
    const timeout = deadline - Date.now();
    if (timeout <= 0) {
      throw new Error("Timed out discovering owned child processes");
    }
    const { stdout } = await execFileAsync(PS_COMMAND, ["-eo", "pid=,ppid="], {
      env: this.#options.env,
      encoding: "utf8",
      timeout,
    });
    /** @type {Map<number, number[]>} */
    const table = new Map();
    for (const line of stdout.trim().split("\n")) {
      const [pid, ppid] = line.trim().split(/\s+/).map(Number);
      if (pid !== undefined && ppid !== undefined) {
        const children = table.get(ppid) ?? [];
        children.push(pid);
        table.set(ppid, children);
      }
    }
    return table;
  }

  async #discoverChildren(
    /** @type {number} */ parent,
    /** @type {number} */ timeout,
    /** @type {{ deadline: number, table?: Promise<Map<number, number[]>> }} */ fallback,
  ) {
    if (fallback.table === undefined) {
      try {
        const { stdout } = await execFileAsync("pgrep", ["-P", String(parent)], {
          env: this.#options.env,
          encoding: "utf8",
          timeout,
        });
        for (const pid of stdout.trim().split(/\s+/).filter(Boolean)) {
          this.#remember(Number(pid));
        }
        return;
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === 1) {
          return; // pgrep exit 1 means there are no matching children.
        }
        if (!hasErrorCode(error, "ENOENT")) {
          throw error;
        }
        // The full process-table scan can take longer than a single pgrep probe.
        // Spend the remaining discovery budget once and reuse the snapshot for descendants.
        fallback.table = this.#processTable(fallback.deadline);
      }
    }
    for (const pid of (await fallback.table).get(parent) ?? []) {
      this.#remember(pid);
    }
  }

  async #collect(/** @type {number} */ deadline = Date.now() + STOP_TIMEOUT_MS) {
    /** @type {Error | undefined} */ let lastError;
    const onError = (/** @type {unknown} */ error) => {
      lastError = error instanceof Error ? error : new Error(errorMessage(error), { cause: error });
    };
    try {
      this.#readRunPids(onError);
    } catch (error) {
      onError(error);
    }
    // Visit newly remembered grandchildren too, before signalling parents. Never scan argv globally.
    const fallback = { deadline };
    for (const [pid, entry] of this.#processes) {
      if (entry.exited !== true) {
        entry.exited = !isChildTreeAlive(entry.child);
      }
      if (!entry.exited) {
        // The Map expands during discovery; sequential traversal covers newly found grandchildren.
        const timeout = Math.min(1000, deadline - Date.now());
        if (timeout <= 0) {
          throw lastError ?? new Error("Timed out discovering owned child processes");
        }
        try {
          await this.#discoverChildren(pid, timeout, fallback);
        } catch (error) {
          onError(error);
        }
      }
    }
    if (lastError !== undefined) {
      throw lastError;
    }
  }

  #alive() {
    /** @type {ProcessEntry[]} */ const alive = [];
    for (const entry of this.#processes.values()) {
      if (entry.exited !== true) {
        entry.exited = !isChildTreeAlive(entry.child);
      }
      if (!entry.exited) {
        alive.push(entry);
      }
    }
    return alive;
  }

  #signal(/** @type {ProcessEntry[]} */ alive) {
    const workers = alive.filter((entry) => entry.broker !== true);
    // Stop the broker last so exiting workers cannot restart it during cleanup.
    for (const entry of workers.length > 0 ? workers : alive) {
      if (entry.stoppedAt === undefined) {
        entry.stoppedAt = Date.now();
        trySignalChildTree(entry.child, "SIGTERM");
      } else if (Date.now() - entry.stoppedAt >= 3000) {
        trySignalChildTree(entry.child, "SIGKILL");
      }
    }
  }

  async stop() {
    const deadline = Date.now() + STOP_TIMEOUT_MS;
    /** @type {string | undefined} */ let lastError;
    while (true) {
      try {
        // Ownership discovery must finish before this iteration signals processes.
        await this.#collect(deadline);
        lastError = undefined;
      } catch (error) {
        // Retain the controller and credentials if ownership cannot yet be read.
        const message = errorMessage(error);
        if (message !== lastError) {
          console.error(`[real-pi-smoke] waiting for owned-process cleanup: ${message}`);
        }
        lastError = message;
      }
      const alive = this.#alive();
      if (lastError === undefined && alive.length === 0) {
        return;
      }
      this.#signal(alive);
      if (Date.now() >= deadline) {
        const reason = lastError ?? `${alive.length} owned processes still running`;
        throw new Error(
          `Could not finish owned-process cleanup for ${this.#options.root}: ${reason}`,
        );
      }
      // Recheck liveness after signals; concurrent polling would race tree cleanup.
      await delay(50);
    }
  }
}
