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

type Observation = () => string | undefined;

interface CheckObservation {
  readonly render: Observation;
  readonly logFile: string | undefined;
}

interface InlineVerdict {
  readonly logFile: string;
  readonly text: string;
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

function inlineVerdict(logFile: string, output: string): InlineVerdict | undefined {
  const text = watcherVerdict(output);
  return text === undefined ? undefined : { logFile, text };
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

function isCheckCommand({ arguments: args }: ToolCall): boolean {
  const command = args.command ?? args.code;
  return typeof command === "string" && CHECK_COMMAND.test(command);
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
  private readonly inlineVerdicts = new Map<
    string,
    { readonly source: string; readonly text: string }
  >();
  private readonly checks: CheckObservation[] = [];
  private readonly other: Observation[] = [];
  private readonly peers: string[] = [];
  private readonly session: ParentSession;
  private compacted = false;
  private branch: ReturnType<ParentSession["getBranch"]> | undefined;

  constructor(session: ParentSession) {
    this.session = session;
  }

  capture(): ParentEvidence {
    for (const { sourceEntry, messages } of this.session.buildSessionProjection().entries) {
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
    // Budget for check results before routine tool output; newest first within each group.
    const verification = [this.checks.map(({ render }) => render), this.other].flatMap((rows) =>
      rows.toReversed().flatMap((render) => {
        const row = render();
        return row === undefined ? [] : [row];
      }),
    );
    return { verification, peers: this.peers.toReversed() };
  }

  private rememberCheck(render: Observation, logFile?: string): void {
    if (logFile !== undefined) {
      const previous = this.checks.findIndex((row) => row.logFile === logFile);
      if (previous >= 0) {
        this.checks.splice(previous, 1);
      }
    }
    remember(this.checks, { render, logFile });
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
    this.recordToolResult(entry, call, message);
  }

  private recordToolResult(entry: SessionMessageEntry, call: ToolCall, message: ToolResult): void {
    const target = summarizeCall(call);
    const { inline, job } =
      message.isError || message !== entry.message ? {} : this.inlineWatcher(call, message);
    const cwd = job?.cwd === undefined ? "" : `; watcher cwd=${excerpt(job.cwd, MAX_TARGET_CHARS)}`;
    const render = (): string =>
      observation(
        entry,
        `${target} (isError=${message.isError})${cwd}`,
        inline?.text ?? excerpt(textContent(message.content)),
      );
    if (inline !== undefined) {
      this.inlineVerdicts.set(inline.logFile, {
        source: `${call.name} at ${entry.timestamp} [entry ${entry.id}] (isError=false)`,
        text: inline.text,
      });
      this.rememberCheck(render, inline.logFile);
    } else if (job !== undefined || isCheckCommand(call)) {
      this.rememberCheck(render);
    } else {
      remember(this.other, render);
    }
  }

  private inlineWatcher(
    call: ToolCall,
    message: ToolResult,
  ): {
    readonly job?: WatcherJob | undefined;
    readonly inline?: InlineVerdict | undefined;
  } {
    if (call.name === "read" && typeof call.arguments.path === "string") {
      const file = call.arguments.path;
      return file.endsWith("/output.log")
        ? { inline: inlineVerdict(file, textContent(message.content)) }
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
    return { job, inline: inlineVerdict(job.logFile, job.outputTail ?? "") };
  }

  private visitCustom(entry: CustomMessageEntry): void {
    if (entry.customType === "agent-completion") {
      const report = childReport(entry);
      if (report !== undefined) {
        remember(this.other, () => report);
      }
    } else if (entry.customType === "intercom_message") {
      const report = peerReport(entry);
      if (report !== undefined) {
        remember(this.peers, report);
      }
    } else if (entry.customType === "background-command-complete") {
      for (const completion of watcherCompletions(entry.details, textContent(entry.content))) {
        this.visitCompletion(entry, completion);
      }
    }
  }

  private visitCompletion(entry: CustomMessageEntry, completion: WatcherCompletion): void {
    const keptReceipt = this.jobs.get(completion.id);
    if (keptReceipt === undefined && !this.compacted) {
      return;
    }
    this.rememberCheck(
      () => this.renderCompletion(entry, completion, keptReceipt),
      keptReceipt?.logFile === completion.logFile ? completion.logFile : undefined,
    );
  }

  private renderCompletion(
    entry: CustomMessageEntry,
    completion: WatcherCompletion,
    keptReceipt: WatcherJob | undefined,
  ): string | undefined {
    const job = keptReceipt ?? this.archivedWatcher(entry.id, completion.id);
    if (job === undefined || job.logFile !== completion.logFile) {
      return undefined;
    }
    const source = watcherSource(
      completion,
      keptReceipt?.command ?? completion.commandPreview,
      job.cwd,
    );
    const noticeVerdict = watcherVerdict(completion.outputTail);
    const inline = this.inlineVerdicts.get(job.logFile);
    if (noticeVerdict === undefined && inline !== undefined) {
      return observation(entry, `${source}; verdict from ${inline.source}`, inline.text);
    }
    const verdict = noticeVerdict ?? readWatcherVerdict(this.session, completion, job.logFile);
    return observation(entry, source, verdict ?? "process finished; verdict/head unknown");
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
