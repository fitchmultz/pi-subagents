import * as path from "node:path";
import type * as shSyntax from "sh-syntax";
import type {
  CallExpr,
  File,
  IParseError,
  Redirect,
  ShOptions,
  Stmt,
  Word,
  WordPart,
} from "sh-syntax";
import {
  MAX_SHELL_NESTING,
  SHELL_COMMANDS,
  extractInlineScript,
  parseShellRunnerArgs,
  unwrapCommandTokens,
} from "./overseer-bash-wrappers.ts";
import {
  hasUnconsumedHeredoc,
  stripLeadingShellPreamble,
  takeUnparseableChunk,
  tokenizeUnparseableStatement,
  topLevelPrefixBoundaries,
  type UnparseableChunk,
} from "./overseer-bash-fallback.ts";

type ShSyntax = typeof shSyntax;

interface SourceReader {
  readonly source: string;
  readonly charIndex: (byteOffset: number) => number;
}

type CommandMatcher = (cmd: string, cmdTokens: readonly string[]) => boolean;
type CommitArgOutcome = "stop" | "bypass" | "consume_next" | "skip";
interface ParsedShell {
  readonly ast: File;
  readonly source: string;
}
interface ScanContext {
  readonly depth: number;
  readonly matcher: CommandMatcher;
  readonly failClosedOnUnparseable: boolean;
}

const LEADING_SHELL_OPERATORS = /^\s*(?:&&|\|\||[|;&])+\s*/u;

const GIT_VALUE_FLAGS = new Set(["-C", "-c", "--git-dir", "--work-tree"]);
const GH_VALUE_FLAGS = new Set(["-R", "--repo", "-H", "--hostname"]);
const GIT_COMMIT_LONG_VALUE_FLAGS = new Set([
  "--message",
  "--file",
  "--author",
  "--date",
  "--reuse-message",
  "--reedit-message",
  "--fixup",
  "--squash",
  "--template",
  "--cleanup",
  "--pathspec-from-file",
  "--trailer",
]);
const GIT_COMMIT_SHORT_VALUE_FLAGS = new Set(["m", "F", "c", "C", "t"]);
const GIT_COMMIT_SHORT_OPTIONAL_VALUE_FLAGS = new Set(["u", "S"]);
const GIT_PUSH_VALUE_FLAGS = new Set(["-o", "--push-option", "--repo"]);
const GH_MERGE_VALUE_FLAGS = new Set([
  "-R",
  "--repo",
  "-H",
  "--hostname",
  "-b",
  "--body",
  "-F",
  "--body-file",
  "-t",
  "--subject",
  "--match-head-commit",
  "--author-email",
]);

const CLI_GATED_SUBCOMMANDS = new Map<string, string>([
  ["npm", "publish"],
  ["pnpm", "publish"],
  ["yarn", "publish"],
  ["wrangler", "deploy"],
  ["chezmoi", "apply"],
]);

const ANSI_C_ESCAPES: Readonly<Record<string, string>> = {
  a: "\u0007",
  b: "\b",
  e: "\u001b",
  E: "\u001b",
  f: "\f",
  n: "\n",
  r: "\r",
  t: "\t",
  v: "\v",
  "\\": "\\",
  "'": "'",
  '"': '"',
};

let shSyntaxPromise: Promise<ShSyntax> | undefined;

function loadShSyntax(): Promise<ShSyntax> {
  shSyntaxPromise ??= import("sh-syntax");
  return shSyntaxPromise;
}

async function tryParseAttempts(sh: ShSyntax, source: string): Promise<File | undefined> {
  const attempts: readonly ShOptions[] = [
    {},
    { recoverErrors: 16 },
    { variant: sh.LangVariant.LangZsh },
    { variant: sh.LangVariant.LangZsh, recoverErrors: 16 },
  ];
  for (const options of attempts) {
    try {
      return await sh.parse(source, options);
    } catch {
      continue;
    }
  }
  return undefined;
}

async function parseShellAst(sh: ShSyntax, command: string): Promise<ParsedShell | undefined> {
  const direct = await tryParseAttempts(sh, command);
  if (direct !== undefined) {
    return { ast: direct, source: command };
  }
  const stripped = command.replace(LEADING_SHELL_OPERATORS, "");
  if (stripped !== command && stripped.trim() !== "") {
    const recovered = await tryParseAttempts(sh, stripped);
    if (recovered !== undefined) {
      return { ast: recovered, source: stripped };
    }
  }
  return undefined;
}

function decodeAnsiCEscapes(value: string): string {
  return value.replace(
    /\\(?:x([0-9a-fA-F]{1,2})|([abeEfnrtv\\'"]))/gu,
    (_match, hex: string | undefined, simple: string | undefined) => {
      if (hex !== undefined) {
        return String.fromCodePoint(Number.parseInt(hex, 16));
      }
      return simple === undefined ? "" : (ANSI_C_ESCAPES[simple] ?? simple);
    },
  );
}

function unescapeLit(value: string, inDoubleQuotes: boolean): string {
  return inDoubleQuotes
    ? value.replace(/\\(["$`\\\n])/gu, (_match, ch: string) => (ch === "\n" ? "" : ch))
    : value.replace(/\\([\s\S])/gu, (_match, ch: string) => (ch === "\n" ? "" : ch));
}

function wordPartText(part: WordPart, reader: SourceReader, inDoubleQuotes: boolean): string {
  if (part.type === "Lit") {
    return unescapeLit(part.value, inDoubleQuotes);
  }
  if (part.type === "SglQuoted") {
    return part.dollar ? decodeAnsiCEscapes(part.value) : part.value;
  }
  if (part.type === "DblQuoted") {
    return part.parts.map((inner) => wordPartText(inner, reader, true)).join("");
  }
  return reader.source.slice(reader.charIndex(part.start), reader.charIndex(part.end));
}

function wordText(word: Word, reader: SourceReader): string {
  return word.parts.map((part) => wordPartText(part, reader, false)).join("");
}

function isQuotedDelimiter(word: Word | null): boolean {
  if (word === null) {
    return false;
  }
  return word.parts.some(
    (part) =>
      part.type === "SglQuoted" ||
      part.type === "DblQuoted" ||
      (part.type === "Lit" && part.value.includes("\\")),
  );
}

function heredocPartText(part: WordPart, reader: SourceReader, quoted: boolean): string {
  if (part.type === "Lit") {
    return quoted
      ? part.value
      : part.value.replace(/\\([$`\\\n])/gu, (_match, ch: string) => (ch === "\n" ? "" : ch));
  }
  return reader.source.slice(reader.charIndex(part.start), reader.charIndex(part.end));
}

function extractShellStdinBody(
  sh: ShSyntax,
  redir: Redirect,
  reader: SourceReader,
): string | undefined {
  if (redir.hdoc !== null) {
    const quoted = isQuotedDelimiter(redir.word);
    return redir.hdoc.parts.map((part) => heredocPartText(part, reader, quoted)).join("");
  }
  if (redir.op === sh.RedirOperator.WordHdoc && redir.word !== null) {
    return wordText(redir.word, reader);
  }
  return undefined;
}

function nextSubcommand(
  tokens: readonly string[],
  start: number,
  valueFlags: ReadonlySet<string>,
): number {
  let i = start;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined || !token.startsWith("-")) {
      return i;
    }
    i += valueFlags.has(token) ? 2 : 1;
  }
  return tokens.length;
}

/**
 * Linear-time subcommand matcher: accepts `target` when every preceding token is an option
 * (or a single non-flag value of the immediately preceding flag), rejecting earlier positional verbs.
 */
function hasGatedSubcommand(tokens: readonly string[], target: string): boolean {
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === target) {
      return true;
    }
    if (token === undefined || !token.startsWith("-")) {
      return false;
    }
    const next = tokens[i + 1];
    const takesValue =
      !token.includes("=") && next !== undefined && !next.startsWith("-") && next !== target;
    i += takesValue ? 2 : 1;
  }
  return false;
}

function argsBeforeDoubleDash(args: readonly string[]): readonly string[] {
  const stop = args.indexOf("--");
  return stop === -1 ? args : args.slice(0, stop);
}

function scanGitCommitShortCluster(arg: string): CommitArgOutcome {
  for (let j = 1; j < arg.length; j += 1) {
    const ch = arg[j] ?? "";
    if (ch === "n") {
      return "bypass";
    }
    if (GIT_COMMIT_SHORT_VALUE_FLAGS.has(ch)) {
      return j === arg.length - 1 ? "consume_next" : "skip";
    }
    if (GIT_COMMIT_SHORT_OPTIONAL_VALUE_FLAGS.has(ch)) {
      return "skip";
    }
  }
  return "skip";
}

function classifyGitCommitArg(arg: string): CommitArgOutcome {
  if (arg === "--") {
    return "stop";
  }
  if (arg === "--no-verify") {
    return "bypass";
  }
  if (GIT_COMMIT_LONG_VALUE_FLAGS.has(arg)) {
    return "consume_next";
  }
  if (!arg.startsWith("-") || arg.startsWith("--") || arg.length <= 1) {
    return "skip";
  }
  return scanGitCommitShortCluster(arg);
}

function hasGitCommitNoVerify(rest: readonly string[]): boolean {
  let i = 0;
  while (i < rest.length) {
    const outcome = classifyGitCommitArg(rest[i] ?? "");
    if (outcome === "stop") {
      return false;
    }
    if (outcome === "bypass") {
      return true;
    }
    i += outcome === "consume_next" ? 2 : 1;
  }
  return false;
}

function hasFlagBeforeDoubleDash(
  args: readonly string[],
  target: string,
  valueFlags: ReadonlySet<string>,
): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      return false;
    }
    if (arg === target) {
      return true;
    }
    i += valueFlags.has(arg) ? 2 : 1;
  }
  return false;
}

function isHighImpactGit(tokens: readonly string[]): boolean {
  const index = nextSubcommand(tokens, 1, GIT_VALUE_FLAGS);
  const sub = tokens[index];
  const rest = tokens.slice(index + 1);
  if (sub === "push") {
    return true;
  }
  if (sub === "commit") {
    return hasGitCommitNoVerify(rest);
  }
  const flags = argsBeforeDoubleDash(rest);
  if (sub === "reset") {
    return flags.includes("--hard");
  }
  if (sub === "clean") {
    return flags.some(
      (arg) =>
        arg === "--force" || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes("f")),
    );
  }
  if (sub === "branch") {
    return flags.includes("-D") || (flags.includes("--delete") && flags.includes("--force"));
  }
  return false;
}

function isHighImpactGh(tokens: readonly string[]): boolean {
  const subIndex = nextSubcommand(tokens, 1, GH_VALUE_FLAGS);
  const sub = tokens[subIndex];
  const action = tokens[nextSubcommand(tokens, subIndex + 1, GH_VALUE_FLAGS)];
  return (
    (sub === "pr" && action === "merge") ||
    (sub === "release" && (action === "create" || action === "delete"))
  );
}

async function splitEnvString(sh: ShSyntax, raw: string): Promise<readonly string[]> {
  if (raw.trim() === "") {
    return [];
  }
  const parsed = await parseShellAst(sh, raw);
  if (parsed === undefined) {
    return [];
  }
  const firstCall = parsed.ast.stmts.find((stmt) => stmt.cmd?.type === "CallExpr")?.cmd;
  if (firstCall?.type !== "CallExpr") {
    return [];
  }
  const reader: SourceReader = {
    source: parsed.source,
    charIndex: sh.createSourceIndex(parsed.source),
  };
  return firstCall.args.map((word) => wordText(word, reader));
}

function matchHighImpactCommand(cmd: string, cmdTokens: readonly string[]): boolean {
  if (cmd === "git") {
    return isHighImpactGit(cmdTokens);
  }
  if (cmd === "gh" || cmd.startsWith("gh-")) {
    return isHighImpactGh(cmdTokens);
  }
  const gatedSub = CLI_GATED_SUBCOMMANDS.get(cmd);
  return gatedSub !== undefined && hasGatedSubcommand(cmdTokens, gatedSub);
}

function matchProtectionBypassCommand(cmd: string, cmdTokens: readonly string[]): boolean {
  if (cmd === "git") {
    const index = nextSubcommand(cmdTokens, 1, GIT_VALUE_FLAGS);
    const sub = cmdTokens[index];
    const rest = cmdTokens.slice(index + 1);
    if (sub === "commit") {
      return hasGitCommitNoVerify(rest);
    }
    if (sub === "push") {
      return hasFlagBeforeDoubleDash(rest, "--no-verify", GIT_PUSH_VALUE_FLAGS);
    }
    return false;
  }
  if (cmd === "gh" || cmd.startsWith("gh-")) {
    const subIndex = nextSubcommand(cmdTokens, 1, GH_VALUE_FLAGS);
    const actionIndex = nextSubcommand(cmdTokens, subIndex + 1, GH_VALUE_FLAGS);
    return (
      cmdTokens[subIndex] === "pr" &&
      cmdTokens[actionIndex] === "merge" &&
      hasFlagBeforeDoubleDash(cmdTokens.slice(actionIndex + 1), "--admin", GH_MERGE_VALUE_FLAGS)
    );
  }
  return false;
}

function collectAstNodes(
  sh: ShSyntax,
  ast: File,
): { readonly calls: readonly CallExpr[]; readonly redirStmts: readonly Stmt[] } {
  const calls: CallExpr[] = [];
  const redirStmts: Stmt[] = [];
  sh.walk(ast, (node) => {
    if (node.type === "CallExpr") {
      calls.push(node);
    } else if (node.type === "Stmt" && node.redirs.length > 0 && node.cmd?.type === "CallExpr") {
      redirStmts.push(node);
    }
  });
  return { calls, redirStmts };
}

async function inspectCommandTokens(
  sh: ShSyntax,
  rawTokens: readonly string[],
  context: ScanContext,
): Promise<boolean> {
  const stripped = stripLeadingShellPreamble(rawTokens);
  const cmdTokens = await unwrapCommandTokens(stripped, context.depth, (raw) =>
    splitEnvString(sh, raw),
  );
  const rawCmd = cmdTokens[0];
  if (rawCmd === undefined) {
    return false;
  }
  const cmd = path.posix.basename(rawCmd);
  if (SHELL_COMMANDS.has(cmd) || cmd === "eval") {
    if (context.depth >= MAX_SHELL_NESTING) {
      return false;
    }
    const script = extractInlineScript(cmd, cmdTokens.slice(1));
    return (
      script !== undefined && (await scanBash(sh, script, { ...context, depth: context.depth + 1 }))
    );
  }
  return context.matcher(cmd, cmdTokens);
}

async function inspectCallExpr(
  sh: ShSyntax,
  call: CallExpr,
  reader: SourceReader,
  context: ScanContext,
): Promise<boolean> {
  const rawTokens = call.args.map((word) => wordText(word, reader));
  return await inspectCommandTokens(sh, rawTokens, context);
}

async function inspectShellRedirs(
  sh: ShSyntax,
  stmt: Stmt,
  reader: SourceReader,
  context: ScanContext,
): Promise<boolean> {
  if (stmt.cmd?.type !== "CallExpr" || context.depth >= MAX_SHELL_NESTING) {
    return false;
  }
  const rawTokens = stmt.cmd.args.map((word) => wordText(word, reader));
  const cmdTokens = await unwrapCommandTokens(rawTokens, context.depth, (raw) =>
    splitEnvString(sh, raw),
  );
  const rawCmd = cmdTokens[0];
  if (rawCmd === undefined || !SHELL_COMMANDS.has(path.posix.basename(rawCmd))) {
    return false;
  }
  if (!parseShellRunnerArgs(cmdTokens.slice(1)).readsStdin) {
    return false;
  }
  for (const redir of stmt.redirs) {
    const body = extractShellStdinBody(sh, redir, reader);
    if (
      body !== undefined &&
      (await scanBash(sh, body, { ...context, depth: context.depth + 1 }))
    ) {
      return true;
    }
  }
  return false;
}

function isParseErrorWithOffset(error: unknown): error is IParseError & {
  readonly pos: { readonly offset: number };
} {
  return (
    typeof error === "object" &&
    error !== null &&
    "pos" in error &&
    typeof error.pos === "object" &&
    error.pos !== null &&
    "offset" in error.pos &&
    typeof error.pos.offset === "number"
  );
}

interface PrefixRecovery {
  readonly parsed?: ParsedShell;
  readonly consumedEnd: number;
}

function prefixCandidateSlices(source: string, charOffset: number): readonly string[] {
  if (charOffset <= 0) {
    return [];
  }
  const directSlice = source.slice(0, charOffset);
  const wordBoundaryLen = directSlice.replace(/\S+$/u, "").length;
  const ends = [charOffset, wordBoundaryLen, ...topLevelPrefixBoundaries(directSlice).toReversed()];
  const tried = new Set<number>();
  const slices: string[] = [];
  for (const end of ends) {
    if (end <= 0 || tried.has(end)) {
      continue;
    }
    tried.add(end);
    const candidate = directSlice.slice(0, end);
    if (candidate.trim() !== "" && (end >= source.length || !hasUnconsumedHeredoc(candidate))) {
      slices.push(candidate);
    }
  }
  return slices;
}

async function recoverValidPrefix(sh: ShSyntax, source: string): Promise<PrefixRecovery> {
  let charOffset = 0;
  try {
    const ast = await sh.parse(source, { variant: sh.LangVariant.LangBash });
    return { parsed: { ast, source }, consumedEnd: source.length };
  } catch (error) {
    if (isParseErrorWithOffset(error) && error.pos.offset > 0) {
      charOffset = sh.createSourceIndex(source)(error.pos.offset);
    }
  }
  for (const candidate of prefixCandidateSlices(source, charOffset)) {
    const parsed = await parseShellAst(sh, candidate);
    if (parsed !== undefined) {
      return { parsed, consumedEnd: candidate.length };
    }
  }
  return { consumedEnd: 0 };
}

async function scanFallbackChunk(
  sh: ShSyntax,
  chunk: UnparseableChunk,
  context: ScanContext,
): Promise<boolean> {
  for (const rawTokens of tokenizeUnparseableStatement(chunk.statement)) {
    if (await inspectCommandTokens(sh, rawTokens, context)) {
      return true;
    }
  }
  if (context.depth >= MAX_SHELL_NESTING) {
    return false;
  }
  for (const subshell of chunk.subshells) {
    if (await scanBash(sh, subshell, { ...context, depth: context.depth + 1 })) {
      return true;
    }
  }
  return false;
}

async function scanUnparseableScript(
  sh: ShSyntax,
  command: string,
  context: ScanContext,
): Promise<boolean> {
  if (context.failClosedOnUnparseable) {
    return true;
  }
  let remaining = command;
  while (remaining.trim() !== "") {
    const prefix = await recoverValidPrefix(sh, remaining);
    if (prefix.parsed !== undefined) {
      if (await scanParsedAst(sh, prefix.parsed, context)) {
        return true;
      }
      remaining = remaining.slice(prefix.consumedEnd);
      continue;
    }
    const chunk = takeUnparseableChunk(remaining);
    if (await scanFallbackChunk(sh, chunk, context)) {
      return true;
    }
    if (chunk.consumedEnd <= 0 || chunk.consumedEnd >= remaining.length) {
      break;
    }
    remaining = remaining.slice(chunk.consumedEnd);
  }
  return false;
}

async function scanParsedAst(
  sh: ShSyntax,
  parsed: ParsedShell,
  context: ScanContext,
): Promise<boolean> {
  const reader: SourceReader = {
    source: parsed.source,
    charIndex: sh.createSourceIndex(parsed.source),
  };
  const { calls, redirStmts } = collectAstNodes(sh, parsed.ast);
  for (const call of calls) {
    if (await inspectCallExpr(sh, call, reader, context)) {
      return true;
    }
  }
  for (const stmt of redirStmts) {
    if (await inspectShellRedirs(sh, stmt, reader, context)) {
      return true;
    }
  }
  return false;
}

async function scanBash(sh: ShSyntax, command: string, context: ScanContext): Promise<boolean> {
  if (command.trim() === "") {
    return false;
  }
  const parsed = await parseShellAst(sh, command);
  if (parsed === undefined) {
    return await scanUnparseableScript(sh, command, context);
  }
  return await scanParsedAst(sh, parsed, context);
}

export async function isHighImpactBash(command: string): Promise<boolean> {
  if (command.trim() === "") {
    return false;
  }
  return await scanBash(await loadShSyntax(), command, {
    depth: 0,
    matcher: matchHighImpactCommand,
    failClosedOnUnparseable: true,
  });
}

/**
 * Reports whether a shell command invokes a real protection-bypass flag (`gh pr merge --admin`,
 * `git commit --no-verify` / `-n`, or `git push --no-verify`), ignoring quoted commit/PR bodies
 * and operands after `--`.
 */
export async function hasProtectionBypassFlag(command: string): Promise<boolean> {
  if (command.trim() === "") {
    return false;
  }
  return await scanBash(await loadShSyntax(), command, {
    depth: 0,
    matcher: matchProtectionBypassCommand,
    failClosedOnUnparseable: false,
  });
}
