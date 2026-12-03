import { parse as parseShellQuote, type ParseEntry } from "shell-quote";

const REDIRECTION_OPERATORS = new Set([
  ">",
  ">>",
  "<",
  "<<",
  "<<<",
  "<<-",
  ">&",
  "<&",
  "<>",
  ">|",
  "&>",
  "&>>",
]);

const SHELL_PREAMBLE_KEYWORDS = new Set([
  "if",
  "then",
  "elif",
  "else",
  "fi",
  "while",
  "until",
  "do",
  "done",
  "{",
  "}",
  "!",
  "coproc",
  "function",
]);

const SHELL_VAR_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/u;
const IO_NUMBER_BEFORE_REDIR = /^\d+(?=>>?|<<?|[<>]&|<>|>\||&>>?)/u;

type QuoteMode = "none" | "single" | "double" | "ansi";

interface PendingHeredoc {
  readonly delim: string;
  readonly stripTabs: boolean;
  readonly expand: boolean;
}

export interface UnparseableChunk {
  readonly statement: string;
  readonly subshells: readonly string[];
  readonly consumedEnd: number;
}

function isWordBoundaryBefore(source: string, index: number): boolean {
  return index === 0 || /[\s;|&()\r\n]/u.test(source[index - 1] ?? "");
}

function readQuotedDelimiterSegment(
  source: string,
  openIndex: number,
): { readonly text: string; readonly nextIndex: number } {
  const quote = source[openIndex] ?? "'";
  let idx = openIndex + 1;
  let text = "";
  while (idx < source.length && source[idx] !== quote) {
    if (quote === '"' && source[idx] === "\\" && idx + 1 < source.length) {
      text += source[idx + 1] ?? "";
      idx += 2;
      continue;
    }
    text += source[idx] ?? "";
    idx += 1;
  }
  return { text, nextIndex: idx < source.length ? idx + 1 : idx };
}

function readHeredocDelimiter(
  source: string,
  startIndex: number,
): { readonly delim: string; readonly quoted: boolean; readonly nextIndex: number } {
  let idx = startIndex;
  let delim = "";
  let quoted = false;
  while (idx < source.length && !/[\s;|&()<>]/u.test(source[idx] ?? "")) {
    const ch = source[idx] ?? "";
    if (ch === "'" || ch === '"') {
      quoted = true;
      const seg = readQuotedDelimiterSegment(source, idx);
      delim += seg.text;
      idx = seg.nextIndex;
      continue;
    }
    if (ch === "\\" && idx + 1 < source.length) {
      quoted = true;
      delim += source[idx + 1] ?? "";
      idx += 2;
      continue;
    }
    delim += ch;
    idx += 1;
  }
  return { delim, quoted, nextIndex: idx };
}

function parseHeredocSpec(
  source: string,
  afterAngleIndex: number,
): { readonly spec: PendingHeredoc; readonly nextIndex: number } | undefined {
  if (source[afterAngleIndex] === "<") {
    return undefined;
  }
  const stripTabs = source[afterAngleIndex] === "-";
  let idx = stripTabs ? afterAngleIndex + 1 : afterAngleIndex;
  const ws = /^[ \t]+/u.exec(source.slice(idx));
  if (ws !== null) {
    idx += ws[0].length;
  }
  const parsed = readHeredocDelimiter(source, idx);
  if (parsed.delim === "") {
    return undefined;
  }
  return {
    spec: { delim: parsed.delim, stripTabs, expand: !parsed.quoted },
    nextIndex: parsed.nextIndex,
  };
}

function extractBacktickSubshell(
  source: string,
  openIndex: number,
): { readonly script: string; readonly endIndex: number } {
  let idx = openIndex + 1;
  let script = "";
  while (idx < source.length) {
    const ch = source[idx] ?? "";
    if (ch === "`") {
      return { script, endIndex: idx + 1 };
    }
    const next = source[idx + 1] ?? "";
    if (ch === "\\" && (next === "$" || next === "`" || next === "\\")) {
      script += next;
      idx += 2;
      continue;
    }
    script += ch;
    idx += 1;
  }
  return { script, endIndex: idx };
}

interface SubshellScanPos {
  readonly idx: number;
  readonly quote: "none" | "single" | "double";
  readonly depth: number;
}

function parenDelta(ch: string): number {
  if (ch === "(") {
    return 1;
  }
  return ch === ")" ? -1 : 0;
}

function stepQuotedSubshell(source: string, pos: SubshellScanPos): SubshellScanPos {
  const ch = source[pos.idx] ?? "";
  if (pos.quote === "single") {
    return { idx: pos.idx + 1, quote: ch === "'" ? "none" : "single", depth: pos.depth };
  }
  if (ch === "\\" && pos.idx + 1 < source.length) {
    return { idx: pos.idx + 2, quote: "double", depth: pos.depth };
  }
  return { idx: pos.idx + 1, quote: ch === '"' ? "none" : "double", depth: pos.depth };
}

function openQuoteMode(ch: string): "single" | "double" | undefined {
  if (ch === "'") {
    return "single";
  }
  return ch === '"' ? "double" : undefined;
}

function stepSubshellScan(source: string, pos: SubshellScanPos): SubshellScanPos {
  if (pos.quote !== "none") {
    return stepQuotedSubshell(source, pos);
  }
  const ch = source[pos.idx] ?? "";
  if (ch === "\\" && pos.idx + 1 < source.length) {
    return { idx: pos.idx + 2, quote: "none", depth: pos.depth };
  }
  const opened = openQuoteMode(ch);
  if (opened !== undefined) {
    return { idx: pos.idx + 1, quote: opened, depth: pos.depth };
  }
  if (ch === "#" && isWordBoundaryBefore(source, pos.idx)) {
    const nl = source.indexOf("\n", pos.idx);
    return { idx: nl === -1 ? source.length : nl + 1, quote: "none", depth: pos.depth };
  }
  return { idx: pos.idx + 1, quote: "none", depth: pos.depth + parenDelta(ch) };
}

function extractDollarParenSubshell(
  source: string,
  dollarIndex: number,
): { readonly script: string; readonly endIndex: number } | undefined {
  if (source[dollarIndex + 1] !== "(" || source[dollarIndex + 2] === "(") {
    return undefined;
  }
  let pos: SubshellScanPos = { idx: dollarIndex + 2, quote: "none", depth: 1 };
  while (pos.idx < source.length && pos.depth > 0) {
    pos = stepSubshellScan(source, pos);
  }
  const endOffset = pos.depth === 0 ? pos.idx - 1 : pos.idx;
  return { script: source.slice(dollarIndex + 2, endOffset), endIndex: pos.idx };
}

function matchCommandSubstitution(
  source: string,
  idx: number,
): { readonly script: string; readonly endIndex: number } | undefined {
  const ch = source[idx] ?? "";
  if (ch === "$") {
    return extractDollarParenSubshell(source, idx);
  }
  return ch === "`" ? extractBacktickSubshell(source, idx) : undefined;
}

function nonEmptySubshells(scripts: readonly string[]): string[] {
  return scripts.filter((script) => script.trim() !== "");
}

function collectSubshellsFromExpandedText(text: string): string[] {
  const found: string[] = [];
  let idx = 0;
  while (idx < text.length) {
    if (text[idx] === "\\" && idx + 1 < text.length) {
      idx += 2;
      continue;
    }
    const sub = matchCommandSubstitution(text, idx);
    if (sub !== undefined) {
      found.push(sub.script);
      idx = sub.endIndex;
      continue;
    }
    idx += 1;
  }
  return nonEmptySubshells(found);
}

function consumeSingleHeredocBody(
  source: string,
  startCursor: number,
  spec: PendingHeredoc,
): { readonly nextCursor: number; readonly terminated: boolean; readonly subshells: string[] } {
  let cursor = startCursor;
  let bodyEnd = source.length;
  let terminated = false;
  while (cursor < source.length) {
    const nl = source.indexOf("\n", cursor);
    const lineEnd = nl === -1 ? source.length : nl;
    const rawLine = source.slice(cursor, lineEnd).replace(/\r$/u, "");
    const candidate = spec.stripTabs ? rawLine.replace(/^\t+/u, "") : rawLine;
    cursor = nl === -1 ? source.length : nl + 1;
    if (candidate === spec.delim) {
      bodyEnd = lineEnd - rawLine.length;
      terminated = true;
      break;
    }
  }
  const subshells =
    spec.expand && bodyEnd > startCursor
      ? collectSubshellsFromExpandedText(source.slice(startCursor, bodyEnd))
      : [];
  return { nextCursor: cursor, terminated, subshells };
}

function consumeHeredocBodies(
  source: string,
  afterNewlineIndex: number,
  heredocs: readonly PendingHeredoc[],
): { readonly nextCursor: number; readonly allTerminated: boolean; readonly subshells: string[] } {
  let cursor = afterNewlineIndex;
  let allTerminated = true;
  const subshells: string[] = [];
  for (const spec of heredocs) {
    const res = consumeSingleHeredocBody(source, cursor, spec);
    cursor = res.nextCursor;
    allTerminated = allTerminated && res.terminated;
    subshells.push(...res.subshells);
  }
  return { nextCursor: cursor, allTerminated, subshells };
}

interface LexicalState {
  readonly idx: number;
  readonly quote: QuoteMode;
  readonly heredocs: readonly PendingHeredoc[];
  readonly subshells: readonly string[];
  readonly out: string;
}

function withAdvance(
  state: LexicalState,
  patch: Partial<LexicalState> & { readonly idx: number },
): LexicalState {
  return { ...state, ...patch };
}

function stepQuotedLexical(source: string, state: LexicalState): LexicalState {
  const ch = source[state.idx] ?? "";
  if (state.quote === "single") {
    return withAdvance(state, {
      idx: state.idx + 1,
      quote: ch === "'" ? "none" : "single",
      out: state.out + ch,
    });
  }
  if (ch === "\\" && state.idx + 1 < source.length) {
    return withAdvance(state, {
      idx: state.idx + 2,
      out: state.out + source.slice(state.idx, state.idx + 2),
    });
  }
  if (state.quote === "ansi") {
    return withAdvance(state, {
      idx: state.idx + 1,
      quote: ch === "'" ? "none" : "ansi",
      out: state.out + ch,
    });
  }
  const sub = matchCommandSubstitution(source, state.idx);
  if (sub !== undefined) {
    return withAdvance(state, {
      idx: sub.endIndex,
      subshells: [...state.subshells, ...nonEmptySubshells([sub.script])],
      out: state.out + source.slice(state.idx, sub.endIndex),
    });
  }
  return withAdvance(state, {
    idx: state.idx + 1,
    quote: ch === '"' ? "none" : "double",
    out: state.out + ch,
  });
}

function tryOpenQuoteOrEscape(source: string, state: LexicalState): LexicalState | undefined {
  const ch = source[state.idx] ?? "";
  if (ch === "\\" && state.idx + 1 < source.length) {
    const piece = source[state.idx + 1] === "\n" ? " " : source.slice(state.idx, state.idx + 2);
    return withAdvance(state, { idx: state.idx + 2, out: state.out + piece });
  }
  if (ch === "$" && source[state.idx + 1] === "'") {
    return withAdvance(state, { idx: state.idx + 2, quote: "ansi", out: `${state.out}$'` });
  }
  if (ch === "'" || ch === '"') {
    return withAdvance(state, {
      idx: state.idx + 1,
      quote: ch === "'" ? "single" : "double",
      out: state.out + ch,
    });
  }
  return undefined;
}

function tryHeredocOrIoNumber(source: string, state: LexicalState): LexicalState | undefined {
  const ch = source[state.idx] ?? "";
  if (ch === "<" && source[state.idx + 1] === "<") {
    const parsed = parseHeredocSpec(source, state.idx + 2);
    return parsed === undefined
      ? withAdvance(state, { idx: state.idx + 2, out: `${state.out}<<` })
      : withAdvance(state, {
          idx: parsed.nextIndex,
          heredocs: [...state.heredocs, parsed.spec],
        });
  }
  if (!isWordBoundaryBefore(source, state.idx)) {
    return undefined;
  }
  const ioMatch = IO_NUMBER_BEFORE_REDIR.exec(source.slice(state.idx));
  return ioMatch === null ? undefined : withAdvance(state, { idx: state.idx + ioMatch[0].length });
}

function tryUnquotedSpecial(source: string, state: LexicalState): LexicalState | undefined {
  const ch = source[state.idx] ?? "";
  if (ch === "#" && isWordBoundaryBefore(source, state.idx)) {
    const nl = source.indexOf("\n", state.idx);
    return withAdvance(state, { idx: nl === -1 ? source.length : nl });
  }
  const sub = matchCommandSubstitution(source, state.idx);
  if (sub !== undefined) {
    return withAdvance(state, {
      idx: sub.endIndex,
      subshells: [...state.subshells, ...nonEmptySubshells([sub.script])],
      out: `${state.out}''`,
    });
  }
  return tryHeredocOrIoNumber(source, state);
}

function stepCommonLexical(source: string, state: LexicalState): LexicalState | undefined {
  if (state.quote !== "none") {
    return stepQuotedLexical(source, state);
  }
  return tryOpenQuoteOrEscape(source, state) ?? tryUnquotedSpecial(source, state);
}

function skipLeadingBlankAndCommentLines(source: string): number {
  let start = 0;
  while (start < source.length) {
    const wsMatch = /^[\s\r\n]+/u.exec(source.slice(start));
    if (wsMatch !== null) {
      start += wsMatch[0].length;
      continue;
    }
    if (source[start] !== "#") {
      break;
    }
    const nl = source.indexOf("\n", start);
    if (nl === -1) {
      return source.length;
    }
    start = nl + 1;
  }
  return start;
}

function isTopLevelSeparator(ch: string): boolean {
  return ch === ";" || ch === "&" || ch === "|";
}

function scanTopLevelStructure(source: string): {
  readonly boundaries: readonly number[];
  readonly hasUnterminatedHeredoc: boolean;
} {
  const boundaries: number[] = [];
  let state: LexicalState = { idx: 0, quote: "none", heredocs: [], subshells: [], out: "" };
  while (state.idx < source.length) {
    const common = stepCommonLexical(source, state);
    if (common !== undefined) {
      state = common;
      continue;
    }
    const ch = source[state.idx] ?? "";
    if (ch === "\n") {
      const consumed = consumeHeredocBodies(source, state.idx + 1, state.heredocs);
      if (!consumed.allTerminated) {
        return { boundaries, hasUnterminatedHeredoc: true };
      }
      boundaries.push(consumed.nextCursor);
      state = withAdvance(state, { idx: consumed.nextCursor, heredocs: [] });
      continue;
    }
    if (state.heredocs.length === 0 && isTopLevelSeparator(ch)) {
      boundaries.push(state.idx);
      const step = source[state.idx + 1] === ch ? 2 : 1;
      state = withAdvance(state, { idx: state.idx + step });
      continue;
    }
    state = withAdvance(state, { idx: state.idx + 1 });
  }
  return { boundaries, hasUnterminatedHeredoc: state.heredocs.length > 0 };
}

/**
 * Returns top-level statement boundary offsets in `source` (ascending), respecting quotes,
 * backslash continuations, comments, and heredoc bodies.
 */
export function topLevelPrefixBoundaries(source: string): readonly number[] {
  return scanTopLevelStructure(source).boundaries;
}

/**
 * Reports whether `prefix` opens a `<<` heredoc whose delimiter body has not finished within
 * `prefix` (so slicing `source` at `prefix.length` would strand heredoc body lines below).
 */
export function hasUnconsumedHeredoc(prefix: string): boolean {
  return scanTopLevelStructure(prefix).hasUnterminatedHeredoc;
}

function closeUnterminatedQuote(out: string, quote: QuoteMode): string {
  if (quote === "single" || quote === "ansi") {
    return `${out}'`;
  }
  return quote === "double" ? `${out}"` : out;
}

/**
 * Extracts one top-level logical statement from the start of `source`, keeping multiline quotes
 * intact, stripping heredoc body data from the statement text, closing any unterminated quote at
 * EOF, and collecting command substitutions that Bash would expand.
 */
export function takeUnparseableChunk(source: string): UnparseableChunk {
  const start = skipLeadingBlankAndCommentLines(source);
  if (start >= source.length) {
    return { statement: "", subshells: [], consumedEnd: source.length };
  }
  let state: LexicalState = { idx: start, quote: "none", heredocs: [], subshells: [], out: "" };
  while (state.idx < source.length) {
    const common = stepCommonLexical(source, state);
    if (common !== undefined) {
      state = common;
      continue;
    }
    const ch = source[state.idx] ?? "";
    if (ch === "\n") {
      const consumed = consumeHeredocBodies(source, state.idx + 1, state.heredocs);
      return {
        statement: state.out,
        subshells: [...state.subshells, ...consumed.subshells],
        consumedEnd: consumed.nextCursor,
      };
    }
    state = withAdvance(state, { idx: state.idx + 1, out: state.out + ch });
  }
  return {
    statement: closeUnterminatedQuote(state.out, state.quote),
    subshells: state.subshells,
    consumedEnd: source.length,
  };
}

function parseShellQuoteEntries(statement: string): readonly ParseEntry[] {
  const keepDollar = (name: string): string => `$${name}`;
  try {
    return parseShellQuote(statement, keepDollar);
  } catch {
    return parseShellQuote(statement.replace(/\$\{/gu, "X{"), keepDollar);
  }
}

function appendFallbackWord(current: string[], word: string, skipRedirectTarget: boolean): boolean {
  if (!skipRedirectTarget) {
    current.push(word);
  }
  return false;
}

/** Strips leading shell block keywords and `VAR=VALUE` preamble tokens before a command. */
export function stripLeadingShellPreamble(tokens: readonly string[]): readonly string[] {
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index] ?? "";
    if (!SHELL_PREAMBLE_KEYWORDS.has(token) && !SHELL_VAR_ASSIGNMENT.test(token)) {
      break;
    }
    index += 1;
  }
  return index === 0 ? tokens : tokens.slice(index);
}

/** Tokenizes an unparseable shell statement into command segments via `shell-quote`. */
export function tokenizeUnparseableStatement(statement: string): readonly (readonly string[])[] {
  const hasExplicitEmptyQuote = statement.includes('""') || statement.includes("''");
  const segments: string[][] = [];
  let current: string[] = [];
  let skipRedirectTarget = false;
  const flush = (): void => {
    if (current.length > 0) {
      segments.push(current);
      current = [];
    }
    skipRedirectTarget = false;
  };
  for (const entry of parseShellQuoteEntries(statement)) {
    if (typeof entry === "string") {
      if (entry === "" && !hasExplicitEmptyQuote) {
        continue;
      }
      skipRedirectTarget = appendFallbackWord(current, entry, skipRedirectTarget);
    } else if ("comment" in entry) {
      break;
    } else if (entry.op === "glob") {
      skipRedirectTarget = appendFallbackWord(current, entry.pattern, skipRedirectTarget);
    } else if (REDIRECTION_OPERATORS.has(entry.op)) {
      skipRedirectTarget = true;
    } else {
      flush();
    }
  }
  flush();
  return segments;
}
