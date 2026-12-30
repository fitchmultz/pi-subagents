import { spawn } from "node:child_process";
import {
  observeChildProcessReplaced,
  observeChildProcessStatus,
} from "../../shared/post-exit-stdio-guard.ts";
import { isLinuxProcessReplaced, readLinuxProcess } from "../../shared/linux-process.ts";
import {
  brokerPackageBuild,
  brokerPackageVersion,
  isBrokerVersion,
  parseBrokerStatus,
  shouldUpgrade,
  type BrokerBuild,
  type BrokerStatus,
} from "./version.ts";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { getPiAgentDir } from "../agent-dir.ts";
import { loadConfig } from "../config.ts";
import {
  getBrokerRuntimeDir,
  getBrokerSocketPath,
  isOwnedBrokerSocket,
  prepareBrokerSocketPath,
} from "./paths.ts";
import { observeBrokerOwner } from "./pid.ts";
import { createMessageReader, writeMessage } from "./framing.ts";
import { isSpawnClaimActive } from "./spawn-claim.ts";
import { resolveRuntimeModulePath } from "../../shared/runtime-module-path.ts";
import { errorMessage, hasErrorCode, isRecord } from "../../shared/unknown.ts";

function brokerRuntimePath(): string {
  return resolveRuntimeModulePath(import.meta.url, "./broker");
}

function explicitUpgradeCommand(): string {
  const path = brokerRuntimePath();
  const quoted = /^[A-Za-z0-9_./:@%+=,-]+$/.test(path)
    ? path
    : `'${path.replaceAll("'", "'\\''")}'`;
  return `node ${quoted} --upgrade`;
}

function brokerPidPath(): string {
  return join(getBrokerRuntimeDir(), "broker.pid");
}

function brokerSpawnLockPath(): string {
  return join(getBrokerRuntimeDir(), "broker.spawn.lock");
}

function runningOwner(signal?: AbortSignal) {
  return observeBrokerOwner(brokerPidPath(), signal);
}
type Owner = Awaited<ReturnType<typeof runningOwner>>;
type LiveOwner = Extract<Owner, { kind: "live" }> & BrokerBuild;
function brokerNeedsUpgrade(live: BrokerBuild, explicit = false): boolean {
  const candidate = explicit ? brokerPackageBuild() : { version: brokerPackageVersion() };
  return shouldUpgrade(live, candidate, explicit);
}

type BrokerStatusAttempt =
  | { readonly kind: "status"; readonly build: BrokerStatus }
  | { readonly kind: "reconnect" }
  | { readonly kind: "transient"; readonly error: Error }
  | { readonly kind: "closed" }
  | { readonly kind: "failed"; readonly error: Error };

class LegacyBrokerStatusError extends Error {
  constructor() {
    super(
      "Broker closed before reporting its build. Older brokers require a newer package version for the first in-place upgrade.",
    );
    this.name = "LegacyBrokerStatusError";
  }
}

function isTransientListenerError(error: Error, connected: boolean): boolean {
  return (
    hasErrorCode(error, "ENOENT") ||
    hasErrorCode(error, "ECONNREFUSED") ||
    (connected && (hasErrorCode(error, "ECONNRESET") || hasErrorCode(error, "EPIPE")))
  );
}

function readBrokerStatusOnce(
  path: string,
  timeout: number,
  signal?: AbortSignal,
): Promise<BrokerStatusAttempt> {
  const socket = net.connect({ path, signal });
  let connected = false;
  return new Promise<BrokerStatusAttempt>((resolve) => {
    socket.setTimeout(timeout, () =>
      resolve({ kind: "failed", error: new Error("Broker status timed out.") }),
    );
    socket.once("connect", () => {
      connected = true;
      writeMessage(socket, { type: "broker_status" });
    });
    socket.once("error", (error) =>
      resolve(
        isTransientListenerError(error, connected)
          ? { kind: "transient", error }
          : { kind: "failed", error },
      ),
    );
    socket.once("close", () => resolve({ kind: "closed" }));
    socket.on(
      "data",
      createMessageReader(
        (msg) => {
          if (isRecord(msg) && msg.type === "reconnect") {
            resolve({ kind: "reconnect" });
            return;
          }
          const build =
            isRecord(msg) && msg.type === "broker_status" ? parseBrokerStatus(msg) : undefined;
          if (!build) {
            resolve({ kind: "failed", error: new Error("Invalid Intercom broker status.") });
            return;
          }
          resolve({ kind: "status", build });
        },
        (error) => resolve({ kind: "failed", error }),
      ),
    );
  }).finally(() => socket.destroy());
}

async function waitForStatusRetry(deadline: number, signal?: AbortSignal): Promise<void> {
  if (Date.now() >= deadline) {
    throw new Error("Broker status timed out.");
  }
  await sleep(25, undefined, { signal });
}

/** Query the live socket without creating a runtime directory or acquiring a spawn claim. */
export async function readBrokerStatus(
  timeout = 1000,
  signal?: AbortSignal,
): Promise<BrokerStatus> {
  const deadline = Date.now() + timeout;
  let handoff = false;
  for (;;) {
    signal?.throwIfAborted();
    const path = getBrokerSocketPath();
    if (!isOwnedBrokerSocket(path)) {
      if (!handoff && !isSpawnClaimActive(brokerSpawnLockPath())) {
        throw new Error("Broker socket changed before the status check.");
      }
      handoff = true;
    } else {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("Broker status timed out.");
      }
      const attempt = await readBrokerStatusOnce(path, remaining, signal);
      signal?.throwIfAborted();
      switch (attempt.kind) {
        case "status":
          return attempt.build;
        case "failed":
          throw attempt.error;
        case "reconnect":
          handoff = true;
          break;
        case "transient":
          if (!handoff && !isSpawnClaimActive(brokerSpawnLockPath())) {
            throw attempt.error;
          }
          handoff = true;
          break;
        case "closed":
          if (!handoff && !isSpawnClaimActive(brokerSpawnLockPath())) {
            throw new LegacyBrokerStatusError();
          }
          handoff = true;
          break;
      }
    }
    await waitForStatusRetry(deadline, signal);
  }
}

/** Never attribute a different socket owner's build to the PID we observed. */
async function upgradeTarget(owner: LiveOwner, explicit = false): Promise<LiveOwner> {
  if (!explicit || brokerNeedsUpgrade(owner)) {
    return owner;
  }
  const build = await readBrokerStatus();
  if (build.pid !== owner.pid || build.version !== owner.version) {
    throw new Error("Broker status does not match the observed owner.");
  }
  return { ...owner, ...build };
}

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

type UpgradeReceipt =
  | { status: "not-running"; version: string }
  | (BrokerBuild & {
      status: "upgraded" | "up-to-date";
      previousVersion: string;
      pid: number;
    });
type UpgradeBlocked = { readonly status: "blocked"; readonly reason: string };
type UpgradeOutcome = UpgradeReceipt | UpgradeBlocked;

async function hasExited(owner: LiveOwner, signal?: AbortSignal): Promise<boolean> {
  try {
    signal?.throwIfAborted();
    process.kill(owner.pid, 0);
    if (process.platform === "linux") {
      const current = readLinuxProcess(owner.pid);
      return (
        current !== undefined &&
        (current.zombie === true || isLinuxProcessReplaced(owner.pid, owner.identity, current))
      );
    }
    const status = await observeChildProcessStatus(owner.pid, signal);
    signal?.throwIfAborted();
    return (
      status?.zombie === true ||
      (await observeChildProcessReplaced(owner.pid, owner.identity, {
        mode: "require-monotonic-or-utc-proof",
        signal,
        published: owner.published,
        clock: owner.clock,
      }))
    );
  } catch (error) {
    if (hasErrorCode(error, "ESRCH")) {
      return true;
    }
    throw error;
  }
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

type Launch = ReturnType<typeof getBrokerLaunchSpec> & {
  readonly upgrade?: boolean;
  readonly agentDir?: string;
  readonly signal?: AbortSignal | undefined;
};

type ReplaceProgress =
  | "progressed"
  | { readonly failed: string; readonly phase: "status" | "launcher" };
type ReplaceOutcome = ReplaceProgress | UpgradeBlocked;

interface ClaimOrderedOwner {
  readonly claiming: boolean;
  readonly owner: Owner;
}

async function readClaimOrderedOwner(signal?: AbortSignal): Promise<ClaimOrderedOwner> {
  // Candidates write broker.pid before releasing broker.spawn.lock, so readers
  // must inspect the claim first and broker.pid second.
  const claiming = isSpawnClaimActive(brokerSpawnLockPath());
  const owner = await runningOwner(signal);
  signal?.throwIfAborted();
  return { claiming, owner };
}

async function replacementExitOutcome(
  replacement: ReturnType<typeof spawn>,
  owner: LiveOwner,
  launch: Launch,
): Promise<ReplaceOutcome | undefined> {
  if (replacement.exitCode === null && replacement.signalCode === null) {
    return undefined;
  }
  if (replacement.exitCode === 0) {
    return "progressed";
  }
  const { claiming, owner: after } = await readClaimOrderedOwner(launch.signal);
  if (
    claiming ||
    after.kind !== "live" ||
    after.pid !== owner.pid ||
    !brokerNeedsUpgrade(after, launch.upgrade)
  ) {
    return "progressed";
  }
  const exit =
    replacement.signalCode === null
      ? `code ${replacement.exitCode ?? "unknown"}`
      : `signal ${replacement.signalCode}`;
  return { failed: exit, phase: "launcher" };
}

async function readMatchingStatus(owner: LiveOwner, signal?: AbortSignal): Promise<BrokerStatus> {
  const status = await readBrokerStatus(undefined, signal);
  if (status.pid !== owner.pid) {
    throw new Error("Broker status does not match the observed owner.");
  }
  return status;
}

const ignoreLateSpawnError = () => undefined;

function releaseSpawnErrorHandler(
  child: ReturnType<typeof spawn>,
  handler: (error: Error) => void,
): void {
  child.off("error", handler);
  if (child.exitCode === null && child.signalCode === null) {
    child.on("error", ignoreLateSpawnError);
  }
}

type UpgradeLaunchSpec = {
  readonly agentDir: string | undefined;
  readonly command: string;
  readonly args: string[];
};
type UpgradeLaunch = ({ readonly status: "launch" } & UpgradeLaunchSpec) | UpgradeBlocked;

function resolveUpgradeLaunch(launch: Launch, statusAgentDir: string | undefined): UpgradeLaunch {
  const { agentDir, command, args } = launch;
  const effectiveAgentDir = statusAgentDir ?? agentDir;
  if (effectiveAgentDir === undefined) {
    return { status: "launch", agentDir, command, args };
  }
  const config = loadConfig(undefined, effectiveAgentDir);
  if (launch.upgrade !== true && config.brokerCommand !== process.execPath) {
    return {
      status: "blocked",
      reason: `the incumbent profile configures custom brokerCommand "${config.brokerCommand}". Run "${explicitUpgradeCommand()}" to upgrade it in place`,
    };
  }
  const configuredLauncher =
    config.brokerCommand !== process.execPath || config.brokerArgs.length > 0;
  if (effectiveAgentDir !== (agentDir ?? getPiAgentDir()) || configuredLauncher) {
    return {
      status: "launch",
      agentDir: effectiveAgentDir,
      ...getBrokerLaunchSpec(brokerRuntimePath(), config.brokerCommand, config.brokerArgs),
    };
  }
  return { status: "launch", agentDir: effectiveAgentDir, command, args };
}

function allowsLegacyStatusFallback(launch: Launch, error: unknown): boolean {
  return (
    error instanceof LegacyBrokerStatusError &&
    (launch.agentDir !== undefined || launch.upgrade === true)
  );
}

function statusFailureMessage(error: unknown): string {
  return error instanceof LegacyBrokerStatusError
    ? `Running broker closed before reporting its profile; run an explicit broker upgrade ("${explicitUpgradeCommand()}") to replace it.`
    : toError(error).message;
}

async function replacementStatus(
  owner: LiveOwner,
  launch: Launch,
): Promise<{ status: BrokerStatus | undefined } | { outcome: ReplaceOutcome }> {
  const { signal } = launch;
  try {
    return { status: await readMatchingStatus(owner, signal) };
  } catch (error) {
    signal?.throwIfAborted();
    if (allowsLegacyStatusFallback(launch, error)) {
      return { status: undefined };
    }
    const current = await runningOwner(signal);
    signal?.throwIfAborted();
    return {
      outcome:
        current.kind !== "live" || current.pid !== owner.pid
          ? "progressed"
          : { failed: statusFailureMessage(error), phase: "status" },
    };
  }
}

async function replaceOwner(
  owner: LiveOwner,
  launch: Launch,
  deadline: number,
): Promise<ReplaceOutcome> {
  const { signal } = launch;
  const incumbent = await replacementStatus(owner, launch);
  if ("outcome" in incumbent) {
    return incumbent.outcome;
  }
  const { status } = incumbent;
  let resolved: UpgradeLaunchSpec = {
    agentDir: launch.agentDir,
    command: launch.command,
    args: launch.args,
  };
  if (status !== undefined) {
    const next = resolveUpgradeLaunch(launch, status.agentDir);
    if (next.status === "blocked") {
      return next;
    }
    resolved = next;
  }
  // Let the caller observe the expired deadline instead of spawning a late replacement.
  if (Date.now() >= deadline) {
    return "progressed";
  }
  signal?.throwIfAborted();
  // A detached replacement owns its own handoff; cancelling this waiter must not kill it.
  const replacement = spawn(
    resolved.command,
    [
      ...resolved.args,
      ...(launch.upgrade === true ? ["--upgrade"] : []),
      "--replace-pid",
      String(owner.pid),
    ],
    getBrokerSpawnOptions(resolved.agentDir),
  );
  replacement.unref();
  let failed: Error | undefined;
  const onError = (error: Error) => {
    failed = error;
  };
  replacement.once("error", onError);
  try {
    while (Date.now() < deadline) {
      await sleep(25, undefined, { signal });
      if (failed !== undefined) {
        throw failed;
      }
      const next = await runningOwner(signal);
      signal?.throwIfAborted();
      if (next.kind === "live" && next.pid !== owner.pid) {
        return "progressed";
      }
      const exited = await replacementExitOutcome(replacement, owner, launch);
      if (exited !== undefined) {
        return exited;
      }
    }
    return "progressed";
  } finally {
    releaseSpawnErrorHandler(replacement, onError);
  }
}

function receipt(initial: LiveOwner, owner: LiveOwner): UpgradeReceipt {
  return {
    status: owner.pid === initial.pid ? "up-to-date" : "upgraded",
    previousVersion: initial.version,
    version: owner.version,
    commit: owner.commit,
    root: owner.root,
    pid: owner.pid,
  };
}

function notRunningReceipt(): UpgradeReceipt {
  return { status: "not-running", version: brokerPackageVersion() };
}

async function waitForSettledOwner(
  deadline: number,
  initial: ClaimOrderedOwner,
  signal?: AbortSignal,
): Promise<Owner> {
  if (!initial.claiming) {
    return initial.owner;
  }
  let rollbackDeadline: number | undefined;
  while (Date.now() < deadline) {
    await sleep(25, undefined, { signal });
    const { claiming, owner } = await readClaimOrderedOwner(signal);
    if (claiming) {
      rollbackDeadline = undefined;
      continue;
    }
    // The claim can lapse before the incumbent handles EOF and restores a readable broker.pid.
    rollbackDeadline ??= Math.min(deadline, Date.now() + 2_000);
    if (owner.kind === "live" || Date.now() >= rollbackDeadline) {
      return owner;
    }
  }
  throw new Error("Broker upgrade did not settle within timeout.");
}

async function upgradeHealthyBroker(
  launch: Launch,
  firstRead?: ClaimOrderedOwner,
): Promise<UpgradeOutcome> {
  const deadline = Date.now() + 8000;
  const read = firstRead ?? (await readClaimOrderedOwner(launch.signal));
  // An older incumbent can still be upgraded while another launcher contends for its claim.
  const settled =
    read.owner.kind === "live" && brokerNeedsUpgrade(read.owner)
      ? read.owner
      : await waitForSettledOwner(deadline, read, launch.signal);
  launch.signal?.throwIfAborted();
  const initial =
    settled.kind === "absent"
      ? await nextUpgradeOwner(deadline, { claiming: false, owner: settled }, launch.signal)
      : settled;
  if (initial === "not-running") {
    return notRunningReceipt();
  }
  if (initial.kind === "uncertain") {
    return { status: "blocked", reason: initial.reason };
  }
  const target = await upgradeTarget(initial, launch.upgrade);
  if (!brokerNeedsUpgrade(target, launch.upgrade)) {
    return receipt(target, target);
  }
  return await upgradeFrom(target, launch, deadline);
}

async function nextUpgradeOwner(
  deadline: number,
  initialRead: ClaimOrderedOwner,
  signal?: AbortSignal,
  initialPid?: number,
): Promise<Exclude<Owner, { kind: "absent" }> | "not-running"> {
  let read = initialRead;
  while (Date.now() < deadline) {
    const owner = await waitForSettledOwner(deadline, read, signal);
    if (owner.kind !== "absent") {
      return owner;
    }
    const connectable = await checkSocketConnectable(signal);
    // A cold starter can claim and publish while the async socket probe is in flight.
    read = await readClaimOrderedOwner(signal);
    if (read.claiming) {
      continue;
    }
    if (read.owner.kind !== "absent") {
      return read.owner;
    }
    return connectable
      ? { kind: "uncertain", reason: "Broker PID record is absent" }
      : "not-running";
  }
  const target = initialPid === undefined ? "" : ` for PID ${initialPid}`;
  throw new Error(`Broker upgrade did not complete${target} within timeout.`);
}

async function recordFailure(
  outcome: ReplaceProgress,
  failures: number,
  signal?: AbortSignal,
): Promise<number> {
  if (outcome === "progressed") {
    await sleep(25, undefined, { signal });
    return 0;
  }
  if (failures + 1 >= 2) {
    throw new Error(
      outcome.phase === "status"
        ? outcome.failed
        : `Intercom broker upgrade launcher exited before takeover (${outcome.failed}).`,
    );
  }
  await sleep(100, undefined, { signal });
  return failures + 1;
}

function isBlockedUpgrade(outcome: ReplaceOutcome): outcome is UpgradeBlocked {
  return typeof outcome === "object" && "status" in outcome;
}

async function isUpgradeComplete(
  initial: LiveOwner,
  owner: LiveOwner,
  signal?: AbortSignal,
): Promise<boolean> {
  const settled = await readClaimOrderedOwner(signal);
  return (
    !settled.claiming &&
    settled.owner.kind === "live" &&
    settled.owner.pid === owner.pid &&
    (await hasExited(initial, signal)) &&
    (await checkSocketConnectable(signal))
  );
}

async function upgradeFrom(
  initial: LiveOwner,
  launch: Launch,
  deadline: number,
): Promise<UpgradeOutcome> {
  const { signal } = launch;
  let owner = initial;
  let failures = 0;
  for (;;) {
    signal?.throwIfAborted();
    if (!brokerNeedsUpgrade(owner, launch.upgrade)) {
      if (await isUpgradeComplete(initial, owner, signal)) {
        return receipt(initial, owner);
      }
      await sleep(25, undefined, { signal });
    } else if (!owner.hasNativeIdentity) {
      return {
        status: "blocked",
        reason: `Broker PID ${owner.pid} has no verified native identity`,
      };
    } else {
      const outcome = await replaceOwner(owner, launch, deadline);
      if (isBlockedUpgrade(outcome)) {
        return outcome;
      }
      failures = await recordFailure(outcome, failures, signal);
    }
    const next = await nextUpgradeOwner(
      deadline,
      await readClaimOrderedOwner(signal),
      signal,
      initial.pid,
    );
    if (next === "not-running") {
      return notRunningReceipt();
    }
    if (next.kind === "uncertain") {
      throw new Error("Broker ownership changed during upgrade");
    }
    owner = await upgradeTarget(next, launch.upgrade);
  }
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

export function getBrokerSpawnOptions(agentDir?: string): {
  detached: true;
  stdio: "ignore";
  cwd: string;
  env: NodeJS.ProcessEnv;
} {
  const root = join(dirname(brokerRuntimePath()), "..", "..", "..");
  return {
    detached: true,
    stdio: "ignore",
    cwd: existsSync(root) ? root : homedir(),
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      ...(agentDir === undefined ? {} : { PI_CODING_AGENT_DIR: agentDir }),
    },
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

function skippedUpgradeWarning(launch: Launch, owner: Owner): string | undefined {
  if (owner.kind !== "live" || !brokerNeedsUpgrade(owner)) {
    return undefined;
  }
  return `Intercom broker PID ${owner.pid} is running v${owner.version} (installed v${brokerPackageVersion()}), and automatic in-place upgrade is disabled for custom brokerCommand "${launch.command}". Run "${explicitUpgradeCommand()}" to upgrade it in place.`;
}

function blockedUpgradeWarning(reason: string): string {
  return `Intercom broker automatic in-place upgrade was skipped: ${reason}. The current broker keeps running; the new version can start once the current broker exits.`;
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

  const child = spawn(launch.command, launch.args, getBrokerSpawnOptions(launch.agentDir));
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

async function checkSocketConnectable(signal?: AbortSignal): Promise<boolean> {
  signal?.throwIfAborted();
  const socketPath = getBrokerSocketPath();
  return isOwnedBrokerSocket(socketPath) && (await checkOneSocket(socketPath, signal));
}

function checkOneSocket(brokerSocket: string, signal?: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ path: brokerSocket, signal });
    const finish = (isConnected: boolean) => {
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.destroy();
      resolve(isConnected);
    };
    const onConnect = () => finish(true);
    const onError = () => finish(false);
    socket.on("connect", onConnect);
    socket.on("error", onError);
    const timeout = setTimeout(() => finish(false), 1000);
    timeout.unref();
  });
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
