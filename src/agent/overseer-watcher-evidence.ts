import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { readJsonProjection } from "../shared/journal-frames.ts";
import { readOutputPage } from "../shared/output-page.ts";
import { isRecord } from "../shared/unknown.ts";
import { parseSimpleSegments } from "./overseer-bash-gate.ts";
import {
  extractInlineScript,
  MAX_SHELL_NESTING,
  unwrapSimpleCommand,
} from "./overseer-bash-wrappers.ts";

const TERMINAL_STATUSES = new Set(["succeeded", "failed", "cancelled", "timed_out", "unknown"]);

export function isTerminalJobStatus(value: unknown): value is string {
  return typeof value === "string" && TERMINAL_STATUSES.has(value);
}

type WatcherSession = Pick<
  ExtensionContext["sessionManager"],
  "getSessionDir" | "getSessionFile" | "getSessionId"
> &
  Partial<Pick<ExtensionContext["sessionManager"], "getHeader">>;

const JOB_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const PARENT_SESSION_ID = /_([\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12})\.jsonl$/u;
const WATCHER_SCRIPT = /^watch-(?:pr|run)\.mjs$/u;
// Allow leading env assignments only for safe read-only config vars with plain chars or
// simple `$VAR` / `${VAR}` reads (no `+=`, `:=`, command substitution, or arbitrary vars).
const SAFE_WATCHER_ENV_NAMES = [
  "GH_CONFIG_DIR",
  "GH_HOST",
  "WATCH_PR_CONFIG",
  "NO_COLOR",
  "CI",
  "TZ",
  "LC_ALL",
  "LANG",
] as const;
const SAFE_WATCHER_ENV_NAME = `(?:${SAFE_WATCHER_ENV_NAMES.join("|")})`;
// `watch-pr.mjs` / `watch-run.mjs` strip ambient GH_TOKEN, so a literal non-expanding
// `GH_TOKEN=...` on the launcher itself stays accepted without allowing `$SECRET` expansion.
const ALLOWED_LITERAL_LAUNCHER_ENV = new Set<string>([...SAFE_WATCHER_ENV_NAMES, "GH_TOKEN"]);
const SAFE_WATCHER_ENV_VALUE =
  "(?:\"(?:[A-Za-z0-9_./:@%+=,*?-]|\\$[A-Za-z_][A-Za-z0-9_]*|\\$\\{[A-Za-z_][A-Za-z0-9_]*\\})*\"|'[^'\\n\\r\\0]*'|(?:[A-Za-z0-9_./:@%+=,*?-]|\\$[A-Za-z_][A-Za-z0-9_]*|\\$\\{[A-Za-z_][A-Za-z0-9_]*\\})+)";
const SAFE_ENV_PREFIX = new RegExp(
  `(^|&&|;)([ \\t]*(?:env[ \\t]+)?)(?:${SAFE_WATCHER_ENV_NAME}=${SAFE_WATCHER_ENV_VALUE}[ \\t]+)+`,
  "gu",
);

export function stripSafeWatcherEnv(command: string): string {
  return command.replace(SAFE_ENV_PREFIX, "$1$2");
}

function commandName(head: string): string {
  return head.endsWith("/") ? "" : path.posix.basename(head);
}

function isWatcherPrefix(head: string): boolean {
  return head === "cd" || head === "sleep";
}

function splitWatcherTail(command: string) {
  const segments = parseSimpleSegments(stripSafeWatcherEnv(command))?.segments ?? [];
  let end = segments.length;
  // Trailing `| tee ...` passes watcher stdout through unchanged.
  while (
    end > 1 &&
    segments[end - 2]?.separator === "|" &&
    segments[end - 1]?.tokens[0] === "tee" &&
    segments[end - 1]?.hasEnvAssignment !== true
  ) {
    end -= 1;
  }
  return { segments: segments.slice(0, end), hasTee: end < segments.length };
}

function hasDisallowedLauncherEnv(segment: {
  readonly hasEnvAssignment?: boolean;
  readonly envNames?: readonly string[];
}): boolean {
  if (segment.hasEnvAssignment !== true) {
    return false;
  }
  return segment.envNames?.some((name) => !ALLOWED_LITERAL_LAUNCHER_ENV.has(name)) ?? true;
}

function hasDisallowedWrapperEnv(tokens: readonly string[], unwrapped: readonly string[]): boolean {
  const prefix = tokens.slice(0, Math.max(0, tokens.length - unwrapped.length));
  return prefix.some((token) => {
    if (token.startsWith("-P")) {
      return true;
    }
    if (token.startsWith("-")) {
      return false;
    }
    const eq = token.indexOf("=");
    if (eq < 0) {
      return false;
    }
    const name = eq > 0 && token[eq - 1] !== "+" ? token.slice(0, eq) : "";
    return !ALLOWED_LITERAL_LAUNCHER_ENV.has(name);
  });
}

function parseWatcherCommand(command: string, depth = 0): { matched: boolean; hasTee: boolean } {
  const { segments, hasTee } = splitWatcherTail(command);
  const target = segments.at(-1);
  if (
    !target ||
    hasDisallowedLauncherEnv(target) ||
    segments
      .slice(0, -1)
      .some(
        ({ tokens, separator, hasEnvAssignment }) =>
          !isWatcherPrefix(tokens[0] ?? "") ||
          hasEnvAssignment === true ||
          (separator !== "&&" && separator !== ";"),
      )
  ) {
    return { matched: false, hasTee: false };
  }
  const unwrapped = unwrapSimpleCommand(target.tokens);
  if (hasDisallowedWrapperEnv(target.tokens, unwrapped)) {
    return { matched: false, hasTee: false };
  }
  const [head = "", ...args] = unwrapped;
  const cmd = commandName(head);
  const script = extractInlineScript(cmd, args);
  if (script !== undefined) {
    if (depth >= MAX_SHELL_NESTING) {
      return { matched: false, hasTee: false };
    }
    const inner = parseWatcherCommand(script, depth + 1);
    return { matched: inner.matched, hasTee: inner.matched && (hasTee || inner.hasTee) };
  }
  // Only the PATH launchers omit .mjs. Node still needs the script filename.
  const matched =
    cmd === "node"
      ? nodeWatcher(args)
      : /^watch-(?:pr|run)$/u.test(cmd) || WATCHER_SCRIPT.test(cmd);
  return { matched, hasTee: matched && hasTee };
}

export function hasTeePipeline(command: string): boolean {
  return parseWatcherCommand(command).hasTee;
}

export function watcherCommand(command: string, depth = 0): boolean {
  return parseWatcherCommand(command, depth).matched;
}

function nodeWatcher(args: readonly string[]): boolean {
  for (const arg of args) {
    if (!arg.startsWith("-")) {
      return WATCHER_SCRIPT.test(path.posix.basename(arg));
    }
    if (/^(?:-[ep]|--(?:eval|print|run|check))(?:=|$)/u.test(arg)) {
      return false;
    }
  }
  return false;
}

const VERDICT_HEADER =
  /^(?:(?:READY|MERGED|PASSED)(?:: [^\r\n]*)?\r?\n(?:pr|run): https:\/\/[^\s]+\r?\n(?:workflow: [^\r\n]*\r?\n)?commit: [\da-f]{40}(?: [^\r\n]*)?(?:\r?\n|$)|(?:BLOCKED|UNKNOWN|TIMEOUT|FAILED|CANCELLED|SETTLED|PENDING)(?:: [^\r\n]*)?\r?\n(?:pr|run): https:\/\/[^\s]+(?:\r?\n(?:workflow: [^\r\n]*)?(?:\r?\n)?)?(?:commit: [\da-f]{40}(?: [^\r\n]*)?(?:\r?\n|$))?)/gmu;
const VERDICT_SUMMARY =
  /^(?: {2}\S|(?:checks on [\da-f]+|expected checks|reviewers|unresolved review threads|unaddressed PR comments|merge|jobs):)/u;
// Keep a bounded tail window large enough for verbose watch-pr/watch-run summaries
// that exceed 2,048 bytes without reading the full log.
const VERDICT_TAIL_BYTES = 16_384;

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
    !watcherCommand(details.command) ||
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
  readonly statusConfirmed: boolean;
}

function parseJobLine(
  line: string,
): Omit<WatcherCompletion, "outputTail" | "statusConfirmed"> | undefined {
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
    !isTerminalJobStatus(record.status)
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
    const statusConfirmed =
      Array.isArray(details.jobs) &&
      details.jobs.some(
        (job: unknown) => isRecord(job) && job.id === record.id && job.status === record.status,
      );
    completions.push({ ...record, outputTail: lines.join("\n"), statusConfirmed });
  }
  return completions;
}

export function isWatcherReceiptCall(call: {
  name: string;
  arguments: Record<string, unknown>;
}): boolean {
  return (
    call.name === "background_command" &&
    (call.arguments.action === "start" || call.arguments.action === "status")
  );
}

export function* nestedWatcherCommands(message: ToolResultMessage): Generator<string> {
  for (const { name, status, arguments: args } of message.nestedCalls?.calls ?? []) {
    if (
      name === "background_command" &&
      status === "ok" &&
      args?.action === "start" &&
      typeof args.command === "string" &&
      watcherCommand(args.command)
    ) {
      yield args.command;
    }
  }
}

interface LaunchReceipt {
  readonly job: WatcherJob;
  readonly createdAt?: string;
}

function directReceipt(details: unknown, id: string): LaunchReceipt | undefined {
  const job = watcherJob(details);
  return job?.id === id ? { job } : undefined;
}

function launchReceipt(
  message: ToolResultMessage,
  timestamp: string,
  completion: WatcherCompletion,
  session: WatcherSession,
): LaunchReceipt | undefined {
  if (message.toolName === "background_command") {
    return directReceipt(message.details, completion.id);
  }
  if (message.toolName !== "codemode" || !completion.statusConfirmed) {
    return undefined;
  }
  const commands = nestedWatcherCommands(message)
    .filter((command) => command.startsWith(completion.commandPreview))
    .toArray();
  if (commands.length === 0) {
    return undefined;
  }
  const receipt = readOwnedWatcher(session, completion.logFile, completion.id);
  return receipt?.createdAt !== undefined &&
    receipt.createdAt <= timestamp &&
    commands.includes(receipt.job.command)
    ? receipt
    : undefined;
}

function matchReceiptCall(
  content: AssistantMessage["content"],
  timestamp: string,
  receipts: ReadonlyMap<string, LaunchReceipt>,
): WatcherJob | undefined {
  for (const call of content) {
    if (call.type !== "toolCall") {
      continue;
    }
    const receipt = receipts.get(call.id);
    if (
      receipt &&
      (receipt.createdAt === undefined
        ? isWatcherReceiptCall(call)
        : call.name === "codemode" && timestamp <= receipt.createdAt)
    ) {
      return receipt.job;
    }
  }
  return undefined;
}

/** Recover only launch identity, never old tool output, from before a kept completion. */
export function findWatcherLaunch(
  branch: readonly SessionEntry[],
  completionEntry: string,
  completion: WatcherCompletion,
  session: WatcherSession,
): WatcherJob | undefined {
  const end = branch.findIndex(({ id }) => id === completionEntry);
  const edited = new Set(
    branch.flatMap((entry) => (entry.type === "context_edit" ? [entry.targetId] : [])),
  );
  const receipts = new Map<string, LaunchReceipt>();
  for (let i = end - 1; i >= 0; i -= 1) {
    const entry = branch[i];
    if (entry?.type !== "message" || edited.has(entry.id)) {
      continue;
    }
    const { message } = entry;
    if (message.role === "toolResult" && !message.isError) {
      const receipt = launchReceipt(message, entry.timestamp, completion, session);
      if (receipt !== undefined) {
        receipts.set(message.toolCallId, receipt);
      }
    } else if (message.role === "assistant") {
      const receipt = matchReceiptCall(message.content, entry.timestamp, receipts);
      if (receipt !== undefined) {
        return receipt;
      }
    }
  }
  return undefined;
}

function dropLeadingPartialLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? "" : text.slice(newline + 1);
}

export function watcherVerdict(output: string): string | undefined {
  const tail =
    output.length > VERDICT_TAIL_BYTES
      ? dropLeadingPartialLine(output.slice(-VERDICT_TAIL_BYTES))
      : output;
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

function sessionOwners(session: WatcherSession): { dir: string; id: string }[] {
  const sessionFile = session.getSessionFile();
  const owners = [
    {
      dir: sessionFile !== undefined ? path.dirname(sessionFile) : session.getSessionDir(),
      id: session.getSessionId(),
    },
  ];
  // Forked sessions inherit background watcher logs written under their parent session.
  const parent = session.getHeader?.()?.parentSession;
  if (typeof parent === "string" && path.isAbsolute(parent)) {
    try {
      const canonicalParent = fs.realpathSync(parent);
      const stat = fs.lstatSync(canonicalParent);
      const parentId = stat.isFile()
        ? PARENT_SESSION_ID.exec(path.basename(canonicalParent))?.[1]
        : undefined;
      if (parentId !== undefined) {
        owners.push({ dir: path.dirname(canonicalParent), id: parentId });
      }
    } catch {
      // Missing or unreadable parentSession cannot own watcher logs.
    }
  }
  return owners;
}

/** Never open paths supplied by a journal message: derive them from active session ownership. */
function watcherFile(
  session: WatcherSession,
  { id, logFile }: Pick<WatcherCompletion, "id" | "logFile">,
  name: "job.json" | "output.log",
): { readonly file: string; readonly metadata: fs.Stats } | undefined {
  if (!JOB_ID.test(id)) {
    return undefined;
  }
  const owner = sessionOwners(session).find(
    (candidate) =>
      JOB_ID.test(candidate.id) &&
      logFile ===
        path.resolve(candidate.dir, "background-commands", candidate.id, id, "output.log"),
  );
  if (owner === undefined) {
    return undefined;
  }
  const canonical = path.join(
    fs.realpathSync(owner.dir),
    "background-commands",
    owner.id,
    id,
    name,
  );
  if (fs.realpathSync(canonical) !== canonical) {
    return undefined;
  }
  const metadata = fs.lstatSync(canonical);
  return metadata.isFile() ? { file: canonical, metadata } : undefined;
}

// Codemode records the arguments, not the returned job ID. Pi's job record binds
// the full command and execution directory to a job created during this call.
export function readOwnedWatcher(
  session: WatcherSession,
  logFile: string,
  id = path.basename(path.dirname(logFile)),
): LaunchReceipt | undefined {
  try {
    const record = watcherFile(session, { id, logFile }, "job.json");
    if (record === undefined) {
      return undefined;
    }
    const { job } = readJsonProjection(record.file);
    const launch = watcherJob(job);
    if (!launch || launch.id !== id || launch.logFile !== logFile || !isRecord(job)) {
      return undefined;
    }
    return {
      job: launch,
      ...(typeof job.createdAt === "string" ? { createdAt: job.createdAt } : {}),
    };
  } catch {
    return undefined;
  }
}

export function readWatcherVerdict(
  session: WatcherSession,
  completion: Pick<WatcherCompletion, "id" | "logFile">,
  receiptLogFile: string,
): { readonly text: string; readonly writtenAt: number } | undefined {
  if (receiptLogFile !== completion.logFile) {
    return undefined;
  }
  try {
    const log = watcherFile(session, completion, "output.log");
    if (log === undefined) {
      return undefined;
    }
    const page = readOutputPage(log.file, { length: VERDICT_TAIL_BYTES });
    const content = page.offset > 0 ? dropLeadingPartialLine(page.text) : page.text;
    const text = watcherVerdict(content);
    return text === undefined ? undefined : { text, writtenAt: Math.floor(log.metadata.mtimeMs) };
  } catch {
    // Pi can prune acknowledged logs; a successful exit alone is not a verdict.
    return undefined;
  }
}
