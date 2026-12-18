import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readOutputPage } from "../shared/output-page.ts";
import { isRecord } from "../shared/unknown.ts";

type WatcherSession = Pick<
  ExtensionContext["sessionManager"],
  "getSessionDir" | "getSessionFile" | "getSessionId"
>;

const JOB_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const WATCHER_COMMAND =
  /^(?:\s*(?:\S*\/)?node\s+)?["']?(?:[^\s"']*\/)?watch-(?:pr|run)\.mjs["']?(?:\s|$)/u;
const COMPLETED_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "unknown"]);
const VERDICT_HEADER =
  /^(?:READY|MERGED|BLOCKED|PASSED|FAILED|SETTLED|CANCELLED|UNKNOWN|TIMEOUT|PENDING)(?:: [^\r\n]*)?\r?\n(?:pr|run): https:\/\/[^\s]+\r?\n(?:workflow: [^\r\n]*\r?\n)?commit: [\da-f]{40}(?: [^\r\n]*)?(?:\r?\n|$)/gmu;
const VERDICT_SUMMARY =
  /^(?: {2}\S|(?:checks on [\da-f]+|expected checks|reviewers|unresolved review threads|unaddressed PR comments|merge|jobs):)/u;
// watch-pr and watch-run bound the terminal block to 2048 bytes. Keep an extra
// byte so that a verdict at the very start of the block has a line boundary.
const VERDICT_TAIL_BYTES = 2049;

export interface WatcherJob {
  readonly id: string;
  readonly command: string;
  readonly logFile: string;
  readonly cwd: string | undefined;
  readonly outputTail: string | undefined;
  readonly finishedAt: string | undefined;
}

export function watcherJob(details: unknown): WatcherJob | undefined {
  if (
    !isRecord(details) ||
    typeof details.id !== "string" ||
    !JOB_ID.test(details.id) ||
    typeof details.command !== "string" ||
    !WATCHER_COMMAND.test(details.command) ||
    typeof details.logFile !== "string"
  ) {
    return undefined;
  }
  return {
    id: details.id,
    command: details.command,
    logFile: details.logFile,
    cwd: typeof details.cwd === "string" ? details.cwd : undefined,
    outputTail: typeof details.outputTail === "string" ? details.outputTail : undefined,
    finishedAt: typeof details.finishedAt === "string" ? details.finishedAt : undefined,
  };
}

export interface WatcherCompletion {
  readonly id: string;
  readonly status: string;
  readonly logFile: string;
  readonly exitCode: number | undefined;
  readonly commandPreview: string;
  readonly outputTail: string;
}

function parseJobLine(line: string): Omit<WatcherCompletion, "outputTail"> | undefined {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return undefined;
  }
  if (
    !isRecord(record) ||
    typeof record.id !== "string" ||
    !JOB_ID.test(record.id) ||
    typeof record.logFile !== "string" ||
    typeof record.commandPreview !== "string" ||
    typeof record.status !== "string" ||
    !COMPLETED_STATUSES.has(record.status)
  ) {
    return undefined;
  }
  return {
    id: record.id,
    status: record.status,
    logFile: record.logFile,
    commandPreview: record.commandPreview,
    exitCode: typeof record.exitCode === "number" ? record.exitCode : undefined,
  };
}

/** Fitch Pi's notice carries native IDs in details and one JSON header per job in content. */
export function watcherCompletions(details: unknown, content: string): WatcherCompletion[] {
  if (!isRecord(details) || !Array.isArray(details.jobIds)) {
    return [];
  }
  const completions: WatcherCompletion[] = [];
  for (const block of content.split(/\n(?=\{"id":)/u).slice(1)) {
    const [header = "", ...lines] = block.split("\n");
    const record = parseJobLine(header);
    if (record === undefined || !details.jobIds.includes(record.id)) {
      continue;
    }
    completions.push({ ...record, outputTail: lines.join("\n") });
  }
  return completions;
}

export function isWatcherReceiptCall(call: ToolCall): boolean {
  return (
    call.name === "background_command" &&
    (call.arguments.action === "start" || call.arguments.action === "status")
  );
}

function archivedReceipt(
  message: { readonly toolName: string; readonly isError: boolean; readonly details?: unknown },
  jobId: string,
): WatcherJob | undefined {
  if (
    message.toolName === "background_command" &&
    !message.isError &&
    isRecord(message.details) &&
    message.details.id === jobId
  ) {
    return watcherJob(message.details);
  }
  return undefined;
}

function matchReceiptCall(
  content: AssistantMessage["content"],
  receipts: ReadonlyMap<string, WatcherJob>,
): WatcherJob | undefined {
  for (const call of content) {
    if (call.type === "toolCall" && isWatcherReceiptCall(call)) {
      const receipt = receipts.get(call.id);
      if (receipt !== undefined) {
        return receipt;
      }
    }
  }
  return undefined;
}

/** Recover only watcher identity, never old tool output, from before a kept completion. */
export function findArchivedWatcher(
  branch: readonly SessionEntry[],
  completionEntry: string,
  jobId: string,
): WatcherJob | undefined {
  const end = branch.findIndex(({ id }) => id === completionEntry);
  const edited = new Set(
    branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])),
  );
  const receipts = new Map<string, WatcherJob>();
  for (let i = end - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "message" || edited.has(entry.id)) {
      continue;
    }
    const { message } = entry;
    if (message.role === "toolResult") {
      const receipt = archivedReceipt(message, jobId);
      if (receipt !== undefined) {
        receipts.set(message.toolCallId, receipt);
      }
    } else if (message.role === "assistant") {
      const receipt = matchReceiptCall(message.content, receipts);
      if (receipt !== undefined) {
        return receipt;
      }
    }
  }
  return undefined;
}

export function watcherVerdict(output: string): string | undefined {
  const tail = output.slice(-VERDICT_TAIL_BYTES);
  const last = Array.from(tail.matchAll(VERDICT_HEADER)).at(-1);
  if (last === undefined) {
    return undefined;
  }
  const [header] = last;
  const lines = [header.trimEnd()];
  for (const line of tail.slice(last.index + header.length).split(/\r?\n/u)) {
    if (!VERDICT_SUMMARY.test(line)) {
      break;
    }
    lines.push(line);
  }
  return lines.join("\n");
}

/** Never open the path supplied by a journal message: derive it from active session ownership. */
export function readWatcherVerdict(
  session: WatcherSession,
  { id, logFile }: Pick<WatcherCompletion, "id" | "logFile">,
  receiptLogFile: string,
): { readonly text: string; readonly writtenAt: number } | undefined {
  const sessionId = session.getSessionId();
  if (!JOB_ID.test(sessionId)) {
    return undefined;
  }
  const parts = ["background-commands", sessionId, id, "output.log"];
  const sessionFile = session.getSessionFile();
  const sessionDir =
    sessionFile !== undefined ? path.dirname(sessionFile) : session.getSessionDir();
  const expected = path.resolve(sessionDir, ...parts);
  if (logFile !== expected || receiptLogFile !== expected) {
    return undefined;
  }
  try {
    const canonical = path.join(fs.realpathSync(sessionDir), ...parts);
    if (fs.realpathSync(expected) !== canonical) {
      return undefined;
    }
    const metadata = fs.lstatSync(canonical);
    if (!metadata.isFile()) {
      return undefined;
    }
    const text = watcherVerdict(readOutputPage(canonical, { length: VERDICT_TAIL_BYTES }).text);
    return text === undefined ? undefined : { text, writtenAt: Math.floor(metadata.mtimeMs) };
  } catch {
    // Pi can prune acknowledged logs; a successful exit alone is not a verdict.
    return undefined;
  }
}
