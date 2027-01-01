import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  calculateContextTokens,
  type CompactionEntry,
  type ExtensionAPI,
  type ExtensionContext,
  type SessionCompactEvent,
  type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { isExplicitCompactionDetails } from "../pi-intercom/lifecycle.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord, isUnknownArray, recordAt } from "../shared/unknown.ts";
import { completionDisposition, type CompletionDisposition } from "./completion-disposition.ts";
import { ownedCompletion } from "./receipts.ts";
import { resolveRunPrefix } from "./storage.ts";
import type { RunsInput } from "./tool-schemas.ts";

export const REPORT_VERSION = 1;
const HANDLED = "agent-results-handled";
const FIRST_REPORTS = "agent-results-first-after-compact";

/** An aborted or failed turn can be journaled before any provider request. */
export function confirmsReportConsumption(message: AgentMessage): boolean {
  return (
    message.role === "assistant" &&
    message.stopReason !== "aborted" &&
    message.stopReason !== "error" &&
    calculateContextTokens(message.usage) > 0
  );
}

/** Truncate to at most `maxUnits` UTF-16 code units without leaving a trailing lone high surrogate. */
export function safePrefix(value: string, maxUnits: number): string {
  if (value.length <= maxUnits) {
    return value;
  }
  let end = Math.max(0, maxUnits);
  if (end > 0) {
    const last = value.charCodeAt(end - 1);
    if (last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
  }
  return value.slice(0, end);
}

export type BranchReports = ReadonlyMap<string, ChildReport | undefined>;
interface ChildReport {
  readonly id: string;
  readonly status: CompletionDisposition;
  readonly name?: string;
}

// Mirror Posthorse's chainsAncestry contract without loading another extension.
export function posthorseRecoveryReason({
  details,
  summary,
}: CompactionEntry): "threshold" | "overflow" | "rollover" | undefined {
  if (
    !isRecord(details) ||
    details["posthorse"] !== 1 ||
    !summary.trimStart().startsWith("Automatic context rollover recovery record.")
  ) {
    return;
  }
  switch (details["reason"]) {
    case "threshold":
    case "overflow":
    case "rollover":
      return details["reason"];
    default:
      return;
  }
}

function resetsReports(entry: SessionEntry): boolean {
  return entry.type === "compaction" && posthorseRecoveryReason(entry) === undefined;
}

function readReport(details: unknown, owner: string): ChildReport | undefined {
  if (
    !ownedCompletion(details, owner) ||
    details["reportVersion"] !== REPORT_VERSION ||
    details.id.length === 0
  ) {
    return;
  }
  const status =
    details["status"] === "interrupted"
      ? "interrupted"
      : completionDisposition(recordAt(details, "result")?.["status"]);
  if (status === undefined) {
    return;
  }
  return {
    id: details.id,
    status,
    ...(typeof details["name"] === "string" ? { name: safePrefix(details["name"], 256) } : {}),
  };
}

function handled(reports: BranchReports, id: string): boolean {
  return reports.has(id) && reports.get(id) === undefined;
}

function applyDecision(
  reports: Map<string, ChildReport | undefined>,
  owner: string,
  data: unknown,
): void {
  if (!isRecord(data) || data["owner"] !== owner || !isUnknownArray(data["ids"])) {
    return;
  }
  for (const id of data["ids"]) {
    if (typeof id === "string" && (reports.has(id) || data["continued"] === true)) {
      reports.set(id, undefined);
    }
  }
}

type ReportManager = ExtensionContext["sessionManager"];

function reportInEntry(
  entry: SessionEntry | undefined,
  owner: string,
  removed?: ReadonlySet<string>,
): ChildReport | undefined {
  if (
    entry?.type === "custom_message" &&
    entry.customType === "agent-completion" &&
    entry.display &&
    removed?.has(entry.id) !== true
  ) {
    return readReport(entry.details, owner);
  }
  return undefined;
}

function carriedReports(
  manager: ReportManager,
  owner: string,
  removed: ReadonlySet<string>,
  refs: unknown,
): Map<string, ChildReport | undefined> {
  const reports = new Map<string, ChildReport | undefined>();
  if (isUnknownArray(refs)) {
    for (const ref of refs) {
      if (!isRecord(ref) || typeof ref["entryId"] !== "string") {
        continue;
      }
      const report = reportInEntry(manager.getEntry(ref["entryId"]), owner, removed);
      if (report !== undefined) {
        reports.set(report.id, ref["handled"] === true ? undefined : report);
      }
    }
  }
  return reports;
}

// Keep handled keys for idempotent retries and prefix disambiguation. Direct and nested
// calls append the same journal entry, so there's no need to interpret tool transcripts.
function readBranchReports(manager: ReportManager, branch: readonly SessionEntry[]): BranchReports {
  const owner = manager.getSessionId();
  const boundary = branch.findLastIndex(resetsReports);
  const chain = branch.slice(boundary + 1);
  const removed = new Set<string>();
  let carry: unknown;
  for (const entry of chain) {
    if (entry.type === "context_edit") {
      if (entry.replacement === null) {
        removed.add(entry.targetId);
      } else {
        removed.delete(entry.targetId);
      }
    } else if (
      entry.type === "custom" &&
      entry.customType === FIRST_REPORTS &&
      isRecord(entry.data) &&
      boundary >= 0 &&
      entry.data["compactionId"] === branch[boundary]?.id
    ) {
      carry = entry.data["reports"];
    }
  }
  const reports = carriedReports(manager, owner, removed, carry);
  for (const entry of chain) {
    if (entry.type === "custom" && entry.customType === HANDLED) {
      applyDecision(reports, owner, entry.data);
    } else {
      const report = reportInEntry(entry, owner, removed);
      if (report !== undefined && !handled(reports, report.id)) {
        reports.set(report.id, report);
      }
    }
  }
  return reports;
}

export function branchReports(manager: ReportManager): BranchReports {
  return readBranchReports(manager, getDeferredBranch(manager));
}

export function retainFirstReports(
  pi: ExtensionAPI,
  manager: ReportManager,
  event: SessionCompactEvent,
): void {
  // The trigger isn't in either journal format. Use the committed branch entry,
  // since official Pi can return an older event entry with the same summary.
  if (event.reason !== "threshold") {
    return;
  }
  const branch = getDeferredBranch(manager);
  const boundary = branch.findLastIndex((entry) => entry.type === "compaction");
  const compaction = branch[boundary];
  if (
    compaction?.type !== "compaction" ||
    !resetsReports(compaction) ||
    isExplicitCompactionDetails(compaction.details) ||
    compaction.firstKeptEntryId === compaction.id
  ) {
    return;
  }
  // Use the raw assistant boundary even when the cut removed it from the model's context.
  const owner = manager.getSessionId();
  const pending = new Map<string, string>();
  for (let index = boundary - 1; index >= 0; index -= 1) {
    const entry = branch[index];
    if (entry === undefined) {
      break;
    }
    if (entry.type === "message" && confirmsReportConsumption(entry.message)) {
      break;
    }
    const report = reportInEntry(entry, owner);
    if (report !== undefined) {
      pending.set(entry.id, report.id);
    }
    if (entry.id === compaction.firstKeptEntryId) {
      break;
    }
  }
  if (pending.size === 0) {
    return;
  }
  const previous = readBranchReports(manager, branch.slice(0, boundary));
  const retained = manager.buildSessionProjection().entries.flatMap(({ sourceEntry, messages }) => {
    const id = pending.get(sourceEntry.id);
    return id !== undefined && messages.length > 0 && previous.has(id)
      ? [{ entryId: sourceEntry.id, ...(handled(previous, id) ? { handled: true } : {}) }]
      : [];
  });
  if (retained.length > 0) {
    pi.appendEntry(FIRST_REPORTS, { compactionId: compaction.id, reports: retained });
  }
}

function resolveReportId(reports: BranchReports, id: string): string {
  if (reports.has(id)) {
    return id;
  }
  const match = resolveRunPrefix(id, () => [...reports.keys()]);
  if (match !== undefined) {
    return match;
  }
  throw new Error(
    `No matching child report on this branch for ${JSON.stringify(id)}. Use agent_runs unhandled.`,
  );
}

export function resolveReportIds(
  reports: BranchReports,
  { id, ids }: Pick<RunsInput, "id" | "ids">,
): string[] {
  const requested = id === undefined ? ids : [id];
  if (
    requested === undefined ||
    requested.length === 0 ||
    (id !== undefined && ids !== undefined)
  ) {
    throw new Error("Pass id or ids to mark reviewed reports handled.");
  }
  return [...new Set(requested.map((value) => resolveReportId(reports, value)))];
}

export function markHandled(
  pi: ExtensionAPI,
  owner: string,
  reports: BranchReports,
  requested: readonly string[],
): void {
  // Manual decisions resolve existing reports. A continuation can precede its queued notice.
  const ids = requested.filter((id) => !handled(reports, id));
  if (ids.length > 0) {
    const continued = ids.some((id) => !reports.has(id));
    pi.appendEntry(HANDLED, { owner, ids, ...(continued ? { continued } : {}) });
  }
}
