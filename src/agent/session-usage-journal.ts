import * as fs from "node:fs";
import * as path from "node:path";
import { readJsonProjection, scanJournal } from "../shared/journal-frames.ts";
import { journalStamp, nativeAppend, type JournalStat } from "../shared/native-journal.ts";
import type { UnknownRecord } from "../shared/unknown.ts";
import {
  addRowToMap,
  buildSnapshotRows,
  CONVERSATION_USAGE_FILE,
  extractBillingRow,
  forkLaunchProjection,
  headerStub,
  parseSnapshotStat,
  sessionUsageProjection,
  snapshotValidator,
  validHeaderVersion,
  type ParentContext,
  type SessionUsageRow,
} from "./session-usage-records.ts";

export interface ChildJournalUsage {
  readonly damaged: boolean;
  readonly childSessionId: string;
  readonly byModel: ReadonlyMap<string, SessionUsageRow>;
  readonly entries?: ReadonlyMap<string, SessionUsageRow> | undefined;
}

function isStableOrAppendedRead(
  before: JournalStat,
  after: JournalStat,
  header: UnknownRecord,
): boolean {
  return journalStamp(before) === journalStamp(after) || nativeAppend(before, after, header);
}

interface CachedChildJournal extends ChildJournalUsage {
  stat: JournalStat;
  stamp: string;
  end: number;
  damaged: boolean;
  requireNewline?: boolean | undefined;
  header: UnknownRecord;
  childSessionId: string;
  firstEntryId: string | undefined;
  fork: boolean;
  forkParentEntryId: string | null | undefined;
  hadParentIds: boolean;
  excludedIds: Set<string>;
  entryIds: Set<string>;
  byModel: Map<string, SessionUsageRow>;
  entries?: Map<string, SessionUsageRow> | undefined;
}

function readForkCutoff(rootDir: string): string | null | undefined {
  try {
    const data = readJsonProjection(path.join(rootDir, "launch.json"), forkLaunchProjection);
    if (data["forkParentEntryId"] === null) {
      return null;
    }
    return typeof data["forkParentEntryId"] === "string" && data["forkParentEntryId"].length > 0
      ? data["forkParentEntryId"]
      : undefined;
  } catch {
    return undefined;
  }
}

function readConversationSnapshot(
  rootDir: string,
  journalFile: string,
  stat: JournalStat,
  parent: ParentContext,
): CachedChildJournal | undefined {
  let raw: unknown;
  try {
    raw = readJsonProjection(path.join(rootDir, CONVERSATION_USAGE_FILE));
  } catch {
    return undefined;
  }
  const validated = snapshotValidator.validate(raw);
  if (!validated.ok) {
    return undefined;
  }
  const snap = validated.value;
  if (
    snap.journalFile !== path.basename(journalFile) ||
    parent.chargedSessions.has(snap.sessionId) ||
    (snap.fork && snap.forkParentEntryId === undefined)
  ) {
    return undefined;
  }
  const snapStat = parseSnapshotStat(snap);
  if (snapStat === undefined || BigInt(snap.end) > stat.size || snapStat.size > stat.size) {
    return undefined;
  }
  const snapHeader = headerStub(snap.headerVersion);
  if (!isStableOrAppendedRead(snapStat, stat, snapHeader)) {
    return undefined;
  }
  const byModel = buildSnapshotRows(snap.rows);
  if (byModel === undefined) {
    return undefined;
  }
  const firstEntryId = snap.excludedIds[0] ?? snap.entryIds[0];
  return {
    stat: snapStat,
    stamp: journalStamp(snapStat),
    end: snap.end,
    damaged: false,
    header: snapHeader,
    childSessionId: snap.sessionId,
    firstEntryId,
    fork: snap.fork,
    forkParentEntryId: snap.forkParentEntryId,
    hadParentIds: parent.parentEntryIds.size > 0 && firstEntryId !== undefined,
    excludedIds: new Set(snap.excludedIds),
    entryIds: new Set(snap.entryIds),
    byModel,
  };
}

function appendRecordToCached(
  cached: CachedChildJournal,
  id: string,
  value: UnknownRecord,
  parent: ParentContext,
  trackEntries: boolean,
): void {
  if (cached.excludedIds.has(id) || cached.entryIds.has(id)) {
    return;
  }
  if (cached.fork && cached.forkParentEntryId === undefined && parent.parentEntryIds.has(id)) {
    cached.excludedIds.add(id);
    return;
  }
  const row = extractBillingRow(value);
  if (row === undefined) {
    return;
  }
  cached.entryIds.add(id);
  addRowToMap(cached.byModel, row);
  if (trackEntries) {
    cached.entries ??= new Map();
    cached.entries.set(id, row);
  }
}

function scanRangeWithPartialRecovery(
  fd: number,
  start: number,
  end: number,
  requireNewline: boolean,
  onRecord: (value: UnknownRecord) => void,
): { readonly end: number; readonly damaged: boolean } {
  let lastValidEnd = start;
  try {
    const nextEnd = scanJournal(
      fd,
      sessionUsageProjection,
      ({ value, end: recordEnd }) => {
        lastValidEnd = recordEnd;
        onRecord(value);
      },
      { policy: "live", requireNewline, start, end },
    );
    return { end: nextEnd, damaged: false };
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return { end: lastValidEnd, damaged: true };
  }
}

function scanTailIntoCached(
  fd: number,
  before: fs.BigIntStats,
  cached: CachedChildJournal,
  parent: ParentContext,
  trackEntries: boolean,
  requireNewline: boolean,
): CachedChildJournal | undefined {
  const newRecords: { readonly id: string; readonly value: UnknownRecord }[] = [];
  const scanned = scanRangeWithPartialRecovery(
    fd,
    cached.end,
    Number(before.size),
    requireNewline,
    (value) => {
      if (typeof value["id"] === "string" && typeof value["type"] === "string") {
        newRecords.push({ id: value["id"], value });
      }
    },
  );
  if (!isStableOrAppendedRead(before, fs.fstatSync(fd, { bigint: true }), cached.header)) {
    throw new Error("Child journal was replaced or truncated while reading.");
  }
  const firstNew = newRecords[0];
  if (cached.firstEntryId === undefined && firstNew !== undefined) {
    if (
      (cached.fork && cached.forkParentEntryId === undefined) ||
      (!cached.fork && parent.parentEntryIds.has(firstNew.id))
    ) {
      return undefined;
    }
    cached.firstEntryId = firstNew.id;
    cached.hadParentIds = parent.parentEntryIds.size > 0;
  }
  for (const record of newRecords) {
    appendRecordToCached(cached, record.id, record.value, parent, trackEntries);
  }
  cached.stat = before;
  cached.stamp = journalStamp(before);
  cached.end = scanned.end;
  cached.damaged = scanned.damaged;
  cached.requireNewline = requireNewline;
  return cached;
}

function resolveForkStart(
  rawRecords: readonly { readonly id: string; readonly value: UnknownRecord }[],
  isFork: boolean,
  forkParentEntryId: string | null | undefined,
): {
  readonly startIndex: number;
  readonly excludedIds: Set<string>;
  readonly resolvedCutoff: string | null | undefined;
} {
  if (!isFork || forkParentEntryId === null) {
    return { startIndex: 0, excludedIds: new Set(), resolvedCutoff: forkParentEntryId };
  }
  if (typeof forkParentEntryId === "string") {
    const cutIndex = rawRecords.findIndex((record) => record.id === forkParentEntryId);
    if (cutIndex >= 0) {
      return {
        startIndex: cutIndex + 1,
        excludedIds: new Set(rawRecords.slice(0, cutIndex + 1).map((entry) => entry.id)),
        resolvedCutoff: forkParentEntryId,
      };
    }
  }
  return { startIndex: 0, excludedIds: new Set(), resolvedCutoff: undefined };
}

function validateSessionHeader(
  header: UnknownRecord | undefined,
  damaged: boolean,
):
  | { readonly id: string; readonly version: number | undefined; readonly isParentFork: boolean }
  | undefined {
  if (header === undefined) {
    if (damaged) {
      throw new Error("Child journal has invalid session header.");
    }
    return undefined;
  }
  if (
    header["type"] !== "session" ||
    typeof header["id"] !== "string" ||
    header["id"].length === 0
  ) {
    throw new Error("Child journal has invalid session header.");
  }
  return {
    id: header["id"],
    version: validHeaderVersion(header["version"]),
    isParentFork: typeof header["parentSession"] === "string",
  };
}

function createCachedJournal(options: {
  readonly before: fs.BigIntStats;
  readonly end: number;
  readonly damaged: boolean;
  readonly requireNewline: boolean;
  readonly header: UnknownRecord;
  readonly childSessionId: string;
  readonly firstEntryId: string | undefined;
  readonly fork: boolean;
  readonly forkParentEntryId: string | null | undefined;
  readonly excludedIds: Set<string>;
  readonly parent: ParentContext;
  readonly trackEntries: boolean;
}): CachedChildJournal {
  return {
    stat: options.before,
    stamp: journalStamp(options.before),
    end: options.end,
    damaged: options.damaged,
    requireNewline: options.requireNewline,
    header: options.header,
    childSessionId: options.childSessionId,
    firstEntryId: options.firstEntryId,
    fork: options.fork,
    forkParentEntryId: options.forkParentEntryId,
    hadParentIds: options.parent.parentEntryIds.size > 0 && options.firstEntryId !== undefined,
    excludedIds: options.excludedIds,
    entryIds: new Set(),
    byModel: new Map(),
    ...(options.trackEntries ? { entries: new Map() } : {}),
  };
}

function scanJournalFromStart(
  fd: number,
  before: fs.BigIntStats,
  rootDir: string,
  parent: ParentContext,
  forceEntries: boolean,
  requireNewline: boolean,
): CachedChildJournal | undefined {
  if (before.size === 0n) {
    return undefined;
  }
  let parsedHeader:
    | { readonly id: string; readonly version: number | undefined; readonly isParentFork: boolean }
    | undefined;
  let normalizedHeader: UnknownRecord | undefined;
  let trackEntries = false;
  let streamed: CachedChildJournal | undefined;
  let bufferingFork = false;
  const rawRecords: { readonly id: string; readonly value: UnknownRecord }[] = [];
  const scanned = scanRangeWithPartialRecovery(
    fd,
    0,
    Number(before.size),
    requireNewline,
    (value) => {
      if (parsedHeader === undefined) {
        parsedHeader = validateSessionHeader(value, false);
        if (parsedHeader !== undefined) {
          normalizedHeader = headerStub(parsedHeader.version);
          trackEntries = forceEntries || parent.chargedSessions.has(parsedHeader.id);
          bufferingFork = parsedHeader.isParentFork;
        }
        return;
      }
      if (typeof value["id"] !== "string" || typeof value["type"] !== "string") {
        return;
      }
      if (streamed !== undefined) {
        appendRecordToCached(streamed, value["id"], value, parent, trackEntries);
        return;
      }
      if (bufferingFork || parent.parentEntryIds.has(value["id"])) {
        bufferingFork = true;
        rawRecords.push({ id: value["id"], value });
        return;
      }
      // Stream non-fork fresh journals directly into the aggregate without retaining raw records.
      streamed = createCachedJournal({
        before,
        end: 0,
        damaged: false,
        requireNewline,
        header: normalizedHeader ?? headerStub(parsedHeader.version),
        childSessionId: parsedHeader.id,
        firstEntryId: value["id"],
        fork: false,
        forkParentEntryId: undefined,
        excludedIds: new Set(),
        parent,
        trackEntries,
      });
      appendRecordToCached(streamed, value["id"], value, parent, trackEntries);
    },
  );
  if (parsedHeader === undefined) {
    validateSessionHeader(undefined, scanned.damaged);
    return undefined;
  }
  const header = normalizedHeader ?? headerStub(parsedHeader.version);
  if (!isStableOrAppendedRead(before, fs.fstatSync(fd, { bigint: true }), header)) {
    throw new Error("Child journal was replaced or truncated while reading.");
  }
  if (streamed !== undefined) {
    streamed.end = scanned.end;
    streamed.damaged = scanned.damaged;
    return streamed;
  }
  const firstEntryId = rawRecords[0]?.id;
  const isFork =
    parsedHeader.isParentFork ||
    (firstEntryId !== undefined && parent.parentEntryIds.has(firstEntryId));
  const fork = resolveForkStart(rawRecords, isFork, isFork ? readForkCutoff(rootDir) : undefined);
  const cached = createCachedJournal({
    before,
    end: scanned.end,
    damaged: scanned.damaged,
    requireNewline,
    header,
    childSessionId: parsedHeader.id,
    firstEntryId,
    fork: isFork,
    forkParentEntryId: fork.resolvedCutoff,
    excludedIds: fork.excludedIds,
    parent,
    trackEntries,
  });
  for (let i = fork.startIndex; i < rawRecords.length; i += 1) {
    const record = rawRecords[i];
    if (record !== undefined) {
      appendRecordToCached(cached, record.id, record.value, parent, trackEntries);
    }
  }
  return cached;
}

function needsForkRebuild(cached: CachedChildJournal, parent: ParentContext): boolean {
  if (parent.parentEntryIds.size === 0) {
    return false;
  }
  if (
    !cached.fork &&
    cached.firstEntryId !== undefined &&
    parent.parentEntryIds.has(cached.firstEntryId)
  ) {
    return true;
  }
  return !cached.hadParentIds && cached.fork && cached.forkParentEntryId === undefined;
}

function canReuseCached(
  cached: CachedChildJournal,
  stat: fs.BigIntStats,
  parent: ParentContext,
  forceEntries: boolean,
  requireNewline: boolean,
): "exact" | "append" | "rebuild" {
  if (
    (forceEntries || parent.chargedSessions.has(cached.childSessionId)) &&
    cached.entries === undefined
  ) {
    return "rebuild";
  }
  if (needsForkRebuild(cached, parent)) {
    return "rebuild";
  }
  if (cached.stamp === journalStamp(stat)) {
    return cached.end === Number(stat.size) ||
      cached.damaged ||
      cached.requireNewline === requireNewline
      ? "exact"
      : "append";
  }
  return nativeAppend(cached.stat, stat, cached.header) && Number(stat.size) >= cached.end
    ? "append"
    : "rebuild";
}

function tryAppendCached(
  journalFile: string,
  cached: CachedChildJournal,
  parent: ParentContext,
  forceEntries: boolean,
  requireNewline: boolean,
): CachedChildJournal | undefined {
  const fd = fs.openSync(journalFile, "r");
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (canReuseCached(cached, before, parent, forceEntries, requireNewline) === "rebuild") {
      return undefined;
    }
    return scanTailIntoCached(
      fd,
      before,
      cached,
      parent,
      forceEntries ||
        cached.entries !== undefined ||
        parent.chargedSessions.has(cached.childSessionId),
      requireNewline,
    );
  } finally {
    fs.closeSync(fd);
  }
}

export class ChildJournalCache {
  private readonly journals = new Map<string, CachedChildJournal>();

  project(
    rootDir: string,
    journalFile: string,
    parent: ParentContext,
    requireNewline: boolean,
    forceEntries = false,
  ): ChildJournalUsage | undefined {
    const stat = fs.statSync(journalFile, { bigint: true });
    if (!stat.isFile()) {
      throw new Error("Child journal path is not a regular file.");
    }
    if (stat.size === 0n) {
      this.journals.delete(journalFile);
      return undefined;
    }
    let cached = this.journals.get(journalFile);
    if (cached === undefined && !forceEntries) {
      cached = readConversationSnapshot(rootDir, journalFile, stat, parent);
      if (cached !== undefined) {
        this.journals.set(journalFile, cached);
      }
    }
    if (cached !== undefined) {
      const mode = canReuseCached(cached, stat, parent, forceEntries, requireNewline);
      if (mode === "exact") {
        return cached;
      }
      if (mode === "append") {
        const appended = tryAppendCached(journalFile, cached, parent, forceEntries, requireNewline);
        if (appended !== undefined) {
          return appended;
        }
      }
    }
    const fd = fs.openSync(journalFile, "r");
    try {
      const fresh = scanJournalFromStart(
        fd,
        fs.fstatSync(fd, { bigint: true }),
        rootDir,
        parent,
        forceEntries,
        requireNewline,
      );
      if (fresh === undefined) {
        this.journals.delete(journalFile);
        return undefined;
      }
      this.journals.set(journalFile, fresh);
      return fresh;
    } finally {
      fs.closeSync(fd);
    }
  }

  delete(journalFile: string): void {
    this.journals.delete(journalFile);
  }

  prune(seenJournals: ReadonlySet<string>): void {
    for (const file of this.journals.keys()) {
      if (!seenJournals.has(file)) {
        this.journals.delete(file);
      }
    }
  }
}
