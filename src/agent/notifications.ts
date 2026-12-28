import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AttachmentState } from "./attachment.ts";
import { completionReceipts, escalationReceipts, noteReceipts } from "./receipts.ts";
import { interruption, notification, type Completion } from "./completion-notice.ts";
import { allocateCompletionBudgets, type WaveBudget } from "./completion-budget.ts";
import { errorMessage } from "../shared/unknown.ts";
import {
  activeLaunches,
  cachedResult,
  LATE_OVERSEER_NOTE_WINDOW_MS,
  pendingJournal,
  pruneDamagedOptionalFiles,
  readCachedLaunch,
  readOptionalFile,
  rememberOwner,
  retryableIO,
  settledRuns,
  shouldCheckLateNotes,
  stamp,
  unchangedSettled,
  type CachedLaunch,
  type CacheState,
  type Completed,
  type Loaded,
  type Settled,
} from "./notification-scan-cache.ts";
import {
  attachmentSchema,
  escalationResolutionSchema,
  type Escalation,
  type Launch,
  type OverseerNote,
  type Result,
} from "./contracts.ts";
import { activeOverseer } from "./overseer.ts";
import {
  checkpointEvidenceLines,
  checkpointKindLabel,
  formatFindingsLines,
} from "./overseer-evidence.ts";
import { readEscalation } from "./overseer-pause.ts";
import { readOverseerNotes } from "./overseer-sentinel.ts";
import {
  conversation,
  launchAt,
  notificationLaunch,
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
  readonly escalations: () => ReadonlySet<string>;
  readonly notes: () => ReadonlySet<string>;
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
    escalations: () => escalationReceipts(sessionManager, owner),
    notes: () => noteReceipts(sessionManager, owner),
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

export function settle(owner: string, pending: boolean, state?: AttachmentState): boolean {
  if (pending) {
    return false;
  }
  let released = false;
  const prefix = `${owner}/`;
  for (const key of admissions) {
    if (key.startsWith(prefix)) {
      // A replacement SDK runtime can start before the old one finishes its turn or quits.
      if (!released && state !== undefined) {
        if (state.kind !== "attached") {
          return false;
        }
        const current = read(path.join(state.binding.base, "attachment.json"), attachmentSchema);
        if (current?.attached !== true || current.generation !== state.generation) {
          return false;
        }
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

export function deliver(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  notices: readonly Completion[],
  dispatched?: (inlineBytes: number) => void,
): void {
  const idle = ctx.isIdle();
  for (const [index, notice] of notices.entries()) {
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
    dispatched?.(notice.inlineBytes ?? 0);
  }
}

function changeLines(escalation: Escalation): string[] {
  const { changedFiles, diffExcerpt, diffCommand } = escalation;
  const shown = changedFiles.slice(0, 6);
  const more = changedFiles.length - shown.length;
  const files = shown.length === 0 ? "(none)" : shown.join(", ");
  const excerpt = diffCommand === undefined ? diffExcerpt : diffExcerpt.slice(0, 1000);
  return [
    `Changed (${changedFiles.length} ${changedFiles.length === 1 ? "file" : "files"}): ${files}${more > 0 ? `, +${more} more` : ""}`,
    excerpt.trimEnd(),
    diffCommand === undefined ? "" : `Full diff: ${diffCommand}`,
  ];
}

function escalationNotice(launch: Launch, escalation: Escalation): Completion {
  const label = launch.name === undefined ? launch.id : `${launch.id} (${launch.name})`;
  return {
    owner: launch.owner,
    id: `escalation:${escalation.id}`,
    message: {
      customType: "agent-escalation",
      display: true,
      content: [
        `[Overseer pause #${escalation.pauseNumber} (${escalation.id}) — ${checkpointKindLabel(escalation)}] Run ${label} in ${escalation.reviewedWorktree ?? launch.cwd}`,
        ...checkpointEvidenceLines(escalation),
        ...changeLines(escalation),
        `Answer: agent_runs({ action: "continue", id: "${launch.id}", checkpointId: "${escalation.id}" }) to approve, add prompt to steer, or action: "stop".`,
      ]
        .filter((line) => line.length > 0)
        .join("\n"),
      details: {
        owner: launch.owner,
        id: launch.id,
        ...(launch.name === undefined ? {} : { name: launch.name }),
        escalationId: escalation.id,
        escalation,
      },
    },
  };
}

function noteNotice(launch: Launch, note: OverseerNote): Completion {
  const label = launch.name === undefined ? launch.id : `${launch.id} (${launch.name})`;
  return {
    owner: launch.owner,
    id: `note:${note.id}`,
    message: {
      customType: "overseer-note",
      display: true,
      content: [
        `[Overseer reviewer heads-up (non-blocking) — ${note.model}] Run ${label}:`,
        ...(note.summary === undefined ? [] : [note.summary]),
        ...formatFindingsLines(note.findings),
      ].join("\n"),
      details: {
        owner: launch.owner,
        id: launch.id,
        noteId: note.id,
        note,
      },
    },
  };
}

function inspectRunEscalation(
  base: string,
  launch: Launch,
  watchPaths: Set<string>,
  diagnostics: string[],
  incomplete: { escalations: boolean },
  damagedOptionalFiles: Map<string, string> | undefined,
): { launch: Launch; escalation: Escalation } | undefined {
  const live = activeOverseer(base, launch);
  if (!live.enabled) {
    return undefined;
  }
  const dir = runDirectory(base, launch.id);
  const escFile = path.join(dir, "escalation.json");
  watchPaths.add(escFile);
  const escalationResult = readOptionalFile(
    damagedOptionalFiles,
    escFile,
    `Run ${launch.id} escalation (${escFile})`,
    watchPaths,
    diagnostics,
    () => readEscalation(escFile),
  );
  if (escalationResult === undefined) {
    incomplete.escalations = true;
    return undefined;
  }
  const escalation = escalationResult.value;
  if (escalation === undefined) {
    return undefined;
  }
  if (escalation.kind === "skeptic" && live.judge === "off") {
    return undefined;
  }
  const resolutionFile = path.join(dir, "escalation-resolution.json");
  const resolutionResult = readOptionalFile(
    damagedOptionalFiles,
    resolutionFile,
    `Run ${launch.id} escalation resolution (${resolutionFile})`,
    watchPaths,
    diagnostics,
    () => read(resolutionFile, escalationResolutionSchema),
  );
  if (resolutionResult === undefined) {
    incomplete.escalations = true;
    return undefined;
  }
  const resolution = resolutionResult.value;
  return resolution?.escalationId === escalation.id ? undefined : { launch, escalation };
}

function collectEscalationNotice(input: {
  readonly found: { readonly launch: Launch; readonly escalation: Escalation };
  readonly owner: string;
  readonly where: "file" | "memory";
  readonly seen: ReadonlySet<string>;
}): Completion | undefined {
  const { found, owner, where, seen } = input;
  const key = `escalation:${found.escalation.id}`;
  const state = completionDelivery(owner, key, seen.has(found.escalation.id) ? where : undefined);
  if (state.kind === "published") {
    release(owner, key);
    return;
  }
  return state.kind === "deliverable"
    ? escalationNotice(found.launch, found.escalation)
    : undefined;
}

function collectNoteNotices(input: {
  readonly launch: Launch;
  readonly notes: readonly OverseerNote[];
  readonly where: "file" | "memory";
  readonly seen: ReadonlySet<string>;
}): Completion[] {
  const { launch, notes, where, seen } = input;
  const notices: Completion[] = [];
  for (const note of notes) {
    const key = `note:${note.id}`;
    const state = completionDelivery(launch.owner, key, seen.has(note.id) ? where : undefined);
    if (state.kind === "published") {
      release(launch.owner, key);
    } else if (state.kind === "deliverable") {
      notices.push(noteNotice(launch, note));
    }
  }
  return notices;
}

function markNotesPending(settled: Map<string, Settled>, id: string, pending: boolean): void {
  const entry = settled.get(id);
  if (entry === undefined || (entry.notesPending === true) === pending) {
    return;
  }
  settled.set(id, { ...entry, notesPending: pending });
}

function cacheNoteIds(settled: Map<string, Settled>, id: string, noteIds: readonly string[]): void {
  const entry = settled.get(id);
  if (
    entry === undefined ||
    (entry.noteIds?.length === noteIds.length &&
      entry.noteIds.every((noteId, index) => noteId === noteIds[index]))
  ) {
    return;
  }
  settled.set(id, { ...entry, noteIds });
}

interface NoteScan {
  readonly base: string;
  readonly owner: string;
  readonly where: "file" | "memory";
  readonly receipts: ReceiptSource;
  readonly watchPaths: Set<string>;
  readonly liveNotes: Set<string>;
  readonly diagnostics: string[];
  readonly settled: Map<string, Settled>;
  readonly seenNotes: { value?: ReadonlySet<string> | undefined };
  readonly notes: Completion[];
  readonly incomplete: { notes: boolean; escalations: boolean };
  readonly damagedOptionalFiles: Map<string, string> | undefined;
}

function collectRunNotes(scan: NoteScan, id: string, loaded: Launch | undefined): boolean {
  const {
    base,
    owner,
    where,
    receipts,
    watchPaths,
    liveNotes,
    diagnostics,
    settled,
    seenNotes,
    incomplete,
    damagedOptionalFiles,
  } = scan;
  const notesFile = path.join(runDirectory(base, id), "overseer-notes.json");
  const notesResult = readOptionalFile(
    damagedOptionalFiles,
    notesFile,
    `Run ${id} notes (${notesFile})`,
    watchPaths,
    diagnostics,
    () => readOverseerNotes(base, id),
  );
  if (notesResult === undefined) {
    incomplete.notes = true;
    for (const noteId of settled.get(id)?.noteIds ?? []) {
      liveNotes.add(noteId);
    }
    return true;
  }
  const foundNotes = notesResult.value;
  if (foundNotes.length === 0) {
    cacheNoteIds(settled, id, []);
    return false;
  }
  const noteIds = foundNotes.map((note) => note.id);
  cacheNoteIds(settled, id, noteIds);
  for (const noteId of noteIds) {
    liveNotes.add(noteId);
  }
  seenNotes.value ??= receipts.notes();
  const seen = seenNotes.value;
  if (foundNotes.every((note) => seen.has(note.id))) {
    for (const note of foundNotes) {
      if (completionDelivery(owner, `note:${note.id}`, where).kind === "published") {
        release(owner, `note:${note.id}`);
      }
    }
    return false;
  }
  const launch = loaded ?? notificationLaunch(launchAt(base, id, owner));
  scan.notes.push(...collectNoteNotices({ launch, notes: foundNotes, where, seen }));
  return true;
}

function collectCompletedNotes(
  scan: NoteScan,
  completedRuns: readonly Completed[],
  dirtyRunIds: ReadonlySet<string> | undefined,
  now: number,
): void {
  const { base, watchPaths, liveNotes, settled } = scan;
  for (const run of completedRuns) {
    const recent = shouldCheckLateNotes(run, now);
    const dirty = dirtyRunIds === undefined || dirtyRunIds.has(run.id);
    const cached = run.hasNotes ? settled.get(run.id)?.noteIds : undefined;
    if (run.hasNotes && (recent || dirty || run.finalNotesCheck === true || cached === undefined)) {
      const undelivered = collectRunNotes(scan, run.id, run.loaded?.launch);
      if (!recent) {
        markNotesPending(settled, run.id, undelivered);
      }
    } else if (cached !== undefined) {
      for (const noteId of cached) {
        liveNotes.add(noteId);
      }
    }
    if (recent) {
      // Keep the notes file watched directly too: external/legacy writers can replace it
      // without appending the shared .overseer-note-events.jsonl hint log.
      watchPaths.add(path.join(runDirectory(base, run.id), "overseer-notes.json"));
    }
  }
}

function pendingOverseerNotices(
  receipts: ReceiptSource,
  options: {
    base: string;
    owner: string;
    unfinished: readonly Launch[];
    completed: readonly Completed[];
    watchPaths: Set<string>;
    liveEscalations: Set<string>;
    liveNotes: Set<string>;
    dirtyRunIds: ReadonlySet<string> | undefined;
    diagnostics: string[];
    settled: Map<string, Settled>;
    now: number;
    damagedOptionalFiles: Map<string, string> | undefined;
  },
): Completion[] {
  const {
    base,
    owner,
    unfinished,
    watchPaths,
    liveEscalations,
    liveNotes,
    diagnostics,
    settled,
    damagedOptionalFiles,
  } = options;
  let seenEsc: ReadonlySet<string> | undefined;
  const seenNotes: { value?: ReadonlySet<string> | undefined } = {};
  const { where } = receipts;
  const escalations: Completion[] = [];
  const notes: Completion[] = [];
  const incomplete = { notes: false, escalations: false };
  const noteScan: NoteScan = {
    base,
    owner,
    where,
    receipts,
    watchPaths,
    liveNotes,
    diagnostics,
    settled,
    seenNotes,
    notes,
    incomplete,
    damagedOptionalFiles,
  };
  for (const launch of unfinished) {
    let found: { launch: Launch; escalation: Escalation } | undefined;
    try {
      found = inspectRunEscalation(
        base,
        launch,
        watchPaths,
        diagnostics,
        incomplete,
        damagedOptionalFiles,
      );
    } catch (error) {
      diagnostics.push(`Run ${launch.id} escalation: ${errorMessage(error)}`);
      incomplete.escalations = true;
    }
    if (found !== undefined) {
      liveEscalations.add(found.escalation.id);
      seenEsc ??= receipts.escalations();
      const notice = collectEscalationNotice({ found, owner, where, seen: seenEsc });
      if (notice !== undefined) {
        escalations.push(notice);
      }
    }
    // Direct writers can replace overseer-notes.json without the shared hint log.
    watchPaths.add(path.join(runDirectory(base, launch.id), "overseer-notes.json"));
    collectRunNotes(noteScan, launch.id, launch);
  }
  // A final note can already be on disk when the first scan sees the result, or a second
  // note can arrive later across processes (including if Overseer was enabled mid-run).
  collectCompletedNotes(noteScan, options.completed, options.dirtyRunIds, options.now);
  if (incomplete.notes) {
    for (const noteId of receipts.notes()) {
      liveNotes.add(noteId);
    }
  }
  if (incomplete.escalations) {
    for (const escalationId of receipts.escalations()) {
      liveEscalations.add(escalationId);
    }
  }
  return [...escalations, ...notes];
}

function load(
  base: string,
  id: string,
  owner: string,
  options: { readonly cachedLaunch?: Launch; readonly checkResult?: boolean } = {},
): Loaded {
  const launch = options.cachedLaunch ?? notificationLaunch(launchAt(base, id, owner));
  if (options.checkResult === false) {
    return { launch, result: undefined };
  }
  const result = readCanonicalResult(base, launch);
  if (accountingState(result).kind !== "pending") {
    return { launch, result };
  }
  const journal = pendingJournal(launch.sessionFile);
  return { launch, result: readResult(base, launch), journal };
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

/** The first launch owns its booting actor. A continuation may instead find
 * an idle predecessor, so it must have queued work for this exact run. */
function starting(scan: Scan, launch: Launch, root: string): boolean {
  if (launch.id === launch.rootId) {
    return true;
  }
  scan.watchPaths.add(path.join(root, "commands"));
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
    watchPaths.add(path.join(root, "admissions"));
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
    const hasNotes = stamp(path.join(directory, "overseer-notes.json")) !== undefined;
    if (cachedLaunch.cacheable) {
      nextLaunches.set(id, { stamp: launch, launch: candidate });
    }
    return { id, ...order, hasNotes, loaded };
  }
  if (stamp(path.join(directory, "successor.json")) !== undefined) {
    return undefined;
  }
  const endedAt = state.observedExit;
  const hasNotes = stamp(path.join(directory, "overseer-notes.json")) !== undefined;
  if (cachedLaunch.cacheable) {
    nextLaunches.set(id, { stamp: launch, launch: candidate });
    scan.settled.set(id, {
      launch,
      result: undefined,
      interrupted: candidate,
      hasNotes,
      lateWatched: shouldCheckLateNotes({ endedAt }, scan.now),
      endedAt,
      createdAt: candidate.createdAt,
    });
  }
  return {
    id,
    interrupted: candidate,
    endedAt,
    createdAt: candidate.createdAt,
    hasNotes,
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
  const hasNotes =
    stamp(path.join(runDirectory(scan.base, id), "overseer-notes.json")) !== undefined;
  const lateWatched = shouldCheckLateNotes(order, scan.now);
  if (meta.resultStamp !== undefined && cacheableResult(loaded)) {
    scan.settled.set(id, {
      launch: meta.launchStamp,
      result: meta.resultStamp,
      pending,
      hasNotes,
      lateWatched,
      ...order,
    });
  } else if (meta.cacheable) {
    scan.nextLaunches.set(id, { stamp: meta.launchStamp, launch: meta.launch });
  }
  return { id, ...order, hasNotes, loaded };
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
  return loaded.result === undefined
    ? settleMissingResult(scan, id, launch, launchInfo)
    : recordLoadedResult(
        scan,
        id,
        { launchStamp: launch, resultStamp: result, ...launchInfo },
        { ...loaded, result: loaded.result },
      );
}

interface PartialScan {
  readonly kind: "partial";
  readonly unfinished: readonly Launch[];
  readonly error: Error;
  readonly retryRunIds: ReadonlySet<string>;
}

function completed(
  inputs: ScanInputs,
  unfinished: Launch[],
  now: number,
): {
  runs: Completed[];
  awaitedRunIds: Set<string>;
  failure: PartialScan | undefined;
  remoteActors: ActorIdentity[];
  settled: Map<string, Settled>;
} {
  const remoteActors: ActorIdentity[] = [];
  const { base, owner, watchPaths } = inputs;
  const key = JSON.stringify([base, owner]);
  const scan = {
    ...inputs,
    now,
    remoteActors,
    known: settledRuns.get(key) ?? new Map<string, Settled>(),
    settled: new Map<string, Settled>(),
    knownLaunches: activeLaunches.get(key) ?? new Map<string, CachedLaunch>(),
    nextLaunches: new Map<string, CachedLaunch>(),
  };
  let failure: PartialScan | undefined;
  const awaitedRunIds = new Set<string>();
  const retryRunIds = new Set<string>();
  const runs = runDirectories(base).flatMap((id) => {
    let run;
    try {
      run = completedRun(scan, id);
    } catch (error) {
      const directory = runDirectory(base, id);
      watchPaths.add(path.join(directory, "launch.json"));
      watchPaths.add(path.join(directory, "result.json"));
      const retry = retryableIO(error);
      if (retry) {
        retryRunIds.add(id);
      }
      if (!failure || retry) {
        failure = {
          kind: "partial",
          unfinished,
          error: error instanceof Error ? error : new Error(`${id}: ${errorMessage(error)}`),
          retryRunIds,
        };
      }
      return [];
    }
    if (run === undefined) {
      return [];
    }
    if ("unfinished" in run) {
      awaitedRunIds.add(id);
      watchPaths.add(path.join(runDirectory(base, id), "result.json"));
      unfinished.push(run.unfinished);
      return [];
    }
    if (run.loaded && accountingState(run.loaded.result).kind === "pending") {
      awaitedRunIds.add(id);
      watchPaths.add(run.loaded.launch.sessionFile);
    }
    return run;
  });
  rememberOwner(settledRuns, key, scan.settled);
  rememberOwner(activeLaunches, key, scan.nextLaunches);
  runs.sort((a, b) => {
    if (a.endedAt !== b.endedAt) {
      return a.endedAt - b.endedAt;
    }
    return a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);
  });
  return { runs, awaitedRunIds, failure, remoteActors, settled: scan.settled };
}
export interface CompletionInventory {
  readonly kind: "complete";
  readonly unfinished: readonly Launch[];
  readonly completedIds: ReadonlySet<string>;
  readonly liveEscalations: ReadonlySet<string>;
  readonly liveNotes: ReadonlySet<string>;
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
  readonly lateNoteExpiry: number | undefined;
  readonly warnings: readonly string[];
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
    damagedOptionalFiles,
  }: {
    readonly observedActors?: ReadonlyMap<string, ActorObservation>;
    readonly waveBudget?: WaveBudget | undefined;
    readonly dirtyRunIds?: ReadonlySet<string> | undefined;
    readonly damagedOptionalFiles?: Map<string, string> | undefined;
  } = {},
): Reconciliation {
  const receiptSource = resolveReceiptSource(source, owner);
  const notices: Completion[] = [];
  const watchPaths = new Set<string>();
  const unfinished: Launch[] = [];
  const liveEscalations = new Set<string>();
  const liveNotes = new Set<string>();
  const active: Launch[] = [];
  const retainedActors = new Map<string, ActorObservation>();
  const now = Date.now();
  const diagnostics: string[] = [];
  const {
    runs,
    awaitedRunIds,
    failure: scanFailure,
    remoteActors,
    settled,
  } = completed(
    { base, owner, watchPaths, observedActors, retainedActors, active, dirtyRunIds },
    unfinished,
    now,
  );
  notices.push(
    ...pendingOverseerNotices(receiptSource, {
      base,
      owner,
      unfinished,
      completed: runs,
      watchPaths,
      liveEscalations,
      liveNotes,
      dirtyRunIds,
      diagnostics,
      settled,
      now,
      damagedOptionalFiles,
    }),
  );
  const receipts = runs.length === 0 ? undefined : receiptSource.completions();
  const pending = runs.flatMap((run) => {
    const where = receipts?.has(run.id) === true ? receiptSource.where : undefined;
    const state = completionDelivery(owner, run.id, where);
    if (state.kind === "published") {
      release(owner, run.id);
    }
    if (state.kind !== "deliverable") {
      return [];
    }
    const file = path.join(runDirectory(base, run.id), "output.txt");
    const size =
      "interrupted" in run ? undefined : fs.statSync(file, { throwIfNoEntry: false })?.size;
    return { run, file, size };
  });
  const budgets = allocateCompletionBudgets(
    pending.map(({ size }) => size ?? 0),
    waveBudget,
  );
  for (const [index, { run, file, size }] of pending.slice(0, budgets.length).entries()) {
    if ("interrupted" in run) {
      notices.push(interruption(run.interrupted));
      continue;
    }
    const loaded = run.loaded ?? load(base, run.id, owner);
    if (loaded.result !== undefined) {
      notices.push(
        notification(base, loaded.launch, loaded.result, {
          file,
          size,
          budget: budgets[index] ?? 0,
        }),
      );
    }
  }
  const deferredCount = pending.length - budgets.length;
  appendQueueHint(notices, deferredCount);
  if (scanFailure === undefined) {
    pruneDamagedOptionalFiles(damagedOptionalFiles, base, [
      ...unfinished.map((run) => run.id),
      ...runs.map((run) => run.id),
    ]);
  }
  const lateNoteExpiry = nextLateNoteExpiry(runs, now);
  return {
    notices,
    deferredCount,
    active,
    awaitedRunIds,
    watchPaths,
    lateNoteExpiry,
    warnings: diagnostics,
    remoteActors,
    retainedActors,
    outcome: scanFailure ?? {
      kind: "complete",
      unfinished,
      completedIds: new Set(runs.map((run) => run.id)),
      liveEscalations,
      liveNotes,
    },
  };
}

function nextLateNoteExpiry(runs: readonly Completed[], now: number): number | undefined {
  let earliest: number | undefined;
  for (const run of runs) {
    if (!shouldCheckLateNotes(run, now)) {
      continue;
    }
    const expiry = run.endedAt + LATE_OVERSEER_NOTE_WINDOW_MS;
    if (earliest === undefined || expiry < earliest) {
      earliest = expiry;
    }
  }
  return earliest;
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
