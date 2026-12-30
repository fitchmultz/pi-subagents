import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { releasesAttachment, type AttachmentState } from "./attachment.ts";
import { completionReceipts } from "./receipts.ts";
import {
  interruption,
  notification,
  notificationHeader,
  type Completion,
} from "./completion-notice.ts";
import { allocateCompletionBudgets, type WaveBudget } from "./completion-budget.ts";
import { errorMessage } from "../shared/unknown.ts";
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
  type CachedLaunch,
  type CacheState,
  type Completed,
  type Loaded,
  type Settled,
} from "./notification-scan-cache.ts";
import { attachmentSchema, type Launch, type Result } from "./contracts.ts";
import {
  conversation,
  launchAt,
  inventoryLaunch,
  read,
  runDirectories,
  runDirectory,
} from "./storage.ts";
import { actor, type ActorIdentity } from "./process.ts";
import { actorKey, localActorAlive } from "./actor-spawn.ts";
import { isPidDead } from "../pi-intercom/harness/paths.ts";
import { exitReceipt } from "./generation.ts";
import { hasQueuedRun, runAdmission } from "./run-state.ts";
import { accountingState, readCanonicalResult, readResult } from "./usage.ts";

function isStringSet(value: unknown): value is Set<string> {
  if (!(value instanceof Set)) {
    return false;
  }
  const entries: Set<unknown> = value;
  return [...entries].every((entry) => typeof entry === "string");
}

const ADMISSIONS_KEY = Symbol.for("@fitchmultz/pi-subagents/admissions");

function queuedAdmissions(): Set<string> {
  const store: Record<symbol, unknown> = globalThis;
  const existing = store[ADMISSIONS_KEY];
  if (isStringSet(existing)) {
    return existing;
  }
  const queued = new Set<string>();
  store[ADMISSIONS_KEY] = queued;
  return queued;
}
const admissions = queuedAdmissions();
export function hold(owner: string, id: string): void {
  admissions.add(`${owner}/${id}`);
}
export function release(owner: string, id: string): void {
  admissions.delete(`${owner}/${id}`);
}

export interface ReceiptSource {
  readonly where: "file" | "memory";
  readonly completions: () => ReadonlyMap<string, string | undefined>;
}

function resolveReceiptSource(
  source: Pick<ExtensionContext, "sessionManager"> | ReceiptSource,
  owner: string,
): ReceiptSource {
  if ("where" in source) {
    return source;
  }
  const { sessionManager } = source;
  return {
    where: sessionManager.getSessionFile() === undefined ? "memory" : "file",
    completions: () => completionReceipts(sessionManager, owner),
  };
}

type DeliveryDecision =
  | { readonly kind: "published"; readonly where: "file" | "memory" }
  | { readonly kind: "held" | "deliverable" };

function deliveryDecision(receipt: "file" | "memory" | undefined, held: boolean): DeliveryDecision {
  return receipt === undefined
    ? { kind: held ? "held" : "deliverable" }
    : { kind: "published", where: receipt };
}

export function completionDelivery(
  owner: string,
  id: string,
  receipt: "file" | "memory" | undefined,
): DeliveryDecision {
  return deliveryDecision(receipt, admissions.has(`${owner}/${id}`));
}

function ownsAdmissions(state: AttachmentState): boolean {
  if (state.kind === "detached") {
    return false;
  }
  const current = read(path.join(state.binding.base, "attachment.json"), attachmentSchema);
  if (state.kind === "attached") {
    return current?.attached === true && current.generation === state.generation;
  }
  return current?.attached !== true || releasesAttachment(state, current);
}

export function settle(owner: string, pending: boolean, state?: AttachmentState): boolean {
  if (pending) {
    return false;
  }
  let released = false;
  const prefix = `${owner}/`;
  for (const key of admissions) {
    if (key.startsWith(prefix)) {
      // A replacement SDK runtime can start before the old one finishes its turn or quits.
      if (!released && state !== undefined && !ownsAdmissions(state)) {
        return false;
      }
      admissions.delete(key);
      released = true;
    }
  }
  return released;
}

export function published(ctx: ExtensionContext, launch: Launch): string | undefined {
  return completionReceipts(ctx.sessionManager, launch.owner).get(launch.id);
}

export type { Completion };

function noticeContentBytes(notice: Completion): number {
  const { content } = notice.message;
  return typeof content === "string"
    ? Buffer.byteLength(content, "utf8")
    : (notice.inlineBytes ?? 0);
}

export function deliver(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  notices: readonly Completion[],
  dispatched?: (contentBytes: number) => void,
  active?: () => boolean,
): void {
  const idle = ctx.isIdle();
  for (const [index, notice] of notices.entries()) {
    if (active !== undefined && !active()) {
      break;
    }
    hold(notice.owner, notice.id);
    try {
      pi.sendMessage(notice.message, {
        // Wake once with the whole batch when idle. While busy, steer every notice.
        triggerTurn: !idle || index === notices.length - 1,
        deliverAs: "steer",
      });
    } catch (error) {
      release(notice.owner, notice.id);
      throw error;
    }
    if (active === undefined || active()) {
      dispatched?.(noticeContentBytes(notice));
    }
  }
}

function load(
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
/** A remote generation was seen alive, or was observed exiting at this time. */
export type ActorObservation = "live" | number;
interface ScanInputs {
  readonly base: string;
  readonly owner: string;
  readonly watchPaths: Set<string>;
  readonly observedActors: ReadonlyMap<string, ActorObservation> | undefined;
  readonly retainedActors: Map<string, ActorObservation>;
  readonly active: Launch[];
  readonly dirtyRunIds: ReadonlySet<string> | undefined;
}
interface Scan extends ScanInputs, CacheState {
  readonly remoteActors: ActorIdentity[];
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
    scan.retainedActors.set(key, prior);
    return prior;
  }
  const local = localActorAlive(claim);
  if (local !== undefined) {
    if (local) {
      return "live";
    }
    const at = Date.now();
    scan.retainedActors.set(key, at);
    return at;
  }
  if (isPidDead(claim.pid)) {
    const at = Date.now();
    scan.retainedActors.set(key, at);
    return at;
  }
  // Without a local handle or recorded birth, a surviving PID may belong to anyone.
  if (claim.identity === "unverified") {
    return "checking";
  }
  scan.remoteActors.push(claim);
  if (prior === "live") {
    scan.retainedActors.set(key, prior);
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
  if (!admitted) {
    watchDirFile(watchPaths, path.join(root, "admissions"), `${launch.id}.json`);
  }
  if (claim && (admitted || starting(scan, launch, root))) {
    const state = observedActor(scan, claim);
    if (state === "live") {
      scan.active.push(launch);
    } else if (admitted && typeof state === "number") {
      return { observedExit: state };
    }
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
      return undefined;
    case "pending":
      if (cachedLaunch.cacheable) {
        nextLaunches.set(id, { stamp: launch, launch: candidate });
      }
      return { unfinished: candidate };
  }
  // A result may have been published between the first read and observing death.
  const loaded = load(base, id, owner, { cachedLaunch: candidate });
  if (loaded.result !== undefined) {
    const order = { endedAt: loaded.result.endedAt, createdAt: loaded.launch.createdAt };
    if (cachedLaunch.cacheable) {
      nextLaunches.set(id, { stamp: launch, launch: candidate });
    }
    return { id, ...order, loaded };
  }
  if (stamp(path.join(directory, "successor.json")) !== undefined) {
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
  const skipped = unchangedSettled(scan, id);
  if (skipped) {
    return skipped;
  }
  const launchFile = path.join(scan.base, id, "launch.json");
  const launch = stamp(launchFile);
  if (launch === undefined) {
    return;
  }
  const directory = runDirectory(scan.base, id);
  const result = stamp(path.join(directory, "result.json"));
  if (result === undefined && stamp(path.join(directory, "successor.json")) !== undefined) {
    return;
  }
  const cached = cachedResult(scan, id, launch, result);
  if (cached) {
    return cached;
  }
  const launchInfo = readCachedLaunch(scan, id, launchFile, launch);
  const loaded = load(scan.base, id, scan.owner, {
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

interface PartialScan {
  readonly kind: "partial";
  readonly unfinished: readonly Launch[];
  readonly error: Error;
  readonly retryRunIds: ReadonlySet<string>;
}

interface FailureTracker {
  failure: PartialScan | undefined;
  readonly retryRunIds: Set<string>;
  readonly unfinished: Launch[];
}

function recordPartialFailure(
  tracker: FailureTracker,
  base: string,
  watchPaths: Set<string>,
  id: string,
  error: unknown,
  options: { readonly includeOutput?: boolean; readonly forceRetry?: boolean } = {},
): void {
  const directory = runDirectory(base, id);
  watchPaths.add(path.join(directory, "launch.json"));
  watchPaths.add(path.join(directory, "result.json"));
  if (options.includeOutput === true) {
    watchPaths.add(path.join(directory, "output.txt"));
  }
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
    };
  }
}

function completed(
  inputs: ScanInputs,
  tracker: FailureTracker,
  cacheKey: string,
): {
  runs: Completed[];
  awaitedRunIds: Set<string>;
  remoteActors: ActorIdentity[];
} {
  const remoteActors: ActorIdentity[] = [];
  const { base, watchPaths } = inputs;
  const scan = {
    ...inputs,
    remoteActors,
    known: settledRuns.get(cacheKey) ?? new Map<string, Settled>(),
    settled: new Map<string, Settled>(),
    knownLaunches: activeLaunches.get(cacheKey) ?? new Map<string, CachedLaunch>(),
    nextLaunches: new Map<string, CachedLaunch>(),
  };
  const awaitedRunIds = new Set<string>();
  const runs = runDirectories(base).flatMap((id) => {
    let run;
    try {
      run = completedRun(scan, id);
    } catch (error) {
      recordPartialFailure(tracker, base, watchPaths, id, error);
      return [];
    }
    if (run === undefined) {
      return [];
    }
    if ("unfinished" in run) {
      awaitedRunIds.add(id);
      watchPaths.add(path.join(runDirectory(base, id), "result.json"));
      tracker.unfinished.push(run.unfinished);
      return [];
    }
    if (run.loaded && accountingState(run.loaded.result).kind === "pending") {
      awaitedRunIds.add(id);
      watchPaths.add(run.loaded.launch.sessionFile);
    }
    return run;
  });
  rememberOwner(settledRuns, cacheKey, scan.settled);
  rememberOwner(activeLaunches, cacheKey, scan.nextLaunches);
  runs.sort((a, b) => {
    if (a.endedAt !== b.endedAt) {
      return a.endedAt - b.endedAt;
    }
    return a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);
  });
  return { runs, awaitedRunIds, remoteActors };
}

type PreparedNotice =
  | { readonly kind: "interrupted"; readonly notice: Completion; readonly totalBytes: number }
  | {
      readonly kind: "result";
      readonly runId: string;
      readonly loaded: Loaded & { readonly result: Result };
      readonly file: string;
      readonly size: number | undefined;
      readonly header: string;
      readonly headerBytes: number;
      readonly totalBytes: number;
    };

function preparePendingNotices(
  deliverable: readonly Completed[],
  context: {
    readonly base: string;
    readonly owner: string;
    readonly cacheKey: string;
    readonly watchPaths: Set<string>;
    readonly tracker: FailureTracker;
    readonly omittedIds: Set<string>;
  },
): PreparedNotice[] {
  const { base, owner, cacheKey, watchPaths, tracker, omittedIds } = context;
  const prepared: PreparedNotice[] = [];
  for (const run of deliverable) {
    if ("interrupted" in run) {
      const notice = interruption(run.interrupted);
      prepared.push({ kind: "interrupted", notice, totalBytes: noticeContentBytes(notice) });
      continue;
    }
    try {
      const loaded = run.loaded ?? load(base, run.id, owner);
      if (loaded.result === undefined) {
        settledRuns.get(cacheKey)?.delete(run.id);
        omittedIds.add(run.id);
        recordPartialFailure(
          tracker,
          base,
          watchPaths,
          run.id,
          new Error(`Cached settled run ${run.id} is missing result.json.`),
          { forceRetry: true },
        );
        continue;
      }
      const file = path.join(runDirectory(base, run.id), "output.txt");
      const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
      const header = notificationHeader(loaded.launch, loaded.result);
      const headerBytes = Buffer.byteLength(header, "utf8");
      prepared.push({
        kind: "result",
        runId: run.id,
        loaded: { ...loaded, result: loaded.result },
        file,
        size,
        header,
        headerBytes,
        totalBytes: headerBytes + (size ?? 0),
      });
    } catch (error) {
      if (run.loaded === undefined) {
        settledRuns.get(cacheKey)?.delete(run.id);
      }
      omittedIds.add(run.id);
      recordPartialFailure(tracker, base, watchPaths, run.id, error, { includeOutput: true });
    }
  }
  return prepared;
}

function tryBuildNotice(
  item: PreparedNotice,
  allocated: number,
  context: {
    readonly base: string;
    readonly watchPaths: Set<string>;
    readonly tracker: FailureTracker;
  },
): Completion | undefined {
  if (item.kind === "interrupted") {
    return item.notice;
  }
  try {
    const budget = Math.max(0, allocated - item.headerBytes);
    return notification(item.loaded.launch, item.loaded.result, {
      file: item.file,
      size: item.size,
      budget,
      header: item.header,
    });
  } catch (error) {
    recordPartialFailure(context.tracker, context.base, context.watchPaths, item.runId, error, {
      includeOutput: true,
    });
    return undefined;
  }
}

function buildWaveNotices(
  prepared: readonly PreparedNotice[],
  waveBudget: WaveBudget | undefined,
  context: {
    readonly base: string;
    readonly watchPaths: Set<string>;
    readonly tracker: FailureTracker;
  },
): { readonly notices: Completion[]; readonly deferredCount: number } {
  if (prepared.length === 0) {
    return { notices: [], deferredCount: 0 };
  }
  const notices: Completion[] = [];
  let cursor = 0;
  let spent = 0;
  let remainingAvailable = waveBudget?.availableBytes ?? Infinity;
  while (cursor < prepared.length) {
    const currentBudget: WaveBudget | undefined =
      waveBudget === undefined
        ? undefined
        : {
            availableBytes: remainingAvailable,
            unconsumedBytes: waveBudget.unconsumedBytes + spent,
          };
    const slice = prepared.slice(cursor);
    const budgets = allocateCompletionBudgets(
      slice.map((item) => item.totalBytes),
      currentBudget,
    );
    if (budgets.length === 0) {
      break;
    }
    let failed = false;
    for (const [offset, item] of slice.slice(0, budgets.length).entries()) {
      const allocated = budgets[offset] ?? 0;
      const built = tryBuildNotice(item, allocated, context);
      cursor += 1;
      if (built === undefined) {
        failed = true;
        break;
      }
      notices.push(built);
      spent += allocated;
      remainingAvailable = Math.max(0, remainingAvailable - allocated);
    }
    if (!failed) {
      break;
    }
  }
  const deferredCount = prepared.length - cursor;
  appendQueueHint(notices, deferredCount);
  return { notices, deferredCount };
}

export interface CompletionInventory {
  readonly kind: "complete";
  readonly unfinished: readonly Launch[];
  readonly completedIds: ReadonlySet<string>;
}
interface Reconciliation {
  readonly notices: readonly Completion[];
  readonly deferredCount: number;
  readonly active: readonly Launch[];
  readonly remoteActors: readonly ActorIdentity[];
  readonly retainedActors: Map<string, ActorObservation>;
  /** A run can switch between waiting on its result and its accounting journal. */
  readonly awaitedRunIds: ReadonlySet<string>;
  readonly watchPaths: ReadonlySet<string>;
  readonly outcome: CompletionInventory | PartialScan;
}
export function notifications(
  source: Pick<ExtensionContext, "sessionManager"> | ReceiptSource,
  base: string,
  owner: string,
  {
    observedActors,
    waveBudget,
    dirtyRunIds,
    deferNotices = false,
  }: {
    readonly observedActors?: ReadonlyMap<string, ActorObservation>;
    readonly waveBudget?: WaveBudget | undefined;
    readonly dirtyRunIds?: ReadonlySet<string> | undefined;
    readonly deferNotices?: boolean | undefined;
  } = {},
): Reconciliation {
  const receiptSource = resolveReceiptSource(source, owner);
  const watchPaths = new Set<string>();
  const unfinished: Launch[] = [];
  const active: Launch[] = [];
  const retainedActors = new Map<string, ActorObservation>();
  const cacheKey = JSON.stringify([base, owner]);
  const tracker: FailureTracker = { failure: undefined, retryRunIds: new Set(), unfinished };
  const { runs, awaitedRunIds, remoteActors } = completed(
    { base, owner, watchPaths, observedActors, retainedActors, active, dirtyRunIds },
    tracker,
    cacheKey,
  );
  const receipts = runs.length === 0 ? undefined : receiptSource.completions();
  const deliverable = runs.filter((run) => {
    const where = receipts?.has(run.id) === true ? receiptSource.where : undefined;
    const state = completionDelivery(owner, run.id, where);
    if (state.kind === "published") {
      release(owner, run.id);
    }
    return state.kind === "deliverable";
  });
  const omittedIds = new Set<string>();
  let notices: Completion[] = [];
  let deferredCount = deliverable.length;
  if (!deferNotices) {
    const prepared = preparePendingNotices(deliverable, {
      base,
      owner,
      cacheKey,
      watchPaths,
      tracker,
      omittedIds,
    });
    const wave = buildWaveNotices(prepared, waveBudget, { base, watchPaths, tracker });
    notices = wave.notices;
    deferredCount = wave.deferredCount;
  }
  return {
    notices,
    deferredCount,
    active,
    awaitedRunIds,
    watchPaths,
    remoteActors,
    retainedActors,
    outcome: tracker.failure ?? {
      kind: "complete",
      unfinished,
      completedIds: new Set(runs.filter((run) => !omittedIds.has(run.id)).map((run) => run.id)),
    },
  };
}

function appendQueueHint(notices: Completion[], deferredCount: number): void {
  const last = notices.at(-1)?.message;
  if (
    deferredCount > 0 &&
    last?.customType === "agent-completion" &&
    typeof last.content === "string"
  ) {
    last.content += `\n[${deferredCount} more completed run${deferredCount === 1 ? "" : "s"} queued; remaining reports will deliver automatically on the next turn.]`;
  }
}
