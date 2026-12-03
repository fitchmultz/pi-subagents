import * as path from "node:path";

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

export interface ShellRunnerArgs {
  readonly commandString: string | undefined;
  readonly readsStdin: boolean;
}

export type SplitEnvString = (raw: string) => Promise<readonly string[]>;

export const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const MAX_SHELL_NESTING = 3;

const SHELL_LONG_VALUE_FLAGS = new Set(["--rcfile", "--init-file"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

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
  splitEnvString: SplitEnvString,
  args: readonly string[],
  index: number,
  step:
    | { readonly kind: "split_inline"; readonly payload: string }
    | { readonly kind: "split_next" },
): Promise<readonly string[]> {
  const payload = step.kind === "split_inline" ? step.payload : (args[index + 1] ?? "");
  const tailIndex = step.kind === "split_inline" ? index + 1 : index + 2;
  const split = await splitEnvString(payload);
  return [...split, ...args.slice(tailIndex)];
}

async function unwrapSingleWrapper(
  spec: WrapperSpec,
  args: readonly string[],
  depth: number,
  splitEnvString: SplitEnvString,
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
    current = await spliceSplitString(splitEnvString, current, index, step);
    index = 0;
    splitDepth += 1;
  }
  return { tokens: current.slice(index + (spec.positionalBeforeCommand ?? 0)), depth: splitDepth };
}

export async function unwrapCommandTokens(
  tokens: readonly string[],
  depth: number,
  splitEnvString: SplitEnvString,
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
    const unwrapped = await unwrapSingleWrapper(
      spec,
      current.slice(1),
      currentDepth,
      splitEnvString,
    );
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

export function parseShellRunnerArgs(args: readonly string[]): ShellRunnerArgs {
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

export function extractInlineScript(cmd: string, args: readonly string[]): string | undefined {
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

/** Fold POSIX unquoted backslash-newline continuations (`\\\r?\n` outside `'...'`). */
export function foldLineContinuations(command: string): string {
  let out = "";
  let inSingle = false;
  let i = 0;
  while (i < command.length) {
    const ch = command[i] ?? "";
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      }
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "\\") {
      if (command[i + 1] === "\n") {
        i += 2;
        continue;
      }
      if (command[i + 1] === "\r" && command[i + 2] === "\n") {
        i += 3;
        continue;
      }
      out += command.slice(i, i + 2);
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const FALLBACK_SEPARATORS = new Set([";", "|", "&", "(", ")"]);

interface FallbackLexerState {
  readonly segments: readonly (readonly string[])[];
  readonly current: readonly string[];
  readonly token: string;
  readonly hasToken: boolean;
  readonly quote: "'" | '"' | null;
}

function flushFallbackToken(state: FallbackLexerState): FallbackLexerState {
  if (!state.hasToken) {
    return state;
  }
  return {
    ...state,
    current: [...state.current, state.token],
    token: "",
    hasToken: false,
  };
}

function flushFallbackSegment(state: FallbackLexerState): FallbackLexerState {
  const flushed = flushFallbackToken(state);
  if (flushed.current.length === 0) {
    return flushed;
  }
  return {
    ...flushed,
    segments: [...flushed.segments, flushed.current],
    current: [],
  };
}

function consumeQuotedChar(
  line: string,
  index: number,
  state: FallbackLexerState,
): { readonly nextIndex: number; readonly nextState: FallbackLexerState } {
  const ch = line[index] ?? "";
  if (ch === state.quote) {
    return { nextIndex: index + 1, nextState: { ...state, quote: null } };
  }
  if (state.quote === '"' && ch === "\\" && index + 1 < line.length) {
    return {
      nextIndex: index + 2,
      nextState: { ...state, token: `${state.token}${line[index + 1] ?? ""}` },
    };
  }
  return { nextIndex: index + 1, nextState: { ...state, token: `${state.token}${ch}` } };
}

function consumeUnquotedChar(
  line: string,
  index: number,
  state: FallbackLexerState,
): { readonly nextIndex: number; readonly nextState: FallbackLexerState } {
  const ch = line[index] ?? "";
  if (ch === "'" || ch === '"') {
    return { nextIndex: index + 1, nextState: { ...state, quote: ch, hasToken: true } };
  }
  if (ch === "\\" && index + 1 < line.length) {
    return {
      nextIndex: index + 2,
      nextState: { ...state, token: `${state.token}${line[index + 1] ?? ""}`, hasToken: true },
    };
  }
  if (/\s/u.test(ch)) {
    return { nextIndex: index + 1, nextState: flushFallbackToken(state) };
  }
  if (FALLBACK_SEPARATORS.has(ch)) {
    return { nextIndex: index + 1, nextState: flushFallbackSegment(state) };
  }
  return {
    nextIndex: index + 1,
    nextState: { ...state, token: `${state.token}${ch}`, hasToken: true },
  };
}

/** Split an unparseable logical line into quote/comment-aware command segments. */
export function tokenizeFallbackSegments(line: string): readonly (readonly string[])[] {
  let state: FallbackLexerState = {
    segments: [],
    current: [],
    token: "",
    hasToken: false,
    quote: null,
  };
  let i = 0;
  while (i < line.length) {
    if (state.quote === null && line[i] === "#" && !state.hasToken) {
      break;
    }
    const step =
      state.quote === null
        ? consumeUnquotedChar(line, i, state)
        : consumeQuotedChar(line, i, state);
    i = step.nextIndex;
    state = step.nextState;
  }
  return flushFallbackSegment(state).segments;
}
