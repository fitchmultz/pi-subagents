import { isRecord } from "../shared/unknown.ts";
import type { Launch, Result } from "./contracts.ts";
import type { ActorIdentity } from "./process.ts";
import { fileStamp, inventoryLaunch, launchAt } from "./storage.ts";
export { fileStamp as stamp } from "./storage.ts";

export interface PendingJournal {
  readonly file: string;
  readonly stamp: string | undefined;
}
export interface Loaded {
  readonly launch: Launch;
  readonly result: Result | undefined;
  readonly journal?: PendingJournal | undefined;
  readonly repaired?: true | undefined;
  readonly resultStamp?: string | undefined;
}
export interface Settled {
  readonly launch: string;
  readonly result: string | undefined;
  readonly pending?: Loaded | undefined;
  readonly interrupted?: Launch | undefined;
  readonly endedAt: number;
  readonly createdAt: number;
}
export interface CachedLaunch {
  readonly stamp: string;
  readonly launch: Launch;
}
export type Completed = {
  readonly id: string;
  readonly endedAt: number;
  readonly createdAt: number;
} & (
  | { readonly loaded: Loaded | undefined }
  | { readonly interrupted: Launch; readonly loaded?: never }
);

/** A remote generation was seen alive, or was observed exiting at this time. */
export type ActorObservation = "live" | number;

/** Canonical facts of an unsettled run, owned by one completion attachment. */
export interface PendingRun {
  readonly run: Completed | { readonly unfinished: Launch } | undefined;
  readonly paths: ReadonlySet<string>;
  readonly active: Launch | undefined;
  readonly remoteActor: ActorIdentity | undefined;
  readonly retainedActor: readonly [string, ActorObservation] | undefined;
  readonly probePid: boolean;
  readonly inactive: "superseded" | "empty" | undefined;
  readonly error?: { readonly cause: unknown } | undefined;
}

export interface CacheState {
  readonly base: string;
  readonly owner: string;
  readonly dirtyRunIds: ReadonlySet<string> | undefined;
  readonly known: ReadonlyMap<string, Settled>;
  readonly settled: Map<string, Settled>;
  readonly knownLaunches: ReadonlyMap<string, CachedLaunch>;
  readonly nextLaunches: Map<string, CachedLaunch>;
}

const MAX_CACHED_OWNERS = 64;
export const settledRuns = new Map<string, Map<string, Settled>>();
export const activeLaunches = new Map<string, Map<string, CachedLaunch>>();

export function rememberOwner<T>(cache: Map<string, T>, key: string, value: T): void {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > MAX_CACHED_OWNERS) {
    cache.delete(cache.keys().next().value ?? key);
  }
}

export function pendingJournal(file: string): PendingJournal | undefined {
  try {
    return { file, stamp: fileStamp(file) };
  } catch {
    return undefined;
  }
}

export function unchangedPending(pending: Loaded | undefined): boolean {
  const journal = pending?.journal;
  if (pending === undefined) {
    return true;
  }
  if (journal === undefined) {
    return false;
  }
  const current = pendingJournal(journal.file);
  return current !== undefined && current.stamp === journal.stamp;
}

function completedFrom(id: string, settled: Settled, loaded: Loaded | undefined): Completed {
  const common = {
    id,
    endedAt: settled.endedAt,
    createdAt: settled.createdAt,
  };
  return settled.interrupted === undefined
    ? { ...common, loaded }
    : { ...common, interrupted: settled.interrupted };
}

export function cachedResult(
  scan: CacheState,
  id: string,
  launch: string,
  result: string | undefined,
): Completed | undefined {
  const prior = scan.known.get(id);
  if (
    prior &&
    prior.launch === launch &&
    prior.result === result &&
    unchangedPending(prior.pending)
  ) {
    scan.settled.set(id, prior);
    return completedFrom(id, prior, prior.pending);
  }
  return;
}

export function readCachedLaunch(
  scan: CacheState,
  id: string,
  launchFile: string,
  launchStamp: string,
): { readonly launch: Launch; readonly cacheable: boolean } {
  const cached = scan.knownLaunches.get(id);
  if (cached !== undefined && cached.stamp === launchStamp) {
    return { launch: cached.launch, cacheable: true };
  }
  const launch = inventoryLaunch(launchAt(scan.base, id, scan.owner));
  return { launch, cacheable: fileStamp(launchFile) === launchStamp };
}

export function unchangedSettled(scan: CacheState, id: string): Completed | undefined {
  const prior = scan.known.get(id);
  if (
    prior === undefined ||
    prior.pending !== undefined ||
    scan.dirtyRunIds === undefined ||
    scan.dirtyRunIds.has(id)
  ) {
    return;
  }
  scan.settled.set(id, prior);
  return completedFrom(id, prior, undefined);
}

// Resource pressure and interrupted I/O can clear without changing any watched path.
const transientIO = new Set([
  "EAGAIN",
  "EBUSY",
  "EDQUOT",
  "EINTR",
  "EIO",
  "EMFILE",
  "ENFILE",
  "ENOMEM",
  "ENOSPC",
  "ESTALE",
  "ETIMEDOUT",
]);

export function retryableIO(error: unknown): boolean {
  // JSON projection wraps read errors in a SyntaxError with the original cause.
  const failure = error instanceof SyntaxError ? error.cause : error;
  return (
    isRecord(failure) && typeof failure["code"] === "string" && transientIO.has(failure["code"])
  );
}
