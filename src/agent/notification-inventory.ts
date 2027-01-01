import * as path from "node:path";
import { isPreviousAndroidBoot } from "../shared/linux-process.ts";
import { errorMessage } from "../shared/unknown.ts";
import { isPidDead } from "../pi-intercom/harness/paths.ts";
import { actorKey, localActorAlive } from "./actor-spawn.ts";
import type { Launch, Result } from "./contracts.ts";
import { exitReceipt } from "./generation.ts";
import {
  activeLaunches,
  cachedResult,
  pendingJournal,
  readCachedLaunch,
  rememberOwner,
  retryableIO,
  settledRuns,
  stamp,
  unchangedSettled,
  type ActorObservation,
  type CachedLaunch,
  type CacheState,
  type Completed,
  type Loaded,
  type PendingRun,
  type Settled,
} from "./notification-scan-cache.ts";
import { actor, type ActorIdentity } from "./process.ts";
import { hasQueuedRun, runAdmission } from "./run-state.ts";
import { conversation, inventoryLaunch, launchAt, runDirectory } from "./storage.ts";
import { accountingState, readCanonicalResult, readResult } from "./usage.ts";

export function loadCompletionResult(
  base: string,
  id: string,
  owner: string,
  options: { readonly cachedLaunch?: Launch; readonly checkResult?: boolean } = {},
): Loaded {
  const launch = options.cachedLaunch ?? inventoryLaunch(launchAt(base, id, owner));
  if (options.checkResult === false) {
    return { launch, result: undefined };
  }
  const result = readCanonicalResult(base, launch);
  if (accountingState(result).kind !== "pending") {
    return { launch, result };
  }
  const journal = pendingJournal(launch.sessionFile);
  const resolved = readResult(base, launch, result);
  if (resolved !== result) {
    const resultStamp = stamp(path.join(runDirectory(base, id), "result.json"));
    return { launch, result: resolved, journal, repaired: true, resultStamp };
  }
  return { launch, result: resolved, journal };
}
function cacheableResult(loaded: Loaded): boolean {
  return accountingState(loaded.result).kind !== "pending" || loaded.journal !== undefined;
}
interface Scan extends CacheState {
  readonly watchPaths: Set<string>;
  readonly observedActors: ReadonlyMap<string, ActorObservation> | undefined;
  retainedActor: PendingRun["retainedActor"];
  active: Launch | undefined;
  remoteActor: ActorIdentity | undefined;
  probePid: boolean;
  inactive: PendingRun["inactive"];
}

export type InactiveRuns = ReadonlyMap<string, NonNullable<PendingRun["inactive"]>>;
interface PriorObservations {
  readonly pending: ReadonlyMap<string, PendingRun> | undefined;
  readonly inactive: InactiveRuns | undefined;
}

/** Routine scans may prove death immediately, but never wait on a process birth lookup. */
function observedActor(scan: Scan, claim: ActorIdentity): ActorObservation | "checking" {
  const receipt = exitReceipt(claim.directory, claim);
  if (receipt) {
    return receipt.at;
  }
  const key = actorKey(claim);
  const prior = scan.observedActors?.get(key);
  if (typeof prior === "number") {
    scan.retainedActor = [key, prior];
    return prior;
  }
  const local = localActorAlive(claim);
  if (local !== undefined) {
    if (local) {
      return "live";
    }
    const at = Date.now();
    scan.retainedActor = [key, at];
    return at;
  }
  if (isPreviousAndroidBoot(claim.clock?.boot) || isPidDead(claim.pid)) {
    const at = Date.now();
    scan.retainedActor = [key, at];
    return at;
  }
  // Without a local handle or recorded birth, a surviving PID may belong to anyone.
  if (claim.identity === "unverified") {
    scan.probePid = true;
    return "checking";
  }
  scan.remoteActor = claim;
  if (prior === "live") {
    scan.retainedActor = [key, prior];
    return prior;
  }
  return "checking";
}
function watchClaim(watchPaths: Set<string>, root: string, claim: ActorIdentity | undefined): void {
  const lock = path.join(root, "actor.lock");
  watchPaths.add(lock);
  if (claim || stamp(lock) !== undefined) {
    watchPaths.add(path.join(lock, "process.json"));
  }
  if (claim) {
    watchPaths.add(path.join(root, `exit-${claim.token}.json`));
  }
}

function watchDirFile(watchPaths: Set<string>, dir: string, file: string): void {
  watchPaths.add(dir);
  if (stamp(dir) !== undefined) {
    watchPaths.add(path.join(dir, file));
  }
}

/** The first launch owns its booting actor. A continuation may instead find
 * an idle predecessor, so it must have queued work for this exact run. */
function starting(scan: Scan, launch: Launch, root: string): boolean {
  if (launch.id === launch.rootId) {
    return true;
  }
  watchDirFile(scan.watchPaths, path.join(root, "commands"), `${launch.id}.json`);
  return hasQueuedRun(scan.base, launch);
}

/** Only a generation-matched death can close an admitted run without a result.
 * A missing claim or an unadmitted command is not evidence of interruption. */
function missingResult(
  scan: Scan,
  launch: Launch,
): "pending" | "superseded" | { observedExit: number } {
  const { base, watchPaths } = scan;
  const successor = path.join(runDirectory(base, launch.id), "successor.json");
  if (stamp(successor) !== undefined) {
    return "superseded";
  }
  const claim = actor(base, launch);
  const root = conversation(base, launch);
  const admitted = runAdmission(base, launch) === "admitted";
  if (claim && (admitted || starting(scan, launch, root))) {
    const state = observedActor(scan, claim);
    if (state === "live") {
      scan.active = launch;
    } else if (admitted && typeof state === "number") {
      return { observedExit: state };
    }
  }
  if (!admitted) {
    watchDirFile(watchPaths, path.join(root, "admissions"), `${launch.id}.json`);
  }
  watchPaths.add(successor);
  watchClaim(watchPaths, root, claim);
  return "pending";
}
function settleMissingResult(
  scan: Scan,
  id: string,
  launch: string,
  cachedLaunch: { readonly launch: Launch; readonly cacheable: boolean },
): Completed | { unfinished: Launch } | undefined {
  const { base, owner, nextLaunches } = scan;
  const directory = runDirectory(base, id);
  const candidate = cachedLaunch.launch;
  const state = missingResult(scan, candidate);
  switch (state) {
    case "superseded":
      scan.inactive = "superseded";
      return undefined;
    case "pending":
      if (cachedLaunch.cacheable) {
        nextLaunches.set(id, { stamp: launch, launch: candidate });
      }
      return { unfinished: candidate };
  }
  // A result may have been published between the first read and observing death.
  const loaded = loadCompletionResult(base, id, owner, { cachedLaunch: candidate });
  if (loaded.result !== undefined) {
    const order = { endedAt: loaded.result.endedAt, createdAt: loaded.launch.createdAt };
    if (cachedLaunch.cacheable) {
      nextLaunches.set(id, { stamp: launch, launch: candidate });
    }
    return { id, ...order, loaded };
  }
  if (stamp(path.join(directory, "successor.json")) !== undefined) {
    scan.inactive = "superseded";
    return undefined;
  }
  const endedAt = state.observedExit;
  if (cachedLaunch.cacheable) {
    nextLaunches.set(id, { stamp: launch, launch: candidate });
    scan.settled.set(id, {
      launch,
      result: undefined,
      interrupted: candidate,
      endedAt,
      createdAt: candidate.createdAt,
    });
  }
  return {
    id,
    interrupted: candidate,
    endedAt,
    createdAt: candidate.createdAt,
  };
}
function recordLoadedResult(
  scan: Scan,
  id: string,
  meta: {
    readonly launchStamp: string;
    readonly resultStamp: string | undefined;
    readonly launch: Launch;
    readonly cacheable: boolean;
  },
  loaded: Loaded & { readonly result: Result },
): Completed {
  const order = { endedAt: loaded.result.endedAt, createdAt: loaded.launch.createdAt };
  const pending = accountingState(loaded.result).kind === "pending" ? loaded : undefined;
  if (meta.resultStamp !== undefined && cacheableResult(loaded)) {
    scan.settled.set(id, {
      launch: meta.launchStamp,
      result: meta.resultStamp,
      pending,
      ...order,
    });
  } else if (meta.cacheable) {
    scan.nextLaunches.set(id, { stamp: meta.launchStamp, launch: meta.launch });
  }
  return { id, ...order, loaded };
}
function completedRun(scan: Scan, id: string): Completed | { unfinished: Launch } | undefined {
  const launchFile = path.join(scan.base, id, "launch.json");
  const launch = stamp(launchFile);
  if (launch === undefined) {
    scan.inactive = "empty";
    return;
  }
  const directory = runDirectory(scan.base, id);
  const result = stamp(path.join(directory, "result.json"));
  if (result === undefined && stamp(path.join(directory, "successor.json")) !== undefined) {
    scan.inactive = "superseded";
    return;
  }
  const cached = cachedResult(scan, id, launch, result);
  if (cached) {
    return cached;
  }
  const launchInfo = readCachedLaunch(scan, id, launchFile, launch);
  const loaded = loadCompletionResult(scan.base, id, scan.owner, {
    cachedLaunch: launchInfo.launch,
    checkResult: result !== undefined,
  });
  const resultStamp = loaded.repaired === true ? loaded.resultStamp : result;
  return loaded.result === undefined
    ? settleMissingResult(scan, id, launch, launchInfo)
    : recordLoadedResult(
        scan,
        id,
        { launchStamp: launch, resultStamp, ...launchInfo },
        { ...loaded, result: loaded.result },
      );
}

export interface PartialScan {
  readonly kind: "partial";
  readonly unfinished: readonly Launch[];
  readonly error: Error;
  readonly retryRunIds: ReadonlySet<string>;
  readonly failedRunIds: ReadonlySet<string>;
}

export interface FailureTracker {
  failure: PartialScan | undefined;
  readonly retryRunIds: Set<string>;
  readonly failedRunIds: Set<string>;
  readonly unfinished: Launch[];
}

export function recordPartialFailure(
  tracker: FailureTracker,
  base: string,
  paths: Map<string, ReadonlySet<string>>,
  id: string,
  error: unknown,
  options: { readonly includeOutput?: boolean; readonly forceRetry?: boolean } = {},
): void {
  const directory = runDirectory(base, id);
  const watchPaths = new Set(paths.get(id));
  paths.set(id, watchPaths);
  watchPaths.add(path.join(directory, "launch.json"));
  watchPaths.add(path.join(directory, "result.json"));
  if (options.includeOutput === true) {
    watchPaths.add(path.join(directory, "output.txt"));
  }
  tracker.failedRunIds.add(id);
  const retry = options.forceRetry === true || retryableIO(error);
  if (retry) {
    tracker.retryRunIds.add(id);
  }
  if (!tracker.failure || retry) {
    tracker.failure = {
      kind: "partial",
      unfinished: tracker.unfinished,
      error: error instanceof Error ? error : new Error(`${id}: ${errorMessage(error)}`),
      retryRunIds: tracker.retryRunIds,
      failedRunIds: tracker.failedRunIds,
    };
  }
}

export function scanInventory(
  ids: Iterable<string>,
  inputs: Pick<Scan, "base" | "owner" | "observedActors" | "dirtyRunIds">,
  tracker: FailureTracker,
  cacheKey: string,
  previous: PriorObservations,
  paths: Map<string, ReadonlySet<string>>,
): {
  runs: Completed[];
  active: Launch[];
  awaitedRunIds: Set<string>;
  remoteActors: ActorIdentity[];
  retainedActors: Map<string, ActorObservation>;
  pending: Map<string, PendingRun>;
  inactive: InactiveRuns;
} {
  const active: Launch[] = [];
  const retainedActors = new Map<string, ActorObservation>();
  const next = new Map<string, PendingRun>();
  const inactive = new Map<string, NonNullable<PendingRun["inactive"]>>();
  const remoteActors: ActorIdentity[] = [];
  const { base } = inputs;
  const cache = {
    ...inputs,
    known: settledRuns.get(cacheKey) ?? new Map<string, Settled>(),
    settled: new Map<string, Settled>(),
    knownLaunches: activeLaunches.get(cacheKey) ?? new Map<string, CachedLaunch>(),
    nextLaunches: new Map<string, CachedLaunch>(),
  };
  const awaitedRunIds = new Set<string>();
  const runs: Completed[] = [];
  for (const id of ids) {
    const observation = observeRun(cache, id, previous);
    if (typeof observation === "string") {
      inactive.set(id, observation);
      continue;
    }
    if (!("paths" in observation)) {
      runs.push(observation);
      continue;
    }
    const { run, retainedActor, remoteActor, error } = observation;
    if (observation.paths.size > 0) {
      paths.set(id, observation.paths);
    }
    if (error !== undefined) {
      recordPartialFailure(tracker, base, paths, id, error.cause);
      next.set(id, observation);
    } else if (observation.paths.size > 0) {
      awaitedRunIds.add(id);
      next.set(id, observation);
    } else if (observation.inactive !== undefined) {
      // Inactive directories don't keep the owner awake or need to be loaded.
      // Explicit boundaries and recovery check for changed canonical markers.
      inactive.set(id, observation.inactive);
    }
    if (retainedActor) {
      retainedActors.set(...retainedActor);
    }
    if (remoteActor) {
      remoteActors.push(remoteActor);
    }
    if (observation.active) {
      active.push(observation.active);
    }
    if (run !== undefined) {
      if ("unfinished" in run) {
        tracker.unfinished.push(run.unfinished);
      } else {
        runs.push(run);
      }
    }
  }
  rememberOwner(settledRuns, cacheKey, cache.settled);
  rememberOwner(activeLaunches, cacheKey, cache.nextLaunches);
  return { runs, awaitedRunIds, remoteActors, active, retainedActors, pending: next, inactive };
}

function observeRun(
  cache: CacheState & Pick<Scan, "observedActors">,
  id: string,
  previous: PriorObservations,
): PendingRun | Completed | NonNullable<PendingRun["inactive"]> {
  const unchanged = cache.dirtyRunIds?.has(id) === false;
  const inactive = unchanged ? previous.inactive?.get(id) : undefined;
  if (inactive !== undefined) {
    return inactive;
  }
  const prior = unchanged ? previous.pending?.get(id) : undefined;
  if (prior !== undefined) {
    const settled = cache.known.get(id);
    if (settled !== undefined) {
      cache.settled.set(id, settled);
    }
    const launch = cache.knownLaunches.get(id);
    if (launch !== undefined) {
      cache.nextLaunches.set(id, launch);
    }
    return prior;
  }
  const settled = unchangedSettled(cache, id);
  if (settled !== undefined) {
    return settled;
  }
  return readRun(cache, id);
}

function readRun(cache: CacheState & Pick<Scan, "observedActors">, id: string): PendingRun {
  const scan: Scan = {
    ...cache,
    watchPaths: new Set(),
    retainedActor: undefined,
    active: undefined,
    remoteActor: undefined,
    probePid: false,
    inactive: undefined,
  };
  let run;
  let error: PendingRun["error"];
  try {
    run = completedRun(scan, id);
  } catch (cause) {
    error = { cause };
  }
  if (run && "unfinished" in run) {
    const directory = runDirectory(scan.base, id);
    scan.watchPaths.add(path.join(directory, "result.json"));
    scan.watchPaths.add(path.join(directory, "launch.json"));
  } else if (run?.loaded && accountingState(run.loaded.result).kind === "pending") {
    scan.watchPaths.add(run.loaded.launch.sessionFile);
    scan.watchPaths.add(path.join(runDirectory(scan.base, id), "result.json"));
  }
  return {
    run,
    paths: scan.watchPaths,
    active: scan.active,
    remoteActor: scan.remoteActor,
    retainedActor: scan.retainedActor,
    probePid: scan.probePid,
    inactive: scan.inactive,
    error,
  };
}
