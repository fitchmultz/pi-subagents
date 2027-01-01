import { spawn } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { loadConfig } from "../config.ts";
import { brokerLaunchArgs } from "./artifact.ts";
import { prepareBrokerSocketPath } from "./paths.ts";
import {
  blockedUpgradeWarning,
  brokerNeedsUpgrade,
  brokerRuntimePath,
  brokerSpawnLockPath,
  checkSocketConnectable,
  getBrokerSpawnOptions,
  hasExited,
  notRunningReceipt,
  readBrokerStatus,
  readClaimOrderedOwner,
  releaseSpawnErrorHandler,
  runningOwner,
  skippedUpgradeWarning,
  toError,
  upgradeHealthyBroker,
  upgradeTarget,
  type Launch,
  type LiveOwner,
  type UpgradeReceipt,
} from "./upgrade.ts";
import { isBrokerVersion } from "./version.ts";

export { getBrokerSpawnOptions, readBrokerStatus };

/** Recheck the socket and the native birth while the replacement owns the spawn claim. */
export async function takeoverOwner(pid: number, explicit: boolean): Promise<LiveOwner> {
  const owner = await runningOwner();
  if (
    owner.kind !== "live" ||
    owner.pid !== pid ||
    !owner.hasNativeIdentity ||
    !brokerNeedsUpgrade(await upgradeTarget(owner, explicit), explicit) ||
    !(await isBrokerRunning())
  ) {
    throw new Error("Broker ownership or version changed; refusing takeover.");
  }
  return owner;
}

export async function waitForOwnerExit(owner: LiveOwner, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (!(await hasExited(owner))) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(20);
  }
  return true;
}

export async function upgradeRunningBroker(agentDir?: string): Promise<UpgradeReceipt> {
  if (!(await isBrokerRunning())) {
    await stopUnhealthyBrokerBeforeSpawn();
    return notRunningReceipt();
  }
  const config = loadConfig(undefined, agentDir);
  const result = await upgradeHealthyBroker({
    ...getBrokerLaunchSpec(brokerRuntimePath(), config.brokerCommand, config.brokerArgs),
    upgrade: true,
    ...(agentDir === undefined ? {} : { agentDir }),
  });
  if (result.status === "blocked") {
    throw new Error(`Live broker ownership is uncertain; refusing takeover. ${result.reason}.`);
  }
  return result;
}

export function getBrokerLaunchSpec(
  brokerPath: string,
  brokerCommand: string,
  brokerArgs: readonly string[],
): { command: string; args: string[] } {
  return {
    command: brokerCommand,
    args: [...brokerArgs, brokerPath],
  };
}

async function prepareRunningBroker(
  launch: Launch,
  warning: (message?: string) => void,
): Promise<"not-running" | "unchanged" | "replaced"> {
  const { signal } = launch;
  if (!(await checkSocketConnectable(signal))) {
    return "not-running";
  }
  let firstRead = await readClaimOrderedOwner(signal);
  if (firstRead.claiming && firstRead.owner.kind === "absent") {
    await waitForBroker(undefined, signal);
    firstRead = await readClaimOrderedOwner(signal);
  }
  if (launch.command !== process.execPath) {
    warning(skippedUpgradeWarning(launch, firstRead.owner));
    return "unchanged";
  }
  const upgrade = await upgradeHealthyBroker(launch, firstRead);
  if (upgrade.status === "not-running") {
    return "not-running";
  }
  if (upgrade.status === "blocked") {
    warning(blockedUpgradeWarning(upgrade.reason));
    return "unchanged";
  }
  warning();
  return upgrade.status === "upgraded" ? "replaced" : "unchanged";
}

/**
 * Ensure a healthy broker is running at the current package version, returning `true` when
 * a broker was spawned or upgraded in place (so an existing client should reconnect).
 */
export async function ensureBrokerReady(
  brokerCommand: string,
  brokerArgs: readonly string[],
  warning: (message?: string) => void = (message) => {
    if (message !== undefined) {
      console.warn(message);
    }
  },
  agentDir?: string,
  signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  prepareBrokerSocketPath();
  const launch: Launch = {
    ...getBrokerLaunchSpec(brokerRuntimePath(), brokerCommand, brokerArgs),
    ...(agentDir === undefined ? {} : { agentDir }),
    signal,
  };
  const running = await prepareRunningBroker(launch, warning);
  signal?.throwIfAborted();
  if (running !== "not-running") {
    return running === "replaced";
  }

  warning();
  await stopUnhealthyBrokerBeforeSpawn(signal);
  signal?.throwIfAborted();

  const child = spawn(
    launch.command,
    brokerLaunchArgs(launch.command, launch.args),
    getBrokerSpawnOptions(launch.agentDir),
  );
  child.unref();

  await new Promise<void>((resolve, reject) => {
    const controller = new AbortController();
    const waiting = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const cleanup = () => {
      if (controller.signal.aborted) {
        return;
      }
      child.off("exit", onExit);
      releaseSpawnErrorHandler(child, onError);
      controller.abort();
    };
    const onError = (error: Readonly<Error>) => {
      cleanup();
      reject(new Error(`Failed to spawn intercom broker: ${error.message}`, { cause: error }));
    };
    // An already-published competitor counts as success when our candidate exits.
    // Otherwise fail promptly so the connection owner can retry a failed launch.
    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null) => {
      isBrokerReady(waiting)
        .then((ready) => {
          cleanup();
          if (ready) {
            resolve();
          } else {
            const exit = exitSignal === null ? `code ${code ?? "unknown"}` : `signal ${exitSignal}`;
            reject(new Error(`Intercom broker exited before startup with ${exit}`));
          }
        })
        .catch((error: unknown) => {
          cleanup();
          reject(toError(error));
        });
    };
    child.once("error", onError);
    child.once("exit", onExit);
    waitForBroker(undefined, waiting)
      .then(() => {
        cleanup();
        resolve();
      })
      .catch((error: unknown) => {
        cleanup();
        reject(toError(error));
      });
  });
  signal?.throwIfAborted();
  if (launch.command === process.execPath) {
    const upgrade = await upgradeHealthyBroker(launch);
    if (upgrade.status === "blocked") {
      warning(blockedUpgradeWarning(upgrade.reason));
    }
  } else {
    const deferredWarning = skippedUpgradeWarning(launch, await runningOwner(signal));
    signal?.throwIfAborted();
    if (deferredWarning !== undefined) {
      warning(deferredWarning);
    }
  }
  return true;
}

export async function spawnBrokerIfNeeded(
  brokerCommand: string,
  brokerArgs: readonly string[],
  warning?: (message?: string) => void,
  agentDir?: string,
): Promise<void> {
  await ensureBrokerReady(brokerCommand, brokerArgs, warning, agentDir);
}

interface ConnectableBrokerClient {
  readonly brokerVersion: string | null;
  readonly isConnected: () => boolean;
}

export interface ConnectFirstHandlers<T extends ConnectableBrokerClient> {
  readonly create: () => T;
  readonly connect: (client: T) => Promise<void>;
  readonly discard: (client: T) => Promise<void>;
  readonly isCurrent: (client: T) => boolean;
  readonly warning?: (message?: string) => void;
}

async function tryUpgradeAfterConnect<T extends ConnectableBrokerClient>(
  client: T,
  brokerCommand: string,
  brokerArgs: readonly string[],
  handlers: ConnectFirstHandlers<T>,
  agentDir?: string,
  signal?: AbortSignal,
): Promise<T | undefined> {
  if (
    !isBrokerVersion(client.brokerVersion) ||
    !brokerNeedsUpgrade({ version: client.brokerVersion })
  ) {
    handlers.warning?.();
    return client;
  }
  let replaced: boolean;
  try {
    replaced = await ensureBrokerReady(
      brokerCommand,
      brokerArgs,
      handlers.warning,
      agentDir,
      signal,
    );
  } catch (error) {
    await handlers.discard(client);
    throw toError(error);
  }
  if (!replaced && handlers.isCurrent(client) && client.isConnected()) {
    return client;
  }
  await handlers.discard(client);
  return undefined;
}

/** Connect directly to a warm broker first; spawn or upgrade only on miss or older version. */
export async function connectOrSpawnBroker<T extends ConnectableBrokerClient>(
  brokerCommand: string,
  brokerArgs: readonly string[],
  handlers: ConnectFirstHandlers<T>,
  agentDir?: string,
  signal?: AbortSignal,
): Promise<T> {
  signal?.throwIfAborted();
  prepareBrokerSocketPath();
  const first = handlers.create();
  let connected = false;
  try {
    await handlers.connect(first);
    signal?.throwIfAborted();
    connected = true;
  } catch {
    await handlers.discard(first);
    signal?.throwIfAborted();
  }
  if (connected) {
    const kept = await tryUpgradeAfterConnect(
      first,
      brokerCommand,
      brokerArgs,
      handlers,
      agentDir,
      signal,
    );
    if (kept !== undefined) {
      return kept;
    }
  } else {
    await ensureBrokerReady(brokerCommand, brokerArgs, handlers.warning, agentDir, signal);
  }
  signal?.throwIfAborted();
  const second = handlers.create();
  try {
    await handlers.connect(second);
    signal?.throwIfAborted();
    return second;
  } catch (error) {
    await handlers.discard(second);
    throw toError(error);
  }
}

async function isBrokerReady(signal?: AbortSignal): Promise<boolean> {
  return (await checkSocketConnectable(signal)) && (await runningOwner(signal)).kind === "live";
}

export async function isBrokerRunning(): Promise<boolean> {
  return checkSocketConnectable();
}

export async function assertBrokerCanStart(): Promise<void> {
  if (await isBrokerRunning()) {
    throw new Error("Intercom broker is already running; refusing to replace its socket.");
  }
  await stopUnhealthyBrokerBeforeSpawn();
}

export async function stopUnhealthyBrokerBeforeSpawn(signal?: AbortSignal): Promise<void> {
  if (await checkSocketConnectable(signal)) {
    return;
  }
  const owner = await runningOwner(signal);
  signal?.throwIfAborted();
  switch (owner.kind) {
    case "absent":
      return;
    case "live":
      throw new Error(
        `Intercom broker PID ${owner.pid} may still own accepted work but its socket is unhealthy; refusing to spawn a second broker. Let the broker exit normally, then retry.`,
      );
    case "uncertain":
      throw new Error(
        `${owner.reason}; refusing to spawn a second broker while ownership is uncertain.`,
      );
  }
}

export async function waitForBroker(timeoutMs = 5000, signal?: AbortSignal): Promise<void> {
  const start = Date.now();
  let delay = 2;
  while (Date.now() - start < timeoutMs) {
    signal?.throwIfAborted();
    // Each probe must finish before the next to avoid parallel socket attempts.
    if (await isBrokerReady(signal)) {
      return;
    }
    // Probe frequently during a cold start, then back off for slow launchers.
    await sleep(delay, undefined, { signal });
    delay = Math.min(delay * 1.1, 100);
  }
  throw new Error(
    `Broker failed to start within timeout. Startup claim: ${brokerSpawnLockPath()}. Live or uncertain owners are not reclaimed.`,
  );
}
