import * as path from "node:path";
import * as fs from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { compile } from "@earendil-works/pi-schema";
import { journalStamp, nativeAppend } from "../shared/native-journal.ts";
import { nativeProjection } from "../shared/journal-projections.ts";
import { scanJournal } from "../shared/journal-frames.ts";
import { assertValid } from "../shared/schema.ts";
import { isRecord, type UnknownRecord } from "../shared/unknown.ts";
import { formatCompactUsd } from "../durable/usage-format.ts";
import {
  contributionsSchema,
  resultSchema,
  telemetrySchema,
  usageSchema,
  type AccountingState,
  type Contribution,
  type Launch,
  type Result,
  type RunTelemetry,
} from "./contracts.ts";
import { read, runDirectory, write, writeLiveSnapshot, type InventoryReader } from "./storage.ts";
import { DirectoryWatch } from "./wake.ts";

const contributionsValidator = compile(contributionsSchema);
const usageValidator = compile(usageSchema);
const emptyTelemetry: RunTelemetry = { turns: 0, compactions: 0, costUsd: 0 };

/** The final reply and the active branch entries that still belong to its run. */
export function settledReply(
  branch: readonly SessionEntry[],
  baseline: ReadonlySet<string>,
): { id: string; message: AssistantMessage; trailingUsage: string[] } | undefined {
  const index = branch.findLastIndex(
    (entry) =>
      !baseline.has(entry.id) && entry.type === "message" && entry.message.role === "assistant",
  );
  const terminal = branch[index];
  if (terminal?.type !== "message" || terminal.message.role !== "assistant") {
    return;
  }
  // Pi can compact or summarize a branch after a successful reply without starting another turn.
  const trailingUsage = branch
    .slice(index + 1)
    .flatMap((entry) =>
      entry.type === "usage" || entry.type === "compaction" || entry.type === "branch_summary"
        ? [entry.id]
        : [],
    );
  return { id: terminal.id, message: terminal.message, trailingUsage };
}

/** Pending repair remains authoritative until its native terminal is published and validated. */
export function accountingState(result: Result | undefined): AccountingState {
  if (result?.accountingPending !== undefined) {
    return { kind: "pending", pending: result.accountingPending, error: result.accountingError };
  }
  const terminalEntryId = result?.terminalEntryId;
  if (result?.contributions !== undefined) {
    return {
      kind: "verified",
      contributions: result.contributions,
      telemetry: result.telemetry,
      terminalEntryId,
    };
  }
  return result?.accountingError === undefined
    ? { kind: "unrecorded", terminalEntryId }
    : { kind: "unavailable", error: result.accountingError, terminalEntryId };
}

export function accountingFields(
  state: AccountingState,
): Pick<
  Result,
  "contributions" | "telemetry" | "accountingPending" | "accountingError" | "terminalEntryId"
> {
  const terminal =
    state.kind !== "pending" && state.terminalEntryId !== undefined
      ? { terminalEntryId: state.terminalEntryId }
      : {};
  switch (state.kind) {
    case "unrecorded":
      return terminal;
    case "verified":
      return {
        contributions: state.contributions,
        ...(state.telemetry === undefined ? {} : { telemetry: state.telemetry }),
        ...terminal,
      };
    case "pending":
      return {
        accountingPending: state.pending,
        ...(state.error === undefined ? {} : { accountingError: state.error }),
      };
    case "unavailable":
      return { accountingError: state.error, ...terminal };
  }
}

export function withoutContributions<T extends Pick<Result, "contributions">>(
  result: T,
): Omit<T, "contributions"> {
  const { contributions: _contributions, ...metadata } = result;
  return metadata;
}

/** Billing evidence of one native entry. Missing required usage is an error only outside a baseline. */
function billing(entry: UnknownRecord): UnknownRecord | "missing" | undefined {
  if (entry["checkpoint"] === true) {
    return;
  }
  const message = isRecord(entry["message"]) ? entry["message"] : entry;
  if (
    !["message", "usage", "compaction", "branch_summary"].some((type) => type === entry["type"]) ||
    (entry["type"] === "message" &&
      !["assistant", "toolResult"].some((role) => role === message["role"]))
  ) {
    return;
  }
  if (message["usage"] === undefined) {
    return entry["type"] === "usage" || message["role"] === "assistant" ? "missing" : undefined;
  }
  const { role, provider, model, responseModel, usage } = message;
  return { type: entry["type"], role, provider, model, responseModel, usage };
}
function nonBlankString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}
function attribution(message: UnknownRecord, launch: Launch) {
  if (message["role"] === "toolResult") {
    return { provider: launch.provider, model: launch.model };
  }
  const responseModel =
    message["role"] === "assistant" ? nonBlankString(message["responseModel"]) : undefined;
  return {
    provider: nonBlankString(message["provider"]) ?? launch.provider,
    model: responseModel ?? nonBlankString(message["model"]) ?? launch.model,
  };
}
interface Entry {
  readonly id: string;
  readonly billing: UnknownRecord | "missing" | undefined;
  readonly turn: boolean;
  readonly compaction: boolean;
}
/** Accounting metadata of the validated LF-published journal records before `end`. */
interface Prefix {
  stat: fs.BigIntStats;
  end: number;
  header?: UnknownRecord | undefined;
  readonly entries: Entry[];
}
function identify(header: UnknownRecord, launch: Launch): void {
  if (header["type"] !== "session" || header["id"] !== launch.sessionId) {
    throw new Error("Foreign native usage journal identity.");
  }
}
/** Per-run incremental live telemetry state over validated prefix entries. */
interface LiveAggregate {
  readonly prefix?: Prefix | undefined;
  readonly invalidBilling?: true;
  readonly count: number;
  readonly seen: Set<string>;
  readonly turns: number;
  readonly compactions: number;
  readonly costUsd: number;
}
function scanNewEntries(
  fd: number,
  initial: { readonly header?: UnknownRecord | undefined; readonly end: number },
  launch: Launch,
  callbacks: {
    readonly onHeader: (header: UnknownRecord, end: number) => void;
    readonly onEntry: (entry: Entry, end: number) => void;
  },
): void {
  let hasHeader = initial.header !== undefined;
  scanJournal(
    fd,
    (keys, root) =>
      keys[0] !== "content" &&
      keys[0] !== "details" &&
      keys[0] !== "summary" &&
      !(keys[0] === "message" && keys[1] === "content") &&
      nativeProjection(keys, root),
    ({ value, end }) => {
      if (!hasHeader) {
        identify(value, launch);
        hasHeader = true;
        callbacks.onHeader(value, end);
        return;
      }
      if (typeof value["id"] !== "string" || typeof value["type"] !== "string") {
        throw new Error("Missing native usage entry identity.");
      }
      const entry: Entry = {
        id: value["id"],
        billing: billing(value),
        turn:
          value["type"] === "message" &&
          isRecord(value["message"]) &&
          value["message"]["role"] === "assistant",
        compaction: value["type"] === "compaction",
      };
      callbacks.onEntry(entry, end);
    },
    { policy: "live", requireNewline: true, start: initial.end },
  );
}
function accumulateLive(
  entries: readonly Entry[],
  start: number,
  baseline: ReadonlySet<string>,
  seed: RunTelemetry,
  priorSeen: ReadonlySet<string>,
): { readonly telemetry: RunTelemetry; readonly added: readonly string[] } {
  let { turns, compactions, costUsd } = seed;
  const batchSeen = new Set<string>();
  for (let i = start; i < entries.length; i++) {
    const entry = entries[i];
    if (
      entry === undefined ||
      baseline.has(entry.id) ||
      priorSeen.has(entry.id) ||
      batchSeen.has(entry.id)
    ) {
      continue;
    }
    if (entry.billing === "missing") {
      throw new Error("Required native usage is unavailable.");
    }
    if (entry.billing !== undefined) {
      assertValid(usageValidator, entry.billing["usage"]);
      costUsd += entry.billing["usage"].cost.total;
    }
    batchSeen.add(entry.id);
    turns += Number(entry.turn);
    compactions += Number(entry.compaction);
  }
  return { telemetry: { turns, compactions, costUsd }, added: [...batchSeen] };
}
/** An unchanged or native v3 appended journal keeps its prefix; any other change rebuilds it. */
function reusable(cached: Prefix | undefined, stat: fs.BigIntStats): Prefix {
  return cached !== undefined &&
    (journalStamp(cached.stat) === journalStamp(stat) ||
      nativeAppend(cached.stat, stat, cached.header))
    ? cached
    : { stat, end: 0, entries: [] };
}
/**
 * Child usage of one physical native journal. A retained index parses only records after its last
 * accepted LF boundary. Baselines, required usage and attribution apply to each read.
 */
export class UsageIndex {
  private prefix?: Prefix | undefined;
  prefixView():
    | {
        readonly stat: fs.BigIntStats;
        readonly end: number;
        readonly header: UnknownRecord;
        readonly entries: readonly {
          readonly id: string;
          readonly billing: UnknownRecord | "missing" | undefined;
        }[];
      }
    | undefined {
    const prefix = this.prefix;
    if (prefix?.header === undefined) {
      return undefined;
    }
    return {
      stat: prefix.stat,
      end: prefix.end,
      header: prefix.header,
      entries: prefix.entries,
    };
  }
  read(
    launch: Launch,
    baseline: ReadonlySet<string>,
    terminal?: string,
    trailingUsage: readonly string[] = [],
  ): { contributions: Contribution[]; telemetry: RunTelemetry } {
    const values: unknown[] = [];
    let turns = 0;
    let compactions = 0;
    const reachedBoundary = new Error("Native usage boundary reached.");
    const remainingUsage = new Set(trailingUsage);
    const seen = new Set<string>();
    let pastAssistant = false;
    const charge = (entry: Entry): void => {
      // Count the physical prefix through the reply, then only selected settled branch entries.
      const inCut = !pastAssistant || remainingUsage.delete(entry.id);
      const duplicate = seen.has(entry.id);
      seen.add(entry.id);
      const current = !duplicate && inCut && !baseline.has(entry.id);
      if (current) {
        turns += Number(entry.turn);
        compactions += Number(entry.compaction);
      }
      const billed = current ? entry.billing : undefined;
      if (billed === "missing") {
        throw new Error("Required native usage is unavailable.");
      }
      if (billed !== undefined) {
        values.push({
          id: `${launch.sessionId}:${entry.id}`,
          ...attribution(billed, launch),
          usage: billed["usage"],
        });
      }
      pastAssistant ||= entry.id === terminal;
      if (pastAssistant && remainingUsage.size === 0) {
        throw reachedBoundary;
      }
    };
    const cached = this.prefix;
    // Only a completed read is retained.
    this.prefix = undefined;
    const fd = fs.openSync(launch.sessionFile, "r");
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const prefix = reusable(cached, stat);
      let ended = false;
      try {
        if (prefix.header !== undefined) {
          identify(prefix.header, launch);
        }
        for (const entry of prefix.entries) {
          charge(entry);
        }
        scanNewEntries(fd, prefix, launch, {
          onHeader(header, end) {
            prefix.header = header;
            prefix.end = end;
          },
          onEntry(entry, end) {
            prefix.entries.push(entry);
            prefix.end = end;
            charge(entry);
          },
        });
      } catch (error) {
        if (error !== reachedBoundary) {
          throw error;
        }
        ended = true;
      }
      if (journalStamp(fs.fstatSync(fd, { bigint: true })) !== journalStamp(stat)) {
        throw new Error("Native usage journal changed while reading.");
      }
      if (prefix.header === undefined || (terminal !== undefined && !ended)) {
        throw new Error("Native terminal or session identity is not LF-published.");
      }
      assertValid(contributionsValidator, values);
      prefix.stat = stat;
      this.prefix = prefix;
      return {
        contributions: values,
        telemetry: {
          turns,
          compactions,
          costUsd: values.reduce((cost, entry) => cost + entry.usage.cost.total, 0),
        },
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Incrementally advance live telemetry over newly appended entries without rebuilding the billing ledger. */
  private syncLive(
    launch: Launch,
    baseline: ReadonlySet<string>,
    live: LiveAggregate,
  ): LiveAggregate {
    const cached = this.prefix;
    this.prefix = undefined;
    const fd = fs.openSync(launch.sessionFile, "r");
    try {
      const stat = fs.fstatSync(fd, { bigint: true });
      const prefix = reusable(cached, stat);
      if (prefix.header !== undefined) {
        identify(prefix.header, launch);
      }
      scanNewEntries(fd, prefix, launch, {
        onHeader(header, end) {
          prefix.header = header;
          prefix.end = end;
        },
        onEntry(entry, end) {
          prefix.entries.push(entry);
          prefix.end = end;
        },
      });
      if (journalStamp(fs.fstatSync(fd, { bigint: true })) !== journalStamp(stat)) {
        throw new Error("Native usage journal changed while reading.");
      }
      if (prefix.header === undefined) {
        throw new Error("Native terminal or session identity is not LF-published.");
      }
      // A structurally valid prefix is still reusable when this run cannot bill
      // one of its records. Receipt validation remains independent.
      prefix.stat = stat;
      this.prefix = prefix;
      const samePrefix = live.prefix === prefix;
      if (samePrefix && live.invalidBilling === true) {
        return live;
      }
      const start = samePrefix ? live.count : 0;
      const seen = samePrefix ? live.seen : new Set<string>();
      let batch;
      try {
        batch = accumulateLive(
          prefix.entries,
          start,
          baseline,
          samePrefix ? live : emptyTelemetry,
          seen,
        );
      } catch {
        // New appends cannot repair an already published invalid usage record.
        // Preserve the last displayed telemetry until the generation changes.
        return { ...live, prefix, invalidBilling: true };
      }
      const { telemetry, added } = batch;
      for (const id of added) {
        seen.add(id);
      }
      return { prefix, count: prefix.entries.length, seen, ...telemetry };
    } finally {
      fs.closeSync(fd);
    }
  }

  /** Publish a small live snapshot from the same incremental index used at settlement. */
  watch(
    base: string,
    launch: Launch,
    baseline: ReadonlySet<string>,
  ): { refresh: () => void; close: () => void } {
    const file = telemetryFile(base, launch);
    let live: LiveAggregate = { count: 0, seen: new Set(), turns: 0, compactions: 0, costUsd: 0 };
    let last: RunTelemetry | undefined;
    let stamp: string | undefined;
    const publish = (telemetry: RunTelemetry): void => {
      if (
        last?.turns !== telemetry.turns ||
        last.compactions !== telemetry.compactions ||
        last.costUsd !== telemetry.costUsd
      ) {
        writeLiveSnapshot(file, telemetry);
        last = telemetry;
      }
    };
    const refresh = (): void => {
      try {
        const stat = fs.statSync(launch.sessionFile, { bigint: true, throwIfNoEntry: false });
        if (stat === undefined) {
          return;
        }
        const next = journalStamp(stat);
        if (stamp === next) {
          return;
        }
        live = this.syncLive(launch, baseline, live);
        if (live.invalidBilling !== true) {
          const { turns, compactions, costUsd } = live;
          publish({ turns, compactions, costUsd });
        }
        stamp = next;
      } catch {
        // Passive telemetry must not change execution or settled accounting.
      }
    };
    const sessionFile = path.resolve(launch.sessionFile);
    const sessionName = path.basename(sessionFile);
    const watcher = new DirectoryWatch(
      path.dirname(sessionFile),
      (name) => name === null || name === sessionName,
      refresh,
      { targets: new Set([sessionFile]) },
    );
    try {
      watcher.ensure();
      publish(emptyTelemetry);
    } catch {
      // Settlement still reads the journal if filesystem watch is unavailable.
    }
    return { refresh, close: () => watcher.close() };
  }
}
function telemetryFile(base: string, launch: Launch): string {
  return path.join(runDirectory(base, launch.id), "telemetry.json");
}

export function runTelemetry(
  base: string,
  launch: Launch,
  result: Result | undefined,
  load: InventoryReader["metadata"] = read,
): RunTelemetry | undefined {
  if (result !== undefined) {
    return result.telemetry;
  }
  try {
    return load(telemetryFile(base, launch), telemetrySchema);
  } catch {
    return undefined;
  }
}

export function telemetryText(telemetry: RunTelemetry): string {
  const { turns, compactions, costUsd } = telemetry;
  const formatted = formatCompactUsd(costUsd);
  const cost = formatted === "" ? "$0.00" : formatted;
  return `${turns} ${turns === 1 ? "turn" : "turns"}, ${compactions} ${compactions === 1 ? "compaction" : "compactions"}, ${cost}`;
}
export function readCanonicalResult(base: string, launch: Launch): Result | undefined {
  const file = path.join(runDirectory(base, launch.id), "result.json");
  const result = read(file, resultSchema);
  if (result && (result.id !== launch.id || result.owner !== launch.owner)) {
    throw new Error("Foreign canonical result identity.");
  }
  return result;
}
export function readResult(
  base: string,
  launch: Launch,
  canonical: Result | undefined = readCanonicalResult(base, launch),
): Result | undefined {
  const result = canonical;
  if (!result) {
    return;
  }
  const accounting = accountingState(result);
  if (accounting.kind !== "pending") {
    return result;
  }
  const { pending } = accounting;
  let usage;
  try {
    usage = new UsageIndex().read(
      launch,
      new Set(pending.baseline),
      pending.terminalCandidate,
      pending.trailingUsage,
    );
  } catch {
    // Execution and output remain canonical while native billing publication is incomplete.
    return result;
  }
  const { accountingPending: _pending, accountingError: _error, ...execution } = result;
  const repaired = {
    ...execution,
    ...accountingFields({
      kind: "verified",
      terminalEntryId: pending.terminalCandidate,
      ...usage,
    }),
  };
  write(path.join(runDirectory(base, launch.id), "result.json"), repaired);
  return repaired;
}
