import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { journalStamp } from "../shared/native-journal.ts";
import { errorMessage, isRecord } from "../shared/unknown.ts";
import type { Launch, Result } from "./contracts.ts";
import { fileStamp, launchAt, missing, notificationLaunch, runDirectory } from "./storage.ts";
export { fileStamp as stamp } from "./storage.ts";

export interface PendingJournal {
  readonly file: string;
  readonly stamp: string | undefined;
}
export interface Loaded {
  readonly launch: Launch;
  readonly result: Result | undefined;
  readonly journal?: PendingJournal | undefined;
}
export interface Settled {
  readonly launch: string;
  readonly result: string | undefined;
  readonly pending?: Loaded | undefined;
  readonly interrupted?: Launch | undefined;
  readonly hasNotes: boolean;
  /** Notes were watched in-window, so the expiry scan still owes one final stat. */
  readonly lateWatched: boolean;
  /** An expired run still has undelivered notes to collect after deferral lifts. */
  readonly notesPending?: boolean | undefined;
  /** Note IDs already observed for this run, retained while aged runs skip collection. */
  readonly noteIds?: readonly string[] | undefined;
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
  readonly hasNotes: boolean;
  readonly finalNotesCheck?: boolean;
} & (
  | { readonly loaded: Loaded | undefined }
  | { readonly interrupted: Launch; readonly loaded?: never }
);

export interface CacheState {
  readonly base: string;
  readonly owner: string;
  readonly now: number;
  readonly dirtyRunIds: ReadonlySet<string> | undefined;
  readonly known: ReadonlyMap<string, Settled>;
  readonly settled: Map<string, Settled>;
  readonly knownLaunches: ReadonlyMap<string, CachedLaunch>;
  readonly nextLaunches: Map<string, CachedLaunch>;
}

const MAX_CACHED_OWNERS = 8;
/** Bound both hint reads and the shared log size so one tail window holds every record. */
const NOTE_EVENTS_MAX_BYTES = 64 * 1024;
/**
 * Grace period for Overseer notes published after a run settles. Settled runs skip
 * note stats, but a child sentinel in another process can publish or flush a note
 * after the parent first observes result.json (including when Overseer was enabled
 * mid-run). Five minutes bounds per-run watchers and the recovery probe so
 * historical runs stay idle without a timer.
 */
export const LATE_OVERSEER_NOTE_WINDOW_MS = 5 * 60_000;
export const OVERSEER_NOTE_EVENTS = ".overseer-note-events.jsonl";
export const settledRuns = new Map<string, Map<string, Settled>>();
export const activeLaunches = new Map<string, Map<string, CachedLaunch>>();

export function shouldCheckLateNotes(run: { readonly endedAt: number }, now = Date.now()): boolean {
  return now - run.endedAt <= LATE_OVERSEER_NOTE_WINDOW_MS;
}

const pendingNoteHints = new Map<string, Set<string>>();

export function queueNoteHint(base: string, runId: string): void {
  const key = path.resolve(base);
  let bucket = pendingNoteHints.get(key);
  if (bucket === undefined) {
    bucket = new Set();
    pendingNoteHints.set(key, bucket);
  }
  bucket.add(runId);
}

export function flushNoteHints(base: string): boolean {
  const key = path.resolve(base);
  const bucket = pendingNoteHints.get(key);
  if (bucket === undefined || bucket.size === 0) {
    return true;
  }
  const hintFile = path.join(base, OVERSEER_NOTE_EVENTS);
  const payload = [...bucket].map((runId) => `${JSON.stringify(runId)}\n`).join("");
  try {
    const size = fs.statSync(hintFile, { throwIfNoEntry: false })?.size ?? 0;
    // Compare before trimming: dropped records need a new inode so readers revalidate.
    if (size + Buffer.byteLength(payload) > NOTE_EVENTS_MAX_BYTES) {
      replaceNoteHints(hintFile, boundedNoteHints(payload));
    } else {
      fs.appendFileSync(hintFile, payload, { mode: 0o600 });
    }
    pendingNoteHints.delete(key);
    return true;
  } catch {
    return false;
  }
}

function boundedNoteHints(payload: string): string {
  if (Buffer.byteLength(payload) <= NOTE_EVENTS_MAX_BYTES) {
    return payload;
  }
  const bytes = Buffer.from(payload);
  const tail = bytes.subarray(bytes.length - NOTE_EVENTS_MAX_BYTES);
  const newline = tail.indexOf(0x0a);
  return newline < 0 ? "" : tail.subarray(newline + 1).toString("utf8");
}

function replaceNoteHints(file: string, payload: string): void {
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, payload, { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

export function clearNoteHints(base: string): void {
  pendingNoteHints.delete(path.resolve(base));
}

export interface NoteEventsInfo {
  readonly size: number;
  readonly identity: string;
  readonly stamp: string;
}

export interface NoteEventsBaseline extends NoteEventsInfo {
  readonly offset: number;
}

/** Scans one bounded tail window for the last complete LF record; undefined for an oversized tail. */
function lastNewlineOffset(fd: number, size: number): number | undefined {
  const length = Math.min(size, NOTE_EVENTS_MAX_BYTES);
  if (length === 0) {
    return 0;
  }
  const buffer = Buffer.allocUnsafe(length);
  const start = size - length;
  const bytesRead = fs.readSync(fd, buffer, 0, length, start);
  const newline = buffer.subarray(0, bytesRead).lastIndexOf(0x0a);
  if (newline >= 0) {
    return start + newline + 1;
  }
  return start === 0 ? 0 : undefined;
}

/** Reads the file stamp and byte offset right after the last complete LF record. */
export function noteEventsBaseline(base: string): NoteEventsBaseline | undefined {
  const file = path.join(base, OVERSEER_NOTE_EVENTS);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const offset = lastNewlineOffset(fd, size);
    if (offset === undefined) {
      return undefined;
    }
    return {
      offset,
      size,
      identity: `${stat.dev}:${stat.ino}`,
      stamp: journalStamp(stat),
    };
  } catch (error) {
    return missing(error) ? { offset: 0, size: 0, identity: "", stamp: "" } : undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

export function noteEventsInfo(base: string): NoteEventsInfo | undefined {
  try {
    const stat = fs.statSync(path.join(base, OVERSEER_NOTE_EVENTS), {
      bigint: true,
      throwIfNoEntry: false,
    });
    if (stat === undefined) {
      return { size: 0, identity: "", stamp: "" };
    }
    return {
      size: Number(stat.size),
      identity: `${stat.dev}:${stat.ino}`,
      stamp: journalStamp(stat),
    };
  } catch {
    return undefined;
  }
}

/** Reads complete runId lines appended after offset; returns undefined if truncated, oversized or unreadable. */
export function drainNoteEvents(
  base: string,
  offset: number,
):
  | {
      readonly offset: number;
      readonly size: number;
      readonly identity: string;
      readonly stamp: string;
      readonly runIds: string[];
    }
  | undefined {
  const file = path.join(base, OVERSEER_NOTE_EVENTS);
  let fd: number | undefined;
  try {
    fd = fs.openSync(file, "r");
    const stat = fs.fstatSync(fd, { bigint: true });
    const size = Number(stat.size);
    const identity = `${stat.dev}:${stat.ino}`;
    const journalIdentity = journalStamp(stat);
    if (size < offset) {
      return undefined;
    }
    if (size === offset) {
      return { offset, size, identity, stamp: journalIdentity, runIds: [] };
    }
    const length = size - offset;
    if (length > NOTE_EVENTS_MAX_BYTES) {
      return undefined;
    }
    const buffer = Buffer.allocUnsafe(length);
    const bytesRead = fs.readSync(fd, buffer, 0, buffer.length, offset);
    const chunk = buffer.subarray(0, bytesRead);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline < 0) {
      return { offset, size, identity, stamp: journalIdentity, runIds: [] };
    }
    const runIds: string[] = [];
    for (const line of chunk.subarray(0, lastNewline).toString("utf8").split("\n")) {
      if (line === "") {
        continue;
      }
      const parsed: unknown = JSON.parse(line);
      if (typeof parsed !== "string") {
        return undefined;
      }
      runIds.push(parsed);
    }
    return { offset: offset + lastNewline + 1, size, identity, stamp: journalIdentity, runIds };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      fs.closeSync(fd);
    }
  }
}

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

function completedFrom(
  id: string,
  settled: Settled,
  loaded: Loaded | undefined,
  finalNotesCheck = false,
): Completed {
  const checkNotes = finalNotesCheck || settled.notesPending === true;
  const common = {
    id,
    endedAt: settled.endedAt,
    createdAt: settled.createdAt,
    hasNotes: settled.hasNotes,
    ...(checkNotes ? { finalNotesCheck: true } : {}),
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
    const watching = shouldCheckLateNotes(prior, scan.now);
    const dirty = scan.dirtyRunIds === undefined || scan.dirtyRunIds.has(id);
    const hasNotes =
      watching || prior.lateWatched || prior.hasNotes || dirty
        ? fileStamp(path.join(runDirectory(scan.base, id), "overseer-notes.json")) !== undefined
        : prior.hasNotes;
    const updated =
      hasNotes === prior.hasNotes && watching === prior.lateWatched
        ? prior
        : {
            ...prior,
            hasNotes,
            lateWatched: watching,
            ...(hasNotes ? {} : { noteIds: undefined, notesPending: undefined }),
          };
    scan.settled.set(id, updated);
    return completedFrom(id, updated, updated.pending, prior.lateWatched && !watching);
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
  const launch = notificationLaunch(launchAt(scan.base, id, scan.owner));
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
  const watching = shouldCheckLateNotes(prior, scan.now);
  if (watching || prior.lateWatched || prior.hasNotes) {
    const hasNotes =
      fileStamp(path.join(runDirectory(scan.base, id), "overseer-notes.json")) !== undefined;
    const updated =
      hasNotes === prior.hasNotes && watching === prior.lateWatched
        ? prior
        : {
            ...prior,
            hasNotes,
            lateWatched: watching,
            ...(hasNotes ? {} : { noteIds: undefined, notesPending: undefined }),
          };
    scan.settled.set(id, updated);
    return completedFrom(id, updated, undefined, prior.lateWatched && !watching);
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
  return isRecord(failure) && typeof failure.code === "string" && transientIO.has(failure.code);
}

export function readOptionalFile<T>(
  damagedOptionalFiles: Map<string, string> | undefined,
  file: string,
  label: string,
  watchPaths: Set<string>,
  diagnostics: string[],
  readValue: () => T,
): { readonly value: T } | undefined {
  let before: string | undefined;
  try {
    before = fileStamp(file);
  } catch {
    before = undefined;
  }
  if (before !== undefined && damagedOptionalFiles?.get(file) === before) {
    watchPaths.add(file);
    return undefined;
  }
  damagedOptionalFiles?.delete(file);
  try {
    const value = readValue();
    return { value };
  } catch (error) {
    let after: string | undefined;
    try {
      after = fileStamp(file);
    } catch {
      after = undefined;
    }
    if (
      damagedOptionalFiles !== undefined &&
      before !== undefined &&
      after === before &&
      !retryableIO(error)
    ) {
      damagedOptionalFiles.set(file, before);
    }
    watchPaths.add(file);
    diagnostics.push(`${label}: ${errorMessage(error)}`);
    return undefined;
  }
}

export function pruneDamagedOptionalFiles(
  damagedOptionalFiles: Map<string, string> | undefined,
  base: string,
  liveRunIds: readonly string[],
): void {
  if (damagedOptionalFiles === undefined || damagedOptionalFiles.size === 0) {
    return;
  }
  const basePrefix = `${base}${path.sep}`;
  const liveDirs = new Set(liveRunIds.map((id) => runDirectory(base, id)));
  for (const file of damagedOptionalFiles.keys()) {
    if (file.startsWith(basePrefix) && !liveDirs.has(path.dirname(file))) {
      damagedOptionalFiles.delete(file);
    }
  }
}
