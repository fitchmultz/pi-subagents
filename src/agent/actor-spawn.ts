import { addAbortListener } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import { ChildProcess, fork, spawn } from "node:child_process";
import { Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import {
  observeChildProcessStatus,
  readProcessClock,
  trySignalChildTree,
} from "../shared/post-exit-stdio-guard.ts";
import { resolveRuntimeModulePath } from "../shared/runtime-module-path.ts";
import { isPidDead } from "../pi-intercom/harness/paths.ts";
import { hasErrorCode } from "../shared/unknown.ts";
import {
  attachmentSchema,
  processSchema,
  RUNNER_IDLE_PARK_MS,
  type Launch,
  type ProcessIdentity,
} from "./contracts.ts";
import { assertSpawnCwd } from "./cwd.ts";
import { fileStamp, conversation, read, safeId, write, writeDurableRecord } from "./storage.ts";
import { errorText, packageRoot, tryAvailableSDKRoot } from "./host.ts";
import { recordPhase } from "./timing.ts";
import { notifyInventory } from "./inventory-events.ts";

type ActorKey = Pick<ProcessIdentity, "token" | "pid"> & { readonly directory: string };
const ACTORS_KEY = Symbol.for("@fitchmultz/pi-subagents/local-actors");

function localActors(): Map<unknown, unknown> {
  const host: Record<symbol, unknown> = globalThis;
  const existing = host[ACTORS_KEY];
  if (existing instanceof Map) {
    return existing;
  }
  const actors = new Map();
  host[ACTORS_KEY] = actors;
  return actors;
}

export function actorKey({ directory, token, pid }: ActorKey): string {
  return JSON.stringify([path.resolve(directory), token, pid]);
}

function localActor(identity: ActorKey): ChildProcess | undefined {
  const child = localActors().get(actorKey(identity));
  return child instanceof ChildProcess ? child : undefined;
}

export function localActorAlive(identity: ActorKey): boolean | undefined {
  const child = localActor(identity);
  return child && child.exitCode === null && child.signalCode === null;
}

/** On Windows libuv signals the owned process handle, not a recycled PID. */
export function signalLocalActor(identity: ActorKey, signal: NodeJS.Signals): boolean | undefined {
  const child = localActor(identity);
  return child && child.exitCode === null && child.signalCode === null && child.kill(signal);
}

const STRIPPED_RUNTIME_ENV_KEYS = new Set([
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_INTERCOM_SESSION_NAME",
  "PI_CODING_AGENT_DIR",
  "PI_INTERCOM_ROOT_SESSION_ID",
  "PI_INTERCOM_PARENT_SESSION_ID",
  "PI_RESTART_SOCKET",
  "PI_RESTART_HANDOFF",
  "PI_MANAGED_CLI",
  "PI_MANAGED_PROTOCOL",
  "PI_MANAGED_INVOCATION",
  "PI_MANAGED_WORKER",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
]);

function runtimeEnvironment(sdk: string): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("PI_SUBAGENT_") ||
      key.startsWith("PI_WORKING_SESSION_") ||
      key.startsWith("PI_ROAM_") ||
      STRIPPED_RUNTIME_ENV_KEYS.has(key)
    ) {
      delete env[key];
    }
  }
  env["PI_PACKAGE_DIR"] = sdk;
  return env;
}

export function childEnvironment(
  launch: Pick<Launch, "sdk" | "agentDir" | "owner">,
): NodeJS.ProcessEnv {
  return Object.assign(runtimeEnvironment(tryAvailableSDKRoot(launch.sdk) ?? launch.sdk), {
    PI_CODING_AGENT_DIR: launch.agentDir,
    PI_INTERCOM_ROOT_SESSION_ID: launch.owner,
    PI_INTERCOM_PARENT_SESSION_ID: launch.owner,
  });
}

export function ignoreChildError(): void {
  // Keeps a live child process from emitting an unhandled "error" event across
  // standby/preflight/claim handoffs until a real error handler owns it.
}

function installChildErrorGuard(child: ChildProcess): void {
  if (!child.listeners("error").includes(ignoreChildError)) {
    child.on("error", ignoreChildError);
  }
}

function destroyControlPipe(child: ChildProcess): void {
  const control = child.stdio[3];
  if (control instanceof Socket) {
    control.destroy();
  }
}

// fd 3 remains reserved for the owner's lifetime pipe after IPC is detached.
function forkRunner(cwd: string, env: NodeJS.ProcessEnv, args: string[] = []): ChildProcess {
  const child = fork(resolveRuntimeModulePath(import.meta.url, "./runner"), args, {
    cwd,
    env,
    detached: true,
    execArgv: [],
    stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
  });
  installChildErrorGuard(child);
  return child;
}

function canAssign(child: ChildProcess): boolean {
  return child.connected && child.exitCode === null && child.signalCode === null;
}

interface Standby {
  readonly index: number;
  readonly child: ChildProcess;
  readonly env: NodeJS.ProcessEnv;
  readonly runtime: string;
  id: string;
  readonly ready: Promise<void>;
  readonly discard: () => void;
  readonly release: () => void;
  state: "warming" | "ready" | "assigning" | "assigned" | "discarded";
  timer: NodeJS.Timeout | undefined;
}

function clearStandbyTimer(slot: Standby): void {
  clearTimeout(slot.timer);
  slot.timer = undefined;
}

// A CLI upgrade can replace Node or repoint an installed SDK while Pi stays open.
function runtimeIdentity(sdk: string): string {
  return JSON.stringify([
    process.execPath,
    fileStamp(process.execPath),
    sdk,
    fileStamp(path.join(sdk, "package.json")),
    fileStamp(resolveRuntimeModulePath(import.meta.url, "./runner")),
  ]);
}

const STANDBY_READY_TIMEOUT_MS = 10_000;
const STANDBY_IDLE_TIMEOUT_MS = RUNNER_IDLE_PARK_MS;

/** One unclaimed lookahead process per main; it serves at most one tool invocation. */
export class RunnerStandby {
  private slot: Standby | undefined;
  private readonly expired = new Map<number, string>();

  get active(): boolean {
    return this.slot !== undefined;
  }

  update(index: number, id: string | undefined, signal: AbortSignal | undefined): void {
    const slot = this.slot;
    if (slot) {
      if (slot.index !== index) {
        return;
      }
      if (slot.id === id) {
        return;
      }
      // Some providers name the call before assigning its final ID.
      if (slot.id === "" && id !== undefined) {
        slot.id = id;
        return;
      }
      slot.discard();
    }
    if (id === undefined || signal?.aborted === true) {
      return;
    }
    const expiredId = this.expired.get(index);
    if (expiredId !== undefined) {
      if (expiredId === "") {
        this.expired.set(index, id);
        return;
      }
      if (id === "" || expiredId === id) {
        return;
      }
      this.expired.delete(index);
    }
    this.warm(index, id, signal);
  }

  private warm(index: number, id: string, signal: AbortSignal | undefined): void {
    try {
      const start = performance.now();
      const sdk = fs.realpathSync(packageRoot());
      const env = runtimeEnvironment(sdk);
      const runtime = runtimeIdentity(sdk);
      const child = forkRunner(sdk, env, ["--standby"]);
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const onMessage = (message: unknown) => {
        if (slot.state !== "warming" || message !== "ready") {
          this.expireSlot(slot);
          return;
        }
        slot.state = "ready";
        clearStandbyTimer(slot);
        this.armIdleTimeout(slot);
        recordPhase("ready", start);
        resolve(undefined);
      };
      const expireSlot = () => this.expireSlot(slot);
      const release = () => {
        if (this.slot === slot) {
          this.slot = undefined;
        }
        clearStandbyTimer(slot);
        abort?.[Symbol.dispose]();
        installChildErrorGuard(child);
        child.off("error", expireSlot);
        child.off("exit", expireSlot);
        child.off("disconnect", expireSlot);
        child.off("message", onMessage);
        resolve(undefined);
      };
      const discard = () => {
        if (slot.state === "assigned" || slot.state === "discarded") {
          return;
        }
        slot.state = "discarded";
        release();
        destroyControlPipe(child);
        if (child.exitCode === null && child.signalCode === null) {
          trySignalChildTree(child, "SIGKILL");
        }
      };
      const slot: Standby = {
        index,
        id,
        child,
        env,
        runtime,
        ready: promise,
        state: "warming",
        discard,
        release,
        timer: undefined,
      };
      const abort = signal && addAbortListener(signal, discard);
      this.slot = slot;
      child.once("error", expireSlot);
      child.once("exit", expireSlot);
      child.once("disconnect", expireSlot);
      child.once("message", onMessage);
      const readyTimer = setTimeout(expireSlot, STANDBY_READY_TIMEOUT_MS);
      readyTimer.unref();
      slot.timer = readyTimer;
      const control = child.stdio[3];
      if (control instanceof Socket) {
        control.unref();
      }
      child.channel?.unref();
      child.unref();
      recordPhase("prewarm", start);
    } catch {
      // Optional speculation must not prevent a real launch from reporting its own failure.
    }
  }

  private armIdleTimeout(slot: Standby): void {
    clearStandbyTimer(slot);
    const timer = setTimeout(() => this.expireSlot(slot), STANDBY_IDLE_TIMEOUT_MS);
    timer.unref();
    slot.timer = timer;
  }

  private expireSlot(slot: Standby): void {
    if (slot.state === "warming" || slot.state === "ready") {
      this.expired.set(slot.index, slot.id);
    }
    slot.discard();
  }

  retain(ids: ReadonlySet<string>): void {
    if (this.slot && !ids.has(this.slot.id)) {
      this.slot.discard();
    }
  }

  discard(id: string): void {
    if (this.slot?.id === id) {
      this.slot.discard();
    }
  }

  has(id: string): boolean {
    const slot = this.find(id);
    return slot !== undefined && (slot.state === "warming" || slot.state === "ready");
  }

  private find(id: string): Standby | undefined {
    return this.slot?.id === id ? this.slot : undefined;
  }

  async take(
    id: string,
    signal: AbortSignal,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): Promise<ChildProcess | undefined> {
    const start = performance.now();
    const slot = this.find(id);
    if (!slot) {
      recordPhase("runnerWait", start, false);
      return;
    }
    if (slot.state === "ready") {
      clearStandbyTimer(slot);
    }
    // Once a real caller is waiting, readiness must keep a headless Node
    // host alive even if no other referenced handles remain.
    const { child } = slot;
    child.ref();
    child.channel?.ref();
    using _abort = addAbortListener(signal, slot.discard);
    try {
      await slot.ready;
    } finally {
      clearStandbyTimer(slot);
    }
    signal.throwIfAborted();
    if (slot.state !== "ready") {
      recordPhase("runnerWait", start, false);
      return;
    }
    const {
      PI_CODING_AGENT_DIR: agentDir,
      PI_INTERCOM_PARENT_SESSION_ID: owner,
      PI_INTERCOM_ROOT_SESSION_ID: root,
      ...runtime
    } = env;
    if (!canAssign(child) || !this.matches(slot, runtime)) {
      slot.discard();
      recordPhase("runnerWait", start, false);
      return;
    }
    slot.state = "assigning";
    try {
      await new Promise<void>((resolve, reject) => {
        child.send({ cwd, agentDir, owner, root }, (error) => {
          if (error) {
            reject(error);
          } else {
            resolve();
          }
        });
      });
    } catch {
      slot.discard();
    }
    signal.throwIfAborted();
    if (this.find(id) !== slot || !canAssign(child)) {
      slot.discard();
      recordPhase("runnerWait", start, false);
      return;
    }
    slot.state = "assigned";
    slot.release();
    recordPhase("runnerWait", start, true);
    return child;
  }

  private matches(slot: Standby, env: NodeJS.ProcessEnv): boolean {
    try {
      if (env["PI_PACKAGE_DIR"] === undefined) {
        return false;
      }
      const sdk = fs.realpathSync(env["PI_PACKAGE_DIR"]);
      return (
        runtimeIdentity(sdk) === slot.runtime &&
        isDeepStrictEqual({ ...env, PI_PACKAGE_DIR: sdk }, slot.env)
      );
    } catch {
      // The normal launcher can still select an available release after an update.
      return false;
    }
  }

  close(): void {
    this.expired.clear();
    this.slot?.discard();
  }
}

// A request can share a shutdown signal with concurrent launches. Give each preparation
// its own identity, then transfer it to the exact launch that won publication.
const preparations = new WeakMap<AbortSignal | Launch, RunnerPreparation>();

export class RunnerPreparation {
  readonly signal: AbortSignal;
  private readonly standby: { runners: RunnerStandby; id: string } | undefined;
  private launch?: Launch;
  private worker: ChildProcess | undefined;

  constructor(signal: AbortSignal, standby?: { runners: RunnerStandby; id: string }) {
    this.signal = AbortSignal.any([signal]);
    this.standby = standby;
    preparations.set(this.signal, this);
  }

  #take(cwd: string, env: NodeJS.ProcessEnv) {
    return this.standby?.runners.take(this.standby.id, this.signal, cwd, env);
  }

  // Join before writing the launch journal, so an abort while waiting cannot
  // leave an unqueued run or publish an owner snapshot from an earlier leaf.
  static async join(
    signal: AbortSignal | undefined,
    target: Pick<Launch, "cwd" | "sdk" | "agentDir" | "owner">,
  ): Promise<void> {
    const preparation = signal && preparations.get(signal);
    if (preparation?.standby && !preparation.worker) {
      preparation.worker = await preparation.#take(target.cwd, childEnvironment(target));
    }
  }

  bind(launch: Launch): void {
    if (this.worker) {
      this.launch = launch;
      preparations.set(launch, this);
    }
  }

  #hasStandby(): boolean {
    return this.standby?.runners.has(this.standby.id) === true;
  }

  static async validate(
    signal: AbortSignal | undefined,
    cwd: string,
    env: NodeJS.ProcessEnv,
    options: { readonly deferStandby?: boolean } = {},
  ): Promise<ChildProcess | undefined> {
    const preparation = signal && preparations.get(signal);
    if (!preparation) {
      return undefined;
    }
    if (options.deferStandby === true) {
      if (preparation.#hasStandby() && !preparation.worker) {
        return undefined;
      }
    } else {
      preparation.worker ??= await preparation.#take(cwd, env);
    }
    preparation.signal.throwIfAborted();
    preparation.worker ??= forkRunner(cwd, env);
    return preparation.worker;
  }

  claim(
    authorization: {
      readonly base: string;
      readonly rootId: string;
      readonly token: string;
      readonly firstId: string;
      readonly control: string | undefined;
    },
    dir: string,
    claim: LaunchClaim,
  ): SpawnOutcome {
    const child = this.worker;
    if (
      !child ||
      !child.connected ||
      child.pid === undefined ||
      child.exitCode !== null ||
      child.signalCode !== null
    ) {
      throw saveSpawnFailure(dir, new Error("Validated child exited before authorization."));
    }
    // Authorize atomically with claim.spawned() so a started actor still runs if process.json fails later.
    claim.spawned();
    this.worker = undefined;
    try {
      child.on("error", (error) => {
        saveSpawnFailure(dir, error);
      });
      child.off("error", ignoreChildError);
      if (authorization.control === undefined) {
        destroyControlPipe(child);
      }
      child.send({ type: "authorize", ...authorization });
      child.disconnect();
    } catch (error) {
      return { kind: "aborted", child, error };
    }
    return {
      kind: "spawned",
      child,
      pid: child.pid,
      hasControl: authorization.control !== undefined,
    };
  }

  discard(): void {
    const child = this.worker;
    this.worker = undefined;
    if (child) {
      destroyControlPipe(child);
      if (child.exitCode === null && child.signalCode === null) {
        trySignalChildTree(child, "SIGKILL");
      }
    }
  }

  [Symbol.dispose](): void {
    preparations.delete(this.signal);
    if (this.launch) {
      preparations.delete(this.launch);
    }
    this.standby?.runners.discard(this.standby.id);
    this.discard();
  }
}

export interface LaunchClaim {
  readonly spawned: () => void;
  readonly release: () => void;
  readonly releaseDead?: () => void;
  readonly reaped: (token: string) => void;
}
function sameLockInode(lock: string, identity: fs.Stats | undefined): boolean {
  const current = fs.lstatSync(lock, { throwIfNoEntry: false });
  return Boolean(
    current && identity && current.dev === identity.dev && current.ino === identity.ino,
  );
}
function matchesClaimToken(file: string, token: string | undefined): boolean {
  const entry = read(file, processSchema);
  return entry === undefined || entry.token === token;
}
export function removeObservedLock(lock: string, observed: fs.Stats | undefined): void {
  const current = fs.lstatSync(lock, { throwIfNoEntry: false });
  if (
    current === undefined ||
    observed === undefined ||
    current.dev !== observed.dev ||
    current.ino !== observed.ino
  ) {
    throw new Error("Actor launch is ambiguous; the dead claim was replaced while reclaiming.");
  }
  fs.rmSync(lock, { recursive: true });
}
export function releaseClaim(
  lock: string,
  identity: fs.Stats | undefined,
  token: string | undefined,
  removeProcess = false,
): void {
  try {
    if (!sameLockInode(lock, identity)) {
      return;
    }
    const file = path.join(lock, "claim.json");
    const procFile = path.join(lock, "process.json");
    if (!matchesClaimToken(file, token) || (removeProcess && !matchesClaimToken(procFile, token))) {
      return;
    }
    if (removeProcess) {
      removeObservedLock(lock, identity);
      return;
    }
    fs.rmSync(file, { force: true });
    fs.rmdirSync(lock);
  } catch {
    // Keep the original failure; an unremovable claim remains safely ambiguous.
  }
}
function saveSpawnFailure(dir: string, error: Error): Error {
  try {
    write(path.join(dir, "spawn-error.json"), { error: error.message });
    return error;
  } catch (failure) {
    return Object.assign(
      new Error(`${error.message}; could not save the spawn diagnostic: ${errorText(failure)}`, {
        cause: error,
      }),
      "code" in error ? { code: error.code } : {},
    );
  }
}
type SpawnOutcome =
  | {
      readonly kind: "spawned";
      readonly child: ChildProcess;
      readonly pid: number;
      readonly hasControl: boolean;
    }
  | { readonly kind: "aborted"; readonly child: ChildProcess; readonly error: unknown }
  | { readonly kind: "failed"; readonly failure: Promise<Error> };

function stopSpawnedRunner(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null) {
    trySignalChildTree(child, "SIGKILL");
  }
}

async function confirmChildExited(child: ChildProcess): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) {
    return true;
  }
  const pid = child.pid;
  return await new Promise<boolean>((resolve) => {
    const onExit = () => {
      clearTimeout(timer);
      resolve(true);
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      resolve(isPidDead(pid));
    }, 5000);
    // Keep the event loop alive until exit confirmation and post-spawn cleanup finish.
    child.once("exit", onExit);
  });
}

async function abortSpawnedRunner(
  child: ChildProcess,
  claim: LaunchClaim,
  token: string,
): Promise<void> {
  stopSpawnedRunner(child);
  if (!(await confirmChildExited(child))) {
    return;
  }
  claim.reaped(token);
  claim.releaseDead?.();
}

function runnerControl(base: string): string | undefined {
  const owner = read(path.join(base, "attachment.json"), attachmentSchema);
  // A managed launcher's lifetime must never depend on a worker's file descriptors.
  return owner?.attached === true && owner.pid === process.pid && owner.lifetime !== undefined
    ? `${owner.pid}:${owner.lifetime}`
    : undefined;
}

/** Starts the runner, or names the failure that prevented a usable process. */
function startRunner(
  base: string,
  launch: Launch,
  token: string,
  claim: LaunchClaim,
): SpawnOutcome {
  assertSpawnCwd(launch.cwd);
  const dir = conversation(base, launch);
  const control = runnerControl(base);
  const candidate = preparations.get(launch);
  if (candidate) {
    return candidate.claim(
      { base, rootId: launch.rootId, token, firstId: launch.id, control },
      dir,
      claim,
    );
  }
  const log = fs.openSync(path.join(dir, "runner.log"), "a", 0o600);
  let child: ChildProcess;
  try {
    const runner = resolveRuntimeModulePath(import.meta.url, "./runner");
    child = spawn(
      process.execPath,
      [runner, base, launch.rootId, token, launch.id, ...(control === undefined ? [] : [control])],
      {
        cwd: launch.cwd,
        env: childEnvironment(launch),
        detached: true,
        stdio: control === undefined ? ["ignore", log, log] : ["ignore", log, log, "pipe"],
      },
    );
  } catch (error) {
    claim.release();
    fs.closeSync(log);
    throw error;
  }
  const { pid } = child;
  if (pid === undefined) {
    claim.release();
    const failure = new Promise<Error>((resolve) => {
      child.once("error", (error) => resolve(saveSpawnFailure(dir, error)));
    });
    fs.closeSync(log);
    return { kind: "failed", failure };
  }
  claim.spawned();
  // The claim is spawned before any later failure: a started runner is never released.
  try {
    fs.closeSync(log);
    child.on("error", (error) => {
      saveSpawnFailure(dir, error);
    });
  } catch (error) {
    return { kind: "aborted", child, error };
  }
  return { kind: "spawned", child, pid, hasControl: control !== undefined };
}
async function publishActorProcess(dir: string, pid: number, token: string): Promise<void> {
  const clock = readProcessClock();
  const status = await observeChildProcessStatus(pid);
  const record = {
    pid,
    identity: status?.identity ?? "unverified",
    token,
    ...(clock !== undefined ? { clock } : {}),
  };
  try {
    await writeDurableRecord(path.join(dir, "actor.lock", "process.json"), record, {
      exclusive: true,
    });
  } catch (error) {
    // The child may publish its richer identity (with model/cwd) before this launcher writes.
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
  }
}
export async function spawnActor(
  base: string,
  launch: Launch,
  token: string,
  claim: LaunchClaim,
): Promise<void> {
  const dir = conversation(base, launch);
  const outcome = startRunner(base, launch, token, claim);
  if (outcome.kind === "failed") {
    throw await outcome.failure;
  }
  if (outcome.kind === "aborted") {
    await abortSpawnedRunner(outcome.child, claim, token);
    throw outcome.error instanceof Error
      ? outcome.error
      : new Error(errorText(outcome.error), { cause: outcome.error });
  }
  const { child, pid } = outcome;
  const actors = localActors();
  const key = actorKey({ directory: dir, token, pid });
  actors.set(key, child);
  child.on("exit", (code, signal) => {
    try {
      write(path.join(dir, `exit-${safeId(token)}.json`), { pid, code, signal, at: Date.now() });
    } catch {
      // Persistent write errors (e.g. ENOSPC) must not turn runner exit into an uncaught exception.
    } finally {
      destroyControlPipe(child);
      trySignalChildTree(child, "SIGKILL");
      actors.delete(key);
      notifyInventory(base, launch.id);
      claim.reaped(token);
    }
  });
  const control = child.stdio[3];
  if (control instanceof Socket) {
    if (outcome.hasControl) {
      control.unref();
    } else {
      control.destroy();
    }
  }
  child.unref();
  // The actor has started and is never killed or released by a foreground record failure.
  await publishActorProcess(dir, pid, token);
}
