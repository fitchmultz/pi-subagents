import * as path from "node:path";
import * as fs from "node:fs";
import { compile } from "@earendil-works/pi-schema";
import { journalStamp, nativeAppend } from "../shared/native-journal.ts";
import { nativeProjection } from "../shared/journal-projections.ts";
import { scanJournal } from "../shared/journal-frames.ts";
import { assertValid } from "../shared/schema.ts";
import { isRecord, type UnknownRecord } from "../shared/unknown.ts";
import {
  contributionsSchema,
  resultSchema,
  type AccountingState,
  type Contribution,
  type Launch,
  type Result,
} from "./contracts.ts";
import { read, runDirectory, write } from "./storage.ts";

const contributionsValidator = compile(contributionsSchema);

/** Pending repair remains authoritative until its native terminal is published and validated. */
export function accountingState(result: Result | undefined): AccountingState {
  if (result?.accountingPending !== undefined) {
    return { kind: "pending", pending: result.accountingPending, error: result.accountingError };
  }
  const terminalEntryId = result?.terminalEntryId;
  if (result?.contributions !== undefined) {
    return { kind: "verified", contributions: result.contributions, terminalEntryId };
  }
  return result?.accountingError === undefined
    ? { kind: "unrecorded", terminalEntryId }
    : { kind: "unavailable", error: result.accountingError, terminalEntryId };
}

export function accountingFields(
  state: AccountingState,
): Pick<Result, "contributions" | "accountingPending" | "accountingError" | "terminalEntryId"> {
  const terminal =
    state.kind !== "pending" && state.terminalEntryId !== undefined
      ? { terminalEntryId: state.terminalEntryId }
      : {};
  switch (state.kind) {
    case "unrecorded":
      return terminal;
    case "verified":
      return { contributions: state.contributions, ...terminal };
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
  if (entry.checkpoint === true) {
    return;
  }
  const message = isRecord(entry.message) ? entry.message : entry;
  if (
    !["message", "usage", "compaction", "branch_summary"].some((type) => type === entry.type) ||
    (entry.type === "message" && !["assistant", "toolResult"].some((role) => role === message.role))
  ) {
    return;
  }
  if (message.usage === undefined) {
    return entry.type === "usage" || message.role === "assistant" ? "missing" : undefined;
  }
  const { role, provider, model, responseModel, usage } = message;
  return { role, provider, model, responseModel, usage };
}
function attribution(message: UnknownRecord, launch: Launch) {
  if (message.role === "toolResult") {
    return { provider: launch.provider, model: launch.model };
  }
  const model =
    message.role === "assistant" && typeof message.responseModel === "string"
      ? message.responseModel
      : message.model;
  return {
    provider:
      typeof message.provider === "string" && message.provider.trim().length > 0
        ? message.provider
        : launch.provider,
    model: typeof model === "string" && model.trim().length > 0 ? model : launch.model,
  };
}
interface Entry {
  readonly id: string;
  readonly billing: UnknownRecord | "missing" | undefined;
}
/** Accounting metadata of the validated LF-published journal records before `end`. */
interface Prefix {
  stat: fs.BigIntStats;
  end: number;
  header?: UnknownRecord;
  readonly entries: Entry[];
}
function identify(header: UnknownRecord, launch: Launch): void {
  if (header.type !== "session" || header.id !== launch.sessionId) {
    throw new Error("Foreign native usage journal identity.");
  }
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
  read(
    launch: Launch,
    baseline: ReadonlySet<string>,
    terminal?: string,
    trailingUsage: readonly string[] = [],
  ): Contribution[] {
    const values: unknown[] = [];
    const reachedBoundary = new Error("Native usage boundary reached.");
    const remainingUsage = new Set(trailingUsage);
    let pastAssistant = false;
    const charge = (entry: Entry): void => {
      // Bill the physical prefix through the reply, then only usage on the settled branch.
      const inCut = !pastAssistant || remainingUsage.delete(entry.id);
      const billed = inCut && !baseline.has(entry.id) ? entry.billing : undefined;
      if (billed === "missing") {
        throw new Error("Required native usage is unavailable.");
      }
      if (billed !== undefined) {
        values.push({
          id: `${launch.sessionId}:${entry.id}`,
          ...attribution(billed, launch),
          usage: billed.usage,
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
        scanJournal(
          fd,
          nativeProjection,
          ({ value, end }) => {
            if (prefix.header === undefined) {
              identify(value, launch);
              prefix.header = value;
              prefix.end = end;
              return;
            }
            if (typeof value.id !== "string" || typeof value.type !== "string") {
              throw new Error("Missing native usage entry identity.");
            }
            const entry = { id: value.id, billing: billing(value) };
            prefix.entries.push(entry);
            prefix.end = end;
            charge(entry);
          },
          { policy: "live", requireNewline: true, start: prefix.end },
        );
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
      return values;
    } finally {
      fs.closeSync(fd);
    }
  }
}
/** A fresh read for callers without an owner lifetime. */
export function childUsage(
  launch: Launch,
  baseline: ReadonlySet<string>,
  terminal?: string,
  trailingUsage?: readonly string[],
): Contribution[] {
  return new UsageIndex().read(launch, baseline, terminal, trailingUsage);
}
export function readCanonicalResult(base: string, launch: Launch): Result | undefined {
  const file = path.join(runDirectory(base, launch.id), "result.json");
  const result = read(file, resultSchema);
  if (result && (result.id !== launch.id || result.owner !== launch.owner)) {
    throw new Error("Foreign canonical result identity.");
  }
  return result;
}
export function readResult(base: string, launch: Launch): Result | undefined {
  const result = readCanonicalResult(base, launch);
  if (!result) {
    return;
  }
  const accounting = accountingState(result);
  if (accounting.kind !== "pending") {
    return result;
  }
  const { pending } = accounting;
  let contributions;
  try {
    contributions = childUsage(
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
      contributions,
    }),
  };
  write(path.join(runDirectory(base, launch.id), "result.json"), repaired);
  return repaired;
}
