import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readJsonProjection, scanJournal } from "../shared/journal-frames.ts";
import { journalStamp, nativeAppend, type JournalStat } from "../shared/native-journal.ts";
import type { UnknownRecord } from "../shared/unknown.ts";
import { localActorAlive } from "./actor-spawn.ts";
import { processSchema } from "./contracts.ts";
import { exitReceipt } from "./generation.ts";
import { observeAlive, published, type ActorIdentity } from "./process.ts";
import {
  addRowToMap,
  buildNote,
  buildSnapshotRows,
  compareUsageRows,
  CONVERSATION_USAGE_FILE,
  extractBillingRow,
  forkLaunchProjection,
  headerStub,
  isNonEmptyUsage,
  parseSnapshotStat,
  rootIdProjection,
  scanParentContext,
  sessionUsageProjection,
  snapshotValidator,
  validHeaderVersion,
  type ParentContext,
  type SessionUsageRow,
  type SessionUsageSource,
} from "./session-usage-records.ts";
import { missing, read, runDirectories, verifiedAdoptedJournal } from "./storage.ts";

export {
  buildConversationUsageSnapshot,
  CONVERSATION_USAGE_FILE,
  formatSessionUsageSummary,
  writeConversationUsageSnapshot,
  type ConversationUsageSnapshot,
  type SessionUsageRow,
  type SessionUsageSource,
} from "./session-usage-records.ts";

export interface SessionUsageResult {
  sources: readonly SessionUsageSource[];
}

export interface SessionUsageQuery {
  readonly base: string;
  readonly owner: string;
  readonly sessionManager?: ExtensionContext["sessionManager"] | undefined;
}

const MAX_CACHED_OWNERS = 16;
const YIELD_BUDGET_MS = 8;

function isStableOrAppendedRead(
  before: JournalStat,
  after: JournalStat,
  header: UnknownRecord,
): boolean {
  return journalStamp(before) === journalStamp(after) || nativeAppend(before, after, header);
}

interface CachedChildJournal {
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

interface OwnerCache {
  readonly journals: Map<string, CachedChildJournal>;
  readonly rootIds: Map<string, string>;
  readonly adoptedJournals: Map<string, string>;
}

const ownerCaches = new Map<string, OwnerCache>();

function getOwnerCache(base: string): OwnerCache {
  const existing = ownerCaches.get(base);
  if (existing !== undefined) {
    ownerCaches.delete(base);
    ownerCaches.set(base, existing);
    return existing;
  }
  const created: OwnerCache = {
    journals: new Map(),
    rootIds: new Map(),
    adoptedJournals: new Map(),
  };
  ownerCaches.set(base, created);
  if (ownerCaches.size > MAX_CACHED_OWNERS) {
    const oldest = ownerCaches.keys().next().value;
    if (oldest !== undefined) {
      ownerCaches.delete(oldest);
    }
  }
  return created;
}

function readForkCutoff(rootDir: string): string | null | undefined {
  try {
    const data = readJsonProjection(path.join(rootDir, "launch.json"), forkLaunchProjection);
    if (data.forkParentEntryId === null) {
      return null;
    }
    return typeof data.forkParentEntryId === "string" && data.forkParentEntryId.length > 0
      ? data.forkParentEntryId
      : undefined;
  } catch {
    return undefined;
  }
}

function resolveCachedRootId(dir: string, ownerCache: OwnerCache): string | undefined {
  const cached = ownerCache.rootIds.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const data = readJsonProjection(path.join(dir, "launch.json"), rootIdProjection);
    if (typeof data.rootId === "string" && data.rootId.length > 0) {
      ownerCache.rootIds.set(dir, data.rootId);
      return data.rootId;
    }
  } catch {
    // Missing or unreadable continuation launch falls back to the current directory.
  }
  return undefined;
}

function resolveAdoptedJournal(
  base: string,
  id: string,
  dir: string,
  owner: string,
  ownerCache: OwnerCache,
): string | undefined {
  const cached = ownerCache.adoptedJournals.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  const resolved = verifiedAdoptedJournal(base, id, owner)?.sessionFile;
  if (resolved !== undefined) {
    ownerCache.adoptedJournals.set(dir, resolved);
  }
  return resolved;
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
      if (typeof value.id === "string" && typeof value.type === "string") {
        newRecords.push({ id: value.id, value });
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
  if (header.type !== "session" || typeof header.id !== "string" || header.id.length === 0) {
    throw new Error("Child journal has invalid session header.");
  }
  return {
    id: header.id,
    version: validHeaderVersion(header.version),
    isParentFork: typeof header.parentSession === "string",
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
      if (typeof value.id !== "string" || typeof value.type !== "string") {
        return;
      }
      if (streamed !== undefined) {
        appendRecordToCached(streamed, value.id, value, parent, trackEntries);
        return;
      }
      if (bufferingFork || parent.parentEntryIds.has(value.id)) {
        bufferingFork = true;
        rawRecords.push({ id: value.id, value });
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
        firstEntryId: value.id,
        fork: false,
        forkParentEntryId: undefined,
        excludedIds: new Set(),
        parent,
        trackEntries,
      });
      appendRecordToCached(streamed, value.id, value, parent, trackEntries);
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

function projectChildJournal(
  rootDir: string,
  journalFile: string,
  ownerCache: OwnerCache,
  parent: ParentContext,
  requireNewline: boolean,
  forceEntries = false,
): CachedChildJournal | undefined {
  const stat = fs.statSync(journalFile, { bigint: true });
  if (!stat.isFile()) {
    throw new Error("Child journal path is not a regular file.");
  }
  if (stat.size === 0n) {
    ownerCache.journals.delete(journalFile);
    return undefined;
  }
  let cached = ownerCache.journals.get(journalFile);
  if (cached === undefined && !forceEntries) {
    cached = readConversationSnapshot(rootDir, journalFile, stat, parent);
    if (cached !== undefined) {
      ownerCache.journals.set(journalFile, cached);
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
      ownerCache.journals.delete(journalFile);
      return undefined;
    }
    ownerCache.journals.set(journalFile, fresh);
    return fresh;
  } finally {
    fs.closeSync(fd);
  }
}

function readActorIdentityAtRoot(rootDir: string): ActorIdentity | undefined {
  const file = path.join(rootDir, "actor.lock", "process.json");
  try {
    const identity = published(file, read(file, processSchema));
    return identity === undefined ? undefined : { ...identity, directory: rootDir };
  } catch {
    return undefined;
  }
}

interface ProjectedChildFile {
  readonly rootDir: string;
  readonly journalFile: string;
  readonly child: CachedChildJournal;
}

function addDedupedEntries(
  totals: Map<string, SessionUsageRow>,
  entries: ReadonlyMap<string, SessionUsageRow>,
  sessionId: string,
  parent: ParentContext,
  seenContributions: Set<string>,
): void {
  for (const [entryId, row] of entries) {
    const contributionId = `${sessionId}:${entryId}`;
    if (!parent.chargedIds.has(contributionId) && !seenContributions.has(contributionId)) {
      seenContributions.add(contributionId);
      addRowToMap(totals, row);
    }
  }
}

async function mergeAllChildRows(
  projectedFiles: readonly ProjectedChildFile[],
  ownerCache: OwnerCache,
  parent: ParentContext,
  liveRoots: ReadonlySet<string>,
): Promise<{ readonly totals: Map<string, SessionUsageRow>; readonly extraUnreadable: number }> {
  const totals = new Map<string, SessionUsageRow>();
  const sessionCounts = new Map<string, number>();
  for (const item of projectedFiles) {
    const id = item.child.childSessionId;
    sessionCounts.set(id, (sessionCounts.get(id) ?? 0) + 1);
  }
  const seenContributions = new Set<string>();
  let extraUnreadable = 0;
  let lastYield = performance.now();
  for (const item of projectedFiles) {
    const sessionId = item.child.childSessionId;
    const needsPerEntry =
      (sessionCounts.get(sessionId) ?? 0) > 1 || parent.chargedSessions.has(sessionId);
    if (!needsPerEntry) {
      for (const row of item.child.byModel.values()) {
        addRowToMap(totals, row);
      }
      continue;
    }
    let resolved: CachedChildJournal | undefined = item.child;
    if (resolved.entries === undefined) {
      try {
        resolved = projectChildJournal(
          item.rootDir,
          item.journalFile,
          ownerCache,
          parent,
          liveRoots.has(item.rootDir),
          true,
        );
      } catch {
        ownerCache.journals.delete(item.journalFile);
        extraUnreadable += 1;
        resolved = undefined;
      }
      if (performance.now() - lastYield >= YIELD_BUDGET_MS) {
        await yieldToEventLoop();
        lastYield = performance.now();
      }
    }
    if (resolved?.entries !== undefined) {
      addDedupedEntries(totals, resolved.entries, sessionId, parent, seenContributions);
    }
  }
  return { totals, extraUnreadable };
}

function toClaimedProcess(identity: ActorIdentity) {
  return {
    pid: identity.pid,
    identity: identity.identity,
    published: identity.published,
    ...(identity.clock === undefined ? {} : { clock: identity.clock }),
  };
}

async function resolveLiveRoots(
  pendingActiveRoots: ReadonlyMap<string, ActorIdentity | undefined>,
): Promise<ReadonlySet<string>> {
  const liveRoots = new Set<string>();
  const pending: [string, ReturnType<typeof toClaimedProcess>][] = [];
  for (const [rootDir, identity] of pendingActiveRoots) {
    if (identity === undefined) {
      continue;
    }
    let exited = false;
    try {
      exited = exitReceipt(identity.directory, identity) !== undefined;
    } catch {
      // A malformed exit receipt cannot prove death; fall back to process observation.
    }
    if (exited) {
      continue;
    }
    const local = localActorAlive(identity);
    if (local !== undefined) {
      if (local) {
        liveRoots.add(rootDir);
      }
      continue;
    }
    pending.push([rootDir, toClaimedProcess(identity)]);
  }
  if (pending.length === 0) {
    return liveRoots;
  }
  const verdicts = await observeAlive(pending.map(([, claim]) => claim));
  pending.forEach(([rootDir], index) => {
    if (verdicts[index] === true) {
      liveRoots.add(rootDir);
    }
  });
  return liveRoots;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

interface DiscoveredJournal {
  readonly rootDir: string;
  readonly journalFile: string;
}

interface ScanAccumulator {
  readonly seenJournals: Set<string>;
  readonly seenDirs: Set<string>;
  readonly discoveredJournals: DiscoveredJournal[];
  readonly projectedFiles: ProjectedChildFile[];
  readonly pendingActiveRoots: Map<string, ActorIdentity | undefined>;
  readonly unfinishedRootDirs: Set<string>;
  runs: number;
  unreadable: number;
}

function resolveUnfinishedRootDir(
  base: string,
  dir: string,
  hasActorLock: boolean,
  hasJournals: boolean,
  hasLaunch: boolean,
  ownerCache: OwnerCache,
): string {
  if (hasActorLock || hasJournals || !hasLaunch) {
    return dir;
  }
  const rootId = resolveCachedRootId(dir, ownerCache);
  return rootId === undefined ? dir : path.join(base, rootId);
}

function collectRunJournals(
  options: {
    readonly base: string;
    readonly id: string;
    readonly dir: string;
    readonly owner: string;
    readonly hasLaunch: boolean;
    readonly journalNames: readonly string[];
  },
  ownerCache: OwnerCache,
  acc: ScanAccumulator,
): void {
  const { base, id, dir, owner, hasLaunch, journalNames } = options;
  if (journalNames.length > 0) {
    for (const journalName of journalNames) {
      const journalFile = path.join(dir, journalName);
      acc.seenJournals.add(journalFile);
      acc.discoveredJournals.push({ rootDir: dir, journalFile });
    }
    return;
  }
  if (!hasLaunch) {
    return;
  }
  try {
    const adopted = resolveAdoptedJournal(base, id, dir, owner, ownerCache);
    if (adopted !== undefined && !acc.seenJournals.has(adopted)) {
      acc.seenJournals.add(adopted);
      acc.discoveredJournals.push({ rootDir: dir, journalFile: adopted });
    }
  } catch {
    acc.unreadable += 1;
  }
}

function discoverRunDirectory(
  base: string,
  id: string,
  owner: string,
  ownerCache: OwnerCache,
  acc: ScanAccumulator,
): void {
  const dir = path.join(base, id);
  acc.seenDirs.add(dir);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (error) {
    if (!missing(error)) {
      acc.unreadable += 1;
    }
    return;
  }
  const hasLaunch = entries.includes("launch.json");
  const hasResult = entries.includes("result.json");
  const hasSuccessor = entries.includes("successor.json");
  const hasActorLock = entries.includes("actor.lock");
  const journalNames = entries.filter((name) => name.endsWith(".jsonl"));
  if (!hasLaunch && !hasResult && journalNames.length === 0) {
    return;
  }
  acc.runs += 1;
  if (hasActorLock && !acc.pendingActiveRoots.has(dir)) {
    acc.pendingActiveRoots.set(dir, readActorIdentityAtRoot(dir));
  }
  if (!hasResult && !hasSuccessor) {
    const rootDir = resolveUnfinishedRootDir(
      base,
      dir,
      hasActorLock,
      journalNames.length > 0,
      hasLaunch,
      ownerCache,
    );
    acc.unfinishedRootDirs.add(rootDir);
    if (!acc.pendingActiveRoots.has(rootDir)) {
      acc.pendingActiveRoots.set(rootDir, readActorIdentityAtRoot(rootDir));
    }
  }
  collectRunJournals({ base, id, dir, owner, hasLaunch, journalNames }, ownerCache, acc);
}

function pruneOwnerCache(ownerCache: OwnerCache, acc: ScanAccumulator): void {
  for (const cachedFile of ownerCache.journals.keys()) {
    if (!acc.seenJournals.has(cachedFile)) {
      ownerCache.journals.delete(cachedFile);
    }
  }
  for (const cachedDir of ownerCache.rootIds.keys()) {
    if (!acc.seenDirs.has(cachedDir)) {
      ownerCache.rootIds.delete(cachedDir);
    }
  }
  for (const cachedDir of ownerCache.adoptedJournals.keys()) {
    if (!acc.seenDirs.has(cachedDir)) {
      ownerCache.adoptedJournals.delete(cachedDir);
    }
  }
}

async function projectDiscoveredJournals(
  acc: ScanAccumulator,
  ownerCache: OwnerCache,
  parent: ParentContext,
  liveRoots: ReadonlySet<string>,
): Promise<void> {
  let lastYield = performance.now();
  for (const { rootDir, journalFile } of acc.discoveredJournals) {
    try {
      const projected = projectChildJournal(
        rootDir,
        journalFile,
        ownerCache,
        parent,
        liveRoots.has(rootDir),
      );
      if (projected !== undefined) {
        acc.projectedFiles.push({ rootDir, journalFile, child: projected });
        if (projected.damaged) {
          acc.unreadable += 1;
        }
      }
    } catch {
      ownerCache.journals.delete(journalFile);
      acc.unreadable += 1;
    }
    if (performance.now() - lastYield >= YIELD_BUDGET_MS) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
}

/**
 * Pure read-only projector of physical child conversation usage for one owner session.
 * Never mutates files, repairs results, or creates directories.
 */
export async function collectSubagentSessionUsage(
  query: SessionUsageQuery,
): Promise<SessionUsageResult> {
  await yieldToEventLoop();
  const { base, owner, sessionManager } = query;
  let dirs: string[];
  try {
    dirs = runDirectories(base);
  } catch (error) {
    if (missing(error)) {
      return { sources: [] };
    }
    return {
      sources: [
        {
          id: "subagents",
          label: "Subagents",
          rows: [],
          runs: 0,
          activeRuns: 0,
          partial: true,
          note: "1 unreadable",
        },
      ],
    };
  }
  if (dirs.length === 0) {
    ownerCaches.delete(base);
    return { sources: [] };
  }

  const parent = scanParentContext(sessionManager, owner);
  const ownerCache = getOwnerCache(base);
  const acc: ScanAccumulator = {
    seenJournals: new Set(),
    seenDirs: new Set(),
    discoveredJournals: [],
    projectedFiles: [],
    pendingActiveRoots: new Map(),
    unfinishedRootDirs: new Set(),
    runs: 0,
    unreadable: 0,
  };

  let lastYield = performance.now();
  for (const id of dirs) {
    discoverRunDirectory(base, id, owner, ownerCache, acc);
    if (performance.now() - lastYield >= YIELD_BUDGET_MS) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
  const liveRoots = await resolveLiveRoots(acc.pendingActiveRoots);
  await projectDiscoveredJournals(acc, ownerCache, parent, liveRoots);
  pruneOwnerCache(ownerCache, acc);

  const { totals, extraUnreadable } = await mergeAllChildRows(
    acc.projectedFiles,
    ownerCache,
    parent,
    liveRoots,
  );
  acc.unreadable += extraUnreadable;
  let activeRuns = 0;
  for (const rootDir of acc.unfinishedRootDirs) {
    if (liveRoots.has(rootDir)) {
      activeRuns += 1;
    }
  }
  const rows = [...totals.values()]
    .filter((row) => isNonEmptyUsage(row.usage))
    .sort(compareUsageRows);

  if (acc.runs === 0 && rows.length === 0 && acc.unreadable === 0) {
    return { sources: [] };
  }

  const partial = activeRuns > 0 || acc.unreadable > 0;
  const note = buildNote(acc.runs, activeRuns, acc.unreadable);
  return {
    sources: [
      {
        id: "subagents",
        label: "Subagents",
        rows,
        runs: acc.runs,
        activeRuns,
        ...(partial ? { partial: true } : {}),
        ...(note === undefined ? {} : { note }),
      },
    ],
  };
}
