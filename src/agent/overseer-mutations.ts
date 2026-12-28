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
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { launchSchema, type Launch } from "./contracts.ts";
import { EDIT_TOOLS, submittedCommand } from "./mutation-input.ts";
import { parseSimpleCommands } from "./overseer-bash-gate.ts";
import { completedJobsFromDetails } from "./overseer-edit-hooks.ts";
import {
  captureSnapshot,
  diffSnapshots,
  safeRealpath,
  type TreeDelta,
  type TreeSnapshot,
} from "./overseer-diff.ts";
import { editorOutputs, matchesOutput, type Output } from "./overseer-output.ts";
import { outputTargets } from "./overseer-shell-outputs.ts";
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

const GIT_GLOBAL_VALUE_FLAGS = new Set(["-C", "--git-dir", "--work-tree", "--namespace"]);
const GIT_GLOBAL_FLAGS = new Set([
  "-P",
  "--no-pager",
  "--paginate",
  "--no-replace-objects",
  "--literal-pathspecs",
]);
const RG_EXTERNAL_COMMAND_FLAG = /^--(?:pre|hostname-bin)(?:=|$)/u;
const RG_SHORT_VALUE_FLAGS = new Set([
  "e",
  "f",
  "g",
  "G",
  "t",
  "T",
  "m",
  "A",
  "B",
  "C",
  "M",
  "j",
  "E",
  "d",
  "r",
]);
const RG_LONG_VALUE_FLAGS = new Set([
  "--regexp",
  "--file",
  "--glob",
  "--glob-not",
  "--iglob",
  "--type",
  "--type-not",
  "--type-add",
  "--type-clear",
  "--max-count",
  "--after-context",
  "--before-context",
  "--context",
  "--max-columns",
  "--max-depth",
  "--max-filesize",
  "--max-bytes",
  "--threads",
  "--encoding",
  "--engine",
  "--replace",
  "--pre",
  "--pre-glob",
  "--hostname-bin",
  "--ignore-file",
  "--colors",
  "--color",
  "--sort",
  "--sortr",
  "--context-separator",
  "--field-context-separator",
  "--field-match-separator",
  "--path-separator",
  "--hyperlink-format",
  "--dfa-size-limit",
  "--regex-size-limit",
]);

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
    if (/^--(?:git-dir|work-tree|namespace)=/u.test(arg)) {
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

function isRgValueFlag(arg: string | undefined): boolean {
  if (arg === undefined || !arg.startsWith("-") || arg === "--" || arg.includes("=")) {
    return false;
  }
  if (arg.startsWith("--")) {
    return RG_LONG_VALUE_FLAGS.has(arg);
  }
  for (let index = 1; index < arg.length; index += 1) {
    if (RG_SHORT_VALUE_FLAGS.has(arg[index] ?? "")) {
      return index === arg.length - 1;
    }
  }
  return false;
}

function rgInspection(args: readonly string[]): boolean {
  let expectValue = false;
  for (const arg of args) {
    if (expectValue) {
      expectValue = false;
      continue;
    }
    if (arg === "--") {
      return true;
    }
    if (RG_EXTERNAL_COMMAND_FLAG.test(arg)) {
      return false;
    }
    if (isRgValueFlag(arg)) {
      expectValue = true;
    }
  }
  return true;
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
  const command = input === undefined ? undefined : submittedCommand(input);
  const parsed = typeof command === "string" ? parseSimpleCommands(command) : undefined;
  return (
    parsed === undefined ||
    parsed.hasFileOutput ||
    parsed.hasEnvAssignment ||
    !parsed.commands.every(inspection)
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
  readonly unverified?: boolean;
}

export interface CompletedJob {
  readonly id: string;
  readonly succeeded: boolean;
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

export function unverifiedMutation(start: MutationStart): MutationStart {
  return { ...start, unverified: true };
}

/** A failed command may have written files. Keep its delta, but don't use
 * syntactic targets as proof against a peer. Job admission isn't completion. */
export function observedMutation(start: MutationStart, event: ToolResultEvent): MutationStart {
  if (EDIT_TOOLS.has(event.toolName)) {
    return { ...start, contents: editorOutputs(event, (file) => editPath(start, file)) };
  }
  if (event.toolName === "bash" ? !event.isError : jobSucceeded(event)) {
    return start;
  }
  return unverifiedMutation(start);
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

export function completedJobs(event: ToolResultEvent): CompletedJob[] {
  if (event.toolName !== "background_command") {
    return [];
  }
  const jobs = completedJobsFromDetails(event.details);
  return event.isError ? jobs.map(({ id }) => ({ id, succeeded: false })) : jobs;
}

export function jobSucceeded(event: ToolResultEvent): boolean {
  return !event.isError && isRecord(event.details) && event.details.status === "succeeded";
}

export function startedJob(event: ToolResultEvent): string | undefined {
  if (
    event.toolName !== "background_command" ||
    event.input.action !== "start" ||
    event.isError ||
    completedJobs(event).length > 0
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
const priorEdit = obj({ before: treeId, started: num(), observed: num() });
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
      chain: opt(arr(priorEdit)),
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
  confirmed: boolean;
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
  private changed = false;

  entered(launch: Launch, top: string): void {
    if (!this.tops.has(top) && relativeToTop(top, safeRealpath(launch.cwd)) === undefined) {
      this.tops.add(top);
      this.changed = true;
    }
  }

  async record(
    snapshot: TreeSnapshot,
    files: readonly string[],
    { observed, start, signal }: Pick<Observation, "observed" | "start" | "signal">,
  ): Promise<void> {
    if (start.unverified === true) {
      return;
    }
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
      const key = editKey(row);
      const previous = this.rows.get(key);
      const chain = await priorEdits(previous, start, file, signal);
      this.rows.set(key, chain === undefined ? row : { ...row, chain });
      this.changed = true;
    }
  }

  publish(base: string, id?: string, participation?: Activity): void {
    if (!this.changed && participation === undefined) {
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
      this.changed = false;
    } catch {
      // Retry the captured version, never a later tree that could contain another writer's edit.
    }
  }
}

async function priorEdits(
  previous: ReviewEdit | undefined,
  start: MutationStart,
  file: string,
  signal: AbortSignal,
) {
  if (
    previous?.before === undefined ||
    previous.started === undefined ||
    previous.observed === undefined ||
    previous.observed > start.started
  ) {
    return;
  }
  // Other lanes can change the tree between calls. Only bridge a verified, unchanged file.
  const { snapshot } = start;
  if (previous.tree !== snapshot.tree) {
    const gap = await diffSnapshots(previous.top, { ...snapshot, tree: previous.tree }, snapshot, {
      signal,
      paths: [file],
      excerptLimit: 0,
    });
    if (gap.unreadable || gap.files.length !== 0) {
      return;
    }
  }
  const { before, started, observed } = previous;
  return [{ before, started, observed }, ...(previous.chain ?? [])];
}

// Opaque, overlapping shells may see the exact same delta. Never let two
// observations cancel one another or a stale version hide a genuine rewrite.
function independentEdit(
  edit: Pick<ReviewEdit, "started" | "observed">,
  own: ShellWindow | undefined,
): boolean {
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
  readonly paths: string[];
}

function siblingTrees(base: string, ids: readonly string[], { top, checkout }: Selection) {
  const groups = new Map<string, { paths: Set<string>; starts: Map<string, PeerDelta> }>();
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
      const group = groups.get(tree) ?? {
        paths: new Set<string>(),
        starts: new Map<string, PeerDelta>(),
      };
      groups.set(tree, group);
      group.paths.add(file);
      const starts = [
        ...(edit.chain ?? []).filter((start) => independentEdit(start, own)).reverse(),
        edit,
      ];
      const exact = starts.find((start) => start.before === before);
      for (const start of exact === undefined ? starts : [exact]) {
        const peerBefore = start.before;
        const key = [before, peerBefore].join(":");
        const initial = group.starts.get(key) ?? { before, peerBefore, paths: [] };
        initial.paths.push(file);
        group.starts.set(key, initial);
      }
    }
  }
  return groups;
}

export async function siblingEdits(
  base: string,
  ids: readonly string[],
  review: Selection,
  signal: AbortSignal,
): Promise<Set<string>> {
  const { top, snapshot } = review;
  const matches = new Set<string>();
  for (const [tree, group] of siblingTrees(base, ids, review)) {
    // A peer may have appended to an in-flight child edit. Both endpoints
    // must match for this path, even when unrelated files changed in between.
    const unmatched = group.paths.difference(matches);
    if (unmatched.size === 0) {
      continue;
    }
    const final = await diffSnapshots(top, { ...snapshot, tree }, snapshot, {
      signal,
      paths: [...unmatched],
      excerptLimit: 0,
    });
    if (final.unreadable) {
      continue;
    }
    for (const file of final.files) {
      unmatched.delete(file);
    }
    for (const { before, peerBefore, paths } of group.starts.values()) {
      if (unmatched.size === 0) {
        break;
      }
      const pending = paths.filter((file) => unmatched.has(file));
      if (pending.length === 0) {
        continue;
      }
      const initial = await diffSnapshots(
        top,
        { ...snapshot, tree: before },
        { ...snapshot, tree: peerBefore },
        { signal, paths: pending, excerptLimit: 0 },
      );
      if (initial.unreadable) {
        continue;
      }
      const changed = new Set(initial.files);
      for (const file of pending.filter((f) => !changed.has(f))) {
        matches.add(file);
        unmatched.delete(file);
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
  readonly jobs = new Map<
    string,
    { readonly start: MutationStart; readonly snapshot: TreeSnapshot }
  >();
  editPending = false;
  unattributed = false;
  touched = false;

  addJob(id: string, start: MutationStart, snapshot: TreeSnapshot = start.snapshot): void {
    this.jobs.set(id, { start, snapshot });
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

  /** Confirm pending unverified shell files from verified job output; redirect
   * targets require exact content matches. */
  async confirmLiteralOutputs(
    start: MutationStart,
    snapshot: TreeSnapshot,
    { observed, signal, publisher }: Pick<Observation, "observed" | "signal" | "publisher">,
  ): Promise<void> {
    const top = snapshot.topLevel;
    if (top === undefined) {
      return;
    }
    const outputs = await outputTargets(start.command, inspection);
    if (outputs === undefined || outputs.wildcard) {
      return;
    }
    const targets = new Map<string, Output>();
    for (const redirect of outputs.redirects) {
      const file = relativeToTop(top, safeRealpath(path.resolve(start.cwd, redirect.file)));
      if (file !== undefined) {
        targets.set(file, combineRedirectOutput(targets.get(file), { ...redirect, file }));
      }
    }
    const confirmed = new Set<string>();
    for (const [file, output] of targets) {
      const window = this.shellWindows.get(file);
      if (await this.confirmLiteralOutput(file, output, window, start, snapshot, signal)) {
        confirmed.add(file);
      }
    }
    await publisher.record(snapshot, [...confirmed], { observed, start, signal });
  }

  private async confirmLiteralOutput(
    file: string,
    output: Output,
    window: ShellWindow | undefined,
    start: MutationStart,
    snapshot: TreeSnapshot,
    signal: AbortSignal,
  ): Promise<boolean> {
    const tracked =
      this.ownFiles.has(file) ||
      (this.shellFiles.has(file) &&
        (window?.confirmed === true || window?.lastStarted === start.started));
    if (
      output.text === undefined ||
      !tracked ||
      !(await matchesOutput(output, start.snapshot, snapshot, signal))
    ) {
      return false;
    }
    if (window !== undefined) {
      window.confirmed = true;
    }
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

function combineRedirectOutput(prev: Output | undefined, next: Output): Output {
  if (prev === undefined || next.kind === "write") {
    return { ...next };
  }
  if (next.kind !== "append") {
    return { ...next };
  }
  if (prev.text !== undefined && next.text !== undefined) {
    return { file: next.file, kind: prev.kind, text: prev.text + next.text };
  }
  return {
    file: next.file,
    kind: prev.kind === "write" ? "write" : "append",
    text: undefined,
  };
}

async function shellWrites(
  start: MutationStart,
  after: TreeSnapshot,
  files: readonly string[],
  signal: AbortSignal,
) {
  const top = after.topLevel;
  const outputs = await outputTargets(start.command, inspection);
  const redirects = new Map<string, Output>();
  const targets = new Set<string>();
  const confirmed = new Set<string>();
  const unverified = start.unverified === true;
  if (top === undefined || outputs === undefined) {
    return { writes: files, confirmed };
  }
  for (const redirect of outputs.redirects) {
    const resolved = relativeToTop(top, safeRealpath(path.resolve(start.cwd, redirect.file)));
    const file = files.find((candidate) => candidate === resolved);
    if (file === undefined) {
      continue;
    }
    redirects.set(file, combineRedirectOutput(redirects.get(file), { ...redirect, file }));
    targets.add(file);
  }
  if (!unverified) {
    for (const [file, output] of redirects) {
      if (await matchesOutput(output, start.snapshot, after, signal)) {
        confirmed.add(file);
      }
    }
  }
  if (outputs.git) {
    const committed = await committedTargets(start.snapshot, after, signal);
    for (const file of committed.filter((f) => files.includes(f))) {
      targets.add(file);
      if (!unverified) {
        confirmed.add(file);
      }
    }
  }
  return {
    writes:
      outputs.literal && !outputs.wildcard && outputs.redirects.length > 0 ? [...targets] : files,
    confirmed,
  };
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
    const completed = completedJobs(event);
    if (completed.length > 0) {
      await this.completed(completed, ctx);
    }
    if (start) {
      const id = startedJob(event);
      if (id !== undefined) {
        this.jobs.set(id, start);
      }
      const sample = observedMutation(start, event);
      await this.finish(sample, ctx, mutationPaths(event, start));
    }
  }

  async completed(jobs: readonly CompletedJob[], ctx: ExtensionContext): Promise<void> {
    for (const { id, succeeded } of jobs) {
      const start = this.jobs.get(id);
      if (start !== undefined) {
        await this.finish(succeeded ? start : unverifiedMutation(start), ctx);
        this.jobs.delete(id);
      }
    }
  }
}
