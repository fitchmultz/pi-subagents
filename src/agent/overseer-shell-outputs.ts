import type { CallExpr, Stmt, Word } from "sh-syntax";
import type { Output } from "./overseer-output.ts";

type SimpleCall = { cmd: CallExpr; redirs: Stmt["redirs"] };
type Inspect = (args: readonly string[]) => boolean;
interface OutputTargets {
  readonly redirects: Output[];
  readonly git: boolean;
  readonly wildcard: boolean;
  readonly literal: boolean;
}

function foreground(stmt: Stmt): boolean {
  return !stmt.negated && !stmt.background && !stmt.coprocess && !stmt.disown;
}

// For one successful foreground AND-list, each side must have succeeded.
// Do not walk nested substitutions, skipped OR branches or compound commands.
function simpleCalls(statement: Stmt | null, and: number, calls: SimpleCall[]): boolean {
  if (!statement?.cmd || !foreground(statement)) {
    return false;
  }
  const { cmd } = statement;
  if (cmd.type === "BinaryCmd" && cmd.op === and) {
    return simpleCalls(cmd.x, and, calls) && simpleCalls(cmd.y, and, calls);
  }
  if (cmd.type !== "CallExpr") {
    return false;
  }
  calls.push({ cmd, redirs: statement.redirs });
  return true;
}

// These shell builtins can change the directory or end/replace the shell
// before the end of an otherwise successful list.
const SHELL_CONTROL = new Set([
  "cd",
  "pushd",
  "popd",
  "exit",
  "exec",
  "return",
  ".",
  "source",
  "eval",
  "builtin",
  "command",
]);

// Only describe literal stdout. Never evaluate a shell command to predict it.
function literalOutput([head, ...args]: (string | undefined)[]): string | undefined {
  if (!args.every((arg) => arg !== undefined)) {
    return;
  }
  if (head === "echo") {
    return args[0]?.startsWith("-") === true || args.some((arg) => arg.includes("\\"))
      ? undefined
      : `${args.join(" ")}\n`;
  }
  return head === "printf" ? literalPrintf(args) : undefined;
}

function literalPrintf(args: string[]): string | undefined {
  const [format = "", value] = args;
  if (args.length === 1 && !/%|\\(?!n)/u.test(format)) {
    return format.replaceAll("\\n", "\n");
  }
  if (args.length === 2 && value !== undefined && (format === "%s" || format === "%s\\n")) {
    return format === "%s" ? value : `${value}\n`;
  }
  return;
}

async function simpleProgram(command: string | undefined, inspect: Inspect) {
  if (command === undefined) {
    return;
  }
  const { parse, BinCmdOperator, RedirOperator } = await import("sh-syntax");
  const ast = await parse(command).catch(() => undefined);
  const calls: SimpleCall[] = [];
  if (
    ast?.stmts.length !== 1 ||
    !simpleCalls(ast.stmts[0] ?? null, BinCmdOperator.AndStmt, calls)
  ) {
    return;
  }
  const output = new Set<number>([
    RedirOperator.RdrOut,
    RedirOperator.AppOut,
    RedirOperator.ClbOut,
    RedirOperator.AppClob,
    RedirOperator.RdrAll,
    RedirOperator.RdrAllClob,
    RedirOperator.AppAll,
    RedirOperator.AppAllClob,
  ]);
  const append = new Set<number>([
    RedirOperator.AppOut,
    RedirOperator.AppClob,
    RedirOperator.AppAll,
    RedirOperator.AppAllClob,
  ]);
  const redirectTarget = (
    r: Stmt["redirs"][number],
    file: string | undefined,
  ): "skip" | "write" | "append" => {
    if (r.op === RedirOperator.DplOut) {
      return r.n !== null || file === "-" || /^\d+-?$/u.test(file ?? "") ? "skip" : "write";
    }
    if (!output.has(r.op)) {
      return "skip";
    }
    return append.has(r.op) ? "append" : "write";
  };
  const nonLiteralRedirect = (r: Stmt["redirs"][number], file: string | undefined): boolean =>
    (r.word !== null && file === undefined) ||
    (r.hdoc !== null && literalWord(r.hdoc) === undefined) ||
    r.op === RedirOperator.RdrInOut;
  return calls.map(({ cmd, redirs }) => {
    const words = cmd.args.map(literalWord);
    let literal = cmd.assigns.length === 0 && literalCommand(words, inspect);
    const outputs: {
      readonly file: string | undefined;
      readonly kind: "write" | "append";
      readonly text: string | undefined;
      readonly wildcard: boolean;
    }[] = [];
    for (const r of redirs) {
      const file = r.word === null ? undefined : literalWord(r.word);
      if (nonLiteralRedirect(r, file)) {
        literal = false;
      }
      const kind = redirectTarget(r, file);
      if (kind === "skip") {
        continue;
      }
      outputs.push({
        file,
        kind,
        text: redirs.length === 1 && r.n === null ? literalOutput(words) : undefined,
        wildcard: r.word !== null && hasUnquotedWildcard(r.word),
      });
    }
    return { words, outputs, literal };
  });
}

function literalCommand(words: readonly (string | undefined)[], inspect: Inspect): boolean {
  const [head, ...args] = words;
  if (head === undefined) {
    return false;
  }
  const command = [head];
  for (const arg of args) {
    if (arg === undefined) {
      return false;
    }
    command.push(arg);
  }
  return inspect(command) || head === "printf" || head === "echo";
}

interface LiteralState {
  afterEquals: boolean;
  tilde: boolean;
}

function scanSubscript(text: string, start: number, initialDepth: number) {
  let depth = initialDepth;
  for (let index = start; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      index += 1;
    } else if (char === "[") {
      depth += 1;
    } else if (char === "]") {
      depth -= 1;
      if (depth === 0) {
        return { depth: 0, nextIndex: index + 1 };
      }
    }
  }
  return { depth, nextIndex: text.length };
}

function skipSubscript(
  parts: Word["parts"],
  startPart: number,
  startOffset: number,
): { part: number; offset: number } | undefined {
  let partIndex = startPart;
  let offset = startOffset;
  let depth = 1;
  while (partIndex < parts.length) {
    const part = parts[partIndex];
    if (part === undefined) {
      return;
    }
    if (part.type !== "Lit") {
      if (part.type !== "SglQuoted" && part.type !== "DblQuoted") {
        return;
      }
      partIndex += 1;
      offset = 0;
      continue;
    }
    const scanned = scanSubscript(part.value, offset, depth);
    depth = scanned.depth;
    if (depth === 0) {
      return { part: partIndex, offset: scanned.nextIndex };
    }
    partIndex += 1;
    offset = 0;
  }
  return;
}

function nextLiteralChar(parts: Word["parts"], startPart: number, startOffset: number) {
  let partIndex = startPart;
  let offset = startOffset;
  while (partIndex < parts.length) {
    const part = parts[partIndex];
    if (part?.type !== "Lit") {
      return;
    }
    if (offset < part.value.length) {
      return { part: partIndex, offset, char: part.value.charAt(offset) };
    }
    partIndex += 1;
    offset = 0;
  }
  return;
}

function assignmentEquals(parts: Word["parts"]): { part: number; offset: number } | undefined {
  const [first] = parts;
  if (first?.type !== "Lit") {
    return;
  }
  const name = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(first.value);
  if (name === null) {
    return;
  }
  let cursor = nextLiteralChar(parts, 0, name[0].length);
  if (cursor?.char === "[") {
    const afterSubscript = skipSubscript(parts, cursor.part, cursor.offset + 1);
    cursor =
      afterSubscript === undefined
        ? undefined
        : nextLiteralChar(parts, afterSubscript.part, afterSubscript.offset);
  }
  if (cursor?.char === "+") {
    cursor = nextLiteralChar(parts, cursor.part, cursor.offset + 1);
  }
  return cursor?.char === "=" ? { part: cursor.part, offset: cursor.offset } : undefined;
}

function literalLit(
  text: string,
  partIndex: number,
  equals: number,
  state: LiteralState,
): string | undefined {
  let value = "";
  for (let index = 0; index < text.length; index += 1) {
    const char = text.charAt(index);
    if (char === "\\") {
      state.tilde = false;
      const next = text.charAt(index + 1);
      if (next === "") {
        value += char;
      } else {
        index += 1;
        if (next !== "\n") {
          value += next;
        }
      }
      continue;
    }
    if (char === "~" && (state.tilde || (partIndex === 0 && index === 0))) {
      return;
    }
    const equalsPosition = index === equals;
    state.tilde = equalsPosition || (state.afterEquals && char === ":");
    state.afterEquals ||= equalsPosition;
    value += char;
  }
  return value;
}

function literalWord(word: Word): string | undefined {
  const assignment = assignmentEquals(word.parts);
  const state: LiteralState = { afterEquals: false, tilde: false };
  let value = "";
  for (const [index, part] of word.parts.entries()) {
    if (part.type === "Lit") {
      const equals = assignment?.part === index ? assignment.offset : -1;
      const text = literalLit(part.value, index, equals, state);
      if (text === undefined) {
        return;
      }
      value += text;
    } else if (part.type === "SglQuoted" && !part.dollar) {
      value += part.value;
      state.tilde = false;
    } else if (part.type === "DblQuoted") {
      state.tilde = false;
      for (const inner of part.parts) {
        if (inner.type !== "Lit") {
          return;
        }
        value += inner.value.replace(/\\(["$`\\\n])/gu, (_match, char: string) =>
          char === "\n" ? "" : char,
        );
      }
    } else {
      return;
    }
  }
  return value;
}

function hasUnquotedWildcard(word: Word): boolean {
  return word.parts.some((part) => {
    if (part.type !== "Lit") {
      return false;
    }
    let escaped = false;
    for (const char of part.value) {
      if (escaped) {
        escaped = false;
        continue;
      }
      if (char === "\\") {
        escaped = true;
        continue;
      }
      if (char === "*" || char === "?" || char === "[") {
        return true;
      }
    }
    return false;
  });
}

export async function outputTargets(
  command: string | undefined,
  inspect: Inspect,
): Promise<OutputTargets | undefined> {
  const program = await simpleProgram(command, inspect);
  if (program === undefined) {
    return;
  }
  const redirects: Output[] = [];
  let git = false;
  let wildcard = false;
  let literal = true;
  for (const { words, outputs, literal: literalCall } of program) {
    const [head, subcommand] = words;
    if (head === undefined || SHELL_CONTROL.has(head)) {
      return;
    }
    if (!literalCall) {
      literal = false;
    }
    for (const { file, wildcard: hasWildcard, ...output } of outputs) {
      if (typeof file !== "string") {
        return;
      }
      wildcard ||= hasWildcard;
      redirects.push({ file, ...output });
    }
    git ||=
      head === "git" &&
      /^(?:cherry-pick|merge|rebase|pull|reset|switch|checkout|revert|am)$/u.test(subcommand ?? "");
  }
  return { redirects, git, wildcard, literal };
}
