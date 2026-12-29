import * as path from "node:path";

interface WrapperSpec {
  readonly shortValueFlags?: ReadonlySet<string>;
  readonly longValueFlags?: ReadonlySet<string>;
  readonly allowAssignments?: boolean;
  readonly allowBareDashFlag?: boolean;
  readonly searchPathShort?: string;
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
  | {
      readonly kind: "advance";
      readonly count: number;
      readonly shellMode?: boolean;
      readonly envName?: string;
      readonly searchPathOverride?: boolean;
    }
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
const SHELL_PATH_VALUE_FLAGS = new Set(["--script-shell", "--shell"]);
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/u;

const NPM_RUNNER_VALUE_FLAGS = new Set([
  "--package",
  "--prefix",
  "--userconfig",
  "--cache",
  "--registry",
  "--workspace",
  "--fetch-retries",
  "--script-shell",
  "--shell",
  "--loglevel",
  "--omit",
  "--include",
  "--allow-scripts",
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
  shortValueFlags: new Set(["w", "C"]),
  longValueFlags: new Set(NPM_RUNNER_VALUE_FLAGS),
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
      searchPathShort: "P",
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
      shortValueFlags: new Set(["p", "w", "C"]),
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
        shortValueFlags: new Set(["w", "C"]),
        longValueFlags: NPM_RUNNER_VALUE_FLAGS,
        callShort: "c",
        callLongFlags: new Set(["--call"]),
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

function classifyLongCallFlag(arg: string, spec: WrapperSpec): WrapperStep | undefined {
  if (spec.callLongFlags === undefined) {
    return;
  }
  if (spec.callLongFlags.has(arg)) {
    return { kind: "call_next" };
  }
  for (const flag of spec.callLongFlags) {
    const prefix = `${flag}=`;
    if (arg.startsWith(prefix)) {
      return { kind: "call_inline", payload: arg.slice(prefix.length) };
    }
  }
  return;
}

function classifyLongSplitFlag(arg: string, spec: WrapperSpec): WrapperStep | undefined {
  const split = spec.splitStringLong;
  if (split === undefined) {
    return;
  }
  if (arg === split) {
    return { kind: "split_next" };
  }
  const prefix = `${split}=`;
  if (arg.startsWith(prefix)) {
    return { kind: "split_inline", payload: arg.slice(prefix.length) };
  }
  return;
}

function classifyLongWrapperFlag(
  arg: string,
  spec: WrapperSpec,
  next: string | undefined,
): WrapperStep {
  if (arg === "--") {
    return { kind: "end_options" };
  }
  if (
    spec.shellLong !== undefined &&
    (arg === spec.shellLong || arg === `${spec.shellLong}=true`)
  ) {
    return { kind: "advance", count: 1, shellMode: true };
  }
  const call = classifyLongCallFlag(arg, spec);
  if (call !== undefined) {
    return call;
  }
  const split = classifyLongSplitFlag(arg, spec);
  if (split !== undefined) {
    return split;
  }
  if (spec.longValueFlags?.has(arg) === true) {
    const consumesNext =
      next !== undefined &&
      !(NPM_RUNNER_VALUE_FLAGS.has(arg) && next === "--") &&
      !(SHELL_PATH_VALUE_FLAGS.has(arg) && next.length > 1 && next.startsWith("-"));
    return { kind: "advance", count: consumesNext ? 2 : 1 };
  }
  return { kind: "advance", count: 1 };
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
      if (j === arg.length - 1) {
        return { kind: "call_next" };
      }
      const payload = arg.slice(j + 1);
      return {
        kind: "call_inline",
        payload: payload.startsWith("=") ? payload.slice(1) : payload,
      };
    }
    if (spec.splitStringShort === ch) {
      return j < arg.length - 1
        ? { kind: "split_inline", payload: arg.slice(j + 1) }
        : { kind: "split_next" };
    }
    if (spec.shortValueFlags?.has(ch) === true) {
      return {
        kind: "advance",
        count: j === arg.length - 1 ? 2 : 1,
        shellMode,
        searchPathOverride: spec.searchPathShort === ch,
      };
    }
  }
  return { kind: "advance", count: 1, shellMode };
}

function envAssignmentName(token: string): string {
  const eq = token.indexOf("=");
  return eq > 0 && token[eq - 1] !== "+" ? token.slice(0, eq) : "";
}

function classifyWrapperOption(
  arg: string,
  spec: WrapperSpec,
  next: string | undefined,
): WrapperStep {
  if (arg.startsWith("--")) {
    return classifyLongWrapperFlag(arg, spec, next);
  }
  if (arg === "-") {
    return spec.allowBareDashFlag === true ? { kind: "advance", count: 1 } : { kind: "stop" };
  }
  if (arg.startsWith("-")) {
    return classifyShortWrapperFlag(arg, spec);
  }
  if (spec.allowAssignments === true && ENV_ASSIGNMENT.test(arg)) {
    return { kind: "advance", count: 1, envName: envAssignmentName(arg) };
  }
  return { kind: "stop" };
}

function skipPostOptionAssignments(
  args: readonly string[],
  start: number,
  allowAssignments: boolean,
  envAssignments?: string[],
): number {
  if (!allowAssignments) {
    return start;
  }
  let index = start;
  while (index < args.length && ENV_ASSIGNMENT.test(args[index] ?? "")) {
    envAssignments?.push(envAssignmentName(args[index] ?? ""));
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

function normalizeCallPayload(payload: string | undefined): string | undefined {
  return payload === undefined || payload.trim().length === 0 ? undefined : payload;
}

function nextCallOperand(args: readonly string[], index: number): string | undefined {
  const next = args[index + 1];
  return next === undefined || next.startsWith("-") ? undefined : next;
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

function recordEnvStep(
  step: Extract<WrapperStep, { readonly kind: "advance" }>,
  flags: { shellMode: boolean; searchPathOverride: boolean },
  envAssignments: string[],
): void {
  if (step.envName !== undefined) {
    envAssignments.push(step.envName);
  }
  flags.shellMode ||= step.shellMode === true;
  flags.searchPathOverride ||= step.searchPathOverride === true;
}

function wrapperOperands(spec: WrapperSpec, args: readonly string[], initialCallPayload?: string) {
  let index = 0;
  const flags = { shellMode: false, searchPathOverride: false };
  const envAssignments: string[] = [];
  let callPayload = normalizeCallPayload(initialCallPayload);
  while (index < args.length) {
    const step = classifyWrapperOption(args[index] ?? "", spec, args[index + 1]);
    if (step.kind === "stop") {
      break;
    }
    if (step.kind === "non_exec") {
      return { tokens: [], envAssignments, searchPathOverride: flags.searchPathOverride };
    }
    if (step.kind === "end_options") {
      index = skipPostOptionAssignments(
        args,
        index + 1,
        spec.allowAssignments === true,
        envAssignments,
      );
      break;
    }
    if (step.kind === "advance") {
      recordEnvStep(step, flags, envAssignments);
      index += step.count;
      continue;
    }
    if (step.kind === "call_inline") {
      callPayload = normalizeCallPayload(step.payload);
      index += 1;
      continue;
    }
    if (step.kind === "call_next") {
      const next = nextCallOperand(args, index);
      callPayload = normalizeCallPayload(next);
      index += next === undefined ? 1 : 2;
      continue;
    }
    return { index, step, envAssignments, searchPathOverride: flags.searchPathOverride };
  }
  if (callPayload !== undefined) {
    return {
      tokens: shellRunnerTokens(callPayload),
      envAssignments,
      searchPathOverride: flags.searchPathOverride,
    };
  }
  const rest = args.slice(index + (spec.positionalBeforeCommand ?? 0));
  if (flags.shellMode) {
    return {
      tokens: shellRunnerTokens(rest.join(" ")),
      envAssignments,
      searchPathOverride: flags.searchPathOverride,
    };
  }
  return {
    tokens: positionalWrapperTokens(spec, rest) ?? rest,
    envAssignments,
    searchPathOverride: flags.searchPathOverride,
  };
}

function scanPackageRunnerOptions(
  tokens: readonly string[],
  spec: WrapperSpec,
): { readonly index: number; readonly callPayload: string | undefined } {
  let index = 1;
  let callPayload: string | undefined;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (token === "--") {
      index += 1;
      break;
    }
    if (!token.startsWith("-")) {
      break;
    }
    const step = classifyWrapperOption(token, spec, tokens[index + 1]);
    if (step.kind === "call_inline") {
      callPayload = normalizeCallPayload(step.payload);
      index += 1;
      continue;
    }
    if (step.kind === "call_next") {
      const next = nextCallOperand(tokens, index);
      callPayload = normalizeCallPayload(next);
      index += next === undefined ? 1 : 2;
      continue;
    }
    if (step.kind === "advance") {
      index += step.count;
      continue;
    }
    break;
  }
  return { index, callPayload };
}

function wrapperInvocation(tokens: readonly string[]):
  | {
      readonly spec: WrapperSpec;
      readonly consumed: number;
      readonly initialCallPayload: string | undefined;
    }
  | undefined {
  const head = path.posix.basename(tokens[0] ?? "");
  const single = COMMAND_WRAPPERS.get(head);
  if (single !== undefined) {
    return { spec: single, consumed: 1, initialCallPayload: undefined };
  }
  const runner = PACKAGE_RUNNERS.get(head);
  if (runner === undefined) {
    return;
  }
  const { index, callPayload } = scanPackageRunnerOptions(tokens, runner.options);
  const subcommand = tokens[index];
  const spec = subcommand === undefined ? undefined : runner.subcommands.get(subcommand);
  if (spec === undefined) {
    return;
  }
  return {
    spec,
    consumed: index + 1,
    initialCallPayload: subcommand === "exec" || subcommand === "x" ? callPayload : undefined,
  };
}

export interface UnwrappedSimpleCommand {
  readonly tokens: readonly string[];
  readonly envAssignments: readonly string[];
  readonly searchPathOverride: boolean;
}

/** Literal command arguments plus consumed env assignments and search-path overrides. */
export function unwrapSimpleCommandDetails(tokens: readonly string[]): UnwrappedSimpleCommand {
  let current = tokens;
  const envAssignments: string[] = [];
  let searchPathOverride = false;
  while (current.length > 0) {
    const invocation = wrapperInvocation(current);
    if (invocation === undefined) {
      break;
    }
    const result = wrapperOperands(
      invocation.spec,
      current.slice(invocation.consumed),
      invocation.initialCallPayload,
    );
    envAssignments.push(...result.envAssignments);
    searchPathOverride ||= result.searchPathOverride;
    current = result.tokens ?? [];
  }
  return { tokens: current, envAssignments, searchPathOverride };
}

/** Literal command arguments only. env -S needs a separate shell parse. */
export function unwrapSimpleCommand(tokens: readonly string[]): readonly string[] {
  return unwrapSimpleCommandDetails(tokens).tokens;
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
    let operands = wrapperOperands(invocation.spec, args, invocation.initialCallPayload);
    while (operands.step !== undefined) {
      if (currentDepth >= MAX_SHELL_NESTING) {
        return [];
      }
      args = [...(await spliceSplitString(splitEnvString, args, operands.index, operands.step))];
      operands = wrapperOperands(invocation.spec, args, invocation.initialCallPayload);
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
