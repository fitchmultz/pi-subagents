import * as os from "node:os";
import * as path from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import type {
  CustomMessageEntry,
  ExtensionAPI,
  ExtensionContext,
  ProjectedSessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import { inboundBodyText } from "../pi-intercom/inbound-record.ts";
import { normalizeSessionInfo } from "../pi-intercom/types.ts";
import { safeLabel } from "../pi-intercom/validation.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord } from "../shared/unknown.ts";
import { executionCwd, resolveCwd } from "./cwd.ts";
import {
  evidenceExcerpt,
  PARENT_EVIDENCE_BUDGET,
  type VerificationCheck,
} from "./overseer-parent-prompt-budget.ts";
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

const TOOL_NAMES = new Set([
  "bash",
  "read",
  "background_command",
  "agent_runs",
  "codemode",
  "change_dir",
]);
const CHECK_COMMAND =
  /\b(?:watch-(?:pr|run)\.mjs|pr-threads\.mjs|pr\s+(?:view|checks|create|merge)|run\s+(?:view|watch))\b/u;
const { recordsPerKind: MAX_RECORDS_PER_KIND, targetChars: MAX_TARGET_CHARS } =
  PARENT_EVIDENCE_BUDGET;

type Observation = () => string;

interface Check {
  readonly observedAt: number;
  readonly order: number;
  readonly text: string;
  readonly expand?: VerificationCheck["expand"];
  readonly verdictKey: string | undefined;
}

interface CheckCandidate {
  readonly render: () => Check | undefined;
  readonly verdictKey: string | undefined;
}

interface InlineVerdict {
  readonly logFile: string;
  readonly text: string;
}

interface InlineObservation {
  readonly entry: Pick<SessionMessageEntry, "id" | "timestamp">;
  readonly order: number;
  readonly source: string;
  readonly text: string;
}

interface CompletionVerdict {
  readonly text?: string | undefined;
  readonly inline?: InlineObservation | undefined;
  readonly writtenAt?: number | undefined;
}

export interface ParentEvidence {
  readonly checks: readonly VerificationCheck[];
  readonly otherVerification: readonly string[];
  readonly peers: readonly string[];
}

type ParentSession = Pick<
  ExtensionContext["sessionManager"],
  "buildSessionProjection" | "getBranch" | "getSessionDir" | "getSessionFile" | "getSessionId"
>;
type ProjectedMessage = ProjectedSessionEntry["messages"][number];
type ToolResult = Extract<ProjectedMessage, { role: "toolResult" }>;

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

function observationTime(timestamp: string): number {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? Number.NEGATIVE_INFINITY : parsed;
}

function watcherVerdictKey(logFile: string, text: string): string {
  return JSON.stringify([logFile, text]);
}

function completionCheck(
  entry: Pick<CustomMessageEntry, "id" | "timestamp"> & { readonly order: number },
  source: string,
  logFile: string,
  { text, writtenAt }: CompletionVerdict,
): Check {
  if (text === undefined) {
    return {
      verdictKey: undefined,
      observedAt: observationTime(entry.timestamp),
      order: entry.order,
      text: observation(entry, source, "process finished; verdict/head unknown"),
    };
  }
  const timestamp = writtenAt === undefined ? "time unknown" : new Date(writtenAt).toISOString();
  const timing =
    writtenAt === undefined ? "watcher verdict time unknown" : "watcher log last write";
  return {
    verdictKey: watcherVerdictKey(logFile, text),
    observedAt: writtenAt ?? Number.NEGATIVE_INFINITY,
    // No journal position for the log write itself. Prefer direct evidence at the same millisecond.
    order: 0,
    text: observation({ id: entry.id, timestamp }, `${source}; ${timing}`, text),
  };
}

function watcherSource(
  { id, status, exitCode }: WatcherCompletion,
  command: string,
  cwd?: string,
): string {
  const launch = evidenceExcerpt(command, MAX_TARGET_CHARS).replace(/\s+/gu, " ");
  const worktree = cwd === undefined ? "" : `; cwd=${evidenceExcerpt(cwd, MAX_TARGET_CHARS)}`;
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

function rememberCheck(rows: CheckCandidate[], candidate: CheckCandidate): void {
  if (candidate.verdictKey !== undefined) {
    const previous = rows.findIndex((row) => row.verdictKey === candidate.verdictKey);
    if (previous >= 0) {
      rows.splice(previous, 1);
    }
  }
  remember(rows, candidate);
}

function nonEmptyString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stampedTargetCwd(details: unknown): string | undefined {
  if (!isRecord(details)) {
    return undefined;
  }
  return nonEmptyString(details, "workingDirectory") ?? nonEmptyString(details, "cwd");
}

function currentCwd(pi: ExtensionAPI, ctx: ExtensionContext): string | undefined {
  try {
    const cwd = executionCwd(pi, ctx).trim();
    return cwd.length > 0 && path.isAbsolute(cwd) ? path.resolve(cwd) : undefined;
  } catch {
    return undefined;
  }
}

function resolveExplicitCwd(
  base: () => string | undefined,
  requested: string | undefined,
  allowTilde: boolean,
): string | undefined {
  if (requested === undefined) {
    return base();
  }
  const target =
    allowTilde && (requested === "~" || /^~[/\\]/u.test(requested))
      ? path.join(os.homedir(), requested.slice(1))
      : requested;
  if (path.isAbsolute(target)) {
    return path.resolve(target);
  }
  const parent = base();
  return parent === undefined ? undefined : resolveCwd(parent, target);
}

function resolveCoordinationCwd(
  base: () => string | undefined,
  event: {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    readonly details?: unknown;
  },
): string | undefined {
  const stamped = stampedTargetCwd(event.details);
  if (stamped !== undefined) {
    return path.isAbsolute(stamped) ? path.resolve(stamped) : undefined;
  }
  const requested = nonEmptyString(event.input, "cwd");
  if (event.toolName === "delegate") {
    return resolveExplicitCwd(base, requested, false);
  }
  if (event.toolName === "agent_runs" && event.input.action === "continue") {
    return requested === undefined ? undefined : resolveExplicitCwd(base, requested, false);
  }
  return undefined;
}

export function resolveParentActionCwd(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  event: {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    readonly details?: unknown;
  },
): string | undefined {
  const base = () => currentCwd(pi, ctx);
  if (event.toolName === "bash") {
    return base();
  }
  if (event.toolName === "background_command") {
    return resolveExplicitCwd(base, nonEmptyString(event.input, "cwd"), true);
  }
  return resolveCoordinationCwd(base, event);
}

function formatToolCwd(toolName: string, details: unknown, job: WatcherJob | undefined): string {
  if (job?.cwd !== undefined) {
    return `; watcher cwd=${evidenceExcerpt(job.cwd, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`;
  }
  const cwd = toolName === "read" ? undefined : stampedTargetCwd(details);
  return cwd === undefined
    ? ""
    : `; cwd=${evidenceExcerpt(cwd, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`;
}

function summarizeCall({ name, arguments: args }: ToolCall): string {
  const parts = [args.action, args.cwd, args.id, args.path, args.command, args.code];
  const target = parts.filter((part): part is string => typeof part === "string").join(" ");
  return `${name} ${evidenceExcerpt(target, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`.trimEnd();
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
    `agent-completion (child-reported; id=${evidenceExcerpt(details.id, MAX_TARGET_CHARS)}; status=${status}${ended})`,
    evidenceExcerpt(textContent(entry.content)),
  );
}

function peerReport(entry: CustomMessageEntry): string | undefined {
  const details: unknown = entry.details;
  const body = inboundBodyText(entry.content, details);
  if (!isRecord(details) || body === undefined) {
    return undefined;
  }
  const from = normalizeSessionInfo(details.from);
  if (from === null || !safeLabel(from.id)) {
    return undefined;
  }
  const label = from.name === undefined ? from.id : `${from.name} (${from.id})`;
  return observation(
    entry,
    `intercom_message from ${evidenceExcerpt(label, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`,
    evidenceExcerpt(body),
  );
}

class EvidenceCollector {
  private readonly calls = new Map<string, ToolCall>();
  private readonly jobs = new Map<string, WatcherJob>();
  private readonly inlineVerdicts = new Map<string, InlineObservation>();
  private readonly checks: CheckCandidate[] = [];
  private readonly completions: CheckCandidate["render"][] = [];
  private readonly other: Observation[] = [];
  private readonly peers: string[] = [];
  private readonly session: ParentSession;
  private compacted = false;
  private branch: ReturnType<ParentSession["getBranch"]> | undefined;
  private order = 0;

  constructor(session: ParentSession) {
    this.session = session;
  }

  collect(): void {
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
  }

  render(): ParentEvidence {
    return {
      checks: this.renderChecks(),
      otherVerification: this.other.toReversed().map((render) => render()),
      peers: this.peers.toReversed(),
    };
  }

  private renderChecks(): VerificationCheck[] {
    // Keep completion receipts in their own window so a delayed receipt cannot
    // evict a newer direct check. Order both windows by when the verdict was observed.
    const checks = [...this.checks.map(({ render }) => render), ...this.completions]
      .flatMap((render) => {
        const row = render();
        return row === undefined ? [] : [row];
      })
      .sort((a, b) =>
        a.observedAt === b.observedAt ? b.order - a.order : b.observedAt - a.observedAt,
      );
    const seen = new Set<string>();
    const rows: VerificationCheck[] = [];
    for (const { verdictKey, text, expand } of checks) {
      if (verdictKey !== undefined) {
        if (seen.has(verdictKey)) {
          continue;
        }
        seen.add(verdictKey);
      }
      rows.push({ text, expand, terminalWatcher: verdictKey !== undefined });
    }
    return rows;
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
    const cwd = formatToolCwd(
      call.name,
      message === entry.message ? message.details : undefined,
      job,
    );
    const source = `${target} (isError=${message.isError})${cwd}`;
    const order = this.order;
    if (inline !== undefined) {
      this.inlineVerdicts.set(inline.logFile, {
        entry: { id: entry.id, timestamp: entry.timestamp },
        order,
        source,
        text: inline.text,
      });
    }
    if (inline !== undefined || job !== undefined || isCheckCommand(call)) {
      const verdictKey =
        inline === undefined ? undefined : watcherVerdictKey(inline.logFile, inline.text);
      const observedAt = observationTime(entry.timestamp);
      rememberCheck(this.checks, {
        verdictKey,
        render: () => {
          const body = inline?.text ?? textContent(message.content).trim();
          const clipped = inline === undefined && body.length > PARENT_EVIDENCE_BUDGET.resultChars;
          return {
            observedAt,
            order,
            verdictKey,
            text: observation(entry, source, clipped ? evidenceExcerpt(body) : body),
            expand: clipped
              ? (budget) => observation(entry, source, evidenceExcerpt(body, budget))
              : undefined,
          };
        },
      });
    } else {
      remember(this.other, () =>
        observation(entry, source, evidenceExcerpt(textContent(message.content))),
      );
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
    const order = this.order;
    remember(this.completions, () => this.renderCompletion(entry, order, completion, keptReceipt));
  }

  private renderCompletion(
    entry: CustomMessageEntry,
    order: number,
    completion: WatcherCompletion,
    keptReceipt: WatcherJob | undefined,
  ): Check | undefined {
    const job = keptReceipt ?? this.archivedWatcher(entry.id, completion.id);
    if (job === undefined || job.logFile !== completion.logFile) {
      return undefined;
    }
    const verdict = this.completionVerdict(completion, job.logFile);
    const { inline } = verdict;
    if (inline !== undefined) {
      return {
        verdictKey: watcherVerdictKey(job.logFile, inline.text),
        observedAt: observationTime(inline.entry.timestamp),
        order: inline.order,
        text: observation(inline.entry, inline.source, inline.text),
      };
    }
    const source = watcherSource(
      completion,
      keptReceipt?.command ?? completion.commandPreview,
      job.cwd,
    );
    return completionCheck(
      { id: entry.id, timestamp: entry.timestamp, order },
      source,
      job.logFile,
      verdict,
    );
  }

  private completionVerdict(completion: WatcherCompletion, logFile: string): CompletionVerdict {
    const notice = watcherVerdict(completion.outputTail);
    const inline = this.inlineVerdicts.get(logFile);
    if (inline !== undefined) {
      if (notice === inline.text || (notice === undefined && completion.status === "succeeded")) {
        return { inline };
      }
      return { text: notice };
    }
    const disk = readWatcherVerdict(this.session, completion, logFile);
    // Date notice text only when it agrees with the verified log. Delivery time is not verdict time.
    return notice === undefined || notice === disk?.text ? (disk ?? {}) : { text: notice };
  }

  private archivedWatcher(entryId: string, jobId: string): WatcherJob | undefined {
    this.branch ??= getDeferredBranch(this.session);
    return findArchivedWatcher(this.branch, entryId, jobId);
  }
}

/** Evidence is scoped to Pi's active, compaction-aware branch; it never feeds owner grounding. */
export function captureParentEvidence(session: ParentSession): ParentEvidence {
  return prepareParentEvidence(session)();
}

// Keep watcher log reads live even when siblings share the same projection.
export function prepareParentEvidence(session: ParentSession): () => ParentEvidence {
  const collector = new EvidenceCollector(session);
  collector.collect();
  return () => collector.render();
}
