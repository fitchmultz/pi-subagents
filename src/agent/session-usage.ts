import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readJsonProjection } from "../shared/journal-frames.ts";
import { localActorAlive } from "./actor-spawn.ts";
import { processSchema } from "./contracts.ts";
import { exitReceipt } from "./generation.ts";
import { observeAlive, published, type ActorIdentity } from "./process.ts";
import { ChildJournalCache, type ChildJournalUsage } from "./session-usage-journal.ts";
import {
  addRowToMap,
  buildNote,
  compareUsageRows,
  isNonEmptyUsage,
  rootIdProjection,
  scanParentContext,
  type ParentContext,
  type SessionUsageRow,
  type SessionUsageSource,
} from "./session-usage-records.ts";
import {
  inventoryFiles,
  missing,
  read,
  runDirectories,
  verifiedAdoptedJournal,
} from "./storage.ts";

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
  /** Observer listing invalidations. Omitted for uncached, explicit queries. */
  readonly refreshDirectories?: "all" | ReadonlySet<string>;
}

const MAX_CACHED_OWNERS = 16;
const YIELD_BUDGET_MS = 8;

interface OwnerCache {
  readonly journals: ChildJournalCache;
  readonly rootIds: Map<string, string>;
  readonly adoptedJournals: Map<string, string>;
}

const ownerCaches = new Map<string, OwnerCache>();
const directoryFacts = new WeakMap<
  object,
  Map<string, { stamp: string; value: readonly string[] }>
>();
const readRunDirectories = inventoryFiles(directoryFacts);

function runDirectoryReader(
  base: string,
  dirs: readonly string[],
  ownerCache: OwnerCache,
  refresh: SessionUsageQuery["refreshDirectories"],
) {
  if (refresh === undefined) {
    return (dir: string) => fs.readdirSync(dir);
  }
  // Named events and recovery override indistinguishable directory stamps.
  if (refresh === "all") {
    directoryFacts.delete(ownerCache);
  } else if (refresh.size > 0) {
    const facts = directoryFacts.get(ownerCache);
    for (const id of dirs) {
      if (facts !== undefined && refresh.has(id)) {
        const dir = path.join(base, id);
        facts.delete(dir);
        // A named continuation can publish usage in its conversation root.
        ownerCache.rootIds.delete(dir);
        const root = resolveCachedRootId(dir, ownerCache);
        if (root !== undefined) {
          facts.delete(path.join(base, root));
        }
      }
    }
  }
  return readRunDirectories(ownerCache);
}

function getOwnerCache(base: string): OwnerCache {
  const existing = ownerCaches.get(base);
  if (existing !== undefined) {
    ownerCaches.delete(base);
    ownerCaches.set(base, existing);
    return existing;
  }
  const created: OwnerCache = {
    journals: new ChildJournalCache(),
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

function resolveCachedRootId(dir: string, ownerCache: OwnerCache): string | undefined {
  const cached = ownerCache.rootIds.get(dir);
  if (cached !== undefined) {
    return cached;
  }
  try {
    const data = readJsonProjection(path.join(dir, "launch.json"), rootIdProjection);
    if (typeof data["rootId"] === "string" && data["rootId"].length > 0) {
      ownerCache.rootIds.set(dir, data["rootId"]);
      return data["rootId"];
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
  readonly child: ChildJournalUsage;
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
    let resolved: ChildJournalUsage | undefined = item.child;
    if (resolved.entries === undefined) {
      try {
        resolved = ownerCache.journals.project(
          item.rootDir,
          item.journalFile,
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
  readDirectory: ReturnType<typeof runDirectoryReader>,
  acc: ScanAccumulator,
): void {
  const dir = path.join(base, id);
  acc.seenDirs.add(dir);
  let entries: readonly string[] | undefined;
  try {
    // A directory stamp only proves membership. The journal and actor state
    // are still checked on every query, including in-place appends and exits.
    entries = readDirectory(dir, () => fs.readdirSync(dir));
  } catch (error) {
    if (!missing(error)) {
      acc.unreadable += 1;
    }
    return;
  }
  if (entries === undefined) {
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
  ownerCache.journals.prune(acc.seenJournals);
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
      const projected = ownerCache.journals.project(
        rootDir,
        journalFile,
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
  const readDirectory = runDirectoryReader(base, dirs, ownerCache, query.refreshDirectories);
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
    discoverRunDirectory(base, id, owner, ownerCache, readDirectory, acc);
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
