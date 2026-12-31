import type {
  CompactionEntry,
  ExtensionAPI,
  ExtensionContext,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord, isUnknownArray, recordAt } from "../shared/unknown.ts";
import { completionDisposition, type CompletionDisposition } from "./completion-disposition.ts";
import { ownedCompletion } from "./receipts.ts";
import { resolveRunPrefix } from "./storage.ts";
import type { RunsInput } from "./tool-schemas.ts";

export const REPORT_VERSION = 1;
const HANDLED = "agent-results-handled";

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

function removedMessages(chain: readonly SessionEntry[]): Set<string> {
  const removed = new Set<string>();
  for (const entry of chain) {
    if (entry.type === "context_edit") {
      if (entry.replacement === null) {
        removed.add(entry.targetId);
      } else {
        removed.delete(entry.targetId);
      }
    }
  }
  return removed;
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

// Keep handled keys for idempotent retries and prefix disambiguation. Direct and nested
// calls append the same journal entry, so there's no need to interpret tool transcripts.
export function branchReports(manager: ExtensionContext["sessionManager"]): BranchReports {
  const owner = manager.getSessionId();
  const branch = getDeferredBranch(manager);
  const chain = branch.slice(branch.findLastIndex(resetsReports) + 1);
  const removed = removedMessages(chain);
  const reports = new Map<string, ChildReport | undefined>();
  for (const entry of chain) {
    if (entry.type === "custom" && entry.customType === HANDLED) {
      applyDecision(reports, owner, entry.data);
    } else if (
      entry.type === "custom_message" &&
      entry.customType === "agent-completion" &&
      entry.display &&
      !removed.has(entry.id)
    ) {
      const report = readReport(entry.details, owner);
      if (report !== undefined && !handled(reports, report.id)) {
        reports.set(report.id, report);
      }
    }
  }
  return reports;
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
