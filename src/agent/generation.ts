import * as fs from "node:fs";
import * as path from "node:path";
import {
  exitSchema,
  parkedSchema,
  readySchema,
  wakeFailureSchema,
  type Exit,
  type Parked,
  type ProcessIdentity,
  type WakeFailure,
} from "./contracts.ts";
import { read, safeId, write } from "./storage.ts";

/**
 * The durable evidence one actor generation leaves behind. Every reader of these markers asks
 * this module, so no caller re-derives what `ready`, `stopping`, `parking` or `parked` mean.
 */
export interface GenerationEvidence {
  readonly token: string | undefined;
  /** This exact generation published native readiness. */
  readonly ready: boolean;
  /** Parking preparation started; a launcher waits for exit or a removed marker. */
  readonly parking: boolean;
  /** Stop was requested for this exact generation. */
  readonly stopping: boolean;
  readonly exit: Exit | undefined;
  /** Captured working state, possibly published before the old actor exits. */
  readonly parked: Parked | undefined;
  /** The authority file exists, even if it does not parse. */
  readonly parkedFile: boolean;
  /** This child exited without saving its exact working state. */
  readonly parkFailed: boolean;
  readonly wakeFailure: WakeFailure | undefined;
}

export function parkedAuthority(dir: string): Parked | undefined {
  return read(parkedPath(dir), parkedSchema);
}

export function parkedToken(dir: string): string | undefined {
  try {
    return parkedAuthority(dir)?.token;
  } catch {
    return undefined;
  }
}

export function parkedFile(dir: string): boolean {
  return fs.existsSync(parkedPath(dir));
}

export function parkedPath(dir: string): string {
  return path.join(dir, "parked.json");
}

export function workingPath(dir: string, token: string): string {
  return path.join(dir, `working-${safeId(token)}.json`);
}

export function parkingMarker(dir: string): string {
  return path.join(dir, "actor.lock", "parking.json");
}

type GenerationIdentity = Pick<ProcessIdentity, "pid" | "token">;

export function exitReceipt(dir: string, { token, pid }: GenerationIdentity): Exit | undefined {
  const exit = read(path.join(dir, `exit-${safeId(token)}.json`), exitSchema);
  return exit?.pid === pid ? exit : undefined;
}

function readyToken(dir: string): string | undefined {
  return read(path.join(dir, "ready.json"), readySchema)?.token;
}

export function stoppingGeneration(dir: string, token: string): boolean {
  return fs.existsSync(path.join(dir, `stopping-${safeId(token)}.json`));
}

export function generation(
  dir: string,
  identity: GenerationIdentity | undefined,
): GenerationEvidence {
  const token = identity?.token;
  const lastReadyToken = readyToken(dir);
  return {
    token,
    ready: token !== undefined && lastReadyToken === token,
    parking: fs.existsSync(parkingMarker(dir)),
    stopping: token !== undefined && stoppingGeneration(dir, token),
    exit: identity === undefined ? undefined : exitReceipt(dir, identity),
    parked: parkedAuthority(dir),
    parkedFile: parkedFile(dir),
    parkFailed: fs.existsSync(path.join(dir, "park-failed.json")),
    wakeFailure:
      token === undefined
        ? undefined
        : read(path.join(dir, `wake-failure-${safeId(token)}.json`), wakeFailureSchema),
  };
}

/** A different claimant may be adopting the cut. Leave liveness to the caller:
 * continuations observe asynchronously, ownership changes need synchronous proof. */
export function inspectPark<T extends GenerationIdentity>(
  dir: string,
  current: T | undefined,
): { evidence: GenerationEvidence; parkedToken: string | undefined; restoring: T | undefined } {
  const evidence = generation(dir, current);
  if (evidence.parkFailed) {
    throw new Error(
      `This idle child exited without saving its exact working state (${path.join(dir, "park-failed.json")}). Nothing was restarted or admitted; messages for it stay queued. Inspect it, then delegate new work.`,
    );
  }
  const cut = evidence.parked?.token;
  const restoring = cut !== undefined && cut !== current?.token ? current : undefined;
  return { evidence, parkedToken: cut, restoring };
}

/** Even a failure reading the launch itself must leave a token-scoped handoff. */
export function recordWakeFailure(
  dir: string,
  actorToken: string,
  reason: string,
  cut: { previous: string | undefined; journalOpened: boolean },
): void {
  const safeToken = safeId(actorToken);
  const token = parkedToken(dir);
  if (token === undefined) {
    return;
  }
  const failure: WakeFailure = { at: Date.now(), reason };
  if (cut.journalOpened) {
    failure.journalOpened = true;
  } else if (token === cut.previous && readyToken(dir) !== safeToken) {
    failure.beforeOpen = { actorToken: safeToken, parkedToken: token };
  }
  write(path.join(dir, `wake-failure-${safeToken}.json`), failure);
}

/** Only the dead actor's failed wake can hand an unadopted parked cut forward. */
export function handoffToken(
  evidence: GenerationEvidence,
  actorAlive: boolean,
  expected: string,
): string | undefined {
  const failure = evidence.wakeFailure;
  if (
    actorAlive ||
    evidence.ready ||
    evidence.token !== expected ||
    !failure ||
    failure.journalOpened === true
  ) {
    return undefined;
  }
  return failure.beforeOpen?.actorToken === expected ? failure.beforeOpen.parkedToken : undefined;
}

/** Why a spawned actor never became usable, or undefined while it may still publish readiness. */
export function wakeFailureReason(
  evidence: GenerationEvidence,
  options: { readonly legacy: boolean; readonly actorAlive: boolean; readonly directory: string },
): string | undefined {
  if (evidence.exit === undefined && options.actorAlive) {
    return undefined;
  }
  const failure = evidence.wakeFailure;
  return (
    failure?.reason ??
    `Actor exited before ${options.legacy ? "readiness" : "intercom registration"} (code ${evidence.exit?.code ?? "unknown"}, signal ${evidence.exit?.signal ?? "unknown"}). See ${path.join(options.directory, "runner.log")}.`
  );
}
