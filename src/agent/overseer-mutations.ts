import * as fs from "node:fs";
import * as path from "node:path";
import type {
  ExtensionAPI,
  ExtensionContext,
  ToolCallEvent,
  ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { arr, lit, num, obj, opt, str, type Static } from "@earendil-works/pi-schema";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { launchSchema, type Launch } from "./contracts.ts";
import { parseSimpleCommands } from "./overseer-bash-gate.ts";
import {
  captureSnapshot,
  diffSnapshots,
  safeRealpath,
  type TreeSnapshot,
} from "./overseer-diff.ts";
import { list, read, runDirectory, write } from "./storage.ts";

const EDIT_TOOLS = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);

const READ_COMMANDS = new Set(["pwd", "cat", "ls", "head", "tail", "wc", "grep", "egrep", "fgrep"]);

function inspection([head = "", ...args]: readonly string[]): boolean {
  const name = path.posix.basename(head);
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
    return args.every(
      (arg) =>
        !arg.startsWith("--") ||
        /^(?:--files|--hidden|--line-number|--glob|--count|--type|--no-heading|--no-ignore)$/u.test(
          arg,
        ),
    );
  }
  const command = [name, ...args].join(" ");
  return /^(?:(?:node|git|npm|pnpm|yarn) --version|git status(?: (?:--short|-s|--branch|-b))*|git diff(?: (?:--stat|--cached|--check|--name-only))*)$/u.test(
    command,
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
  const command = input?.command;
  return (
    typeof command !== "string" ||
    command.includes(">") ||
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

export function relativeToTop(top: string, target: string): string | undefined {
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
}

export function mutationStart(
  cwd: string,
  snapshot: TreeSnapshot,
  event: ToolCallEvent,
): MutationStart {
  const command = "command" in event.input ? event.input.command : undefined;
  return {
    cwd,
    snapshot,
    started: Date.now(),
    ...(typeof command === "string" ? { command } : {}),
  };
}

export function mutationPaths(event: ToolResultEvent, start: MutationStart): string[] | undefined {
  if (!EDIT_TOOLS.has(event.toolName)) {
    return;
  }
  const top = start.snapshot.topLevel ?? start.cwd;
  return editedPaths(event).flatMap((file) => {
    const absolute = path.resolve(start.cwd, file);
    const target = path.join(safeRealpath(path.dirname(absolute)), path.basename(absolute));
    const relative = relativeToTop(top, target);
    return relative === undefined ? [] : [relative];
  });
}

const editsFile = (base: string, id?: string) =>
  path.join(id === undefined ? base : runDirectory(base, id), "review-edits.json");
const editsSchema = obj({
  version: lit(1),
  tops: opt(arr(str())),
  edits: arr(
    obj({
      top: str(),
      file: str(),
      tree: str({ pattern: "^[a-f0-9]{40,64}$" }),
      observed: opt(num()),
      started: opt(num()),
    }),
  ),
});
type ReviewEdit = Readonly<Static<typeof editsSchema>["edits"][number]>;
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
  return (
    readEdits(base)?.edits.some((row) => row.top === top && (row.observed ?? 0) >= since) === true
  );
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

export interface ShellWindow {
  readonly started: number;
  readonly observed: number;
  readonly targeted?: boolean;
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

  record(
    snapshot: TreeSnapshot,
    files: readonly string[],
    when: { observed: number; started?: number },
  ): void {
    const { tree, topLevel: top } = snapshot;
    if (top === undefined || tree === undefined) {
      return;
    }
    for (const file of files) {
      const row = { top, file, tree, ...when };
      this.rows.set(editKey(row), row);
    }
  }

  publish(base: string, id?: string): void {
    if (this.rows.size === 0 && !this.moved) {
      return;
    }
    const edits = (readEdits(base, id)?.edits ?? []).filter(
      (edit) => !this.rows.has(editKey(edit)),
    );
    try {
      write(editsFile(base, id), {
        version: 1,
        edits: [...edits, ...this.rows.values()],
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
  if (edit.observed === undefined || edit.observed < own.started) {
    return false;
  }
  return edit.started === undefined && (own.targeted !== true || edit.observed > own.observed);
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

function siblingTrees(base: string, ids: readonly string[], { top, checkout }: Selection) {
  const byTree = new Map<string, string[]>();
  const candidate = (file: string) =>
    !checkout.ownFiles.has(file) && (checkout.unattributed || checkout.shellFiles.has(file));
  for (const id of [undefined, ...ids]) {
    for (const edit of readEdits(base, id)?.edits ?? []) {
      const { file, tree } = edit;
      if (
        edit.top !== top ||
        !candidate(file) ||
        !independentEdit(edit, checkout.shellWindows.get(file))
      ) {
        continue;
      }
      const paths = byTree.get(tree) ?? [];
      paths.push(file);
      byTree.set(tree, paths);
    }
  }
  return byTree;
}

export async function siblingEdits(
  base: string,
  ids: readonly string[],
  review: Selection,
  signal: AbortSignal,
): Promise<Set<string>> {
  const { top, snapshot } = review;
  const matches = new Set<string>();
  for (const [tree, paths] of siblingTrees(base, ids, review)) {
    const delta = await diffSnapshots(top, { ...snapshot, tree }, snapshot, {
      signal,
      paths,
      excerptLimit: 0,
    });
    if (!delta.unreadable) {
      const changed = new Set(delta.files);
      for (const file of paths.filter((f) => !changed.has(f))) {
        matches.add(file);
      }
    }
  }
  return matches;
}

// A changed path and a literal output operand are stronger evidence than the
// interval alone. Unknown commands still contribute their full local delta.
async function outputTargets(command: string): Promise<{ paths: string[]; git: boolean }> {
  const { parse, walk, createSourceIndex, RedirOperator } = await import("sh-syntax");
  const paths: string[] = [];
  const ast = await parse(command).catch(() => undefined);
  let git = false;
  if (!ast) {
    return { paths, git };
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
  walk(ast, (node) => {
    if (node.type === "Redirect" && output.has(node.op) && node.word) {
      const file = operand(node.word);
      if (file !== undefined) {
        paths.push(file);
      }
    }
    if (node.type === "CallExpr") {
      const [head, ...args] = node.args.map(operand);
      git ||=
        head === "git" &&
        args.some(
          (arg) =>
            arg !== undefined &&
            /^(?:cherry-pick|merge|rebase|pull|reset|switch|checkout|revert|am)$/u.test(arg),
        );
      paths.push(
        ...writerOperands(
          head,
          args.filter((arg) => arg !== undefined),
        ),
      );
    }
    return node.type !== "FuncDecl";
  });
  return { paths, git };
}

function writerOperands(name: string | undefined, args: string[]): string[] {
  const files = args.filter((arg) => !arg.startsWith("-"));
  switch (name ?? "") {
    case "rm":
    case "mv":
    case "touch":
    case "tee":
      return files;
    case "cp":
      return files.slice(-1);
    case "sed":
      return args.some((arg) => /^(-i|--in-place)/u.test(arg)) ? files.slice(1) : [];
    default:
      return [];
  }
}

export async function shellTargets(
  start: MutationStart,
  after: TreeSnapshot,
  signal: AbortSignal,
): Promise<Set<string>> {
  const top = after.topLevel;
  const targets = new Set<string>();
  if (top === undefined || start.command === undefined) {
    return targets;
  }
  const { paths, git } = await outputTargets(start.command);
  for (const file of paths) {
    const relative = relativeToTop(top, safeRealpath(path.resolve(start.cwd, file)));
    if (relative !== undefined) {
      targets.add(relative);
    }
  }
  if (git) {
    for (const file of await committedTargets(start.snapshot, after, signal)) {
      targets.add(file);
    }
  }
  return targets;
}

export function onlyLiteralOutputs(command?: string): boolean {
  if (!command || !command.includes(">") || /[*?]/u.test(command)) {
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
    if (!mutates(event.toolName, event.input)) {
      return;
    }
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
      this.calls.set(event.toolCallId, mutationStart(cwd, snapshot, event));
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
      ...(paths === undefined ? {} : { paths }),
    });
    if (!delta.unreadable && delta.files.length > 0) {
      const targets =
        paths === undefined ? await shellTargets(start, after, signal) : new Set(paths);
      this.publisher.record(
        after,
        delta.files.filter((file) => targets.has(file)),
        { observed },
      );
      if (targets.size === 0) {
        this.publisher.record(after, delta.files, { started: start.started, observed });
      }
      this.publisher.publish(this.base);
    }
  }

  async result(event: ToolResultEvent, ctx: ExtensionContext): Promise<void> {
    const start = this.calls.get(event.toolCallId);
    this.calls.delete(event.toolCallId);
    if (
      event.toolName === "background_command" &&
      isRecord(event.details) &&
      typeof event.details.id === "string"
    ) {
      if (start && !event.isError && event.details.finishedAt === undefined) {
        this.jobs.set(event.details.id, start);
      } else if (typeof event.details.finishedAt === "string") {
        await this.completed([event.details.id], ctx);
      }
    }
    if (start) {
      await this.finish(start, ctx, mutationPaths(event, start));
    }
  }

  async completed(ids: readonly unknown[], ctx: ExtensionContext): Promise<void> {
    for (const id of ids) {
      const start = typeof id === "string" ? this.jobs.get(id) : undefined;
      if (typeof id === "string" && start !== undefined) {
        this.jobs.delete(id);
        await this.finish(start, ctx);
      }
    }
  }
}
