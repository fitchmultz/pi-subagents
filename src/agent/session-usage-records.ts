import * as path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  arr,
  bool,
  compile,
  int,
  lit,
  nullable,
  num,
  obj,
  opt,
  str,
  type Static,
} from "@earendil-works/pi-schema";
import { formatCompactTokens, formatCompactUsd } from "../durable/usage-format.ts";
import { getDeferredEntries } from "../shared/session-entries.ts";
import type { Projection } from "../shared/json-projection.ts";
import type { JournalStat } from "../shared/native-journal.ts";
import { isRecord, isUnknownArray, type UnknownRecord } from "../shared/unknown.ts";
import type { Launch } from "./contracts.ts";
import { runDirectory, writeLiveSnapshot } from "./storage.ts";

export type InputModality = "text" | "image" | "audio" | "video" | "document";

const INPUT_MODALITIES: readonly InputModality[] = ["text", "image", "audio", "video", "document"];

export type SessionUsageTotals = Usage & {
  cacheWrite12h?: number;
  inputTokensByModality?: Partial<Record<InputModality, number>>;
};

export interface SessionUsageRow {
  provider: string;
  model: string;
  usage: SessionUsageTotals;
}

export interface SessionUsageSource {
  id: string;
  label: string;
  rows: readonly SessionUsageRow[];
  runs?: number;
  activeRuns?: number;
  partial?: boolean;
  note?: string;
}

export interface UsagePrefixView {
  readonly stat: {
    readonly dev: bigint;
    readonly ino: bigint;
    readonly size: bigint;
    readonly mtimeNs: bigint;
    readonly ctimeNs: bigint;
  };
  readonly end: number;
  readonly header: UnknownRecord;
  readonly entries: readonly {
    readonly id: string;
    readonly billing: UnknownRecord | "missing" | undefined;
  }[];
}

export const CONVERSATION_USAGE_FILE = "conversation-usage.json";

const LEGACY_TOOL_NAMES = new Set(["delegate", "agent_runs", "subagent"]);
const SUBAGENT_CONTRIBUTION_PREFIX = "subagent:";

const snapshotUsageSchema = obj(
  {
    input: num({ minimum: 0 }),
    inputTokensByModality: opt(
      obj({
        text: opt(num({ minimum: 0 })),
        image: opt(num({ minimum: 0 })),
        audio: opt(num({ minimum: 0 })),
        video: opt(num({ minimum: 0 })),
        document: opt(num({ minimum: 0 })),
      }),
    ),
    output: num({ minimum: 0 }),
    cacheRead: num({ minimum: 0 }),
    cacheWrite: num({ minimum: 0 }),
    totalTokens: num({ minimum: 0 }),
    reasoning: opt(num({ minimum: 0 })),
    cacheWrite1h: opt(num({ minimum: 0 })),
    cacheWrite12h: opt(num({ minimum: 0 })),
    imageOutput: opt(num({ minimum: 0 })),
    cost: obj(
      {
        input: num({ minimum: 0 }),
        output: num({ minimum: 0 }),
        cacheRead: num({ minimum: 0 }),
        cacheWrite: num({ minimum: 0 }),
        total: num({ minimum: 0 }),
        totalFromProvider: opt(bool()),
      },
      { open: true },
    ),
  },
  { open: true },
);

const conversationUsageSnapshotSchema = obj(
  {
    version: lit(1),
    sessionId: str({ minLength: 1 }),
    journalFile: str({ minLength: 1 }),
    headerVersion: opt(int({ minimum: 1 })),
    dev: str({ pattern: "^-?[0-9]+$" }),
    ino: str({ pattern: "^-?[0-9]+$" }),
    size: str({ pattern: "^[0-9]+$" }),
    mtimeNs: str({ pattern: "^-?[0-9]+$" }),
    ctimeNs: str({ pattern: "^-?[0-9]+$" }),
    end: int({ minimum: 0 }),
    fork: bool(),
    forkParentEntryId: opt(nullable(str({ minLength: 1 }))),
    excludedIds: arr(str()),
    entryIds: arr(str()),
    rows: arr(obj({ provider: str(), model: str(), usage: snapshotUsageSchema })),
  },
  { open: true },
);

export type ConversationUsageSnapshot = Static<typeof conversationUsageSnapshotSchema>;
export const snapshotValidator = compile(conversationUsageSnapshotSchema);

function finiteNonNegative(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function nonEmptyString(value: unknown): string {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : "";
}

function normalizeCost(raw: unknown): Usage["cost"] | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const input = finiteNonNegative(raw["input"]);
  const output = finiteNonNegative(raw["output"]);
  const cacheRead = finiteNonNegative(raw["cacheRead"]);
  const cacheWrite = finiteNonNegative(raw["cacheWrite"]);
  const total = finiteNonNegative(raw["total"]);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    total === undefined
  ) {
    return undefined;
  }
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total,
    ...(raw["totalFromProvider"] === true ? { totalFromProvider: true } : {}),
  };
}

function normalizeInputTokensByModality(
  raw: unknown,
): Partial<Record<InputModality, number>> | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const result: Partial<Record<InputModality, number>> = {};
  let hasAny = false;
  for (const modality of INPUT_MODALITIES) {
    if (!Object.hasOwn(raw, modality)) {
      continue;
    }
    const count = finiteNonNegative(raw[modality]);
    if (count !== undefined) {
      result[modality] = count;
      hasAny = true;
    }
  }
  return hasAny ? result : undefined;
}

function addInputTokensByModality(
  first: Partial<Record<InputModality, number>> | undefined,
  second: Partial<Record<InputModality, number>> | undefined,
): Partial<Record<InputModality, number>> | undefined {
  if (first === undefined && second === undefined) {
    return undefined;
  }
  const result: Partial<Record<InputModality, number>> = {};
  let hasAny = false;
  for (const modality of INPUT_MODALITIES) {
    const a = first !== undefined && Object.hasOwn(first, modality) ? first[modality] : undefined;
    const b =
      second !== undefined && Object.hasOwn(second, modality) ? second[modality] : undefined;
    if (a !== undefined || b !== undefined) {
      result[modality] = (a ?? 0) + (b ?? 0);
      hasAny = true;
    }
  }
  return hasAny ? result : undefined;
}

export function normalizeUsage(raw: unknown): SessionUsageTotals | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }
  const input = finiteNonNegative(raw["input"]);
  const output = finiteNonNegative(raw["output"]);
  const cacheRead = finiteNonNegative(raw["cacheRead"]);
  const cacheWrite = finiteNonNegative(raw["cacheWrite"]);
  const totalTokens = finiteNonNegative(raw["totalTokens"]);
  const cost = normalizeCost(raw["cost"]);
  if (
    input === undefined ||
    output === undefined ||
    cacheRead === undefined ||
    cacheWrite === undefined ||
    totalTokens === undefined ||
    cost === undefined
  ) {
    return undefined;
  }
  const inputTokensByModality = normalizeInputTokensByModality(raw["inputTokensByModality"]);
  const cacheWrite1h = finiteNonNegative(raw["cacheWrite1h"]);
  const cacheWrite12h = finiteNonNegative(raw["cacheWrite12h"]);
  const reasoning = finiteNonNegative(raw["reasoning"]);
  const imageOutput = finiteNonNegative(raw["imageOutput"]);
  return {
    input,
    ...(inputTokensByModality === undefined ? {} : { inputTokensByModality }),
    output,
    cacheRead,
    cacheWrite,
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    ...(cacheWrite12h === undefined ? {} : { cacheWrite12h }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(imageOutput === undefined ? {} : { imageOutput }),
    totalTokens,
    cost,
  };
}

function cloneUsage(usage: SessionUsageTotals): SessionUsageTotals {
  return {
    ...usage,
    ...(usage.inputTokensByModality === undefined
      ? {}
      : { inputTokensByModality: { ...usage.inputTokensByModality } }),
    cost: { ...usage.cost },
  };
}

function addOptional(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);
}

function addUsage(first: SessionUsageTotals, second: SessionUsageTotals): SessionUsageTotals {
  const inputTokensByModality = addInputTokensByModality(
    first.inputTokensByModality,
    second.inputTokensByModality,
  );
  const cacheWrite1h = addOptional(first.cacheWrite1h, second.cacheWrite1h);
  const cacheWrite12h = addOptional(first.cacheWrite12h, second.cacheWrite12h);
  const reasoning = addOptional(first.reasoning, second.reasoning);
  const imageOutput = addOptional(first.imageOutput, second.imageOutput);
  const totalFromProvider =
    first.cost.totalFromProvider === true && second.cost.totalFromProvider === true;
  return {
    input: first.input + second.input,
    ...(inputTokensByModality === undefined ? {} : { inputTokensByModality }),
    output: first.output + second.output,
    cacheRead: first.cacheRead + second.cacheRead,
    cacheWrite: first.cacheWrite + second.cacheWrite,
    ...(cacheWrite1h === undefined ? {} : { cacheWrite1h }),
    ...(cacheWrite12h === undefined ? {} : { cacheWrite12h }),
    ...(reasoning === undefined ? {} : { reasoning }),
    ...(imageOutput === undefined ? {} : { imageOutput }),
    totalTokens: first.totalTokens + second.totalTokens,
    cost: {
      input: first.cost.input + second.cost.input,
      output: first.cost.output + second.cost.output,
      cacheRead: first.cost.cacheRead + second.cost.cacheRead,
      cacheWrite: first.cost.cacheWrite + second.cost.cacheWrite,
      total: first.cost.total + second.cost.total,
      ...(totalFromProvider ? { totalFromProvider: true } : {}),
    },
  };
}

export function isNonEmptyUsage(usage: Usage): boolean {
  return (
    usage.cost.total > 0 ||
    usage.totalTokens > 0 ||
    usage.input > 0 ||
    usage.output > 0 ||
    usage.cacheRead > 0 ||
    usage.cacheWrite > 0
  );
}

export function addRowToMap(map: Map<string, SessionUsageRow>, row: SessionUsageRow): void {
  const key = `${row.provider}\0${row.model}`;
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, { provider: row.provider, model: row.model, usage: cloneUsage(row.usage) });
  } else {
    existing.usage = addUsage(existing.usage, row.usage);
  }
}

function extractAttributedUsage(raw: UnknownRecord): SessionUsageRow | undefined {
  const usage = normalizeUsage(raw["usage"]);
  if (usage === undefined) {
    return undefined;
  }
  const responseModel = nonEmptyString(raw["responseModel"]);
  return {
    provider: nonEmptyString(raw["provider"]),
    model: responseModel.length > 0 ? responseModel : nonEmptyString(raw["model"]),
    usage,
  };
}

export function extractBillingRow(value: UnknownRecord): SessionUsageRow | undefined {
  if (value["checkpoint"] === true) {
    return undefined;
  }
  if (value["type"] === "message") {
    if (!isRecord(value["message"])) {
      return undefined;
    }
    return value["message"]["role"] === "assistant" || value["message"]["role"] === "toolResult"
      ? extractAttributedUsage(value["message"])
      : undefined;
  }
  if (
    value["type"] === "usage" ||
    value["type"] === "compaction" ||
    value["type"] === "branch_summary"
  ) {
    return extractAttributedUsage(value);
  }
  return undefined;
}

export function validHeaderVersion(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function sliceForkPrefix(
  entries: UsagePrefixView["entries"],
  forkParentEntryId: string | null | undefined,
  isFork: boolean,
): { readonly startIndex: number; readonly excludedIds: string[] } | undefined {
  if (!isFork || forkParentEntryId === null) {
    return { startIndex: 0, excludedIds: [] };
  }
  if (typeof forkParentEntryId !== "string") {
    return undefined;
  }
  const cutIndex = entries.findIndex((entry) => entry.id === forkParentEntryId);
  if (cutIndex < 0) {
    return undefined;
  }
  return {
    startIndex: cutIndex + 1,
    excludedIds: entries.slice(0, cutIndex + 1).map((entry) => entry.id),
  };
}

interface ConversationPrefixTotals {
  readonly fork: boolean;
  readonly forkParentEntryId: string | null | undefined;
  readonly excludedIds: string[];
  readonly byModel: Map<string, SessionUsageRow>;
  readonly entryIds: Set<string>;
  count: number;
}

// UsageIndex keeps this array identity only while the same validated LF prefix grows.
const conversationPrefixes = new WeakMap<UsagePrefixView["entries"], ConversationPrefixTotals>();

function aggregateConversationPrefix(
  entries: UsagePrefixView["entries"],
  fork: boolean,
  forkParentEntryId: string | null | undefined,
): ConversationPrefixTotals | undefined {
  let totals = conversationPrefixes.get(entries);
  if (totals?.fork !== fork || totals.forkParentEntryId !== forkParentEntryId) {
    const cut = sliceForkPrefix(entries, forkParentEntryId, fork);
    if (cut === undefined) {
      return undefined;
    }
    totals = {
      fork,
      forkParentEntryId,
      excludedIds: cut.excludedIds,
      byModel: new Map(),
      entryIds: new Set(),
      count: cut.startIndex,
    };
    conversationPrefixes.set(entries, totals);
  }
  const { byModel, entryIds } = totals;
  for (let i = totals.count; i < entries.length; i += 1) {
    const entry = entries[i];
    if (
      entry === undefined ||
      entryIds.has(entry.id) ||
      entry.billing === undefined ||
      entry.billing === "missing"
    ) {
      continue;
    }
    const row = extractAttributedUsage(entry.billing);
    if (row === undefined) {
      continue;
    }
    entryIds.add(entry.id);
    addRowToMap(byModel, row);
  }
  totals.count = entries.length;
  return totals;
}

/** Build a non-durable watermarked snapshot from a child runner's already-indexed prefix. */
export function buildConversationUsageSnapshot(
  launch: Launch,
  prefix: UsagePrefixView | undefined,
): { readonly rootId: string; readonly snapshot: ConversationUsageSnapshot } | undefined {
  if (prefix?.header["type"] !== "session" || prefix.header["id"] !== launch.sessionId) {
    return undefined;
  }
  const isFork = launch.context === "fork" || typeof prefix.header["parentSession"] === "string";
  const totals = aggregateConversationPrefix(prefix.entries, isFork, launch.forkParentEntryId);
  if (totals === undefined) {
    return undefined;
  }
  const headerVersion = validHeaderVersion(prefix.header["version"]);
  return {
    rootId: launch.rootId,
    snapshot: {
      version: 1,
      sessionId: launch.sessionId,
      journalFile: path.basename(launch.sessionFile),
      ...(headerVersion === undefined ? {} : { headerVersion }),
      dev: prefix.stat.dev.toString(),
      ino: prefix.stat.ino.toString(),
      size: prefix.stat.size.toString(),
      mtimeNs: prefix.stat.mtimeNs.toString(),
      ctimeNs: prefix.stat.ctimeNs.toString(),
      end: prefix.end,
      fork: isFork,
      ...(launch.forkParentEntryId === undefined
        ? {}
        : { forkParentEntryId: launch.forkParentEntryId }),
      excludedIds: [...totals.excludedIds],
      entryIds: [...totals.entryIds],
      rows: Array.from(totals.byModel.values(), ({ provider, model, usage }) => ({
        provider,
        model,
        usage: cloneUsage(usage),
      })),
    },
  };
}

/** Best-effort sidecar snapshot write invoked ONLY by the child runner on settlement. */
export function writeConversationUsageSnapshot(
  base: string,
  rootId: string,
  snapshot: ConversationUsageSnapshot,
): void {
  try {
    writeLiveSnapshot(path.join(runDirectory(base, rootId), CONVERSATION_USAGE_FILE), snapshot);
  } catch {
    // Sidecar snapshots are purely an optimization and must never affect settlement.
  }
}

export interface ParentContext {
  readonly parentEntryIds: ReadonlySet<string>;
  readonly chargedIds: ReadonlySet<string>;
  readonly chargedSessions: ReadonlySet<string>;
}

interface ParentScanCache {
  sessionId: string;
  count: number;
  lastId: string | undefined;
  readonly parentEntryIds: Set<string>;
  readonly chargedIds: Set<string>;
  readonly chargedSessions: Set<string>;
}

const parentScanCaches = new WeakMap<object, ParentScanCache>();
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_PARENT_CONTEXT: ParentContext = {
  parentEntryIds: EMPTY_SET,
  chargedIds: EMPTY_SET,
  chargedSessions: EMPTY_SET,
};

function closeEnough(a: number, b: number): boolean {
  return Math.abs(a - b) <= 1e-12;
}

function sameTokens(a: SessionUsageTotals, b: SessionUsageTotals): boolean {
  const pairs: readonly (readonly [number | undefined, number | undefined])[] = [
    [a.input, b.input],
    [a.output, b.output],
    [a.cacheRead, b.cacheRead],
    [a.cacheWrite, b.cacheWrite],
    [a.totalTokens, b.totalTokens],
    [a.reasoning, b.reasoning],
    [a.cacheWrite1h, b.cacheWrite1h],
    [a.cacheWrite12h, b.cacheWrite12h],
    [a.imageOutput, b.imageOutput],
  ];
  return pairs.every(([first, second]) => (first ?? 0) === (second ?? 0));
}

function sameCosts(a: Usage["cost"], b: Usage["cost"]): boolean {
  return (
    closeEnough(a.input, b.input) &&
    closeEnough(a.output, b.output) &&
    closeEnough(a.cacheRead, b.cacheRead) &&
    closeEnough(a.cacheWrite, b.cacheWrite) &&
    closeEnough(a.total, b.total)
  );
}

function parseLegacyContributions(
  raw: unknown,
): { readonly id: string; readonly usage: SessionUsageTotals }[] | undefined {
  if (!isUnknownArray(raw) || raw.length === 0) {
    return undefined;
  }
  const items: { readonly id: string; readonly usage: SessionUsageTotals }[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item["id"] !== "string" || item["id"].trim().length === 0) {
      return undefined;
    }
    const usage = normalizeUsage(item["usage"]);
    if (usage === undefined) {
      return undefined;
    }
    items.push({ id: item["id"], usage });
  }
  return items;
}

function sumLegacyContributions(
  contributions: readonly { readonly id: string; readonly usage: SessionUsageTotals }[],
): SessionUsageTotals {
  let total: SessionUsageTotals | undefined;
  for (const { usage } of contributions) {
    total = total === undefined ? cloneUsage(usage) : addUsage(total, usage);
  }
  return (
    total ?? {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    }
  );
}

function recordChargedId(cache: ParentScanCache, contributionId: string): void {
  cache.chargedIds.add(contributionId);
  const sep = contributionId.indexOf(":");
  if (sep > 0) {
    cache.chargedSessions.add(contributionId.slice(0, sep));
  }
}

function observeLegacyToolResult(
  cache: ParentScanCache,
  message: Extract<SessionEntry, { type: "message" }>["message"],
): void {
  if (message.role !== "toolResult" || !LEGACY_TOOL_NAMES.has(message.toolName)) {
    return;
  }
  const messageUsage = normalizeUsage(message.usage);
  const details: unknown = message.details;
  if (messageUsage === undefined || !isRecord(details)) {
    return;
  }
  const rawContributions =
    details["agentUsage"] ??
    (isRecord(details["parentUsage"]) ? details["parentUsage"]["contributions"] : undefined);
  const contributions = parseLegacyContributions(rawContributions);
  if (contributions === undefined) {
    return;
  }
  const summed = sumLegacyContributions(contributions);
  if (sameTokens(messageUsage, summed) && sameCosts(messageUsage.cost, summed.cost)) {
    for (const contribution of contributions) {
      recordChargedId(cache, contribution.id);
    }
  }
}

function observeLegacyParentEntry(cache: ParentScanCache, entry: SessionEntry): void {
  if (entry.id.length > 0) {
    cache.parentEntryIds.add(entry.id);
  }
  if (Reflect.get(entry, "checkpoint") === true) {
    return;
  }
  if (entry.type === "usage") {
    const contributionId: unknown = Reflect.get(entry, "contributionId");
    if (
      typeof contributionId === "string" &&
      contributionId.startsWith(SUBAGENT_CONTRIBUTION_PREFIX)
    ) {
      const stripped = contributionId.slice(SUBAGENT_CONTRIBUTION_PREFIX.length);
      if (stripped.length > 0) {
        recordChargedId(cache, stripped);
      }
    }
    return;
  }
  if (entry.type === "message") {
    observeLegacyToolResult(cache, entry.message);
  }
}

export function scanParentContext(
  sessionManager: ExtensionContext["sessionManager"] | undefined,
  owner: string,
): ParentContext {
  if (sessionManager === undefined) {
    return EMPTY_PARENT_CONTEXT;
  }
  const entries = getDeferredEntries(sessionManager);
  let cache = parentScanCaches.get(sessionManager);
  const incremental =
    cache !== undefined &&
    cache.sessionId === owner &&
    entries.length >= cache.count &&
    (cache.count === 0 || entries[cache.count - 1]?.id === cache.lastId);
  if (!incremental || cache === undefined) {
    cache = {
      sessionId: owner,
      count: 0,
      lastId: undefined,
      parentEntryIds: new Set(),
      chargedIds: new Set(),
      chargedSessions: new Set(),
    };
    parentScanCaches.set(sessionManager, cache);
  }
  for (let i = cache.count; i < entries.length; i += 1) {
    const entry = entries[i];
    if (entry !== undefined) {
      observeLegacyParentEntry(cache, entry);
    }
  }
  cache.count = entries.length;
  cache.lastId = entries.at(-1)?.id;
  return cache;
}

/** Compact one-line rollup for `/agents` chrome (for example `$47.09 · 222.4M tok`). */
export function formatSessionUsageSummary(source: SessionUsageSource | undefined): string {
  if (source === undefined) {
    return "";
  }
  if (source.rows.length === 0) {
    return source.partial === true ? "usage partial" : "";
  }
  let totalCost = 0;
  let totalTokens = 0;
  for (const row of source.rows) {
    totalCost += row.usage.cost.total;
    totalTokens += row.usage.totalTokens;
  }
  const parts = [formatCompactUsd(totalCost), formatCompactTokens(totalTokens, "tok")].filter(
    (part) => part.length > 0,
  );
  if (parts.length === 0) {
    return source.partial === true ? "usage partial" : "";
  }
  const text = parts.join(" · ");
  return source.partial === true ? `~${text}` : text;
}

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

export const sessionUsageProjection: Projection = (keys) => {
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

export const forkLaunchProjection: Projection = (keys) =>
  keys.length === 0 ||
  (keys.length === 1 && (keys[0] === "context" || keys[0] === "forkParentEntryId"));

export const rootIdProjection: Projection = (keys) =>
  keys.length === 0 || (keys.length === 1 && keys[0] === "rootId");

export function headerStub(version: number | undefined): UnknownRecord {
  return version === undefined ? { type: "session" } : { type: "session", version };
}

export function parseSnapshotStat(snap: ConversationUsageSnapshot): JournalStat | undefined {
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

export function buildSnapshotRows(
  rows: ConversationUsageSnapshot["rows"],
): Map<string, SessionUsageRow> | undefined {
  const byModel = new Map<string, SessionUsageRow>();
  for (const row of rows) {
    const usage = normalizeUsage(row.usage);
    if (usage === undefined) {
      return undefined;
    }
    addRowToMap(byModel, { provider: row.provider, model: row.model, usage });
  }
  return byModel;
}

export function buildNote(
  runs: number,
  activeRuns: number,
  unreadable: number,
): string | undefined {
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

export function compareUsageRows(a: SessionUsageRow, b: SessionUsageRow): number {
  if (b.usage.cost.total !== a.usage.cost.total) {
    return b.usage.cost.total - a.usage.cost.total;
  }
  if (b.usage.totalTokens !== a.usage.totalTokens) {
    return b.usage.totalTokens - a.usage.totalTokens;
  }
  const providerCmp = a.provider.localeCompare(b.provider);
  return providerCmp !== 0 ? providerCmp : a.model.localeCompare(b.model);
}
