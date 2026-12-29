import * as path from "node:path";
import type * as shSyntax from "sh-syntax";
import type { CallExpr, File, Redirect, ShOptions, Stmt, Word, WordPart } from "sh-syntax";
import {
  MAX_SHELL_NESTING,
  SHELL_COMMANDS,
  extractInlineScript,
  isCommandWrapper,
  parseShellRunnerArgs,
  unwrapCommandTokens,
} from "./overseer-bash-wrappers.ts";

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

const CLI_GATED_SUBCOMMANDS = new Map<string, readonly (readonly string[])[]>([
  ["npm", [["publish"]]],
  ["pnpm", [["publish"]]],
  ["yarn", [["publish"], ["npm", "publish"]]],
  ["wrangler", [["deploy"], ["pages", "deploy"], ["versions", "deploy"]]],
  ["chezmoi", [["apply"]]],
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
 * Linear-time subcommand matcher: accepts a gated subcommand path when every preceding token
 * is an option (or a single non-flag value of the immediately preceding flag), rejecting
 * earlier positional verbs.
 */
function hasGatedSubcommand(
  tokens: readonly string[],
  subcommandPaths: readonly (readonly string[])[],
): boolean {
  const positional: string[] = [];
  let i = 1;
  while (i < tokens.length) {
    const token = tokens[i];
    if (token === undefined) {
      return false;
    }
    if (token === "--") {
      i += 1;
      continue;
    }
    if (token.startsWith("-")) {
      const next = tokens[i + 1];
      const takesValue =
        !token.includes("=") &&
        next !== undefined &&
        !next.startsWith("-") &&
        !subcommandPaths.some((route) => route[0] === next);
      i += takesValue ? 2 : 1;
      continue;
    }
    positional.push(token);
    if (
      subcommandPaths.some(
        (route) =>
          route.length === positional.length &&
          route.every((part, index) => part === positional[index]),
      )
    ) {
      return true;
    }
    if (
      !subcommandPaths.some(
        (route) =>
          positional.length < route.length &&
          positional.every((part, index) => part === route[index]),
      )
    ) {
      return false;
    }
    i += 1;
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
  targets: readonly string[],
  valueFlags: ReadonlySet<string>,
): boolean {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--") {
      return false;
    }
    if (targets.includes(arg)) {
      return true;
    }
    i += valueFlags.has(arg) ? 2 : 1;
  }
  return false;
}

function hasGitFlag(flags: readonly string[], short: string, long?: string): boolean {
  return flags.some(
    (arg) => arg === long || (arg.startsWith("-") && !arg.startsWith("--") && arg.includes(short)),
  );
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
    return hasGitFlag(flags, "f", "--force");
  }
  if (sub === "branch") {
    return (
      hasGitFlag(flags, "D") ||
      (hasGitFlag(flags, "d", "--delete") && hasGitFlag(flags, "f", "--force"))
    );
  }
  return false;
}

function isGhMerge(sub: string | undefined, action: string | undefined): boolean {
  return (sub === "pr" || sub === "stack") && action === "merge";
}

function isHighImpactGh(tokens: readonly string[]): boolean {
  const subIndex = nextSubcommand(tokens, 1, GH_VALUE_FLAGS);
  const sub = tokens[subIndex];
  const action = tokens[nextSubcommand(tokens, subIndex + 1, GH_VALUE_FLAGS)];
  return (
    isGhMerge(sub, action) || (sub === "release" && (action === "create" || action === "delete"))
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
  const gatedPaths = CLI_GATED_SUBCOMMANDS.get(cmd);
  return gatedPaths !== undefined && hasGatedSubcommand(cmdTokens, gatedPaths);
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
      return hasFlagBeforeDoubleDash(rest, ["--no-verify"], GIT_PUSH_VALUE_FLAGS);
    }
    return false;
  }
  if (cmd === "gh" || cmd.startsWith("gh-")) {
    const subIndex = nextSubcommand(cmdTokens, 1, GH_VALUE_FLAGS);
    const actionIndex = nextSubcommand(cmdTokens, subIndex + 1, GH_VALUE_FLAGS);
    return (
      isGhMerge(cmdTokens[subIndex], cmdTokens[actionIndex]) &&
      hasFlagBeforeDoubleDash(
        cmdTokens.slice(actionIndex + 1),
        ["--admin", "--admin=true"],
        GH_MERGE_VALUE_FLAGS,
      )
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

async function inspectCallExpr(
  sh: ShSyntax,
  call: CallExpr,
  reader: SourceReader,
  context: ScanContext,
): Promise<boolean> {
  const rawTokens = call.args.map((word) => wordText(word, reader));
  const cmdTokens = await unwrapCommandTokens(rawTokens, context.depth, (raw) =>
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
    return true;
  }
  return await scanParsedAst(sh, parsed, context);
}

const SHELL_RESERVED_WORDS = new Set([
  "if",
  "then",
  "else",
  "elif",
  "fi",
  "case",
  "esac",
  "for",
  "select",
  "while",
  "until",
  "do",
  "done",
  "in",
  "time",
  "coproc",
  "function",
  "foreach",
  "repeat",
  "!",
  "{",
  "}",
  "[[",
  "]]",
]);

const SIMPLE_ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;
const PLAIN_SAFE_WORD_CHAR = /^[A-Za-z0-9_./:@%+=,*?-]$/u;
const SIMPLE_SEPARATORS = new Set([" ", "\t", ";", "&", "|", ">"]);
const UNSAFE_DOUBLE_QUOTE_CHARS = /[$`\\\n\r\0]/u;
const UNSAFE_SINGLE_QUOTE_CHARS = /[\n\r\0]/u;

interface SimpleToken {
  readonly value: string;
  readonly envAssignment: boolean;
  readonly quoted: boolean;
}

interface SimpleParseState {
  hasFileOutput: boolean;
  hasEnvAssignment: boolean;
}

export type SimpleSeparator = ";" | "&&" | "||" | "|";

export interface SimpleSegment {
  readonly tokens: readonly string[];
  readonly tokenQuoted?: readonly boolean[];
  readonly hasEnvAssignment?: boolean;
  readonly envNames?: readonly string[];
  readonly separator: SimpleSeparator | undefined;
}

interface SimpleSegmentsParse {
  readonly segments: readonly SimpleSegment[];
  readonly hasFileOutput: boolean;
  readonly hasEnvAssignment: boolean;
}

interface SimpleParse {
  readonly commands: readonly (readonly string[])[];
  readonly hasFileOutput: boolean;
  readonly hasEnvAssignment: boolean;
}

function isDigitChar(ch: string | undefined): boolean {
  return ch !== undefined && ch >= "0" && ch <= "9";
}

function isSimpleSeparator(ch: string | undefined): boolean {
  return ch === undefined || SIMPLE_SEPARATORS.has(ch);
}

function readQuotedChunk(
  source: string,
  start: number,
  quote: "'" | '"',
): { readonly text: string; readonly next: number } | undefined {
  const close = source.indexOf(quote, start + 1);
  if (close === -1) {
    return undefined;
  }
  const inner = source.slice(start + 1, close);
  const forbidden = quote === '"' ? UNSAFE_DOUBLE_QUOTE_CHARS : UNSAFE_SINGLE_QUOTE_CHARS;
  return forbidden.test(inner) ? undefined : { text: inner, next: close + 1 };
}

function readSimpleWord(
  source: string,
  start: number,
): { readonly token: SimpleToken; readonly next: number } | undefined {
  let i = start;
  let value = "";
  let unquotedPrefix = "";
  let seenQuote = false;
  while (i < source.length) {
    const ch = source[i];
    if (ch === undefined || isSimpleSeparator(ch)) {
      break;
    }
    if (ch === "'" || ch === '"') {
      seenQuote = true;
      const chunk = readQuotedChunk(source, i, ch);
      if (chunk === undefined) {
        return undefined;
      }
      value += chunk.text;
      i = chunk.next;
      continue;
    }
    if (
      !PLAIN_SAFE_WORD_CHAR.test(ch) &&
      !(
        ch === "~" &&
        i === start &&
        !seenQuote &&
        (source[i + 1] === "/" || isSimpleSeparator(source[i + 1]))
      )
    ) {
      return undefined;
    }
    if (!seenQuote) {
      unquotedPrefix += ch;
    }
    value += ch;
    i += 1;
  }
  if (i === start) {
    return undefined;
  }
  return {
    token: {
      value,
      envAssignment: SIMPLE_ENV_ASSIGNMENT.test(unquotedPrefix),
      quoted: seenQuote,
    },
    next: i,
  };
}

function isSimpleOutputRedirectStart(source: string, index: number): boolean {
  let i = index;
  while (isDigitChar(source[i])) {
    i += 1;
  }
  return source[i] === ">";
}

function consumeSimpleOutputRedirect(
  source: string,
  start: number,
  state: SimpleParseState,
): number | undefined {
  let i = start;
  while (isDigitChar(source[i])) {
    i += 1;
  }
  if (source[i] !== ">") {
    return undefined;
  }
  i += 1;
  if (source[i] === "&") {
    return (isDigitChar(source[i + 1]) || source[i + 1] === "-") && isSimpleSeparator(source[i + 2])
      ? i + 2
      : undefined;
  }
  if (source[i] === ">") {
    i += 1;
  }
  const target = readSimpleWord(source, skipHorizontalSpace(source, i));
  if (target === undefined) {
    return undefined;
  }
  state.hasFileOutput = true;
  return target.next;
}

function isSafeSimpleCommand(tokens: readonly string[]): boolean {
  const rawCmd = tokens[0];
  if (
    rawCmd === undefined ||
    rawCmd === "" ||
    rawCmd.startsWith("-") ||
    SHELL_RESERVED_WORDS.has(rawCmd)
  ) {
    return false;
  }
  const cmd = path.posix.basename(rawCmd);
  // Both gates parse wrappers and high-impact commands, including all protection overrides.
  return (
    !SHELL_COMMANDS.has(cmd) &&
    cmd !== "eval" &&
    !isCommandWrapper(tokens) &&
    !matchHighImpactCommand(cmd, tokens)
  );
}

function finalizeSimpleSegment(
  tokens: readonly SimpleToken[],
  state: SimpleParseState,
):
  | {
      readonly tokens: readonly string[];
      readonly tokenQuoted: readonly boolean[];
      readonly hasEnvAssignment: boolean;
      readonly envNames: readonly string[];
    }
  | undefined {
  let start = 0;
  const envNames: string[] = [];
  while (start < tokens.length && tokens[start]?.envAssignment === true) {
    const raw = tokens[start]?.value ?? "";
    const eq = raw.indexOf("=");
    envNames.push(eq > 0 && raw[eq - 1] !== "+" ? raw.slice(0, eq) : "");
    start += 1;
  }
  if (start > 0) {
    state.hasEnvAssignment = true;
  }
  const rest = tokens.slice(start);
  return rest.length > 0
    ? {
        tokens: rest.map((token) => token.value),
        tokenQuoted: rest.map((token) => token.quoted),
        hasEnvAssignment: start > 0,
        envNames,
      }
    : undefined;
}

function consumeSimpleSeparator(
  command: string,
  index: number,
):
  | { readonly separator: SimpleSeparator; readonly next: number; readonly expectNext: boolean }
  | undefined {
  const ch = command[index];
  if (ch === ";") {
    return { separator: ";", next: index + 1, expectNext: false };
  }
  if (ch === "&") {
    return command[index + 1] === "&" && command[index + 2] !== "&"
      ? { separator: "&&", next: index + 2, expectNext: true }
      : undefined;
  }
  if (ch === "|" && command[index + 1] !== "&") {
    const step = command[index + 1] === "|" ? 2 : 1;
    return step === 2 && command[index + 2] === "|"
      ? undefined
      : { separator: step === 2 ? "||" : "|", next: index + step, expectNext: true };
  }
  return undefined;
}

function skipHorizontalSpace(source: string, start: number): number {
  let i = start;
  while (source[i] === " " || source[i] === "\t") {
    i += 1;
  }
  return i;
}

function consumeSimpleSegmentItem(
  command: string,
  index: number,
  current: SimpleToken[],
  state: SimpleParseState,
): number | undefined {
  if (isSimpleOutputRedirectStart(command, index)) {
    return consumeSimpleOutputRedirect(command, index, state);
  }
  const parsed = readSimpleWord(command, index);
  if (parsed === undefined) {
    return undefined;
  }
  current.push(parsed.token);
  return parsed.next;
}

function readSimpleSegment(
  command: string,
  start: number,
  state: SimpleParseState,
):
  | {
      readonly tokens: readonly string[];
      readonly tokenQuoted: readonly boolean[];
      readonly hasEnvAssignment: boolean;
      readonly envNames: readonly string[];
      readonly separator: SimpleSeparator | undefined;
      readonly next: number;
      readonly expectNext: boolean;
    }
  | undefined {
  const current: SimpleToken[] = [];
  let i = skipHorizontalSpace(command, start);
  while (i < command.length) {
    const sep = consumeSimpleSeparator(command, i);
    if (sep !== undefined) {
      const finalized = finalizeSimpleSegment(current, state);
      return finalized === undefined
        ? undefined
        : { ...finalized, separator: sep.separator, next: sep.next, expectNext: sep.expectNext };
    }
    const next = consumeSimpleSegmentItem(command, i, current, state);
    if (next === undefined) {
      return undefined;
    }
    i = skipHorizontalSpace(command, next);
  }
  const finalized = finalizeSimpleSegment(current, state);
  return finalized === undefined
    ? undefined
    : { ...finalized, separator: undefined, next: i, expectNext: false };
}

/**
 * Literal single-line commands and pipelines (`&&`, `||`, `|`, `;`) with each
 * segment's trailing separator. Callers must check command heads and separators.
 */
export function parseSimpleSegments(command: string): SimpleSegmentsParse | undefined {
  const segments: SimpleSegment[] = [];
  const state: SimpleParseState = { hasFileOutput: false, hasEnvAssignment: false };
  let i = skipHorizontalSpace(command, 0);
  let expectNext = false;
  while (i < command.length) {
    const segment = readSimpleSegment(command, i, state);
    if (segment === undefined) {
      return undefined;
    }
    segments.push({
      tokens: segment.tokens,
      tokenQuoted: segment.tokenQuoted,
      hasEnvAssignment: segment.hasEnvAssignment,
      envNames: segment.envNames,
      separator: segment.separator,
    });
    expectNext = segment.expectNext;
    i = skipHorizontalSpace(command, segment.next);
  }
  return !expectNext && segments.length > 0
    ? {
        segments,
        hasFileOutput: state.hasFileOutput,
        hasEnvAssignment: state.hasEnvAssignment,
      }
    : undefined;
}

/**
 * Literal single-line commands and pipelines (`&&`, `||`, `|`, `;`) without
 * expansions, subshells, escapes or heredocs. Reports file-output redirects
 * and leading env assignments separately from fd duplications. Callers must
 * check command heads.
 */
export function parseSimpleCommands(command: string): SimpleParse | undefined {
  const parsed = parseSimpleSegments(command);
  return parsed === undefined
    ? undefined
    : {
        commands: parsed.segments.map((segment) => segment.tokens),
        hasFileOutput: parsed.hasFileOutput,
        hasEnvAssignment: parsed.hasEnvAssignment,
      };
}

function canFastPathSafe(command: string): boolean {
  return parseSimpleCommands(command)?.commands.every(isSafeSimpleCommand) === true;
}

export async function isHighImpactBash(command: string): Promise<boolean> {
  if (command.trim() === "" || canFastPathSafe(command)) {
    return false;
  }
  return await scanBash(await loadShSyntax(), command, {
    depth: 0,
    matcher: matchHighImpactCommand,
  });
}

/**
 * Reports whether a shell command invokes a real protection-bypass flag (`gh pr/stack merge --admin`,
 * `git commit --no-verify` / `-n`, or `git push --no-verify`), ignoring quoted commit/PR bodies
 * and operands after `--` on valid Bash commands and failing closed (`true`) when the command
 * cannot be parsed as Bash.
 */
export async function hasProtectionBypassFlag(command: string): Promise<boolean> {
  if (command.trim() === "" || canFastPathSafe(command)) {
    return false;
  }
  return await scanBash(await loadShSyntax(), command, {
    depth: 0,
    matcher: matchProtectionBypassCommand,
  });
}
