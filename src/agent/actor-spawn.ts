import * as fs from "node:fs";
import * as path from "node:path";
import { ChildProcess, fork, spawn } from "node:child_process";
import { Socket } from "node:net";
import {
  readChildProcessIdentity,
  readProcessClock,
  trySignalChildTree,
} from "../shared/post-exit-stdio-guard.ts";
import { resolveRuntimeModulePath } from "../shared/runtime-module-path.ts";
import { attachmentSchema, type Launch, type ProcessIdentity } from "./contracts.ts";
import { assertSpawnCwd } from "./cwd.ts";
import { conversation, read, write } from "./storage.ts";
import { errorText, tryAvailableSDKRoot } from "./host.ts";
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

export function childEnvironment(
  launch: Pick<Launch, "sdk" | "agentDir" | "owner">,
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("PI_SUBAGENT_") ||
      ["PI_SESSION_FILE", "PI_SESSION_ID", "PI_INTERCOM_SESSION_NAME"].includes(key)
    ) {
      delete env[key];
    }
  }
  return Object.assign(env, {
    PI_PACKAGE_DIR: tryAvailableSDKRoot(launch.sdk) ?? launch.sdk,
    PI_CODING_AGENT_DIR: launch.agentDir,
    PI_INTERCOM_ROOT_SESSION_ID: launch.owner,
    PI_INTERCOM_PARENT_SESSION_ID: launch.owner,
  });
}

// A request can share a shutdown signal with concurrent launches. Give each preparation
// its own identity, then transfer it to the exact launch that won publication.
const preparations = new WeakMap<AbortSignal | Launch, RunnerPreparation>();

export class RunnerPreparation {
  readonly signal: AbortSignal;
  private launch?: Launch;
  private worker: ChildProcess | undefined;

  constructor(signal: AbortSignal) {
    this.signal = AbortSignal.any([signal]);
    preparations.set(this.signal, this);
  }

  bind(launch: Launch): void {
    if (this.worker) {
      this.launch = launch;
      preparations.set(launch, this);
    }
  }

  static validate(
    signal: AbortSignal | undefined,
    cwd: string,
    env: NodeJS.ProcessEnv,
  ): ChildProcess | undefined {
    const preparation = signal && preparations.get(signal);
    if (!preparation) {
      return undefined;
    }
    // fd 3 remains reserved for the owner's lifetime pipe after IPC is detached.
    preparation.worker = fork(resolveRuntimeModulePath(import.meta.url, "./runner"), {
      cwd,
      env,
      detached: true,
      execArgv: [],
      stdio: ["ignore", "ignore", "ignore", "pipe", "ipc"],
    });
    return preparation.worker;
  }

  claim(dir: string, claim: LaunchClaim, control: string | undefined): SpawnOutcome {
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
    claim.spawned();
    child.on("error", (error) => saveSpawnFailure(dir, error));
    return { kind: "spawned", child, pid: child.pid, control };
  }

  authorize(claim: object): void {
    const child = this.worker;
    if (child) {
      child.send({ type: "authorize", ...claim });
      this.worker = undefined;
      child.disconnect();
    }
  }

  discard(): void {
    const child = this.worker;
    this.worker = undefined;
    if (child && child.exitCode === null && child.signalCode === null) {
      trySignalChildTree(child, "SIGKILL");
    }
  }

  [Symbol.dispose](): void {
    preparations.delete(this.signal);
    if (this.launch) {
      preparations.delete(this.launch);
    }
    this.discard();
  }
}

export interface LaunchClaim {
  readonly spawned: () => void;
  readonly release: () => void;
  readonly reaped: (token: string) => void;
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
      readonly control?: string | undefined;
    }
  | { readonly kind: "failed"; readonly failure: Promise<Error> };

/** Starts the runner, or names the failure that prevented a usable process. */
function startRunner(
  base: string,
  launch: Launch,
  token: string,
  claim: LaunchClaim,
): SpawnOutcome {
  assertSpawnCwd(launch.cwd);
  const dir = conversation(base, launch);
  const owner = read(path.join(base, "attachment.json"), attachmentSchema);
  // A managed launcher's lifetime must never depend on a worker's file descriptors.
  const control =
    owner?.attached === true && owner.pid === process.pid && owner.lifetime !== undefined
      ? `${owner.pid}:${owner.lifetime}`
      : undefined;
  const candidate = preparations.get(launch);
  if (candidate) {
    return candidate.claim(dir, claim, control);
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
    return {
      kind: "failed",
      failure,
    };
  }
  claim.spawned();
  // The claim is spawned before any later failure: a started runner is never released.
  fs.closeSync(log);
  child.on("error", (error) => {
    write(path.join(dir, "spawn-error.json"), { error: error.message });
  });
  return { kind: "spawned", child, pid };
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
  const { child, pid } = outcome;
  const actors = localActors();
  const key = actorKey({ directory: dir, token, pid });
  actors.set(key, child);
  child.on("exit", (code, signal) => {
    try {
      write(path.join(dir, `exit-${token}.json`), { pid, code, signal, at: Date.now() });
    } finally {
      trySignalChildTree(child, "SIGKILL");
      actors.delete(key);
      notifyInventory(base, launch.id);
      claim.reaped(token);
    }
  });
  const control = child.stdio[3];
  if (control instanceof Socket) {
    control.unref();
  }
  child.unref();
  const clock = readProcessClock();
  write(path.join(dir, "actor.lock", "process.json"), {
    pid,
    identity: readChildProcessIdentity(pid) ?? "unverified",
    token,
    ...(clock !== undefined ? { clock } : {}),
  });
  preparations.get(launch)?.authorize({
    base,
    rootId: launch.rootId,
    token,
    firstId: launch.id,
    control: outcome.control,
  });
}
