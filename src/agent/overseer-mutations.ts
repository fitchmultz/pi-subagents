import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { arr, lit, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import type { CallExpr, Stmt } from "sh-syntax";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { launchSchema, type Launch } from "./contracts.ts";
import { EDIT_TOOLS, submittedCommand } from "./mutation-input.ts";
import { parseSimpleCommands } from "./overseer-bash-gate.ts";
import {
  captureSnapshot,
  diffSnapshots,
  safeRealpath,
  type TreeDelta,
  type TreeSnapshot,
} from "./overseer-diff.ts";
import { editorOutputs, matchesOutput, type Output } from "./overseer-output.ts";
import { list, read, runDirectory, write } from "./storage.ts";

const READ_COMMANDS = new Set([
  "pwd",
  "cat",
  "ls",
  "head",
  "tail",
  "wc",
  "grep",
  "egrep",
  "fgrep",
  "echo",
  "printf",
]);

const GIT_GLOBAL_VALUE_FLAGS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
]);
const GIT_GLOBAL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "--paginate",
  "--no-replace-objects",
  "--literal-pathspecs",
]);
const RG_LONG_FLAGS =
  /^(?:--files|--hidden|--line-number|--no-line-number|--glob(?:=.*)?|--iglob(?:=.*)?|--count|--count-matches|--type(?:=.*)?|--type-not(?:=.*)?|--type-add(?:=.*)?|--type-clear|--no-heading|--heading|--no-ignore|--ignore-case|--case-sensitive|--smart-case|--fixed-strings|--word-regexp|--invert-match|--with-filename|--no-filename|--color(?:=.*)?|--no-color|--column|--vimgrep|--json|--files-with-matches|--files-without-match|--only-matching|--quiet|--passthru|--text|--multiline|--multiline-dotall|--pcre2|--engine=.*|--max-count(?:=.*)?|--max-depth(?:=.*)?|--max-columns(?:=.*)?|--after-context(?:=.*)?|--before-context(?:=.*)?|--context(?:=.*)?|--threads(?:=.*)?|--sort(?:=.*)?|--sortr(?:=.*)?|--encoding(?:=.*)?|--replace(?:=.*)?|--ignore-file(?:=.*)?|--path-separator(?:=.*)?|--field-match-regexp(?:=.*)?)$/u;

function gitInspection(args: readonly string[]): boolean {
  let index = 0;
  while (index < args.length) {
    const arg = args[index] ?? "";
    if (arg === "--version") {
      return true;
    }
    if (GIT_GLOBAL_FLAGS.has(arg)) {
      index += 1;
      continue;
    }
    if (GIT_GLOBAL_VALUE_FLAGS.has(arg)) {
      index += 2;
      continue;
    }
    if (/^--(?:git-dir|work-tree|namespace|config-env)=/u.test(arg)) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) {
      return false;
    }
    break;
  }
  const subcommand = args[index];
  if (subcommand === "status") {
    return true;
  }
  if (subcommand !== "diff") {
    return false;
  }
  return !args
    .slice(index + 1)
    .some((arg) => arg === "--output" || arg.startsWith("--output=") || arg === "--ext-diff");
}

function rgInspection(args: readonly string[]): boolean {
  let options = true;
  for (const arg of args) {
    if (options && arg === "--") {
      options = false;
      continue;
    }
    if (options && arg.startsWith("--") && !RG_LONG_FLAGS.test(arg)) {
      return false;
    }
  }
  return true;
}

function duplicateOutputTargetEnd(command: string, start: number): number | undefined {
  let targetEnd = start;
  while (/[0-9-]/u.test(command[targetEnd] ?? "")) {
    targetEnd += 1;
  }
  const target = command.slice(start, targetEnd);
  const after = command[targetEnd];
  return target !== "" && (after === undefined || /[\s;&|<>()]/u.test(after))
    ? targetEnd
    : undefined;
}

function hasFileOutputRedirect(command: string): boolean {
  let quote: "'" | '"' | undefined;
  for (let index = 0; index < command.length; index += 1) {
    const ch = command[index];
    if (quote === "'") {
      if (ch === "'") {
        quote = undefined;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        index += 1;
      } else if (ch === '"') {
        quote = undefined;
      }
      continue;
    }
    if (ch === "\\") {
      index += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch !== ">") {
      continue;
    }
    const next = command[index + 1];
    if (next !== "&") {
      return true;
    }
    const targetEnd = duplicateOutputTargetEnd(command, index + 2);
    if (targetEnd === undefined) {
      return true;
    }
    index = targetEnd - 1;
  }
  return false;
}

function inspection([head = "", ...args]: readonly string[]): boolean {
  const name = head;
  if (READ_COMMANDS.has(name)) {
    return true;
  }
  if (name === "sed") {
    const [option, script = "", ...files] = args;
    return (
      option === "-n" &&
      /^\d+(?:,(?:\d+|\$))?p$/u.test(script) &&
      files.every((file) => !file.startsWith("-"))
    );
  }
  if (name === "rg") {
    return rgInspection(args);
  }
  if (name === "git") {
    return gitInspection(args);
  }
  return (
    args.length === 1 &&
    args[0] === "--version" &&
    (name === "node" || name === "npm" || name === "pnpm" || name === "yarn")
  );
}

export function mutates(name: string, input: Record<string, unknown> | undefined): boolean {
  if (EDIT_TOOLS.has(name)) {
    return input?.preview !== true;
  }
  if (name === "background_command") {
    return input?.action === "start";
  }
  if (name !== "bash") {
    return false;
  }
  // parseSimpleCommands intentionally discards output redirects.
  const command = input === undefined ? undefined : submittedCommand(input);
  return (
    typeof command !== "string" ||
    hasFileOutputRedirect(command) ||
    parseSimpleCommands(command)?.every(inspection) !== true
  );
}

function editedPaths({ input, details, toolName, isError }: ToolResultEvent): string[] {
  // Multi-file editors can commit some files and still return an error.
  if (isRecord(details) && isUnknownArray(details.modifiedFiles)) {
    return details.modifiedFiles.filter((file) => typeof file === "string");
  }
  if (isError) {
    return [];
  }
  if (typeof input.path === "string") {
    return [input.path];
  }
  if (isUnknownArray(input.files)) {
    return input.files.flatMap((file) =>
      isRecord(file) && typeof file.path === "string" ? [file.path] : [],
    );
  }
  const patch = input.input ?? input.patch;
  if (toolName !== "apply_patch" || typeof patch !== "string") {
    return [];
  }
  return [...patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gmu)].map(
    ([, file = ""]) => file.trim(),
  );
}

function relativeToTop(top: string, target: string): string | undefined {
  const rel = path.relative(top, target);
  return rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)
    ? undefined
    : rel.split(path.sep).join("/");
}

export interface MutationStart {
  readonly cwd: string;
  readonly snapshot: TreeSnapshot;
  readonly started: number;
  readonly command?: string;
  readonly contents?: ReadonlyMap<string, Output>;
}

export function mutationStart(
  cwd: string,
  snapshot: TreeSnapshot,
  event: ToolCallEvent,
): MutationStart {
  const command = submittedCommand(event.input);
  return {
    cwd,
    snapshot,
    started: Date.now(),
    ...(typeof command === "string" ? { command } : {}),
  };
}

/** A failed command may have written files. Keep its delta, but don't use
 * syntactic targets as proof against a peer. Job admission isn't completion. */
export function observedMutation(start: MutationStart, event: ToolResultEvent): MutationStart {
  if (EDIT_TOOLS.has(event.toolName)) {
    return { ...start, contents: editorOutputs(event, (file) => editPath(start, file)) };
  }
  if (
    !event.isError &&
    (event.toolName === "bash" || (isRecord(event.details) && event.details.status === "succeeded"))
  ) {
    return start;
  }
  const { cwd, snapshot, started } = start;
  return { cwd, snapshot, started };
}

function editPath(start: MutationStart, file: string) {
  let requested: string;
  if (file.startsWith("file://")) {
    try {
      requested = fileURLToPath(file);
    } catch {
      return;
    }
  } else if (file === "~" || file.startsWith("~/") || file.startsWith(`~${path.sep}`)) {
    requested = path.join(os.homedir(), file.slice(2));
  } else {
    requested = path.resolve(start.cwd, file);
  }
  const absolute = path.isAbsolute(requested) ? requested : path.resolve(start.cwd, requested);
  const target = safeRealpath(absolute);
  return relativeToTop(start.snapshot.topLevel ?? start.cwd, target);
}

export function mutationPaths(event: ToolResultEvent, start: MutationStart): string[] | undefined {
  if (!EDIT_TOOLS.has(event.toolName)) {
    return;
  }
  return editedPaths(event)
    .map((file) => editPath(start, file))
    .filter((file) => file !== undefined);
}

export function completedJob(event: ToolResultEvent): string | undefined {
  const details = event.details;
  return event.toolName === "background_command" &&
    isRecord(details) &&
    typeof details.id === "string" &&
    typeof details.finishedAt === "string"
    ? details.id
    : undefined;
}

export function startedJob(event: ToolResultEvent): string | undefined {
  if (
    event.toolName !== "background_command" ||
    event.input.action !== "start" ||
    event.isError ||
    completedJob(event) !== undefined
  ) {
    return;
  }
  return isRecord(event.details) && typeof event.details.id === "string"
    ? event.details.id
    : event.toolCallId;
}

const editsFile = (base: string, id?: string) =>
  path.join(id === undefined ? base : runDirectory(base, id), "review-edits.json");
const treeId = str({ pattern: "^[a-f0-9]{40,64}$" });
const editsSchema = obj({
  version: lit(1),
  tops: opt(arr(str())),
  activity: opt(arr(obj({ top: str(), observed: num() }))),
  edits: arr(
    obj({
      top: str(),
      file: str(),
      tree: treeId,
      before: opt(treeId),
      started: opt(num()),
      observed: opt(num()),
    }),
  ),
});
type ReviewEdit = Readonly<Static<typeof editsSchema>["edits"][number]>;
type Activity = Pick<Required<ReviewEdit>, "top" | "observed">;
const editKey = ({ top, file }: ReviewEdit) => `${top}\0${file}`;

function readEdits(base: string, id?: string) {
  try {
    return read(editsFile(base, id), editsSchema);
  } catch {
    // Corrupt metadata cannot establish ownership. The next edit can rebuild it.
    return;
  }
}

export function hasParentEdits(base: string, top: string, since = 0): boolean {
  const metadata = readEdits(base);
  const recent = (row: { top: string; observed?: number }) =>
    row.top === top && (row.observed ?? 0) >= since;
  return metadata?.activity?.some(recent) === true || metadata?.edits.some(recent) === true;
}

export function sharesWorktree(
  base: string,
  launch: Pick<Launch, "id" | "cwd">,
  top: string,
): boolean {
  return (
    relativeToTop(top, safeRealpath(launch.cwd)) !== undefined ||
    readEdits(base, launch.id)?.tops?.includes(top) === true
  );
}

interface ShellWindow {
  readonly before: string | undefined;
  readonly lastStarted: number;
  readonly firstObserved: number;
  readonly confirmed: boolean;
}

function updatedActivity(previous: ReturnType<typeof readEdits>, next?: Activity) {
  if (next === undefined) {
    return previous?.activity;
  }
  return [...(previous?.activity ?? []).filter((row) => row.top !== next.top), next];
}

export class EditPublisher {
  private readonly rows = new Map<string, ReviewEdit>();
  private readonly tops = new Set<string>();
  private moved = false;

  entered(launch: Launch, top: string): void {
    if (!this.tops.has(top) && relativeToTop(top, safeRealpath(launch.cwd)) === undefined) {
      this.tops.add(top);
      this.moved = true;
    }
  }

  async record(
    snapshot: TreeSnapshot,
    files: readonly string[],
    { observed, start, signal }: Pick<Observation, "observed" | "start" | "signal">,
  ): Promise<void> {
    const { tree, topLevel: top } = snapshot;
    const before = start.snapshot.tree;
    if (top === undefined || tree === undefined || before === undefined) {
      return;
    }
    for (const file of files) {
      if (start.contents !== undefined) {
        if (!(await matchesOutput(start.contents.get(file), start.snapshot, snapshot, signal))) {
          continue;
        }
      }
      const row = { top, file, tree, before, started: start.started, observed };
      this.rows.set(editKey(row), row);
    }
  }

  publish(base: string, id?: string, participation?: Activity): void {
    if (this.rows.size === 0 && !this.moved && participation === undefined) {
      return;
    }
    const previous = readEdits(base, id);
    const edits = (previous?.edits ?? []).filter((edit) => !this.rows.has(editKey(edit)));
    try {
      write(editsFile(base, id), {
        version: 1,
        edits: [...edits, ...this.rows.values()],
        activity: updatedActivity(previous, participation),
        ...(this.tops.size > 0 ? { tops: [...this.tops] } : {}),
      });
      this.rows.clear();
      this.moved = false;
    } catch {
      // Retry the captured version, never a later tree that could contain another writer's edit.
    }
  }
}

// Opaque, overlapping shells may see the exact same delta. Never let two
// observations cancel one another or a stale version hide a genuine rewrite.
function independentEdit(edit: ReviewEdit, own: ShellWindow | undefined): boolean {
  if (own === undefined) {
    return true;
  }
  // A peer's version can explain only concurrent observations. An edit
  // started after the child's write may be an append to that same file.
  return (
    !own.confirmed &&
    edit.started !== undefined &&
    edit.observed !== undefined &&
    edit.started < own.firstObserved &&
    edit.observed > own.lastStarted
  );
}

type Selection = {
  readonly top: string;
  readonly snapshot: TreeSnapshot;
  readonly checkout: {
    readonly ownFiles: ReadonlySet<string>;
    readonly shellFiles: ReadonlySet<string>;
    readonly shellWindows: ReadonlyMap<string, ShellWindow>;
    readonly unattributed: boolean;
  };
};

interface PeerDelta {
  readonly before: string | undefined;
  readonly peerBefore: string | undefined;
  readonly tree: string;
  readonly paths: string[];
}

function siblingTrees(base: string, ids: readonly string[], { top, checkout }: Selection) {
  const groups = new Map<string, PeerDelta>();
  const candidate = (file: string) =>
    !checkout.ownFiles.has(file) && (checkout.unattributed || checkout.shellFiles.has(file));
  for (const id of [undefined, ...ids]) {
    for (const edit of readEdits(base, id)?.edits ?? []) {
      const { file, tree } = edit;
      const own = checkout.shellWindows.get(file);
      if (edit.top !== top || !candidate(file) || !independentEdit(edit, own)) {
        continue;
      }
      const before = own === undefined ? edit.before : own.before;
      const key = [before, edit.before, tree].join(":");
      const group = groups.get(key) ?? { before, peerBefore: edit.before, tree, paths: [] };
      group.paths.push(file);
      groups.set(key, group);
    }
  }
  return groups.values();
}

export async function siblingEdits(
  base: string,
  ids: readonly string[],
  review: Selection,
  signal: AbortSignal,
): Promise<Set<string>> {
  const { top, snapshot } = review;
  const matches = new Set<string>();
  for (const { before, peerBefore, tree, paths } of siblingTrees(base, ids, review)) {
    // A peer may have appended to an in-flight child edit. Both endpoints
    // must match for this path, even when unrelated files changed in between.
    const options = { signal, paths, excerptLimit: 0 };
    const initial = await diffSnapshots(
      top,
      { ...snapshot, tree: before },
      { ...snapshot, tree: peerBefore },
      options,
    );
    const final = await diffSnapshots(top, { ...snapshot, tree }, snapshot, options);
    if (!initial.unreadable && !final.unreadable) {
      const changed = new Set([...initial.files, ...final.files]);
      for (const file of paths.filter((f) => !changed.has(f))) {
        matches.add(file);
      }
    }
  }
  return matches;
}

interface Observation {
  readonly start: MutationStart;
  readonly observed: number;
  readonly paths?: readonly string[] | undefined;
  readonly signal: AbortSignal;
  readonly publisher: EditPublisher;
  readonly peers: { base: string; ids: string[] } | undefined;
}

export class CheckoutWrites {
  readonly ownFiles = new Set<string>();
  readonly shellFiles = new Set<string>();
  readonly shellWindows = new Map<string, ShellWindow>();
  readonly jobs = new Map<string, MutationStart>();
  editPending = false;
  unattributed = false;
  touched = false;

  addJob(id: string, start: MutationStart): void {
    this.touched = true;
    this.jobs.set(id, start);
  }

  inheritWrites(previous: CheckoutWrites): void {
    this.touched = previous.touched;
    this.unattributed = previous.unattributed;
    for (const [id, job] of previous.jobs) {
      this.jobs.set(id, job);
    }
    for (const [file, window] of previous.shellWindows) {
      this.shellFiles.add(file);
      this.shellWindows.set(file, window);
    }
    for (const file of previous.ownFiles) {
      this.ownFiles.add(file);
    }
  }

  async attribute(
    delta: TreeDelta,
    snapshot: TreeSnapshot,
    options: Observation,
  ): Promise<boolean> {
    if (delta.unreadable) {
      this.unattributed = true;
      this.touched = true;
      return true;
    }
    if (delta.files.length === 0) {
      return false;
    }
    if (options.paths === undefined) {
      return this.attributeShellEdits(delta.files, snapshot, options);
    }
    for (const file of delta.files) {
      this.shellFiles.delete(file);
      this.shellWindows.delete(file);
      this.ownFiles.add(file);
    }
    this.editPending = true;
    this.touched = true;
    await options.publisher.record(snapshot, delta.files, options);
    return true;
  }

  private observeShell(file: string, start: MutationStart, observed: number, confirmed: boolean) {
    const previous = this.shellWindows.get(file);
    if (this.ownFiles.has(file) || previous?.confirmed === true) {
      return;
    }
    this.shellFiles.add(file);
    // A peer must overlap every still-unexplained observation of this path.
    this.shellWindows.set(file, {
      before: previous?.before ?? start.snapshot.tree,
      lastStarted: Math.max(previous?.lastStarted ?? start.started, start.started),
      firstObserved: Math.min(previous?.firstObserved ?? observed, observed),
      confirmed,
    });
  }

  private async attributeShellEdits(
    files: readonly string[],
    snapshot: TreeSnapshot,
    { start, observed, signal, peers, publisher }: Observation,
  ): Promise<boolean> {
    const { writes, confirmed } = await shellWrites(start, snapshot, files, signal);
    for (const file of writes) {
      this.observeShell(file, start, observed, confirmed.has(file));
    }
    const selection = { checkout: this, snapshot, top: snapshot.topLevel ?? start.cwd };
    const foreign =
      peers === undefined
        ? new Set<string>()
        : await siblingEdits(peers.base, peers.ids, selection, signal);
    for (const file of writes) {
      if (foreign.has(file)) {
        this.shellFiles.delete(file);
        this.shellWindows.delete(file);
      }
    }
    const edits = writes.filter((file) => !foreign.has(file));
    await publisher.record(snapshot, [...confirmed], { observed, start, signal });
    this.touched ||= edits.length > 0;
    return edits.length > 0;
  }
}

type SimpleCall = { cmd: CallExpr; redirs: Stmt["redirs"] };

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

async function simpleProgram(command: string | undefined) {
  if (command === undefined) {
    return;
  }
  const { parse, BinCmdOperator, createSourceIndex, RedirOperator } = await import("sh-syntax");
  const ast = await parse(command).catch(() => undefined);
  const calls: SimpleCall[] = [];
  if (
    ast?.stmts.length !== 1 ||
    !simpleCalls(ast.stmts[0] ?? null, BinCmdOperator.AndStmt, calls)
  ) {
    return;
  }
  const index = createSourceIndex(command);
  const operand = (word: { start: number; end: number }) =>
    parseSimpleCommands(`arg ${command.slice(index(word.start), index(word.end))}`)?.[0]?.[1];
  const output = new Set<number>([
    RedirOperator.RdrOut,
    RedirOperator.AppOut,
    RedirOperator.ClbOut,
    RedirOperator.RdrAll,
    RedirOperator.AppAll,
  ]);
  return calls.map(({ cmd, redirs }) => {
    const words = cmd.args.map(operand);
    const outputs = redirs
      .filter((r) => output.has(r.op))
      .map(
        (r) =>
          ({
            file: r.word && operand(r.word),
            kind:
              r.op === RedirOperator.AppOut || r.op === RedirOperator.AppAll ? "append" : "write",
            text: redirs.length === 1 && r.n === null ? literalOutput(words) : undefined,
          }) as const,
      );
    return { words, outputs };
  });
}

async function outputTargets(command: string | undefined) {
  const program = await simpleProgram(command);
  if (program === undefined) {
    return;
  }
  const redirects: Output[] = [];
  let git = false;
  for (const {
    words: [head, subcommand],
    outputs,
  } of program) {
    if (head === undefined || SHELL_CONTROL.has(head)) {
      return;
    }
    for (const { file, ...output } of outputs) {
      if (typeof file !== "string") {
        return;
      }
      redirects.push({ file, ...output });
    }
    git ||=
      head === "git" &&
      /^(?:cherry-pick|merge|rebase|pull|reset|switch|checkout|revert|am)$/u.test(subcommand ?? "");
  }
  return { redirects, git };
}

async function shellWrites(
  start: MutationStart,
  after: TreeSnapshot,
  files: readonly string[],
  signal: AbortSignal,
) {
  const top = after.topLevel;
  const outputs = await outputTargets(start.command);
  const targets = new Set<string>();
  const confirmed = new Set<string>();
  if (top === undefined || outputs === undefined) {
    return { writes: files, confirmed };
  }
  for (const redirect of outputs.redirects) {
    const resolved = relativeToTop(top, safeRealpath(path.resolve(start.cwd, redirect.file)));
    const file = files.find((candidate) => candidate === resolved);
    if (file === undefined) {
      continue;
    }
    if (targets.has(file)) {
      confirmed.delete(file);
      continue;
    }
    targets.add(file);
    if (await matchesOutput({ ...redirect, file }, start.snapshot, after, signal)) {
      confirmed.add(file);
    }
  }
  if (outputs.git) {
    const committed = await committedTargets(start.snapshot, after, signal);
    for (const file of committed.filter((f) => files.includes(f))) {
      targets.add(file);
      confirmed.add(file);
    }
  }
  return { writes: onlyLiteralOutputs(start.command) ? [...targets] : files, confirmed };
}

function onlyLiteralOutputs(command?: string): boolean {
  if (command === undefined || !hasFileOutputRedirect(command) || /[*?]/u.test(command)) {
    return false;
  }
  const commands = parseSimpleCommands(command);
  return (
    commands?.every((args) => inspection(args) || args[0] === "printf" || args[0] === "echo") ===
    true
  );
}

async function committedTargets(before: TreeSnapshot, after: TreeSnapshot, signal: AbortSignal) {
  const top = after.topLevel;
  if (
    top !== undefined &&
    before.head !== after.head &&
    before.head !== undefined &&
    after.head !== undefined
  ) {
    const committed = { ...after, tree: after.head };
    const options = { signal, excerptLimit: 0 };
    const delta = await diffSnapshots(top, { ...before, tree: before.head }, committed, options);
    const dirty = await diffSnapshots(top, committed, after, options);
    if (!delta.unreadable && !dirty.unreadable) {
      const pending = new Set(dirty.files);
      return delta.files.filter((file) => !pending.has(file));
    }
  }
  return [];
}

function sharedCheckout(base: string, cwd: string): boolean {
  let top = safeRealpath(cwd);
  while (!fs.existsSync(path.join(top, ".git"))) {
    const parent = path.dirname(top);
    if (parent === top) {
      return false;
    }
    top = parent;
  }
  return list(base).some((id) => {
    const dir = runDirectory(base, id);
    if (fs.existsSync(path.join(dir, "result.json"))) {
      return false;
    }
    const launch = read(path.join(dir, "launch.json"), launchSchema);
    return launch !== undefined && launch.readOnly !== true && sharesWorktree(base, launch, top);
  });
}

export class ParentEdits {
  private readonly calls = new Map<string, MutationStart>();
  private readonly jobs = new Map<string, MutationStart>();
  private readonly publisher = new EditPublisher();
  readonly base: string;

  constructor(base: string) {
    this.base = base;
  }

  async begin(event: ToolCallEvent, pi: ExtensionAPI, ctx: ExtensionContext): Promise<void> {
    const { resolveParentActionCwd } = await import("./overseer-parent-evidence.ts");
    const cwd = resolveParentActionCwd(pi, ctx, event);
    if (cwd === undefined || !sharedCheckout(this.base, cwd)) {
      return;
    }
    const snapshot = await captureSnapshot(
      cwd,
      [this.base],
      ctx.signal ?? new AbortController().signal,
    );
    if (snapshot.tree !== undefined) {
      const start = mutationStart(cwd, snapshot, event);
      this.calls.set(event.toolCallId, start);
      // A child can reach a checkpoint before this call returns. Announce
      // sharing now; only the result can establish a specific file version.
      if (snapshot.topLevel !== undefined) {
        this.publisher.publish(this.base, undefined, {
          top: snapshot.topLevel,
          observed: start.started,
        });
      }
    }
  }

  private async finish(
    start: MutationStart,
    ctx: ExtensionContext,
    paths?: readonly string[],
  ): Promise<void> {
    if (paths?.length === 0) {
      return;
    }
    const signal = ctx.signal ?? new AbortController().signal;
    const observed = Date.now();
    const after = await captureSnapshot(start.cwd, [this.base], signal, start.snapshot);
    const delta = await diffSnapshots(start.snapshot.topLevel ?? start.cwd, start.snapshot, after, {
      signal,
      excerptLimit: 0,
      paths,
    });
    if (delta.unreadable || delta.files.length === 0 || after.topLevel === undefined) {
      return;
    }
    const { writes, confirmed } =
      paths === undefined
        ? await shellWrites(start, after, delta.files, signal)
        : { writes: delta.files, confirmed: delta.files };
    if (writes.length === 0) {
      return;
    }
    // An opaque generator establishes sharing, not ownership of every path
    // observed while the command ran. Only verified versions can hide a peer edit.
    await this.publisher.record(after, [...confirmed], { observed, start, signal });
    this.publisher.publish(this.base, undefined, { top: after.topLevel, observed });
  }

  async result(event: ToolResultEvent, ctx: ExtensionContext): Promise<void> {
    const start = this.calls.get(event.toolCallId);
    this.calls.delete(event.toolCallId);
    const completed = completedJob(event);
    if (completed !== undefined) {
      await this.completed([completed], ctx);
    }
    if (start) {
      const id = startedJob(event);
      if (id !== undefined) {
        this.jobs.set(id, start);
      }
      const sample = completedJob(event) === undefined ? observedMutation(start, event) : start;
      await this.finish(sample, ctx, mutationPaths(event, start));
    }
  }

  async completed(ids: readonly string[], ctx: ExtensionContext): Promise<void> {
    for (const id of ids) {
      const start = this.jobs.get(id);
      if (start !== undefined) {
        this.jobs.delete(id);
        await this.finish(start, ctx);
      }
    }
  }
}
