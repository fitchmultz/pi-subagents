import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readJsonProjection, scanJournal } from "../shared/journal-frames.ts";
import type { Projection } from "../shared/json-projection.ts";
import { journalStamp, nativeAppend, type JournalStat } from "../shared/native-journal.ts";
import type { UnknownRecord } from "../shared/unknown.ts";
import { processSchema } from "./contracts.ts";
import { observeAlive, published, type ActorIdentity } from "./process.ts";
import {
  addRowToMap,
  CONVERSATION_USAGE_FILE,
  extractBillingRow,
  isNonEmptyUsage,
  normalizeUsage,
  scanParentContext,
  snapshotValidator,
  validHeaderVersion,
  type ConversationUsageSnapshot,
  type ParentContext,
  type SessionUsageRow,
  type SessionUsageSource,
} from "./session-usage-records.ts";
import { missing, read, runDirectories } from "./storage.ts";

export {
  buildConversationUsageSnapshot,
  CONVERSATION_USAGE_FILE,
  formatSessionUsageSummary,
  writeConversationUsageSnapshot,
  type ConversationUsageSnapshot,
  type SessionUsageRow,
  type SessionUsageSource,
  type UsagePrefixView,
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

const usageEntryFields = new Set([
  "type",
  "id",
  "version",
  "parentSession",
  "checkpoint",
  "provider",
  "model",
  "usage",
]);
const usageMessageFields = new Set(["role", "provider", "model", "responseModel", "usage"]);

const sessionUsageProjection: Projection = (keys) => {
  if (keys.length === 0) {
    return true;
  }
  const first = String(keys[0]);
  if (first === "usage") {
    return true;
  }
  if (first === "message") {
    if (keys.length === 1) {
      return true;
    }
    const second = String(keys[1]);
    if (!usageMessageFields.has(second)) {
      return false;
    }
    return second === "usage" ? true : 4096;
  }
  return keys.length === 1 && usageEntryFields.has(first) ? 4096 : false;
};

const forkLaunchProjection: Projection = (keys) =>
  keys.length === 0 ||
  (keys.length === 1 && (keys[0] === "context" || keys[0] === "forkParentEntryId"));

const rootIdProjection: Projection = (keys) =>
  keys.length === 0 || (keys.length === 1 && keys[0] === "rootId");

function headerStub(version: number | undefined): UnknownRecord {
  return version === undefined ? { type: "session" } : { type: "session", version };
}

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
  header: UnknownRecord;
  childSessionId: string;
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
}

const ownerCaches = new Map<string, OwnerCache>();

function getOwnerCache(base: string): OwnerCache {
  const existing = ownerCaches.get(base);
  if (existing !== undefined) {
    ownerCaches.delete(base);
    ownerCaches.set(base, existing);
    return existing;
  }
  const created: OwnerCache = { journals: new Map(), rootIds: new Map() };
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

function parseSnapshotStat(snap: ConversationUsageSnapshot): JournalStat | undefined {
  try {
    return {
      dev: BigInt(snap.dev),
      ino: BigInt(snap.ino),
      size: BigInt(snap.size),
      mtimeNs: BigInt(snap.mtimeNs),
      ctimeNs: BigInt(snap.ctimeNs),
    };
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
  if (journalStamp(snapStat) !== journalStamp(stat) && !nativeAppend(snapStat, stat, snapHeader)) {
    return undefined;
  }
  const byModel = new Map<string, SessionUsageRow>();
  for (const row of snap.rows) {
    const usage = normalizeUsage(row.usage);
    if (usage === undefined) {
      return undefined;
    }
    addRowToMap(byModel, { provider: row.provider, model: row.model, usage });
  }
  return {
    stat: snapStat,
    stamp: journalStamp(snapStat),
    end: snap.end,
    header: snapHeader,
    childSessionId: snap.sessionId,
    fork: snap.fork,
    forkParentEntryId: snap.forkParentEntryId,
    hadParentIds: parent.parentEntryIds.size > 0,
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

function scanTailIntoCached(
  fd: number,
  before: fs.BigIntStats,
  cached: CachedChildJournal,
  parent: ParentContext,
  trackEntries: boolean,
  requireNewline: boolean,
): CachedChildJournal {
  const newRecords: { readonly id: string; readonly value: UnknownRecord }[] = [];
  const nextEnd = scanJournal(
    fd,
    sessionUsageProjection,
    ({ value }) => {
      if (typeof value.id === "string" && typeof value.type === "string") {
        newRecords.push({ id: value.id, value });
      }
    },
    { policy: "live", requireNewline, start: cached.end, end: Number(before.size) },
  );
  if (!isStableOrAppendedRead(before, fs.fstatSync(fd, { bigint: true }), cached.header)) {
    throw new Error("Child journal was replaced or truncated while reading.");
  }
  for (const record of newRecords) {
    appendRecordToCached(cached, record.id, record.value, parent, trackEntries);
  }
  cached.stat = before;
  cached.stamp = journalStamp(before);
  cached.end = nextEnd;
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
  let header: UnknownRecord | undefined;
  const rawRecords: { readonly id: string; readonly value: UnknownRecord }[] = [];
  const nextEnd = scanJournal(
    fd,
    sessionUsageProjection,
    ({ value }) => {
      if (header === undefined) {
        header = value;
        return;
      }
      if (typeof value.id === "string" && typeof value.type === "string") {
        rawRecords.push({ id: value.id, value });
      }
    },
    { policy: "live", requireNewline, start: 0, end: Number(before.size) },
  );
  if (header === undefined) {
    return undefined;
  }
  if (header.type !== "session" || typeof header.id !== "string" || header.id.length === 0) {
    throw new Error("Child journal has invalid session header.");
  }
  const normalizedHeader = headerStub(validHeaderVersion(header.version));
  if (!isStableOrAppendedRead(before, fs.fstatSync(fd, { bigint: true }), normalizedHeader)) {
    throw new Error("Child journal was replaced or truncated while reading.");
  }
  const childSessionId = header.id;
  const isFork = typeof header.parentSession === "string";
  const fork = resolveForkStart(rawRecords, isFork, isFork ? readForkCutoff(rootDir) : undefined);
  const trackEntries = forceEntries || parent.chargedSessions.has(childSessionId);
  const cached: CachedChildJournal = {
    stat: before,
    stamp: journalStamp(before),
    end: nextEnd,
    header: normalizedHeader,
    childSessionId,
    fork: isFork,
    forkParentEntryId: fork.resolvedCutoff,
    hadParentIds: parent.parentEntryIds.size > 0,
    excludedIds: fork.excludedIds,
    entryIds: new Set(),
    byModel: new Map(),
    ...(trackEntries ? { entries: new Map() } : {}),
  };
  for (let i = fork.startIndex; i < rawRecords.length; i += 1) {
    const record = rawRecords[i];
    if (record !== undefined) {
      appendRecordToCached(cached, record.id, record.value, parent, trackEntries);
    }
  }
  return cached;
}

function canReuseCached(
  cached: CachedChildJournal,
  stat: fs.BigIntStats,
  parent: ParentContext,
  forceEntries: boolean,
): "exact" | "append" | "rebuild" {
  if (
    (forceEntries || parent.chargedSessions.has(cached.childSessionId)) &&
    cached.entries === undefined
  ) {
    return "rebuild";
  }
  if (
    cached.fork &&
    cached.forkParentEntryId === undefined &&
    !cached.hadParentIds &&
    parent.parentEntryIds.size > 0
  ) {
    return "rebuild";
  }
  if (cached.stamp === journalStamp(stat)) {
    return cached.end === Number(stat.size) ? "exact" : "append";
  }
  return nativeAppend(cached.stat, stat, cached.header) && Number(stat.size) >= cached.end
    ? "append"
    : "rebuild";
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
    const mode = canReuseCached(cached, stat, parent, forceEntries);
    if (mode === "exact") {
      return cached;
    }
    if (mode === "append") {
      const fd = fs.openSync(journalFile, "r");
      try {
        const before = fs.fstatSync(fd, { bigint: true });
        if (canReuseCached(cached, before, parent, forceEntries) !== "rebuild") {
          return scanTailIntoCached(
            fd,
            before,
            cached,
            parent,
            forceEntries || parent.chargedSessions.has(cached.childSessionId),
            requireNewline,
          );
        }
      } finally {
        fs.closeSync(fd);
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

function mergeAllChildRows(
  projectedFiles: readonly ProjectedChildFile[],
  ownerCache: OwnerCache,
  parent: ParentContext,
  liveRoots: ReadonlySet<string>,
): { readonly totals: Map<string, SessionUsageRow>; readonly extraUnreadable: number } {
  const totals = new Map<string, SessionUsageRow>();
  const sessionCounts = new Map<string, number>();
  for (const item of projectedFiles) {
    const id = item.child.childSessionId;
    sessionCounts.set(id, (sessionCounts.get(id) ?? 0) + 1);
  }
  const seenContributions = new Set<string>();
  let extraUnreadable = 0;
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
        continue;
      }
    }
    if (resolved?.entries === undefined) {
      continue;
    }
    for (const [entryId, row] of resolved.entries) {
      const contributionId = `${sessionId}:${entryId}`;
      if (!parent.chargedIds.has(contributionId) && !seenContributions.has(contributionId)) {
        seenContributions.add(contributionId);
        addRowToMap(totals, row);
      }
    }
  }
  return { totals, extraUnreadable };
}

function buildNote(runs: number, activeRuns: number, unreadable: number): string | undefined {
  const parts: string[] = [];
  if (runs > 0) {
    parts.push(`${runs} ${runs === 1 ? "run" : "runs"}`);
  }
  if (activeRuns > 0) {
    parts.push(`${activeRuns} active`);
  }
  if (unreadable > 0) {
    parts.push(`${unreadable} unreadable`);
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function compareUsageRows(a: SessionUsageRow, b: SessionUsageRow): number {
  if (b.usage.cost.total !== a.usage.cost.total) {
    return b.usage.cost.total - a.usage.cost.total;
  }
  if (b.usage.totalTokens !== a.usage.totalTokens) {
    return b.usage.totalTokens - a.usage.totalTokens;
  }
  const providerCmp = a.provider.localeCompare(b.provider);
  return providerCmp !== 0 ? providerCmp : a.model.localeCompare(b.model);
}

async function resolveLiveRoots(
  pendingActiveRoots: ReadonlyMap<string, ActorIdentity | undefined>,
): Promise<ReadonlySet<string>> {
  const claims: { readonly rootDir: string; readonly identity: ActorIdentity }[] = [];
  for (const [rootDir, identity] of pendingActiveRoots) {
    if (identity !== undefined) {
      claims.push({ rootDir, identity });
    }
  }
  if (claims.length === 0) {
    return new Set();
  }
  const verdicts = await observeAlive(claims.map((claim) => claim.identity));
  const liveRoots = new Set<string>();
  claims.forEach((claim, index) => {
    if (verdicts[index] === true) {
      liveRoots.add(claim.rootDir);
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
  readonly unfinishedRootDirs: string[];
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

function discoverRunDirectory(
  base: string,
  id: string,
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
  const hasActorLock = entries.includes("actor.lock");
  const journalNames = entries.filter((name) => name.endsWith(".jsonl"));
  if (!hasLaunch && !hasResult && journalNames.length === 0) {
    return;
  }
  acc.runs += 1;
  if (hasActorLock && !acc.pendingActiveRoots.has(dir)) {
    acc.pendingActiveRoots.set(dir, readActorIdentityAtRoot(dir));
  }
  if (!hasResult && !entries.includes("successor.json")) {
    const rootDir = resolveUnfinishedRootDir(
      base,
      dir,
      hasActorLock,
      journalNames.length > 0,
      hasLaunch,
      ownerCache,
    );
    acc.unfinishedRootDirs.push(rootDir);
    if (!acc.pendingActiveRoots.has(rootDir)) {
      acc.pendingActiveRoots.set(rootDir, readActorIdentityAtRoot(rootDir));
    }
  }
  for (const journalName of journalNames) {
    const journalFile = path.join(dir, journalName);
    acc.seenJournals.add(journalFile);
    acc.discoveredJournals.push({ rootDir: dir, journalFile });
  }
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
}

/**
 * Pure read-only projector of physical child conversation usage for one owner session.
 * Never mutates files, repairs results, creates directories, or spawns processes.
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
    unfinishedRootDirs: [],
    runs: 0,
    unreadable: 0,
  };

  let lastYield = performance.now();
  for (const id of dirs) {
    discoverRunDirectory(base, id, ownerCache, acc);
    if (performance.now() - lastYield >= YIELD_BUDGET_MS) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }
  }
  const liveRoots = await resolveLiveRoots(acc.pendingActiveRoots);

  lastYield = performance.now();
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
  pruneOwnerCache(ownerCache, acc);

  const { totals, extraUnreadable } = mergeAllChildRows(
    acc.projectedFiles,
    ownerCache,
    parent,
    liveRoots,
  );
  acc.unreadable += extraUnreadable;
  const activeRuns = acc.unfinishedRootDirs.filter((rootDir) => liveRoots.has(rootDir)).length;
  const rows = [...totals.values()]
    .filter((row) => isNonEmptyUsage(row.usage))
    .sort(compareUsageRows);

  if (acc.runs === 0 && rows.length === 0 && acc.unreadable === 0) {
    return { sources: [] };
  }

  const note = buildNote(acc.runs, activeRuns, acc.unreadable);
  return {
    sources: [
      {
        id: "subagents",
        label: "Subagents",
        rows,
        runs: acc.runs,
        activeRuns,
        ...(acc.unreadable > 0 ? { partial: true } : {}),
        ...(note === undefined ? {} : { note }),
      },
    ],
  };
}
