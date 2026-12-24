import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { completionReceipts, escalationReceipts, noteReceipts } from "./receipts.ts";
import { REPORT_VERSION } from "./reports.ts";
import { readOutputPage } from "../shared/output-page.ts";
import { textSpan } from "../shared/message-text.ts";
import { journalStamp } from "../shared/native-journal.ts";
import { errorMessage, isRecord } from "../shared/unknown.ts";
import {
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
  judgeUnavailable,
} from "./overseer-evidence.ts";
import { readEscalation } from "./overseer-pause.ts";
import { readFinalNotes, readOverseerNotes } from "./overseer-sentinel.ts";
import { conversation, launchAt, list, read, runDirectory } from "./storage.ts";
import { actor, type ActorIdentity } from "./process.ts";
import { actorKey, localActorAlive } from "./actor-spawn.ts";
import { isPidDead } from "../pi-intercom/harness/paths.ts";
import { exitReceipt } from "./generation.ts";
import { hasQueuedRun, runAdmission } from "./run-state.ts";
import {
  accountingState,
  readCanonicalResult,
  readResult,
  telemetryText,
  withoutContributions,
} from "./usage.ts";

function isStringSet(value: unknown): value is Set<string> {
  if (!(value instanceof Set)) {
    return false;
  }
  const entries: Set<unknown> = value;
  return [...entries].every((entry) => typeof entry === "string");
}

function queuedAdmissions(): Set<string> {
  const store = globalThis as Record<string, unknown>;
  const existing = store.__pi_single_agent_admissions__;
  if (isStringSet(existing)) {
    return existing;
  }
  const queued = new Set<string>();
  store.__pi_single_agent_admissions__ = queued;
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

export function settle(owner: string, pending: boolean): boolean {
  if (pending) {
    return false;
  }
  let released = false;
  const prefix = `${owner}/`;
  for (const key of admissions) {
    if (key.startsWith(prefix)) {
      admissions.delete(key);
      released = true;
    }
  }
  return released;
}

export function published(ctx: ExtensionContext, launch: Launch): string | undefined {
  return completionReceipts(ctx.sessionManager, launch.owner).get(launch.id);
}

export interface Completion {
  readonly owner: string;
  readonly id: string;
  readonly message: Parameters<ExtensionAPI["sendMessage"]>[0];
}

export function deliver(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  notices: readonly Completion[],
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
  }
}

function judgeUnavailableHint(
  base: string,
  launch: Launch,
  live: ReturnType<typeof activeOverseer>,
): string {
  const unavailable =
    live.enabled && live.judge !== "off" ? judgeUnavailable(base, launch.id) : undefined;
  if (unavailable === undefined) {
    return "";
  }
  const structuralNote = live.structuralCheckpoints
    ? "Structural checkpoints still ran."
    : "Structural checkpoints are disabled.";
  return `\n[Overseer reviewer unavailable: no model evaluated the last changes (${unavailable.summary}). ${structuralNote}]`;
}

function finalNotesHint(
  base: string,
  launch: Launch,
  live: ReturnType<typeof activeOverseer>,
): string {
  const notes = live.enabled && live.judge !== "off" ? readFinalNotes(base, launch.id) : [];
  return notes
    .filter(({ findings }) => findings.length > 0)
    .map(({ model, findings }) =>
      [
        "",
        `[Overseer review notes (non-blocking) — ${model}]`,
        ...formatFindingsLines(findings),
      ].join("\n"),
    )
    .join("");
}

function reportName(launch: Launch): string {
  return launch.name === undefined ? "" : ` Name: ${JSON.stringify(launch.name)}.`;
}

function reportDetails({ owner, id, name }: Launch) {
  return {
    owner,
    id,
    ...(name === undefined ? {} : { name }),
    completed: true,
    reportVersion: REPORT_VERSION,
  };
}

function interruption(launch: Launch): Completion {
  const { owner, id } = launch;
  return {
    owner,
    id,
    message: {
      customType: "agent-completion",
      display: true,
      content: `Child run ${id}: interrupted.${reportName(launch)} The child exited after admission without saving a result. Work may be partial; nothing was replayed. Check agent_runs inspect id=${id} before continuing.`,
      // completed identifies a terminal notice in the native receipt index, not a saved Result.
      details: { ...reportDetails(launch), status: "interrupted" },
    },
  };
}

function notification(base: string, launch: Launch, result: Result): Completion {
  const file = path.join(runDirectory(base, launch.id), "output.txt");
  const page = fs.existsSync(file) ? readOutputPage(file, { offset: 0, length: 32768 }) : undefined;
  const more =
    page?.nextOffset !== undefined
      ? `\n[More output: agent_runs inspect id=${launch.id} offset=${page.nextOffset}; ${page.size} bytes total.]`
      : "";
  const telemetry = result.telemetry === undefined ? "" : ` [${telemetryText(result.telemetry)}]`;
  const live = activeOverseer(base, launch);
  const hint = judgeUnavailableHint(base, launch, live);
  const review = finalNotesHint(base, launch, live);
  const header = `Agent run ${launch.id}: ${result.status}.${reportName(launch)}${telemetry} ${result.error ?? ""}\n`;
  return {
    owner: launch.owner,
    id: launch.id,
    message: {
      customType: "agent-completion",
      display: true,
      content: `${header}${page?.text ?? ""}${more}${hint}${review}`,
      details: {
        ...reportDetails(launch),
        result: withoutContributions(result),
        outputFile: file,
        // File cursors are bytes; the output span indexes the displayed JS string.
        page: page && {
          offset: page.offset,
          nextOffset: page.nextOffset,
          size: page.size,
          ...textSpan(header, page.text),
        },
      },
    },
  };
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
): { launch: Launch; escalation: Escalation } | undefined {
  const live = activeOverseer(base, launch);
  if (!live.enabled) {
    return undefined;
  }
  const dir = runDirectory(base, launch.id);
  const escFile = path.join(dir, "escalation.json");
  watchPaths.add(escFile);
  const escalation = readEscalation(escFile);
  if (escalation === undefined) {
    return undefined;
  }
  if (escalation.kind === "skeptic" && live.judge === "off") {
    return undefined;
  }
  const resolution = read(path.join(dir, "escalation-resolution.json"), escalationResolutionSchema);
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
  },
): Completion[] {
  const { base, owner, unfinished, watchPaths, liveEscalations, liveNotes } = options;
  let seenEsc: ReadonlySet<string> | undefined;
  let seenNotes: ReadonlySet<string> | undefined;
  const { where } = receipts;
  const escalations: Completion[] = [];
  const notes: Completion[] = [];
  const collectNotes = (id: string, loaded: Launch | undefined): void => {
    const foundNotes = readOverseerNotes(base, id);
    if (foundNotes.length === 0) {
      return;
    }
    for (const note of foundNotes) {
      liveNotes.add(note.id);
    }
    seenNotes ??= receipts.notes();
    const launch = loaded ?? launchAt(base, id, owner);
    notes.push(...collectNoteNotices({ launch, notes: foundNotes, where, seen: seenNotes }));
  };
  for (const launch of unfinished) {
    const found = inspectRunEscalation(base, launch, watchPaths);
    if (found !== undefined) {
      liveEscalations.add(found.escalation.id);
      seenEsc ??= receipts.escalations();
      const notice = collectEscalationNotice({ found, owner, where, seen: seenEsc });
      if (notice !== undefined) {
        escalations.push(notice);
      }
    }
    watchPaths.add(path.join(runDirectory(base, launch.id), "overseer-notes.json"));
    collectNotes(launch.id, launch);
  }
  // A final note can already be on disk when the first scan sees the result.
  // It has an independent receipt, including after the completion was published.
  for (const run of options.completed) {
    if (fs.existsSync(path.join(runDirectory(base, run.id), "overseer-notes.json"))) {
      collectNotes(run.id, run.loaded?.launch);
    }
  }
  return [...escalations, ...notes];
}

interface PendingJournal {
  readonly file: string;
  readonly stamp: string | undefined;
}
interface Loaded {
  readonly launch: Launch;
  readonly result: Result | undefined;
  readonly journal?: PendingJournal | undefined;
}
interface Settled {
  readonly launch: string;
  readonly result: string;
  readonly pending?: Loaded | undefined;
  readonly endedAt: number;
  readonly createdAt: number;
}
type Completed = {
  readonly id: string;
  readonly endedAt: number;
  readonly createdAt: number;
} & (
  | { readonly loaded: Loaded | undefined }
  | { readonly interrupted: Launch; readonly loaded?: never }
);
const settledRuns = new Map<string, Map<string, Settled>>();
function stamp(file: string): string | undefined {
  const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
  return stat === undefined ? undefined : journalStamp(stat);
}
function pendingJournal(file: string): PendingJournal | undefined {
  try {
    return { file, stamp: stamp(file) };
  } catch {
    return undefined;
  }
}
function unchangedPending(pending: Loaded | undefined): boolean {
  if (pending === undefined) {
    return true;
  }
  const journal = pending.journal;
  if (journal === undefined) {
    return false;
  }
  const current = pendingJournal(journal.file);
  return current !== undefined && current.stamp === journal.stamp;
}
function load(base: string, id: string, owner: string): Loaded {
  const launch = launchAt(base, id, owner);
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
}
interface Scan extends ScanInputs {
  readonly known: ReadonlyMap<string, Settled>;
  readonly settled: Map<string, Settled>;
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
    return local ? "live" : Date.now();
  }
  if (isPidDead(claim.pid)) {
    return Date.now();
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
function cachedResult(
  scan: Scan,
  id: string,
  launch: string | undefined,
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
    return { id, ...prior, loaded: prior.pending };
  }
  return;
}

function completedRun(scan: Scan, id: string): Completed | { unfinished: Launch } | undefined {
  const { base, owner, settled } = scan;
  const directory = runDirectory(base, id);
  const launch = stamp(path.join(directory, "launch.json"));
  const result = stamp(path.join(directory, "result.json"));
  const cached = cachedResult(scan, id, launch, result);
  if (cached) {
    return cached;
  }
  let loaded = load(base, id, owner);
  if (loaded.result === undefined) {
    const candidate = loaded.launch;
    const state = missingResult(scan, candidate);
    switch (state) {
      case "superseded":
        return;
      case "pending":
        return { unfinished: candidate };
    }
    // A result may have been published between the first read and observing death.
    loaded = load(base, id, owner);
    if (!loaded.result) {
      return stamp(path.join(directory, "successor.json")) === undefined
        ? {
            id,
            interrupted: candidate,
            endedAt: state.observedExit,
            createdAt: candidate.createdAt,
          }
        : undefined;
    }
  }
  const order = { endedAt: loaded.result.endedAt, createdAt: loaded.launch.createdAt };
  const pending = accountingState(loaded.result).kind === "pending" ? loaded : undefined;
  if (launch !== undefined && result !== undefined && cacheableResult(loaded)) {
    settled.set(id, { launch, result, pending, ...order });
  }
  return { id, ...order, loaded };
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
function retryableIO(error: unknown): boolean {
  // JSON projection wraps read errors in a SyntaxError with the original cause.
  const failure = error instanceof SyntaxError ? error.cause : error;
  return isRecord(failure) && typeof failure.code === "string" && transientIO.has(failure.code);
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
): {
  runs: Completed[];
  awaitedRunIds: Set<string>;
  failure: PartialScan | undefined;
  remoteActors: ActorIdentity[];
} {
  const remoteActors: ActorIdentity[] = [];
  const { base, owner, watchPaths } = inputs;
  const key = JSON.stringify([base, owner]);
  const scan = {
    ...inputs,
    remoteActors,
    known: settledRuns.get(key) ?? new Map<string, Settled>(),
    settled: new Map<string, Settled>(),
  };
  let failure: PartialScan | undefined;
  const awaitedRunIds = new Set<string>();
  const retryRunIds = new Set<string>();
  const runs = list(base).flatMap((id) => {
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
  settledRuns.delete(key);
  settledRuns.set(key, scan.settled);
  if (settledRuns.size > 8) {
    settledRuns.delete(settledRuns.keys().next().value ?? key);
  }
  runs.sort((a, b) => {
    if (a.endedAt !== b.endedAt) {
      return a.endedAt - b.endedAt;
    }
    return a.createdAt !== b.createdAt ? a.createdAt - b.createdAt : a.id.localeCompare(b.id);
  });
  return { runs, awaitedRunIds, failure, remoteActors };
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
  observedActors?: ReadonlyMap<string, ActorObservation>,
): Reconciliation {
  const receiptSource = resolveReceiptSource(source, owner);
  const notices: Completion[] = [];
  const watchPaths = new Set<string>();
  const unfinished: Launch[] = [];
  const liveEscalations = new Set<string>();
  const liveNotes = new Set<string>();
  const active: Launch[] = [];
  const retainedActors = new Map<string, ActorObservation>();
  const { runs, awaitedRunIds, failure, remoteActors } = completed(
    { base, owner, watchPaths, observedActors, retainedActors, active },
    unfinished,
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
    }),
  );
  const receipts = runs.length === 0 ? undefined : receiptSource.completions();
  const { where } = receiptSource;
  for (const run of runs) {
    const state = completionDelivery(
      owner,
      run.id,
      receipts?.get(run.id) === undefined ? undefined : where,
    );
    switch (state.kind) {
      case "published":
        release(owner, run.id);
        continue;
      case "held":
        continue;
      case "deliverable":
        break;
    }
    if ("interrupted" in run) {
      notices.push(interruption(run.interrupted));
      continue;
    }
    const loaded = run.loaded ?? load(base, run.id, owner);
    if (loaded.result !== undefined) {
      notices.push(notification(base, loaded.launch, loaded.result));
    }
  }
  return {
    notices,
    active,
    awaitedRunIds,
    watchPaths,
    remoteActors,
    retainedActors,
    outcome: failure ?? {
      kind: "complete",
      unfinished,
      completedIds: new Set(runs.map((run) => run.id)),
      liveEscalations,
      liveNotes,
    },
  };
}
