import type { ToolCall } from "@earendil-works/pi-ai";
import type {
  CustomMessageEntry,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { normalizeSessionInfo } from "../pi-intercom/types.ts";
import { safeLabel } from "../pi-intercom/validation.ts";
import { isRecord } from "../shared/unknown.ts";
import {
  findArchivedWatcher,
  isWatcherReceiptCall,
  readWatcherVerdict,
  watcherCompletions,
  watcherJob,
  watcherVerdict,
  type WatcherCompletion,
  type WatcherJob,
} from "./overseer-watcher-evidence.ts";

const TOOL_NAMES = new Set(["bash", "read", "background_command", "agent_runs", "codemode"]);
const CHECK_COMMAND =
  /\b(?:watch-(?:pr|run)\.mjs|pr-threads\.mjs|pr\s+(?:view|checks|create|merge)|run\s+(?:view|watch))\b/u;
// Keep a recent window of each kind so routine reads cannot crowd out check results.
const MAX_RECORDS_PER_KIND = 12;
const MAX_RESULT_CHARS = 1600;
const MAX_TARGET_CHARS = 520;

interface Observation {
  readonly order: number;
  readonly render: () => string | undefined;
}

interface ParentEvidence {
  readonly verification: readonly string[];
  readonly peers: readonly string[];
}

type ParentSession = Pick<
  ExtensionContext["sessionManager"],
  "buildSessionProjection" | "getBranch" | "getSessionDir" | "getSessionId"
>;
type ProjectedMessage = ProjectedSessionEntry["messages"][number];
type ToolResult = Extract<ProjectedMessage, { role: "toolResult" }>;

function excerpt(text: string, max = MAX_RESULT_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length <= max
    ? trimmed
    : `${trimmed.slice(0, Math.floor(max * 0.7))}\n… [excerpt] …\n${trimmed.slice(-Math.floor(max * 0.25))}`;
}

function textContent(content: CustomMessageEntry["content"]): string {
  return typeof content === "string"
    ? content
    : content.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n");
}

function observation(
  entry: { id: string; timestamp: string },
  source: string,
  body: string,
): string {
  return `- ${entry.timestamp} [entry ${entry.id}] ${source}\n  ${body.replaceAll("\n", "\n  ")}`;
}

function watcherSource(
  { id, status, exitCode }: WatcherCompletion,
  command: string,
  cwd?: string,
): string {
  const launch = excerpt(command, MAX_TARGET_CHARS).replace(/\s+/gu, " ");
  const worktree = cwd === undefined ? "" : `; cwd=${excerpt(cwd, MAX_TARGET_CHARS)}`;
  return `background-command-complete job=${id} status=${status} exitCode=${exitCode ?? "unknown"}; watcher launch=${launch}${worktree}`;
}

function remember<T>(rows: T[], value: T): void {
  if (rows.length === MAX_RECORDS_PER_KIND) {
    rows.shift();
  }
  rows.push(value);
}

function summarizeCall({ name, arguments: args }: ToolCall): string {
  const parts = [args.action, args.cwd, args.id, args.path, args.command, args.code];
  const target = parts.filter((part): part is string => typeof part === "string").join(" ");
  return `${name} ${excerpt(target, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`.trimEnd();
}

function childReport(entry: CustomMessageEntry): string | undefined {
  const details: unknown = entry.details;
  if (!isRecord(details) || typeof details.id !== "string" || !isRecord(details.result)) {
    return undefined;
  }
  const status = details.result.status;
  if (status !== "completed" && status !== "failed" && status !== "stopped") {
    return undefined;
  }
  const endedAt = details.endedAt ?? details.result.endedAt;
  const ended =
    typeof endedAt === "number" && Number.isFinite(endedAt) ? `; endedAt epoch ms=${endedAt}` : "";
  return observation(
    entry,
    `agent-completion (child-reported; id=${excerpt(details.id, MAX_TARGET_CHARS)}; status=${status}${ended})`,
    excerpt(textContent(entry.content)),
  );
}

function peerReport(entry: CustomMessageEntry): string | undefined {
  const details: unknown = entry.details;
  if (!isRecord(details) || typeof details.bodyText !== "string") {
    return undefined;
  }
  const from = normalizeSessionInfo(details.from);
  if (from === null || !safeLabel(from.id)) {
    return undefined;
  }
  const label = from.name === undefined ? from.id : `${from.name} (${from.id})`;
  return observation(
    entry,
    `intercom_message from ${excerpt(label, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`,
    excerpt(details.bodyText),
  );
}

class EvidenceCollector {
  private readonly calls = new Map<string, ToolCall>();
  private readonly jobs = new Map<string, WatcherJob>();
  private readonly inlineVerdicts = new Set<string>();
  private readonly checks: Observation[] = [];
  private readonly other: Observation[] = [];
  private readonly peers: string[] = [];
  private readonly session: ParentSession;
  private compacted = false;
  private branch: ReturnType<ParentSession["getBranch"]> | undefined;
  private order = 0;

  constructor(session: ParentSession) {
    this.session = session;
  }

  capture(): ParentEvidence {
    for (const { sourceEntry, messages } of this.session.buildSessionProjection().entries) {
      this.order += 1;
      const [message] = messages;
      if (sourceEntry.type === "message" && message !== undefined) {
        this.visitMessage(sourceEntry, message);
      } else if (
        sourceEntry.type === "custom_message" &&
        message?.role === "custom" &&
        message.content === sourceEntry.content
      ) {
        this.visitCustom(sourceEntry);
      } else if (sourceEntry.type === "compaction") {
        this.compacted = true;
      }
    }
    // Keep a window of each kind, then budget across both in observation order.
    const verification = [...this.checks, ...this.other]
      .sort((a, b) => b.order - a.order)
      .flatMap(({ render }) => {
        const row = render();
        return row === undefined ? [] : [row];
      });
    return { verification, peers: this.peers.toReversed() };
  }

  private rememberObservation(rows: Observation[], render: Observation["render"]): void {
    remember(rows, { order: this.order, render });
  }

  private visitMessage(entry: SessionMessageEntry, message: ProjectedMessage): void {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && TOOL_NAMES.has(block.name)) {
          this.calls.set(block.id, block);
        }
      }
      return;
    }
    if (message.role === "toolResult") {
      this.visitToolResult(entry, message);
    }
  }

  private visitToolResult(entry: SessionMessageEntry, message: ToolResult): void {
    const call = this.calls.get(message.toolCallId);
    if (call?.name !== message.toolName) {
      return;
    }
    this.calls.delete(message.toolCallId);
    const target = summarizeCall(call);
    const { verdict, job } =
      message.isError || message !== entry.message ? {} : this.inlineWatcher(call, message);
    const isCheck = verdict !== undefined || job !== undefined || CHECK_COMMAND.test(target);
    const rows = isCheck ? this.checks : this.other;
    const cwd = job?.cwd === undefined ? "" : `; watcher cwd=${excerpt(job.cwd, MAX_TARGET_CHARS)}`;
    this.rememberObservation(rows, () =>
      observation(
        entry,
        `${target} (isError=${message.isError})${cwd}`,
        verdict ?? excerpt(textContent(message.content)),
      ),
    );
  }

  private inlineWatcher(
    call: ToolCall,
    message: ToolResult,
  ): {
    readonly job?: WatcherJob | undefined;
    readonly verdict?: string | undefined;
  } {
    if (call.name === "read" && typeof call.arguments.path === "string") {
      const file = call.arguments.path;
      return file.endsWith("/output.log")
        ? { verdict: this.inlineVerdict(file, textContent(message.content)) }
        : {};
    }
    if (!isWatcherReceiptCall(call)) {
      return {};
    }
    const job = watcherJob(message.details);
    if (job === undefined) {
      return {};
    }
    this.jobs.set(job.id, job);
    return { job, verdict: this.inlineVerdict(job.logFile, job.outputTail ?? "") };
  }

  private inlineVerdict(logFile: string, text: string): string | undefined {
    const verdict = watcherVerdict(text);
    if (verdict !== undefined) {
      this.inlineVerdicts.add(logFile);
    }
    return verdict;
  }

  private visitCustom(entry: CustomMessageEntry): void {
    if (entry.customType === "agent-completion") {
      const report = childReport(entry);
      if (report !== undefined) {
        this.rememberObservation(this.other, () => report);
      }
    } else if (entry.customType === "intercom_message") {
      const report = peerReport(entry);
      if (report !== undefined) {
        remember(this.peers, report);
      }
    } else if (entry.customType === "background-command-complete") {
      for (const completion of watcherCompletions(entry.details, textContent(entry.content))) {
        const keptReceipt = this.jobs.get(completion.id);
        if (keptReceipt === undefined && !this.compacted) {
          continue;
        }
        this.rememberObservation(this.checks, () =>
          this.renderCompletion(entry, completion, keptReceipt),
        );
      }
    }
  }

  private renderCompletion(
    entry: CustomMessageEntry,
    completion: WatcherCompletion,
    keptReceipt: WatcherJob | undefined,
  ): string | undefined {
    const { id, status } = completion;
    const job = keptReceipt ?? this.archivedWatcher(entry.id, id);
    if (job === undefined) {
      return undefined;
    }
    const hasInlineVerdict = this.inlineVerdicts.has(job.logFile);
    if (hasInlineVerdict && status === "succeeded") {
      return undefined;
    }
    let verdict = watcherVerdict(completion.outputTail);
    if (verdict === undefined && !hasInlineVerdict) {
      verdict = readWatcherVerdict(this.session, completion, job.logFile);
    }
    return observation(
      entry,
      watcherSource(completion, keptReceipt?.command ?? completion.commandPreview, job.cwd),
      verdict ?? "process finished; verdict/head unknown",
    );
  }

  private archivedWatcher(entryId: string, jobId: string): WatcherJob | undefined {
    this.branch ??= this.session.getBranch();
    return findArchivedWatcher(this.branch, entryId, jobId);
  }
}

/** Evidence is scoped to Pi's active, compaction-aware branch; it never feeds owner grounding. */
export function captureParentEvidence(session: ParentSession): ParentEvidence {
  return new EvidenceCollector(session).capture();
}
