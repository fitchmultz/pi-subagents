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
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { inboundBodyText } from "../pi-intercom/inbound-record.ts";
import { normalizeSessionInfo } from "../pi-intercom/types.ts";
import { safeLabel } from "../pi-intercom/validation.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isRecord } from "../shared/unknown.ts";
import type { Launch } from "./contracts.ts";
import { parseSimpleSegments } from "./overseer-bash-gate.ts";
import { executionCwd, resolveCwd } from "./cwd.ts";
import {
  evidenceExcerpt,
  PARENT_EVIDENCE_BUDGET,
  type ParentAction,
  type VerificationCheck,
} from "./overseer-parent-prompt-budget.ts";
import {
  findWatcherLaunch,
  hasTeePipeline,
  isWatcherReceiptCall,
  nestedWatcherCommands,
  readOwnedWatcher,
  readWatcherVerdict,
  stripSafeWatcherEnv,
  watcherCommand,
  watcherCompletions,
  watcherJob,
  watcherVerdict,
  type WatcherCompletion,
  type WatcherJob,
} from "./overseer-watcher-evidence.ts";

export const TOOL_NAMES: ReadonlySet<string> = new Set([
  "bash",
  "read",
  "background_command",
  "agent_runs",
  "codemode",
  "change_dir",
  "outcome_wait",
  "macuse_act",
  "macuse_observe",
  "agent_browser",
  "write_files",
  "replace_text",
  "apply_patch",
]);
const CHECK_COMMAND =
  /\b(?:watch-(?:pr|run)\.mjs|pr-threads\.mjs|pr\s+(?:view|checks|create|merge)|run\s+(?:view|watch))\b/u;
const { recordsPerKind: MAX_RECORDS_PER_KIND, targetChars: MAX_TARGET_CHARS } =
  PARENT_EVIDENCE_BUDGET;

type Observation = () => string;

interface Check {
  readonly target: ReviewTarget;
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
  readonly target: ReviewTarget;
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
  readonly runs?: readonly string[];
}

export interface ParentRun extends Pick<Launch, "id" | "cwd" | "createdAt"> {
  readonly name: Launch["name"];
  readonly status: string;
  readonly endedAt: number | undefined;
}

export interface LiveObservation {
  readonly event: ToolResultEvent;
  readonly timestamp: number;
}

type ParentSession = Pick<
  ExtensionContext["sessionManager"],
  "buildSessionProjection" | "getBranch" | "getSessionDir" | "getSessionFile" | "getSessionId"
> &
  Partial<Pick<ExtensionContext["sessionManager"], "getHeader">>;
type ProjectedMessage = ProjectedSessionEntry["messages"][number];
type ToolResult = Extract<ProjectedMessage, { role: "toolResult" }>;
type ObservedCall = { readonly name: string; readonly arguments: Record<string, unknown> };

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
  job: WatcherJob,
  { text, writtenAt, finishedAt }: CompletionVerdict,
): Check {
  // A terminal verdict can identify the actual PR even when the launch omitted it.
  const target = reviewTarget(`${text ?? ""}\n${job.command}`, job.cwd);
  if (text === undefined) {
    return {
      target,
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
    target,
    verdictKey: watcherVerdictKey(job.logFile, text),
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

function expandHome(directory: string): string {
  if (directory === "~" || directory.startsWith("~/") || directory.startsWith(`~${path.sep}`)) {
    return path.join(os.homedir(), directory.slice(2));
  }
  return directory;
}

function cdTarget(tokens: readonly string[], tokenQuoted: readonly boolean[] | undefined) {
  const offset = tokens[1] === "--" ? 2 : 1;
  const target = tokens[offset];
  if (tokens.length === offset) {
    return { path: os.homedir(), quoted: false };
  }
  return tokens.length === offset + 1 && target !== undefined && target !== "" && target !== "-"
    ? { path: target, quoted: tokenQuoted?.[offset] === true }
    : undefined;
}

function nextCd(
  target: { readonly path: string; readonly quoted: boolean },
  current: string | undefined,
): string | undefined {
  const expanded = target.quoted ? target.path : expandHome(target.path);
  if (path.isAbsolute(expanded)) {
    return path.resolve(expanded);
  }
  return current === undefined ? undefined : resolveCwd(current, expanded);
}

function resolveLeadingCd(command: string, baseCwd: string | undefined): string | undefined {
  const segments = parseSimpleSegments(stripSafeWatcherEnv(command))?.segments;
  if (!segments || segments.length < 2 || segments.some((s) => s.separator === ";")) {
    return;
  }
  let current = baseCwd;
  let changed = false;
  for (const { tokens, tokenQuoted, separator } of segments) {
    if (separator !== "&&" || (tokens[0] !== "sleep" && tokens[0] !== "cd")) {
      break;
    }
    if (tokens[0] === "sleep") {
      continue;
    }
    const target = cdTarget(tokens, tokenQuoted);
    current = target === undefined ? undefined : nextCd(target, current);
    if (current === undefined) {
      return;
    }
    changed = true;
  }
  return changed ? current : undefined;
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
  return directory.startsWith("file://") ? fileURLToPath(directory) : expandHome(directory);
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
  const bashCommand =
    event.toolName === "bash" && typeof event.input.command === "string"
      ? event.input.command
      : undefined;
  const stamped = stampedTargetCwd(event.details);
  if (stamped !== undefined) {
    const base = path.isAbsolute(stamped) ? path.resolve(stamped) : undefined;
    return (bashCommand === undefined ? undefined : resolveLeadingCd(bashCommand, base)) ?? base;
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
    const base = resolveCwd(executionCwd(pi, ctx), target);
    return (bashCommand === undefined ? undefined : resolveLeadingCd(bashCommand, base)) ?? base;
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

function toolDirectory(call: ObservedCall, details: unknown, job: WatcherJob | undefined) {
  if (job?.cwd !== undefined) {
    return { cwd: job.cwd, label: reviewDirectory(job.cwd, "watcher cwd") };
  }
  const baseCwd = call.name === "read" ? undefined : stampedTargetCwd(details);
  const bashCommand =
    call.name === "bash" && typeof call.arguments.command === "string"
      ? call.arguments.command
      : undefined;
  const cwd =
    (bashCommand === undefined ? undefined : resolveLeadingCd(bashCommand, baseCwd)) ?? baseCwd;
  return { cwd, label: reviewDirectory(cwd) };
}

function summarizeCall({ name, arguments: args }: ObservedCall): string {
  const parts = [args.action, args.cwd, args.id, args.path, args.command, args.code];
  const target = parts.filter((part): part is string => typeof part === "string").join(" ");
  return `${name} ${evidenceExcerpt(target, MAX_TARGET_CHARS).replace(/\s+/gu, " ")}`.trimEnd();
}

function isLauncherCheck(command: unknown): boolean {
  return typeof command === "string" && command.includes("watch-") && watcherCommand(command);
}

function isDirectCheckCommand(command: string): boolean {
  return (
    CHECK_COMMAND.test(command) ||
    (/\bapi\s+graphql\b/u.test(command) &&
      /\bpullRequest\b/u.test(command) &&
      /\b(?:statusCheckRollup|reviewThreads|mergeStateStatus|mergeable)\b/u.test(command))
  );
}

function nestedCheckCommands(
  { name }: ObservedCall,
  message: ToolResult | ToolResultEvent,
): string[] {
  if (name !== "codemode" || !("role" in message)) {
    return [];
  }
  return (message.nestedCalls?.calls ?? []).flatMap((nested) => {
    const command = nested.arguments?.command;
    return nested.name === "bash" &&
      typeof command === "string" &&
      (isDirectCheckCommand(command) || isLauncherCheck(command))
      ? [command]
      : [];
  });
}

function isCheckCommand(call: ObservedCall, message: ToolResult | ToolResultEvent): boolean {
  const command = call.arguments.command ?? call.arguments.code;
  if (
    !["bash", "background_command", "codemode"].includes(call.name) ||
    typeof command !== "string"
  ) {
    return false;
  }
  // Direct results can include composite checks. Only a verified job can yield a terminal verdict.
  if (isDirectCheckCommand(command)) {
    return true;
  }
  return call.name === "codemode"
    ? nestedCheckCommands(call, message).length > 0
    : isLauncherCheck(command);
}

// Relevance affects space allocation only. A matching number alone never proves
// that a check ran in the right repository or on the right head.
interface ReviewTarget {
  readonly repo: string | undefined;
  readonly pr?: string;
  readonly prs?: readonly string[];
  readonly branch?: string | undefined;
  readonly cwd: string | undefined;
}

function graphqlRepo(text: string): string | undefined {
  const match =
    /\brepository\s*\(\s*owner\s*:\s*\\?["']([\w.-]+)\\?["']\s*,\s*name\s*:\s*\\?["']([\w.-]+)\\?["']/iu.exec(
      text,
    );
  const owner = match?.[1];
  const name = match?.[2];
  return owner !== undefined && name !== undefined ? `${owner}/${name}`.toLowerCase() : undefined;
}

function graphqlPrs(text: string): readonly string[] {
  return [...text.matchAll(/\bpullRequest\s*\(\s*number\s*:\s*(\d+)\s*\)/gu)].flatMap((m) =>
    m[1] === undefined ? [] : [m[1]],
  );
}

function loopPrs(text: string): readonly string[] | undefined {
  const match = /\bfor\s+([A-Za-z_]\w*)\s+in\s+(\d+(?:\s+\d+)*)\s*(?:;|\n)/u.exec(text);
  if (!match) {
    return;
  }
  const [, variable = "", list = ""] = match;
  const varRef = `\\$(?:\\{${variable}\\}|${variable}\\b)`;
  const pattern = new RegExp(
    `\\bpr\\s+(?:view|checks|create|merge)\\b[^\\n;&|]*${varRef}|\\bpullRequest\\s*\\(\\s*number\\s*:\\s*${varRef}`,
    "u",
  );
  return pattern.test(text.slice(match.index + match[0].length))
    ? list.trim().split(/\s+/u)
    : undefined;
}

function reviewTarget(text: string, cwd?: string): ReviewTarget {
  const url = /github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\b/iu.exec(text);
  const repoFlag = /(?:--repo[=\s]+|-R\s*)["']?([\w.-]+\/[\w.-]+)["']?/u;
  const repo = (url?.[1] ?? repoFlag.exec(text)?.[1])?.toLowerCase() ?? graphqlRepo(text);
  const gqlPrs = graphqlPrs(text);
  const ref =
    url?.[2] ??
    commandRef(text.replace(repoFlag, "")) ??
    (gqlPrs.length === 1 ? gqlPrs[0] : undefined);
  const target = targetRef(ref, text);
  if (target.pr === undefined) {
    const prs = gqlPrs.length > 1 ? gqlPrs : loopPrs(text);
    if (prs) {
      return { repo, cwd, prs };
    }
  }
  return { repo, cwd, ...target };
}

function commandRef(command: string): string | undefined {
  return (
    /\b(?:watch-pr|pr-threads)\.mjs["']?\s+(?:--pr[=\s]+)?["']?(\d+)\b/u.exec(command)?.[1] ??
    /(?:\bpr\s+(?:merge|view|checks)\s+|\bPR\s*#)["']?([\w.][\w./-]*)/iu.exec(command)?.[1] ??
    /\bwatch-pr["']?\s+(?:--pr[=\s]+)?["']?(\d+)\b/u.exec(command)?.[1]
  );
}

function targetRef(ref: string | undefined, text: string) {
  if (ref !== undefined && /^\d+$/u.test(ref)) {
    return { pr: ref };
  }
  const branch =
    ref ?? /(?:\bgit\s+(?:push\s+\S+|branch\s+-[dDf]+)|--head)\s+["']?([\w./-]+)/u.exec(text)?.[1];
  return { branch };
}

function conflicts(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && b !== undefined && a !== b;
}

function same(a: string | undefined, b: string | undefined): boolean {
  return a !== undefined && a === b;
}

function repoMatchesCwd(repo: string | undefined, cwd: string | undefined): boolean {
  const name = repo?.split("/")[1];
  return (
    name !== undefined &&
    cwd !== undefined &&
    cwd.toLowerCase().split(path.sep).includes(name.toLowerCase())
  );
}

function isScoped(target: ReviewTarget, candidate: ReviewTarget, repo: boolean): boolean {
  return (
    repo ||
    same(target.cwd, candidate.cwd) ||
    (target.repo === undefined &&
      candidate.cwd === undefined &&
      repoMatchesCwd(candidate.repo, target.cwd))
  );
}

function targetPrs(target: ReviewTarget): readonly string[] | undefined {
  return target.pr !== undefined ? [target.pr] : target.prs;
}

function relevance(action: ParentAction) {
  const target = reviewTarget(action.text, action.cwd);
  const wantedPrs = targetPrs(target);
  return (candidate: ReviewTarget) => {
    const repo = same(target.repo, candidate.repo);
    const candidatePrs = targetPrs(candidate);
    const prOverlap =
      wantedPrs !== undefined &&
      candidatePrs !== undefined &&
      wantedPrs.some((id) => candidatePrs.includes(id));
    if (
      conflicts(target.repo, candidate.repo) ||
      (wantedPrs !== undefined && candidatePrs !== undefined && !prOverlap)
    ) {
      return -1;
    }
    const differentCheckout = !repo && conflicts(target.cwd, candidate.cwd);
    if (differentCheckout && (target.repo === undefined || !prOverlap)) {
      return -1;
    }
    const scoped = isScoped(target, candidate, repo);
    if (prOverlap) {
      return 2 + Number(scoped);
    }
    return same(target.branch, candidate.branch) ? 2 : Number(scoped);
  };
}

function renderRuns(action: ParentAction, runs: readonly ParentRun[]): string[] {
  const { branch, repo } = reviewTarget(action.text);
  const rank = ({ cwd, id, name }: ParentRun) => {
    if (cwd === action.cwd || action.text.includes(cwd) || action.text.includes(id)) {
      return 2;
    }
    return Number(
      [branch, repo?.split("/")[1]].some(
        (value) => value !== undefined && (cwd.split(path.sep).includes(value) || name === value),
      ),
    );
  };
  return runs
    .toSorted((a, b) => {
      const priority = rank(b) - rank(a);
      if (priority !== 0) {
        return priority;
      }
      const activity = Number(b.status === "running") - Number(a.status === "running");
      return activity !== 0 ? activity : (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt);
    })
    .slice(0, MAX_RECORDS_PER_KIND)
    .map(
      ({ id, name, status, cwd, endedAt }) =>
        "- " + JSON.stringify({ id, name, status, cwd, endedAt }),
    );
}

function parseOutcomeWait(wait: unknown) {
  if (!isRecord(wait) || !isRecord(wait.goal) || !isRecord(wait.observation)) {
    return;
  }
  const { kind, url, commit } = wait.goal;
  if ((kind !== "pr" && kind !== "run") || typeof url !== "string") {
    return;
  }
  const obs = wait.observation;
  const state = typeof obs.state === "string" ? obs.state : "unknown";
  const summary = typeof obs.summary === "string" ? obs.summary.trim() : "";
  const observedAtKey = typeof wait.observedAt === "string" ? wait.observedAt : "";
  const evidence = Array.isArray(obs.evidence)
    ? obs.evidence.filter((item): item is string => typeof item === "string")
    : [];
  const body = [
    `${kind}: ${state}${summary.length > 0 ? `. ${summary}` : ""}`,
    `${kind}: ${url}`,
    ...(typeof commit === "string" ? [`commit: ${commit}`] : []),
    ...evidence,
  ].join("\n");
  return {
    url,
    observedAt: observationTime(observedAtKey),
    observedAtKey,
    body,
    id: typeof wait.id === "string" ? wait.id : undefined,
  };
}

function checkSource(
  target: ReviewTarget,
  entry: { readonly id: string; readonly timestamp: string },
  source: string,
  observedAt: number,
  order: number,
  body: string,
  targets?: readonly ReviewTarget[],
): CheckSource {
  return {
    target,
    ...(targets && targets.length > 1 ? { targets } : {}),
    render: () => {
      const clipped = body.length > PARENT_EVIDENCE_BUDGET.resultChars;
      return {
        target,
        observedAt,
        order,
        verdictKey: undefined,
        text: observation(entry, source, clipped ? evidenceExcerpt(body) : body),
        expand: clipped
          ? (budget) => observation(entry, source, evidenceExcerpt(body, budget))
          : undefined,
      };
    },
  };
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

interface CheckSource {
  readonly target: ReviewTarget;
  readonly targets?: readonly ReviewTarget[];
  readonly render: (suppressedLogs: Set<string>) => Check | undefined;
}

function bestScore(
  source: { readonly target: ReviewTarget; readonly targets?: readonly ReviewTarget[] },
  rank: (target: ReviewTarget) => number,
): number {
  return Math.max(...(source.targets ?? [source.target]).map(rank));
}

function prioritize<
  T extends { readonly target: ReviewTarget; readonly targets?: readonly ReviewTarget[] },
>(rows: readonly T[], rank: (target: ReviewTarget) => number) {
  return rows
    .toReversed()
    .map((row) => ({ row, score: bestScore(row, rank) }))
    .sort((a, b) => b.score - a.score);
}

class EvidenceCollector {
  private readonly calls = new Map<string, ToolCall>();
  private readonly jobs = new Map<string, WatcherJob>();
  private readonly nestedStarts = new Set<string>();
  private readonly seenOutcomeWaits = new Set<string>();
  private readonly inlineVerdicts: InlineObservation[] = [];
  private readonly checks: CheckSource[] = [];
  private readonly completions: CheckSource[] = [];
  private readonly other: Observation[] = [];
  private readonly peers: string[] = [];
  private readonly session: ParentSession;
  private compacted = false;
  private branch: ReturnType<ParentSession["getBranch"]> | undefined;
  private order = 0;

  constructor(session: ParentSession) {
    this.session = session;
  }

  collect(live: ReadonlyMap<string, LiveObservation> | undefined): void {
    const pending = new Map(live);
    for (const { sourceEntry, messages } of this.session.buildSessionProjection().entries) {
      this.order += 1;
      const [message] = messages;
      if (sourceEntry.type === "message" && message !== undefined) {
        this.visitMessage(sourceEntry, message, pending);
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
    for (const result of pending.values()) {
      this.recordLive(result);
    }
  }

  private recordLive({ event, timestamp }: LiveObservation): void {
    const { toolName, toolCallId, input } = event;
    this.order += 1;
    this.recordToolResult(
      { id: toolCallId, timestamp: new Date(timestamp).toISOString() },
      { name: toolName, arguments: input },
      event,
      true,
    );
  }

  render(action?: ParentAction, runs?: readonly ParentRun[]): ParentEvidence {
    return {
      checks: this.renderChecks(action),
      ...(action && runs !== undefined && runs.length > 0
        ? { runs: renderRuns(action, runs) }
        : {}),
      otherVerification: this.other.toReversed().map((render) => render()),
      peers: this.peers.toReversed(),
    };
  }

  private renderChecks(action: ParentAction | undefined): VerificationCheck[] {
    const rank = action === undefined ? () => 0 : relevance(action);
    const checks = this.loadChecks(rank);
    checks.sort((a, b) => {
      const score = b.score - a.score;
      if (score !== 0) {
        return score;
      }
      // Delayed receipts and rereads retain their original time within each target.
      return a.observedAt === b.observedAt ? b.order - a.order : b.observedAt - a.observedAt;
    });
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
      if (action !== undefined && rows.length === MAX_RECORDS_PER_KIND) {
        break;
      }
    }
    return rows;
  }

  private loadChecks(rank: (target: ReviewTarget) => number) {
    const checks: (Check & { score: number })[] = [];
    const suppressedLogs = new Set<string>();
    for (const sources of [this.checks, this.completions]) {
      const limit = checks.length + MAX_RECORDS_PER_KIND;
      for (const { row } of prioritize(sources, rank)) {
        const check = row.render(suppressedLogs);
        if (check === undefined) {
          continue;
        }
        checks.push({ ...check, score: Math.max(rank(check.target), bestScore(row, rank)) });
        if (checks.length === limit) {
          break;
        }
      }
    }
    const limit = checks.length + MAX_RECORDS_PER_KIND;
    for (const { row: inline } of prioritize(this.inlineVerdicts, rank)) {
      if (suppressedLogs.has(inline.logFile)) {
        continue;
      }
      const key = watcherVerdictKey(inline.logFile, inline.text);
      if (!checks.some(({ verdictKey }) => verdictKey === key)) {
        const job = this.jobs.get(path.basename(path.dirname(inline.logFile)));
        const check = this.renderInline(inline, job);
        if (!check) {
          continue;
        }
        checks.push({ ...check, score: rank(check.target) });
        if (checks.length === limit) {
          break;
        }
      }
    }
    return checks;
  }

  private visitMessage(
    entry: SessionMessageEntry,
    message: ProjectedMessage,
    pending: Map<string, LiveObservation>,
  ): void {
    if (message.role === "assistant") {
      for (const block of message.content) {
        if (block.type === "toolCall" && TOOL_NAMES.has(block.name)) {
          this.calls.set(block.id, block);
        }
      }
      return;
    }
    if (message.role === "toolResult") {
      pending.delete(message.toolCallId);
      this.visitToolResult(entry, message);
    }
  }

  private visitToolResult(entry: SessionMessageEntry, message: ToolResult): void {
    const call = this.calls.get(message.toolCallId);
    if (call?.name !== message.toolName) {
      return;
    }
    this.calls.delete(message.toolCallId);
    this.recordToolResult(entry, call, message, message === entry.message);
  }

  private recordOutcomeWaits(
    entry: Pick<SessionMessageEntry, "id" | "timestamp">,
    call: ObservedCall,
    message: ToolResult | ToolResultEvent,
    cwd: string | undefined,
  ): boolean {
    const waits =
      call.name === "outcome_wait" && isRecord(message.details) ? message.details.waits : undefined;
    if (!Array.isArray(waits)) {
      return false;
    }
    let recorded = false;
    const action = typeof call.arguments.action === "string" ? call.arguments.action : "status";
    for (const raw of waits) {
      const wait = parseOutcomeWait(raw);
      if (!wait) {
        continue;
      }
      if (wait.id !== undefined) {
        const key = JSON.stringify([wait.id, wait.observedAtKey]);
        if (this.seenOutcomeWaits.has(key)) {
          continue;
        }
        this.seenOutcomeWaits.add(key);
      }
      const dated = Number.isFinite(wait.observedAt);
      const timestamp = dated ? new Date(wait.observedAt).toISOString() : "time unknown";
      const waitId =
        wait.id !== undefined ? ` id=${evidenceExcerpt(wait.id, MAX_TARGET_CHARS)}` : "";
      const source = `outcome_wait ${evidenceExcerpt(action, MAX_TARGET_CHARS)}${waitId}${dated ? "; observedAt" : ""}`;
      this.checks.push(
        checkSource(
          reviewTarget(wait.url, cwd),
          { id: entry.id, timestamp },
          source,
          wait.observedAt,
          this.order,
          wait.body,
        ),
      );
      recorded = true;
    }
    return recorded;
  }

  private recordCheckCommand(
    entry: Pick<SessionMessageEntry, "id" | "timestamp">,
    call: ObservedCall,
    message: ToolResult | ToolResultEvent,
    source: string,
    cwd: string | undefined,
    job: WatcherJob | undefined,
    target: string,
  ): void {
    const rawCommand = call.arguments.command ?? call.arguments.code;
    const nested = nestedCheckCommands(call, message);
    const targets =
      job?.command !== undefined
        ? [reviewTarget(job.command, cwd)]
        : [
            ...(typeof rawCommand === "string" &&
            (nested.length === 0 || isDirectCheckCommand(rawCommand))
              ? [reviewTarget(rawCommand, cwd)]
              : []),
            ...nested.map((command) => reviewTarget(command, cwd)),
          ];
    this.checks.push(
      checkSource(
        targets[0] ?? reviewTarget(target, cwd),
        entry,
        source,
        observationTime(entry.timestamp),
        this.order,
        textContent(message.content).trim(),
        targets,
      ),
    );
  }

  private recordToolResult(
    entry: Pick<SessionMessageEntry, "id" | "timestamp">,
    call: ObservedCall,
    message: ToolResult | ToolResultEvent,
    original: boolean,
  ): void {
    const target = summarizeCall(call);
    const { inline, job } = message.isError || !original ? {} : this.inlineWatcher(call, message);
    const { cwd, label } = toolDirectory(call, original ? message.details : undefined, job);
    const source = `${target} (isError=${message.isError})${label}`;
    if (inline !== undefined) {
      this.rememberInline({
        ...inline,
        target: reviewTarget(inline.text, cwd),
        entry: { id: entry.id, timestamp: entry.timestamp },
        source,
        finishedAt: job?.finishedAt,
      });
    } else if (!message.isError && original && this.recordOutcomeWaits(entry, call, message, cwd)) {
      return;
    } else if (job !== undefined || isCheckCommand(call, message)) {
      this.recordCheckCommand(entry, call, message, source, cwd, job, target);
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
    this.inlineVerdicts.push(inline.finishedAt === undefined ? (prior ?? inline) : inline);
  }

  private inlineWatcher(
    call: ObservedCall,
    message: ToolResult | ToolResultEvent,
  ): {
    readonly job?: WatcherJob | undefined;
    readonly inline?: InlineVerdict | undefined;
  } {
    if (call.name === "codemode" && "role" in message) {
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
    this.completions.push({
      target: reviewTarget(keptReceipt?.command ?? completion.commandPreview, keptReceipt?.cwd),
      render: (suppressedLogs) =>
        this.renderCompletion(entry, order, completion, keptReceipt, suppressedLogs),
    });
  }

  private renderCompletion(
    entry: CustomMessageEntry,
    order: number,
    completion: WatcherCompletion,
    keptReceipt: WatcherJob | undefined,
    suppressedLogs: Set<string>,
  ): Check | undefined {
    const job = keptReceipt ?? this.watcherLaunch(entry.id, completion);
    if (job === undefined || job.logFile !== completion.logFile) {
      return undefined;
    }
    const verdict = this.completionVerdict(completion, job, suppressedLogs);
    if (verdict.inline !== undefined) {
      return this.renderInline(verdict.inline, job);
    }
    const source = watcherSource(completion, job.command, job.cwd);
    return completionCheck(
      { id: entry.id, timestamp: entry.timestamp, order },
      source,
      job,
      verdict,
    );
  }

  private completionVerdict(
    completion: WatcherCompletion,
    job: WatcherJob,
    suppressedLogs: Set<string>,
  ): CompletionVerdict {
    const notice = watcherVerdict(completion.outputTail);
    const inline = this.inlineVerdicts.findLast((row) => row.logFile === job.logFile);
    const disk = readWatcherVerdict(this.session, completion, job.logFile);
    const diskMatch = disk !== undefined && notice === disk.text;
    if (inline !== undefined && notice === undefined && completion.status === "succeeded") {
      if (disk === undefined && hasTeePipeline(job.command)) {
        suppressedLogs.add(job.logFile);
        return { finishedAt: job.finishedAt };
      }
      return { inline };
    }
    if (inline !== undefined && notice === inline.text) {
      return { inline };
    }
    return (inline === undefined && notice === undefined) || diskMatch
      ? (disk ?? { finishedAt: job.finishedAt })
      : { text: notice, finishedAt: job.finishedAt };
  }

  private renderInline(inline: InlineObservation, job: WatcherJob | undefined): Check | undefined {
    const { entry, logFile, source, text, finishedAt } = inline;
    const receipt = job ?? readOwnedWatcher(this.session, logFile)?.job;
    if (receipt?.logFile !== logFile) {
      return;
    }
    const disk = readWatcherVerdict(this.session, receipt, logFile);
    const origin =
      job !== undefined
        ? source
        : source +
          "; watcher launch=" +
          evidenceExcerpt(receipt.command, MAX_TARGET_CHARS) +
          reviewDirectory(receipt.cwd, "watcher cwd");
    // Reading saved output does not run the checks again.
    const verdict = disk ?? { text, finishedAt };
    return completionCheck({ ...entry, order: 0 }, origin, receipt, verdict);
  }

  private watcherLaunch(entryId: string, completion: WatcherCompletion): WatcherJob | undefined {
    this.branch ??= getDeferredBranch(this.session);
    return findWatcherLaunch(this.branch, entryId, completion, this.session);
  }
}

// Keep watcher log reads live even when siblings share the same projection.
export function prepareParentEvidence(
  session: ParentSession,
  live?: ReadonlyMap<string, LiveObservation>,
): (action?: ParentAction, runs?: readonly ParentRun[]) => ParentEvidence {
  const collector = new EvidenceCollector(session);
  collector.collect(live);
  return (action?: ParentAction, runs?: readonly ParentRun[]) => collector.render(action, runs);
}
