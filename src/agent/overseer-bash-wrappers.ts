import * as path from "node:path";

interface WrapperSpec {
  readonly shortValueFlags?: ReadonlySet<string>;
  readonly longValueFlags?: ReadonlySet<string>;
  readonly allowAssignments?: boolean;
  readonly allowBareDashFlag?: boolean;
  readonly positionalBeforeCommand?: number;
  readonly splitStringShort?: string;
  readonly splitStringLong?: string;
  readonly callShort?: string;
  readonly callLongFlags?: ReadonlySet<string>;
  readonly shellShort?: string;
  readonly shellLong?: string;
  readonly nonExecShortFlags?: ReadonlySet<string>;
}

type WrapperStep =
  | { readonly kind: "end_options" }
  | { readonly kind: "non_exec" }
  | { readonly kind: "split_inline"; readonly payload: string }
  | { readonly kind: "split_next" }
  | { readonly kind: "call_inline"; readonly payload: string }
  | { readonly kind: "call_next" }
  | { readonly kind: "advance"; readonly count: number; readonly shellMode?: boolean }
  | { readonly kind: "stop" };

export interface ShellRunnerArgs {
  readonly commandString: string | undefined;
  readonly readsStdin: boolean;
}

export type SplitEnvString = (raw: string) => Promise<readonly string[]>;

export const SHELL_COMMANDS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
export const MAX_SHELL_NESTING = 3;

export function isCommandWrapper(tokens: readonly string[]): boolean {
  return wrapperInvocation(tokens) !== undefined;
}

const SHELL_LONG_VALUE_FLAGS = new Set(["--rcfile", "--init-file"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;

const NPM_RUNNER_VALUE_FLAGS = new Set([
  "--package",
  "--prefix",
  "--userconfig",
  "--cache",
  "--registry",
  "--workspace",
  "--script-shell",
  "--loglevel",
  "--omit",
  "--include",
]);

const PNPM_RUNNER_VALUE_FLAGS = new Set([
  "--package",
  "--dir",
  "--env-file",
  "--store-dir",
  "--state-dir",
  "--npmrc-auth-file",
  "--userconfig",
  "--registry",
  "--workspace-packages",
  "--reporter",
  "--loglevel",
  "--filter",
]);

const PNPM_DLX_WRAPPER: WrapperSpec = {
  shortValueFlags: new Set(["C", "F", "p"]),
  longValueFlags: new Set([
    ...PNPM_RUNNER_VALUE_FLAGS,
    "--package",
    "--allow-build",
    "--cpu",
    "--os",
    "--libc",
  ]),
  shellShort: "c",
  shellLong: "--shell-mode",
};

const NPM_EXEC_WRAPPER: WrapperSpec = {
  shortValueFlags: new Set(["p", "w"]),
  longValueFlags: new Set([...NPM_RUNNER_VALUE_FLAGS, "--allow-scripts"]),
  callShort: "c",
  callLongFlags: new Set(["--call"]),
};

const TIMEOUT_WRAPPER: WrapperSpec = {
  shortValueFlags: new Set(["k", "s"]),
  longValueFlags: new Set(["--kill-after", "--signal"]),
  positionalBeforeCommand: 1,
};

/**
 * Option-argument tables for command wrappers across BSD/macOS and GNU variants:
 * - `env(1)`: `-a`, `-C`, `-P`, `-S`, `-u`, `--argv0`, `--chdir`, `--split-string`, `--unset`, `NAME=VALUE`, `-`, `--`
 * - `sudo(8)`: `-C`, `-D`, `-R`, `-T`, `-U`, `-c`, `-g`, `-h`, `-p`, `-r`, `-t`, `-u`, `VAR=VALUE`, `--`
 * - `timeout(1)`: `-k`, `-s`, `--kill-after`, `--signal`, `--`, plus positional `DURATION`
 * - `stdbuf(1)`: `-i`, `-o`, `-e`, `--input`, `--output`, `--error`
 * - `flock(1)`: `-w`, `-E`, `--timeout`, `--conflict-exit-code`, `-c`/`--command`/`--call`, `--`, plus positional lock file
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
  ["timeout", TIMEOUT_WRAPPER],
  ["gtimeout", TIMEOUT_WRAPPER],
  [
    "stdbuf",
    {
      shortValueFlags: new Set(["i", "o", "e"]),
      longValueFlags: new Set(["--input", "--output", "--error"]),
    },
  ],
  [
    "flock",
    {
      shortValueFlags: new Set(["w", "E"]),
      longValueFlags: new Set(["--timeout", "--conflict-exit-code"]),
      callShort: "c",
      callLongFlags: new Set(["--call", "--command"]),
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
      longValueFlags: NPM_RUNNER_VALUE_FLAGS,
      callShort: "c",
      callLongFlags: new Set(["--call"]),
    },
  ],
  ["pnpx", PNPM_DLX_WRAPPER],
  ["pnx", PNPM_DLX_WRAPPER],
  ["corepack", {}],
  [
    "bunx",
    {
      shortValueFlags: new Set(["p"]),
      longValueFlags: new Set([
        "--package",
        "--cwd",
        "--env-file",
        "--minimum-release-age",
        "--registry",
        "--ca",
        "--cafile",
      ]),
    },
  ],
]);

interface PackageRunner {
  readonly options: WrapperSpec;
  readonly subcommands: ReadonlyMap<string, WrapperSpec>;
}

const PACKAGE_RUNNERS = new Map<string, PackageRunner>([
  [
    "pnpm",
    {
      options: {
        shortValueFlags: new Set(["C", "F"]),
        longValueFlags: PNPM_RUNNER_VALUE_FLAGS,
      },
      subcommands: new Map([
        [
          "exec",
          {
            shortValueFlags: new Set(["C", "F"]),
            longValueFlags: PNPM_RUNNER_VALUE_FLAGS,
            shellShort: "c",
            shellLong: "--shell-mode",
          },
        ],
        ["dlx", PNPM_DLX_WRAPPER],
      ]),
    },
  ],
  [
    "npm",
    {
      options: {
        shortValueFlags: new Set(["w"]),
        longValueFlags: NPM_RUNNER_VALUE_FLAGS,
      },
      subcommands: new Map([
        ["exec", NPM_EXEC_WRAPPER],
        ["x", NPM_EXEC_WRAPPER],
      ]),
    },
  ],
  [
    "yarn",
    {
      options: {
        longValueFlags: new Set(["--cwd", "--mode"]),
      },
      subcommands: new Map([
        ["exec", { longValueFlags: new Set(["--cwd"]) }],
        [
          "dlx",
          {
            shortValueFlags: new Set(["p"]),
            longValueFlags: new Set(["--package"]),
          },
        ],
      ]),
    },
  ],
  [
    "bun",
    {
      options: {
        longValueFlags: new Set(["--cwd", "--env-file", "--config"]),
      },
      subcommands: new Map([
        [
          "x",
          {
            shortValueFlags: new Set(["p"]),
            longValueFlags: new Set([
              "--package",
              "--cwd",
              "--env-file",
              "--minimum-release-age",
              "--registry",
              "--ca",
              "--cafile",
            ]),
          },
        ],
      ]),
    },
  ],
]);

function classifyLongWrapperFlag(arg: string, spec: WrapperSpec): WrapperStep {
  if (arg === "--") {
    return { kind: "end_options" };
  }
  if (
    spec.shellLong !== undefined &&
    (arg === spec.shellLong || arg === `${spec.shellLong}=true`)
  ) {
    return { kind: "advance", count: 1, shellMode: true };
  }
  if (spec.callLongFlags !== undefined) {
    if (spec.callLongFlags.has(arg)) {
      return { kind: "call_next" };
    }
    for (const flag of spec.callLongFlags) {
      const prefix = `${flag}=`;
      if (arg.startsWith(prefix)) {
        return { kind: "call_inline", payload: arg.slice(prefix.length) };
      }
    }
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
  let shellMode = false;
  for (let j = 1; j < arg.length; j += 1) {
    const ch = arg[j] ?? "";
    if (spec.nonExecShortFlags?.has(ch) === true) {
      return { kind: "non_exec" };
    }
    if (spec.shellShort === ch) {
      shellMode = true;
      continue;
    }
    if (spec.callShort === ch) {
      return j < arg.length - 1
        ? { kind: "call_inline", payload: arg.slice(j + 1) }
        : { kind: "call_next" };
    }
    if (spec.splitStringShort === ch) {
      return j < arg.length - 1
        ? { kind: "split_inline", payload: arg.slice(j + 1) }
        : { kind: "split_next" };
    }
    if (spec.shortValueFlags?.has(ch) === true) {
      return { kind: "advance", count: j === arg.length - 1 ? 2 : 1, shellMode };
    }
  }
  return { kind: "advance", count: 1, shellMode };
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

function shellRunnerTokens(script: string | undefined): readonly string[] {
  return script === undefined || script.trim() === "" ? [] : ["sh", "-c", script];
}

function positionalWrapperTokens(
  spec: WrapperSpec,
  rest: readonly string[],
): readonly string[] | undefined {
  if ((spec.positionalBeforeCommand ?? 0) === 0) {
    return;
  }
  const [first, second] = rest;
  if (first === undefined) {
    return;
  }
  if (first === "--") {
    return rest.slice(1);
  }
  if (spec.callShort !== undefined) {
    const flag = `-${spec.callShort}`;
    if (first === flag) {
      return shellRunnerTokens(second);
    }
    if (first.startsWith(flag) && first.length > flag.length) {
      return shellRunnerTokens(first.slice(flag.length));
    }
  }
  if (spec.callLongFlags !== undefined) {
    if (spec.callLongFlags.has(first)) {
      return shellRunnerTokens(second);
    }
    for (const flag of spec.callLongFlags) {
      const prefix = `${flag}=`;
      if (first.startsWith(prefix)) {
        return shellRunnerTokens(first.slice(prefix.length));
      }
    }
  }
  return;
}

function wrapperOperands(spec: WrapperSpec, args: readonly string[]) {
  let index = 0;
  let shellMode = false;
  while (index < args.length) {
    const step = classifyWrapperOption(args[index] ?? "", spec);
    if (step.kind === "stop") {
      break;
    }
    if (step.kind === "non_exec") {
      return { tokens: [] };
    }
    if (step.kind === "end_options") {
      index = skipPostOptionAssignments(args, index + 1, spec.allowAssignments === true);
      break;
    }
    if (step.kind === "advance") {
      shellMode ||= step.shellMode === true;
      index += step.count;
      continue;
    }
    if (step.kind === "call_inline") {
      return { tokens: shellRunnerTokens(step.payload) };
    }
    if (step.kind === "call_next") {
      return { tokens: shellRunnerTokens(args[index + 1]) };
    }
    return { index, step };
  }
  const rest = args.slice(index + (spec.positionalBeforeCommand ?? 0));
  if (shellMode) {
    return { tokens: shellRunnerTokens(rest.join(" ")) };
  }
  return { tokens: positionalWrapperTokens(spec, rest) ?? rest };
}

function wrapperInvocation(
  tokens: readonly string[],
): { readonly spec: WrapperSpec; readonly consumed: number } | undefined {
  const head = path.posix.basename(tokens[0] ?? "");
  const single = COMMAND_WRAPPERS.get(head);
  if (single !== undefined) {
    return { spec: single, consumed: 1 };
  }
  const runner = PACKAGE_RUNNERS.get(head);
  if (runner === undefined) {
    return;
  }
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("-")) {
      break;
    }
    const step = classifyWrapperOption(token, runner.options);
    if (step.kind === "advance") {
      index += step.count;
      continue;
    }
    break;
  }
  const subcommand = tokens[index];
  const spec = subcommand === undefined ? undefined : runner.subcommands.get(subcommand);
  return spec === undefined ? undefined : { spec, consumed: index + 1 };
}

/** Literal command arguments only. env -S needs a separate shell parse. */
export function unwrapSimpleCommand(tokens: readonly string[]): readonly string[] {
  let current = tokens;
  while (current.length > 0) {
    const invocation = wrapperInvocation(current);
    if (invocation === undefined) {
      break;
    }
    current = wrapperOperands(invocation.spec, current.slice(invocation.consumed)).tokens ?? [];
  }
  return current;
}

export async function unwrapCommandTokens(
  tokens: readonly string[],
  depth: number,
  splitEnvString: SplitEnvString,
): Promise<readonly string[]> {
  let current = tokens;
  let currentDepth = depth;
  while (current.length > 0) {
    const invocation = wrapperInvocation(current);
    if (invocation === undefined) {
      return current;
    }
    let args = current.slice(invocation.consumed);
    let operands = wrapperOperands(invocation.spec, args);
    while (operands.step !== undefined) {
      if (currentDepth >= MAX_SHELL_NESTING) {
        return [];
      }
      args = [...(await spliceSplitString(splitEnvString, args, operands.index, operands.step))];
      operands = wrapperOperands(invocation.spec, args);
      currentDepth++;
    }
    current = operands.tokens;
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
