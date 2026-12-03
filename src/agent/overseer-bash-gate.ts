import * as path from "node:path";
import type * as shSyntax from "sh-syntax";
import type { CallExpr, File, Redirect, ShOptions, Stmt, Word, WordPart } from "sh-syntax";

type ShSyntax = typeof shSyntax;

interface SourceReader {
  readonly source: string;
  readonly charIndex: (byteOffset: number) => number;
}

interface WrapperSpec {
  readonly shortValueFlags?: ReadonlySet<string>;
  readonly longValueFlags?: ReadonlySet<string>;
  readonly allowAssignments?: boolean;
  readonly allowBareDashFlag?: boolean;
  readonly positionalBeforeCommand?: number;
  readonly splitStringShort?: string;
  readonly splitStringLong?: string;
  readonly nonExecShortFlags?: ReadonlySet<string>;
}

type WrapperStep =
  | { readonly kind: "end_options" }
  | { readonly kind: "non_exec" }
  | { readonly kind: "split_inline"; readonly payload: string }
  | { readonly kind: "split_next" }
  | { readonly kind: "advance"; readonly count: number }
  | { readonly kind: "stop" };

interface ShellRunnerArgs {
  readonly commandString: string | undefined;
  readonly readsStdin: boolean;
}

type CommandMatcher = (cmd: string, cmdTokens: readonly string[]) => boolean;
type CommitArgOutcome = "stop" | "bypass" | "consume_next" | "skip";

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

const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const SHELL_LONG_VALUE_FLAGS = new Set(["--rcfile", "--init-file"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const MAX_SHELL_NESTING = 3;

const CLI_GATED_SUBCOMMANDS = new Map<string, string>([
  ["npm", "publish"],
  ["pnpm", "publish"],
  ["yarn", "publish"],
  ["wrangler", "deploy"],
  ["chezmoi", "apply"],
]);

const NPX_VALUE_FLAGS = new Set([
  "-p",
  "-w",
  "--package",
  "--prefix",
  "--userconfig",
  "--cache",
  "--registry",
  "--workspace",
]);

/**
 * Option-argument tables for command wrappers across BSD/macOS and GNU variants:
 * - `env(1)`: `-a`, `-C`, `-P`, `-S`, `-u`, `--argv0`, `--chdir`, `--split-string`, `--unset`, `NAME=VALUE`, `-`, `--`
 * - `sudo(8)`: `-C`, `-D`, `-R`, `-T`, `-U`, `-c`, `-g`, `-h`, `-p`, `-r`, `-t`, `-u`, `VAR=VALUE`, `--`
 * - `timeout(1)`: `-k`, `-s`, `--kill-after`, `--signal`, `--`, plus positional `DURATION`
 */
const COMMAND_WRAPPERS = new Map<string, WrapperSpec>([
  [
    "env",
    {
      shortValueFlags: new Set(["a", "C", "P", "S", "u"]),
      longValueFlags: new Set(["--argv0", "--chdir", "--split-string", "--unset"]),
      allowAssignments: true,
      allowBareDashFlag: true,
      splitStringShort: "S",
      splitStringLong: "--split-string",
    },
  ],
  [
    "sudo",
    {
      shortValueFlags: new Set(["C", "D", "R", "T", "U", "c", "g", "h", "p", "r", "t", "u"]),
      longValueFlags: new Set([
        "--chdir",
        "--chroot",
        "--close-from",
        "--command-timeout",
        "--group",
        "--host",
        "--login-class",
        "--other-user",
        "--prompt",
        "--role",
        "--type",
        "--user",
      ]),
      allowAssignments: true,
    },
  ],
  [
    "timeout",
    {
      shortValueFlags: new Set(["k", "s"]),
      longValueFlags: new Set(["--kill-after", "--signal"]),
      positionalBeforeCommand: 1,
    },
  ],
  ["command", { nonExecShortFlags: new Set(["v", "V"]) }],
  ["exec", { shortValueFlags: new Set(["a"]) }],
  ["builtin", {}],
  ["nohup", {}],
  [
    "time",
    {
      shortValueFlags: new Set(["f", "o"]),
      longValueFlags: new Set(["--format", "--output"]),
    },
  ],
  [
    "nice",
    {
      shortValueFlags: new Set(["n"]),
      longValueFlags: new Set(["--adjustment"]),
    },
  ],
  [
    "xargs",
    {
      shortValueFlags: new Set(["E", "I", "J", "L", "n", "P", "R", "s", "S", "d", "a"]),
      longValueFlags: new Set([
        "--max-lines",
        "--max-args",
        "--max-procs",
        "--max-chars",
        "--delimiter",
        "--arg-file",
        "--process-slot-var",
      ]),
    },
  ],
  [
    "npx",
    {
      shortValueFlags: new Set(["p", "w"]),
      longValueFlags: new Set([
        "--package",
        "--prefix",
        "--userconfig",
        "--cache",
        "--registry",
        "--workspace",
      ]),
    },
  ],
  [
    "bunx",
    {
      shortValueFlags: new Set(["p"]),
      longValueFlags: new Set(["--package"]),
    },
  ],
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

async function parseShellAst(sh: ShSyntax, command: string): Promise<File | undefined> {
  const attempts: readonly ShOptions[] = [
    {},
    { recoverErrors: 16 },
    { variant: sh.LangVariant.LangZsh },
    { variant: sh.LangVariant.LangZsh, recoverErrors: 16 },
  ];
  for (const options of attempts) {
    try {
      return await sh.parse(command, options);
    } catch {
      continue;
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

function classifyLongWrapperFlag(arg: string, spec: WrapperSpec): WrapperStep {
  if (arg === "--") {
    return { kind: "end_options" };
  }
  if (spec.splitStringLong !== undefined) {
    if (arg === spec.splitStringLong) {
      return { kind: "split_next" };
    }
    const prefix = `${spec.splitStringLong}=`;
    if (arg.startsWith(prefix)) {
      return { kind: "split_inline", payload: arg.slice(prefix.length) };
    }
  }
  return { kind: "advance", count: spec.longValueFlags?.has(arg) === true ? 2 : 1 };
}

function classifyShortWrapperFlag(arg: string, spec: WrapperSpec): WrapperStep {
  for (let j = 1; j < arg.length; j += 1) {
    const ch = arg[j] ?? "";
    if (spec.nonExecShortFlags?.has(ch) === true) {
      return { kind: "non_exec" };
    }
    if (spec.splitStringShort === ch) {
      return j < arg.length - 1
        ? { kind: "split_inline", payload: arg.slice(j + 1) }
        : { kind: "split_next" };
    }
    if (spec.shortValueFlags?.has(ch) === true) {
      return { kind: "advance", count: j === arg.length - 1 ? 2 : 1 };
    }
  }
  return { kind: "advance", count: 1 };
}

function classifyWrapperOption(arg: string, spec: WrapperSpec): WrapperStep {
  if (arg.startsWith("--")) {
    return classifyLongWrapperFlag(arg, spec);
  }
  if (arg === "-") {
    return spec.allowBareDashFlag === true ? { kind: "advance", count: 1 } : { kind: "stop" };
  }
  if (arg.startsWith("-")) {
    return classifyShortWrapperFlag(arg, spec);
  }
  if (spec.allowAssignments === true && ENV_ASSIGNMENT.test(arg)) {
    return { kind: "advance", count: 1 };
  }
  return { kind: "stop" };
}

async function splitEnvString(sh: ShSyntax, raw: string): Promise<readonly string[]> {
  if (raw.trim() === "") {
    return [];
  }
  const ast = await parseShellAst(sh, raw);
  if (ast === undefined) {
    return [];
  }
  const firstCall = ast.stmts.find((stmt) => stmt.cmd?.type === "CallExpr")?.cmd;
  if (firstCall?.type !== "CallExpr") {
    return [];
  }
  const reader: SourceReader = { source: raw, charIndex: sh.createSourceIndex(raw) };
  return firstCall.args.map((word) => wordText(word, reader));
}

function extractNpxCallScript(args: readonly string[]): string | undefined {
  let i = 0;
  while (i < args.length) {
    const arg = args[i] ?? "";
    if (arg === "--" || !arg.startsWith("-")) {
      return undefined;
    }
    if (arg === "-c" || arg === "--call") {
      return args[i + 1];
    }
    if (arg.startsWith("--call=")) {
      return arg.slice("--call=".length);
    }
    i += NPX_VALUE_FLAGS.has(arg) ? 2 : 1;
  }
  return undefined;
}

function skipPostOptionAssignments(
  args: readonly string[],
  start: number,
  allowAssignments: boolean,
): number {
  if (!allowAssignments) {
    return start;
  }
  let index = start;
  while (index < args.length && ENV_ASSIGNMENT.test(args[index] ?? "")) {
    index += 1;
  }
  return index;
}

async function spliceSplitString(
  sh: ShSyntax,
  args: readonly string[],
  index: number,
  step:
    | { readonly kind: "split_inline"; readonly payload: string }
    | { readonly kind: "split_next" },
): Promise<readonly string[]> {
  const payload = step.kind === "split_inline" ? step.payload : (args[index + 1] ?? "");
  const tailIndex = step.kind === "split_inline" ? index + 1 : index + 2;
  const split = await splitEnvString(sh, payload);
  return [...split, ...args.slice(tailIndex)];
}

async function unwrapSingleWrapper(
  sh: ShSyntax,
  spec: WrapperSpec,
  args: readonly string[],
  depth: number,
): Promise<{ readonly tokens: readonly string[]; readonly depth: number }> {
  let current = args;
  let index = 0;
  let splitDepth = depth;
  while (index < current.length) {
    const step = classifyWrapperOption(current[index] ?? "", spec);
    if (step.kind === "stop") {
      break;
    }
    if (step.kind === "non_exec") {
      return { tokens: [], depth: splitDepth };
    }
    if (step.kind === "end_options") {
      index = skipPostOptionAssignments(current, index + 1, spec.allowAssignments === true);
      break;
    }
    if (step.kind === "advance") {
      index += step.count;
      continue;
    }
    if (splitDepth >= MAX_SHELL_NESTING) {
      return { tokens: [], depth: splitDepth };
    }
    current = await spliceSplitString(sh, current, index, step);
    index = 0;
    splitDepth += 1;
  }
  return { tokens: current.slice(index + (spec.positionalBeforeCommand ?? 0)), depth: splitDepth };
}

async function unwrapCommandTokens(
  sh: ShSyntax,
  tokens: readonly string[],
  depth: number,
): Promise<readonly string[]> {
  let current = tokens;
  let currentDepth = depth;
  while (current.length > 0) {
    const head = path.posix.basename(current[0] ?? "");
    if (head === "npx") {
      const script = extractNpxCallScript(current.slice(1));
      if (script !== undefined) {
        return ["sh", "-c", script];
      }
    }
    const spec = COMMAND_WRAPPERS.get(head);
    if (spec === undefined) {
      return current;
    }
    const unwrapped = await unwrapSingleWrapper(sh, spec, current.slice(1), currentDepth);
    current = unwrapped.tokens;
    currentDepth = unwrapped.depth;
  }
  return current;
}

function classifyShellFlag(arg: string): {
  readonly hasC: boolean;
  readonly hasS: boolean;
  readonly consumesNext: boolean;
} {
  if (arg.startsWith("--")) {
    return { hasC: false, hasS: false, consumesNext: SHELL_LONG_VALUE_FLAGS.has(arg) };
  }
  const isMinus = arg.startsWith("-");
  const body = arg.slice(1);
  return {
    hasC: isMinus && body.includes("c"),
    hasS: isMinus && body.includes("s"),
    consumesNext: body.endsWith("o") || body.endsWith("O"),
  };
}

function isShellOptionToken(arg: string): boolean {
  return arg.length > 1 && (arg.startsWith("-") || arg.startsWith("+"));
}

function buildShellRunnerArgs(
  hasC: boolean,
  hasS: boolean,
  operand: string | undefined,
): ShellRunnerArgs {
  if (hasC) {
    return { commandString: operand, readsStdin: false };
  }
  return { commandString: undefined, readsStdin: hasS || operand === undefined || operand === "-" };
}

function parseShellRunnerArgs(args: readonly string[]): ShellRunnerArgs {
  let hasC = false;
  let hasS = false;
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--") {
      index += 1;
      break;
    }
    if (!isShellOptionToken(arg)) {
      break;
    }
    const flag = classifyShellFlag(arg);
    hasC = hasC || flag.hasC;
    hasS = hasS || flag.hasS;
    index += flag.consumesNext ? 2 : 1;
  }
  return buildShellRunnerArgs(hasC, hasS, args[index]);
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

function extractInlineScript(cmd: string, args: readonly string[]): string | undefined {
  if (SHELL_COMMANDS.has(cmd)) {
    return parseShellRunnerArgs(args).commandString;
  }
  if (cmd === "eval") {
    const evalArgs = args[0] === "--" ? args.slice(1) : args;
    const joined = evalArgs.join(" ");
    return joined.trim() === "" ? undefined : joined;
  }
  return undefined;
}

async function inspectCallExpr(
  sh: ShSyntax,
  call: CallExpr,
  reader: SourceReader,
  context: { readonly depth: number; readonly matcher: CommandMatcher },
): Promise<boolean> {
  const rawTokens = call.args.map((word) => wordText(word, reader));
  const cmdTokens = await unwrapCommandTokens(sh, rawTokens, context.depth);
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
    return script !== undefined && (await scanBash(sh, script, context.depth + 1, context.matcher));
  }
  return context.matcher(cmd, cmdTokens);
}

async function inspectShellRedirs(
  sh: ShSyntax,
  stmt: Stmt,
  reader: SourceReader,
  context: { readonly depth: number; readonly matcher: CommandMatcher },
): Promise<boolean> {
  if (stmt.cmd?.type !== "CallExpr" || context.depth >= MAX_SHELL_NESTING) {
    return false;
  }
  const rawTokens = stmt.cmd.args.map((word) => wordText(word, reader));
  const cmdTokens = await unwrapCommandTokens(sh, rawTokens, context.depth);
  const rawCmd = cmdTokens[0];
  if (rawCmd === undefined || !SHELL_COMMANDS.has(path.posix.basename(rawCmd))) {
    return false;
  }
  if (!parseShellRunnerArgs(cmdTokens.slice(1)).readsStdin) {
    return false;
  }
  for (const redir of stmt.redirs) {
    const body = extractShellStdinBody(sh, redir, reader);
    if (body !== undefined && (await scanBash(sh, body, context.depth + 1, context.matcher))) {
      return true;
    }
  }
  return false;
}

async function scanBash(
  sh: ShSyntax,
  command: string,
  depth: number,
  matcher: CommandMatcher,
): Promise<boolean> {
  if (command.trim() === "") {
    return false;
  }
  const ast = await parseShellAst(sh, command);
  if (ast === undefined) {
    return false;
  }
  const reader: SourceReader = { source: command, charIndex: sh.createSourceIndex(command) };
  const { calls, redirStmts } = collectAstNodes(sh, ast);
  const context = { depth, matcher };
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

export async function isHighImpactBash(command: string): Promise<boolean> {
  if (command.trim() === "") {
    return false;
  }
  return await scanBash(await loadShSyntax(), command, 0, matchHighImpactCommand);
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
  return await scanBash(await loadShSyntax(), command, 0, matchProtectionBypassCommand);
}
