import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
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
  findWatcherLaunch,
  isWatcherReceiptCall,
  nestedWatcherCommands,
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

interface InlineVerdict {
  readonly logFile: string;
  readonly text: string;
}

interface InlineObservation extends InlineVerdict {
  readonly entry: Pick<SessionMessageEntry, "id" | "timestamp">;
  readonly source: string;
  readonly finishedAt: string | undefined;
}

interface CompletionVerdict {
  readonly text?: string | undefined;
  readonly inline?: InlineObservation | undefined;
  readonly writtenAt?: number | undefined;
  readonly finishedAt?: string | undefined;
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
  { text, writtenAt, finishedAt }: CompletionVerdict,
): Check {
  if (text === undefined) {
    return {
      verdictKey: undefined,
      observedAt: observationTime(entry.timestamp),
      order: entry.order,
      text: observation(entry, source, "process finished; verdict/head unknown"),
    };
  }
  const observedAt = writtenAt ?? observationTime(finishedAt ?? "");
  const dated = Number.isFinite(observedAt);
  const timestamp = dated ? new Date(observedAt).toISOString() : "time unknown";
  const timing = writtenAt === undefined ? "watcher finished" : "watcher log last write";
  return {
    verdictKey: watcherVerdictKey(logFile, text),
    observedAt,
    // No journal position for the verdict itself. Prefer direct evidence at the same millisecond.
    order: 0,
    text: observation({ id: entry.id, timestamp }, dated ? `${source}; ${timing}` : source, text),
  };
}

function watcherSource(
  { id, status, exitCode }: WatcherCompletion,
  command: string,
  cwd?: string,
): string {
  const launch = evidenceExcerpt(command, MAX_TARGET_CHARS).replace(/\s+/gu, " ");
  const worktree = reviewDirectory(cwd);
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

function directoryField(value: unknown, key: "workingDirectory" | "cwd"): string | undefined {
  const field = isRecord(value) ? value[key] : undefined;
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function stampedTargetCwd(details: unknown): string | undefined {
  return directoryField(details, "workingDirectory") ?? directoryField(details, "cwd");
}

// Background commands use Pi's shell path forms. Delegated directories are literal paths.
function requestedDirectory(toolName: string, input: unknown): string | undefined {
  if (toolName === "bash") {
    return undefined;
  }
  const directory = directoryField(input, "cwd");
  if (toolName !== "background_command" || directory === undefined) {
    return directory;
  }
  if (directory.startsWith("file://")) {
    return fileURLToPath(directory);
  }
  if (directory === "~" || directory.startsWith("~/") || directory.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), directory.slice(2));
  }
  return directory;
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
  if (event.toolName === "intercom") {
    return undefined;
  }
  const stamped = stampedTargetCwd(event.details);
  if (stamped !== undefined) {
    return path.isAbsolute(stamped) ? path.resolve(stamped) : undefined;
  }
  try {
    const target = requestedDirectory(event.toolName, event.input);
    // An unstamped continuation without an override stays in its own directory, not the parent's.
    if (event.toolName === "agent_runs" && target === undefined) {
      return undefined;
    }
    if (target !== undefined && path.isAbsolute(target)) {
      return path.resolve(target);
    }
    return resolveCwd(executionCwd(pi, ctx), target);
  } catch {
    // The directory owner can be unavailable. Don't attribute work to a guessed directory.
    return undefined;
  }
}

export function reviewDirectory(cwd: string | undefined, label = "cwd"): string {
  if (cwd === undefined) {
    return "";
  }
  // Whitespace can be part of the directory name, including its last character.
  const name = /\s/u.test(cwd) ? JSON.stringify(cwd) : cwd;
  return `; ${label}=${evidenceExcerpt(name, MAX_TARGET_CHARS).replaceAll("\n", " ")}`;
}

function toolDirectory(name: string, details: unknown, job: WatcherJob | undefined): string {
  if (job?.cwd !== undefined) {
    return reviewDirectory(job.cwd, "watcher cwd");
  }
  return name === "read" ? "" : reviewDirectory(stampedTargetCwd(details));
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
  private readonly nestedStarts = new Set<string>();
  private readonly inlineVerdicts: InlineObservation[] = [];
  private readonly checks: (() => Check)[] = [];
  private readonly completions: (() => Check | undefined)[] = [];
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
    // Neither a delayed receipt nor a reread of a saved log can evict a newer direct check.
    const checks = this.checks.map((render) => render());
    for (const render of this.completions) {
      const row = render();
      if (row !== undefined) {
        checks.push(row);
      }
    }
    for (const inline of this.inlineVerdicts) {
      const key = watcherVerdictKey(inline.logFile, inline.text);
      if (!checks.some(({ verdictKey }) => verdictKey === key)) {
        const job = this.jobs.get(path.basename(path.dirname(inline.logFile)));
        checks.push(this.renderInline(inline, job));
      }
    }
    checks.sort((a, b) =>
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
    const cwd = toolDirectory(
      call.name,
      message === entry.message ? message.details : undefined,
      job,
    );
    const source = `${target} (isError=${message.isError})${cwd}`;
    const order = this.order;
    if (inline !== undefined) {
      this.rememberInline({
        ...inline,
        entry: { id: entry.id, timestamp: entry.timestamp },
        source,
        finishedAt: job?.finishedAt,
      });
    } else if (job !== undefined || isCheckCommand(call)) {
      const observedAt = observationTime(entry.timestamp);
      remember(this.checks, () => {
        const body = textContent(message.content).trim();
        const clipped = body.length > PARENT_EVIDENCE_BUDGET.resultChars;
        return {
          observedAt,
          order,
          verdictKey: undefined,
          text: observation(entry, source, clipped ? evidenceExcerpt(body) : body),
          expand: clipped
            ? (budget) => observation(entry, source, evidenceExcerpt(body, budget))
            : undefined,
        };
      });
    } else {
      remember(this.other, () =>
        observation(entry, source, evidenceExcerpt(textContent(message.content))),
      );
    }
  }

  private rememberInline(inline: InlineObservation): void {
    const previous = this.inlineVerdicts.findIndex(
      (row) => row.logFile === inline.logFile && row.text === inline.text,
    );
    const prior = previous < 0 ? undefined : this.inlineVerdicts.splice(previous, 1)[0];
    remember(this.inlineVerdicts, inline.finishedAt === undefined ? (prior ?? inline) : inline);
  }

  private inlineWatcher(
    call: ToolCall,
    message: ToolResult,
  ): {
    readonly job?: WatcherJob | undefined;
    readonly inline?: InlineVerdict | undefined;
  } {
    if (call.name === "codemode") {
      for (const command of nestedWatcherCommands(message)) {
        this.nestedStarts.add(command);
      }
      return {};
    }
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
      if (
        !completion.statusConfirmed ||
        !this.nestedStarts.values().some((command) => command.startsWith(completion.commandPreview))
      ) {
        return;
      }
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
    const job = keptReceipt ?? this.watcherLaunch(entry.id, completion);
    if (job === undefined || job.logFile !== completion.logFile) {
      return undefined;
    }
    const verdict = this.completionVerdict(completion, job.logFile);
    if (verdict.inline !== undefined) {
      return this.renderInline(verdict.inline, job);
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
    const inline = this.inlineVerdicts.findLast((row) => row.logFile === logFile);
    if (inline !== undefined) {
      if (notice === inline.text || (notice === undefined && completion.status === "succeeded")) {
        return { inline };
      }
      return { text: notice };
    }
    const disk = readWatcherVerdict(this.session, completion, logFile);
    return notice === undefined || notice === disk?.text ? (disk ?? {}) : { text: notice };
  }

  private renderInline(inline: InlineObservation, job: WatcherJob | undefined): Check {
    const { entry, logFile, source, text, finishedAt } = inline;
    const disk = job === undefined ? undefined : readWatcherVerdict(this.session, job, logFile);
    // Reading saved output does not run the checks again.
    const verdict = disk?.text === text ? disk : { text, finishedAt };
    return completionCheck({ ...entry, order: 0 }, source, logFile, verdict);
  }

  private watcherLaunch(entryId: string, completion: WatcherCompletion): WatcherJob | undefined {
    this.branch ??= getDeferredBranch(this.session);
    return findWatcherLaunch(this.branch, entryId, completion, this.session);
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
