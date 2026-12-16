import { spawn } from "child_process";
import { observeChildProcessStatus } from "../../shared/post-exit-stdio-guard.ts";
import { brokerPackageVersion, compareVersions } from "./version.ts";
import { existsSync, lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "path";
import net from "net";
import { getPiAgentDir } from "../agent-dir.ts";
import { loadConfig } from "../config.ts";
import {
  getBrokerRuntimeDir,
  getBrokerSocketPath,
  getPreviousBrokerSocketPaths,
  isOwnedBrokerSocket,
  prepareBrokerSocketPath,
} from "./paths.ts";
import { observeBrokerOwner } from "./pid.ts";
import { isSpawnClaimActive } from "./spawn-claim.ts";
import { resolveRuntimeModulePath } from "../../shared/runtime-module-path.ts";
import { errorMessage, hasErrorCode } from "../../shared/unknown.ts";

function brokerRuntimePath(): string {
  return resolveRuntimeModulePath(import.meta.url, "./broker");
}

function brokerPidPath(): string {
  return join(getBrokerRuntimeDir(), "broker.pid");
}

function brokerSpawnLockPath(): string {
  return join(getBrokerRuntimeDir(), "broker.spawn.lock");
}

function runningOwner() {
  return observeBrokerOwner(brokerPidPath());
}
type Owner = Awaited<ReturnType<typeof runningOwner>>;
type LiveOwner = Extract<Owner, { kind: "live" }>;
function older(owner: LiveOwner): boolean {
  return owner.version === undefined || compareVersions(brokerPackageVersion(), owner.version) > 0;
}
export function brokerNeedsUpgrade(version: string | null): boolean {
  return version === null || compareVersions(brokerPackageVersion(), version) > 0;
}

/** Recheck the socket and the native birth while the replacement owns the spawn claim. */
export async function takeoverOwner(pid: number): Promise<LiveOwner> {
  const owner = await runningOwner();
  if (
    owner.kind !== "live" ||
    owner.pid !== pid ||
    !owner.hasNativeIdentity ||
    !older(owner) ||
    !(await isBrokerRunning())
  ) {
    throw new Error("Broker ownership or version changed; refusing takeover.");
  }
  return owner;
}

type UpgradeReceipt =
  | { status: "not-running"; version: string }
  | {
      status: "upgraded" | "up-to-date";
      previousVersion: string | null;
      version: string;
      pid: number;
    };

async function hasExited(owner: LiveOwner): Promise<boolean> {
  try {
    process.kill(owner.pid, 0);
    const status = await observeChildProcessStatus(owner.pid);
    return (
      status?.zombie === true ||
      (status?.identity !== undefined && status.identity !== owner.identity)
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

type Launch = ReturnType<typeof getBrokerLaunchSpec>;

type ReplaceOutcome = "progressed" | { readonly failed: string };

interface ClaimOrderedOwner {
  readonly claiming: boolean;
  readonly owner: Owner;
}

async function readClaimOrderedOwner(): Promise<ClaimOrderedOwner> {
  // Candidates write broker.pid before releasing broker.spawn.lock, so readers
  // must inspect the claim first and broker.pid second.
  const claiming = isSpawnClaimActive(brokerSpawnLockPath());
  return { claiming, owner: await runningOwner() };
}

async function replacementExitOutcome(
  replacement: ReturnType<typeof spawn>,
  owner: LiveOwner,
): Promise<ReplaceOutcome | undefined> {
  if (replacement.exitCode === null && replacement.signalCode === null) {
    return undefined;
  }
  if (replacement.exitCode === 0) {
    return "progressed";
  }
  const { claiming, owner: after } = await readClaimOrderedOwner();
  if (claiming || after.kind !== "live" || after.pid !== owner.pid || !older(after)) {
    return "progressed";
  }
  const exit =
    replacement.signalCode === null
      ? `code ${replacement.exitCode ?? "unknown"}`
      : `signal ${replacement.signalCode}`;
  return { failed: exit };
}

async function replaceOwner(
  owner: LiveOwner,
  launch: Launch,
  deadline: number,
): Promise<ReplaceOutcome> {
  const replacement = spawn(
    launch.command,
    [...launch.args, "--replace-pid", String(owner.pid)],
    getBrokerSpawnOptions(),
  );
  replacement.unref();
  let failed: Error | undefined;
  replacement.once("error", (error) => {
    failed = error;
  });
  while (Date.now() < deadline) {
    await sleep(25);
    if (failed !== undefined) {
      throw failed;
    }
    const next = await runningOwner();
    if (next.kind === "live" && next.pid !== owner.pid) {
      return "progressed";
    }
    const exited = await replacementExitOutcome(replacement, owner);
    if (exited !== undefined) {
      return exited;
    }
  }
  return "progressed";
}

function receipt(initial: LiveOwner, owner: LiveOwner): UpgradeReceipt {
  return {
    status: owner.pid === initial.pid ? "up-to-date" : "upgraded",
    previousVersion: initial.version ?? null,
    version: owner.version ?? brokerPackageVersion(),
    pid: owner.pid,
  };
}

function notRunningReceipt(): UpgradeReceipt {
  return { status: "not-running", version: brokerPackageVersion() };
}

function isSettledLive(
  owner: Owner,
  claiming: boolean,
  sawActiveClaim: boolean,
): owner is LiveOwner {
  return owner.kind === "live" && (!claiming || (!sawActiveClaim && older(owner)));
}

async function waitForSettledOwner(
  deadline: number,
  initial?: ClaimOrderedOwner,
): Promise<LiveOwner | undefined> {
  let firstRead = initial;
  let sawActiveClaim = false;
  let rollbackDeadline: number | undefined;
  while (Date.now() < deadline) {
    const { claiming, owner } = firstRead ?? (await readClaimOrderedOwner());
    firstRead = undefined;
    if (isSettledLive(owner, claiming, sawActiveClaim)) {
      return owner;
    }
    if (claiming) {
      sawActiveClaim = true;
      rollbackDeadline = undefined;
    } else if (owner.kind === "uncertain" || !sawActiveClaim) {
      return undefined;
    } else {
      // A candidate can exit just before the incumbent restores broker.pid during rollback.
      rollbackDeadline ??= Math.min(deadline, Date.now() + 250);
      if (Date.now() >= rollbackDeadline) {
        return undefined;
      }
    }
    await sleep(25);
  }
  throw new Error("Broker upgrade did not settle within timeout.");
}

async function upgradeHealthyBroker(
  launch: Launch,
  explicit = false,
  firstRead?: ClaimOrderedOwner,
): Promise<UpgradeReceipt | undefined> {
  const deadline = Date.now() + 8000;
  const initial = await waitForSettledOwner(deadline, firstRead);
  if (initial === undefined) {
    return;
  }
  if (!older(initial)) {
    return receipt(initial, initial);
  }
  return await upgradeFrom(initial, launch, explicit, deadline);
}

async function nextUpgradeOwner(
  deadline: number,
  initialPid: number,
): Promise<LiveOwner | "not-running"> {
  while (Date.now() < deadline) {
    const initialRead = await readClaimOrderedOwner();
    if (initialRead.claiming) {
      await sleep(25);
      continue;
    }
    if (initialRead.owner.kind === "live") {
      return initialRead.owner;
    }
    if (initialRead.owner.kind === "absent") {
      const connectable = await isBrokerRunning();
      // A cold starter can claim and publish while the async socket probe is in flight.
      const afterProbe = await readClaimOrderedOwner();
      if (afterProbe.claiming) {
        await sleep(25);
        continue;
      }
      if (afterProbe.owner.kind === "live") {
        return afterProbe.owner;
      }
      if (afterProbe.owner.kind === "absent" && !connectable) {
        return "not-running";
      }
    }
    throw new Error("Broker ownership changed during upgrade");
  }
  throw new Error(`Broker upgrade did not complete for PID ${initialPid} within timeout.`);
}

async function recordFailure(outcome: ReplaceOutcome, failures: number): Promise<number> {
  if (outcome === "progressed") {
    await sleep(25);
    return 0;
  }
  if (failures + 1 >= 2) {
    throw new Error(`Intercom broker upgrade launcher exited before takeover (${outcome.failed}).`);
  }
  await sleep(100);
  return failures + 1;
}

async function isUpgradeComplete(initial: LiveOwner, owner: LiveOwner): Promise<boolean> {
  const settled = await readClaimOrderedOwner();
  return (
    !settled.claiming &&
    settled.owner.kind === "live" &&
    settled.owner.pid === owner.pid &&
    (await hasExited(initial)) &&
    (await isBrokerRunning())
  );
}

async function upgradeFrom(
  initial: LiveOwner,
  launch: Launch,
  explicit: boolean,
  deadline: number,
): Promise<UpgradeReceipt | undefined> {
  let owner = initial;
  let failures = 0;
  for (;;) {
    if (!older(owner)) {
      if (await isUpgradeComplete(initial, owner)) {
        return receipt(initial, owner);
      }
      await sleep(25);
    } else if (!owner.hasNativeIdentity || (!explicit && owner.version === undefined)) {
      return;
    } else {
      failures = await recordFailure(await replaceOwner(owner, launch, deadline), failures);
    }
    const next = await nextUpgradeOwner(deadline, initial.pid);
    if (next === "not-running") {
      return notRunningReceipt();
    }
    owner = next;
  }
}

export async function upgradeRunningBroker(): Promise<UpgradeReceipt> {
  if (!(await isBrokerRunning())) {
    await stopUnhealthyBrokerBeforeSpawn();
    return notRunningReceipt();
  }
  const config = loadConfig();
  const result = await upgradeHealthyBroker(
    getBrokerLaunchSpec(brokerRuntimePath(), config.brokerCommand, config.brokerArgs),
    true,
  );
  if (result === undefined) {
    throw new Error("Live broker ownership is uncertain; refusing takeover.");
  }
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function usesLegacyTsxDefault(brokerCommand: string, brokerArgs: readonly string[]): boolean {
  return (
    brokerCommand === "npx" &&
    brokerArgs.length === 2 &&
    brokerArgs[0] === "--no-install" &&
    brokerArgs[1] === "tsx"
  );
}

export function getBrokerLaunchSpec(
  brokerPath: string,
  brokerCommand: string,
  brokerArgs: readonly string[],
): { command: string; args: string[] } {
  if (usesLegacyTsxDefault(brokerCommand, brokerArgs)) {
    return {
      command: process.execPath,
      args: [brokerPath],
    };
  }

  return {
    command: brokerCommand,
    args: [...brokerArgs, brokerPath],
  };
}

export function getBrokerSpawnOptions(): {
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
    env: { ...process.env, NODE_NO_WARNINGS: "1" },
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(errorMessage(error));
}

function skippedUpgradeWarning(launch: Launch, owner: Owner): string | undefined {
  if (owner.kind !== "live" || owner.version === undefined || !older(owner)) {
    return undefined;
  }
  return `Intercom broker PID ${owner.pid} is running v${owner.version} (installed v${brokerPackageVersion()}), and automatic in-place upgrade is disabled for custom brokerCommand "${launch.command}". Run "node dist/pi-intercom/broker/broker.js --upgrade" to upgrade it in place.`;
}

async function prepareRunningBroker(
  launch: Launch,
  migrationWarning: string | undefined,
  warning: (message?: string) => void,
): Promise<"not-running" | "unchanged" | "replaced"> {
  if (!(await isBrokerRunning())) {
    return "not-running";
  }
  let firstRead = await readClaimOrderedOwner();
  if (firstRead.claiming && firstRead.owner.kind === "absent") {
    await waitForBroker();
    firstRead = await readClaimOrderedOwner();
  }
  if (launch.command !== process.execPath) {
    warning(migrationWarning ?? skippedUpgradeWarning(launch, firstRead.owner));
    return "unchanged";
  }
  const upgrade = await upgradeHealthyBroker(launch, false, firstRead);
  if (upgrade?.status === "not-running") {
    return "not-running";
  }
  warning(migrationWarning);
  return upgrade?.status === "upgraded" ? "replaced" : "unchanged";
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
): Promise<boolean> {
  prepareBrokerSocketPath();
  const migrationWarning = await previousBrokerWarning();

  const launch = getBrokerLaunchSpec(brokerRuntimePath(), brokerCommand, brokerArgs);
  const running = await prepareRunningBroker(launch, migrationWarning, warning);
  if (running !== "not-running") {
    return running === "replaced";
  }

  warning(migrationWarning);
  await stopUnhealthyBrokerBeforeSpawn();

  const child = spawn(launch.command, launch.args, getBrokerSpawnOptions());
  child.unref();

  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      child.off("error", onError);
      child.off("exit", onExit);
    };
    const onError = (error: Readonly<Error>) => {
      cleanup();
      reject(new Error(`Failed to spawn intercom broker: ${error.message}`, { cause: error }));
    };
    // An already-published competitor counts as success when our candidate exits.
    // Otherwise fail promptly so the connection owner can retry a failed launch.
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      isBrokerReady()
        .then((ready) => {
          cleanup();
          if (ready) {
            resolve();
          } else {
            const exit = signal === null ? `code ${code ?? "unknown"}` : `signal ${signal}`;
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
    waitForBroker()
      .then(() => {
        cleanup();
        resolve();
      })
      .catch((error: unknown) => {
        cleanup();
        reject(toError(error));
      });
  });
  if (launch.command === process.execPath) {
    await upgradeHealthyBroker(launch);
  } else {
    const deferredWarning = skippedUpgradeWarning(launch, await runningOwner());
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
): Promise<void> {
  await ensureBrokerReady(brokerCommand, brokerArgs, warning);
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
): Promise<T | undefined> {
  if (!brokerNeedsUpgrade(client.brokerVersion)) {
    const migrationWarning =
      handlers.warning !== undefined && hasPreviousBrokerArtifact()
        ? await previousBrokerWarning()
        : undefined;
    handlers.warning?.(migrationWarning);
    return client;
  }
  let replaced: boolean;
  try {
    replaced = await ensureBrokerReady(brokerCommand, brokerArgs, handlers.warning);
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
): Promise<T> {
  prepareBrokerSocketPath();
  const first = handlers.create();
  let connected = false;
  try {
    await handlers.connect(first);
    connected = true;
  } catch {
    await handlers.discard(first);
  }
  if (connected) {
    const kept = await tryUpgradeAfterConnect(first, brokerCommand, brokerArgs, handlers);
    if (kept !== undefined) {
      return kept;
    }
  } else {
    await ensureBrokerReady(brokerCommand, brokerArgs, handlers.warning);
  }
  const second = handlers.create();
  try {
    await handlers.connect(second);
    return second;
  } catch (error) {
    await handlers.discard(second);
    throw toError(error);
  }
}

async function isBrokerReady(): Promise<boolean> {
  return (await checkSocketConnectable()) && (await runningOwner()).kind === "live";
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

function previousBrokerPidPath(): string {
  return join(getPiAgentDir(), "intercom", "broker.pid");
}

function pathPresent(target: string): boolean {
  try {
    return lstatSync(target, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}

function hasPreviousBrokerArtifact(): boolean {
  return (
    getPreviousBrokerSocketPaths().some((socketPath) => pathPresent(socketPath)) ||
    pathPresent(previousBrokerPidPath())
  );
}

async function previousBrokerWarning(): Promise<string | undefined> {
  const previousSockets = getPreviousBrokerSocketPaths();
  for (const socketPath of previousSockets) {
    // Migration probes are sequential and never register or send to old peers.
    if (isOwnedBrokerSocket(socketPath) && (await checkOneSocket(socketPath))) {
      return "An older agent-directory Intercom broker is still running. Its peers are not part of shared same-user discovery until they reload with the updated extension. Existing sessions and accepted work are untouched; no legacy fallback is used.";
    }
  }
  const previous = await observeBrokerOwner(previousBrokerPidPath());
  if (previous.kind !== "absent") {
    const owner = previous.kind === "live" ? `PID ${previous.pid}` : "with uncertain PID identity";
    return `Older Intercom broker ${owner} may still own accepted work. Its peers need to reload with the updated extension to join shared same-user discovery. Nothing was stopped or replaced; no legacy fallback is used.`;
  }
  return undefined;
}

export async function stopUnhealthyBrokerBeforeSpawn(): Promise<void> {
  if (await checkSocketConnectable()) {
    return;
  }
  const owner = await runningOwner();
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

async function checkSocketConnectable(): Promise<boolean> {
  const socketPath = getBrokerSocketPath();
  return isOwnedBrokerSocket(socketPath) && (await checkOneSocket(socketPath));
}

function checkOneSocket(brokerSocket: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect(brokerSocket);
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

export async function waitForBroker(timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    // Each probe must finish before the next to avoid parallel socket attempts.
    if (await isBrokerReady()) {
      return;
    }
    // Polling waits between probes rather than starting an unbounded batch.
    await sleep(100);
  }
  throw new Error(
    `Broker failed to start within timeout. Startup claim: ${brokerSpawnLockPath()}. Live or uncertain owners are not reclaimed.`,
  );
}
