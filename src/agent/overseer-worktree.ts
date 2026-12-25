import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ToolResultEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { arr, lit, obj, str, type Static } from "@earendil-works/pi-schema";
import { isRecord, isUnknownArray } from "../shared/unknown.ts";
import { launchSchema, type Launch, type Escalation } from "./contracts.ts";
import { recordPhase } from "./timing.ts";
import { list, read, runDirectory, write } from "./storage.ts";
import { readCanonicalResult } from "./usage.ts";
import { trackedAdvances } from "./overseer-commits.ts";
import { describeSiblings, type ChildEvidence } from "./overseer-child-evidence.ts";
import { carryChanges, upstreamBaseline } from "./overseer-upstream.ts";
import {
  captureSnapshot,
  cleanSnapshot,
  stillClean,
  diffSnapshots,
  rewrittenHead,
  historyReader,
  safeRealpath,
  type TreeDelta,
  type TreeSnapshot,
} from "./overseer-diff.ts";

const EDIT_TOOLS = new Set(["edit", "write", "replace_text", "write_files", "apply_patch"]);
const SKEPTIC_TURN_INTERVAL = 12;
const SKEPTIC_DIFF_DELTA = 400;

// Only standalone inspections. Redirections, substitutions and arbitrary scripts
// (including benchmark and test runners) can write files.
const INSPECTION =
  /^(?:pwd|(?:node|git|npm|pnpm|yarn) --version|git status(?: (?:--short|-s|--branch|-b))*|git diff(?: (?:--stat|--cached|--check|--name-only))*)$/u;

export function mutates(name: string, input: Record<string, unknown> | undefined): boolean {
  return (
    EDIT_TOOLS.has(name) ||
    name === "bash" ||
    (name === "background_command" && input?.action === "start")
  );
}

function editedPaths({ input, details, toolName }: ToolResultEvent): string[] {
  if (isRecord(details) && isUnknownArray(details.modifiedFiles)) {
    return details.modifiedFiles.filter((file) => typeof file === "string");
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

export function nestedDirectoryChange(event: TurnEndEvent): boolean {
  return event.toolResults.some(
    (result) =>
      result.nestedCalls?.calls.some(
        (call) => call.name === "change_dir" && call.status === "ok",
      ) === true,
  );
}

export function unavailableReason(delta: TreeDelta): string {
  return delta.truncated === true ? "patch exceeds 64 MiB" : "git snapshot unreadable or pruned";
}

export function unchangedRejection({ checkout, snapshot }: WorktreeReview): boolean {
  return checkout.rejectedTree !== undefined && checkout.rejectedTree === snapshot.tree;
}

function alreadyJudged(review: WorktreeReview, final: boolean): boolean {
  const { checkout, snapshot, focus } = review;
  const previous = checkout.skeptic;
  return (
    checkout.rejectedTree === undefined &&
    previous !== undefined &&
    previous.tree === snapshot.tree &&
    (!final || previous.final) &&
    ((checkout.acknowledged && focus.files.length === 0) || previous.from === checkout.seen.tree)
  );
}

export function shouldRunSkeptic(review: WorktreeReview, final: boolean): boolean {
  return (review.full.diff !== "" || review.focus.diff !== "") && checkpointDue(review, final);
}

function checkpointDue(review: WorktreeReview, final: boolean): boolean {
  const { full, focus, checkout } = review;
  if (full.unreadable || focus.unreadable) {
    return false;
  }
  if (alreadyJudged(review, final)) {
    return false;
  }
  return (
    final ||
    checkout.turnsSinceAttempt >= SKEPTIC_TURN_INTERVAL ||
    Math.abs(focus.lineCount - checkout.lastAttemptLines) >= SKEPTIC_DIFF_DELTA
  );
}

/** A final warning about the intended change must describe that comparison, even
 * when the incremental patch since the last checkpoint is readable. */
export function reportedDelta(
  review: WorktreeReview,
  final: boolean | undefined,
): { delta: TreeDelta; since: Escalation["since"] } {
  if (final === true && review.full.unreadable) {
    return {
      delta: review.full,
      since: review.checkout.comparisonBase === undefined ? "entry" : "base",
    };
  }
  return {
    delta: review.focus,
    since: review.checkout.acknowledged ? "checkpoint" : review.checkout.since,
  };
}

export const ESCALATION_EXCERPT_CHARS = 3000;

const unreadableKey = (snapshot: TreeSnapshot): string =>
  snapshot.intermediateKey ?? snapshot.intermediate ?? "unreadable";

const execFileAsync = promisify(execFile);

async function branchEntry(
  cwd: string,
  snapshot: TreeSnapshot,
  signal: AbortSignal,
): Promise<TreeSnapshot> {
  const { head } = snapshot;
  if (head === undefined) {
    return snapshot;
  }
  // Resolve the sampled HEAD, not a branch that may have moved during capture.
  const { stdout } = await execFileAsync("git", ["rev-parse", "--verify", `${head}^{tree}`], {
    cwd,
    signal,
  }).catch(() => {
    signal.throwIfAborted();
    // Git diff also accepts the commit itself as a tree-ish.
    return { stdout: head };
  });
  const tree = stdout.trim();
  return tree === snapshot.tree ? snapshot : { ...snapshot, tree };
}

function baseChanged(previous: TreeSnapshot, next: TreeSnapshot): boolean {
  return previous.base?.ref !== next.base?.ref || previous.base?.commit !== next.base?.commit;
}

async function switchedHistory(
  cwd: string,
  previous: TreeSnapshot,
  next: TreeSnapshot,
  signal: AbortSignal,
): Promise<boolean> {
  if (previous.branch === next.branch || previous.head === next.head) {
    return false;
  }
  // A single tool call can cut a branch and commit on top of the previous tip.
  return (
    previous.head === undefined ||
    next.head === undefined ||
    rewrittenHead(cwd, previous, next, signal)
  );
}

class Checkout {
  readonly ownFiles = new Set<string>();
  readonly pendingFiles = new Set<string>();
  readonly shellFiles = new Set<string>();
  inspected = false;
  bashTurnMutated = false;
  get editPending(): boolean {
    return this.pendingFiles.size > 0;
  }
  unattributed = false;
  snapshot: TreeSnapshot;
  lastReadable: TreeSnapshot;
  seen: TreeSnapshot;
  acknowledged = false;
  touched = false;
  rejectedTree: string | undefined = undefined;
  acknowledgedUnreadable: { readonly key: string; readonly final: boolean } | undefined;
  turnsSinceAttempt = 0;
  lastAttemptLines = 0;
  skeptic:
    | {
        readonly from: string | undefined;
        readonly tree: string | undefined;
        readonly final: boolean;
      }
    | undefined;
  readonly entry: TreeSnapshot;
  start: TreeSnapshot;
  intended: TreeSnapshot;
  since: "entry" | "base";
  readonly top: string;
  constructor(cwd: string, snapshot: TreeSnapshot, entry = snapshot, resetBase = false) {
    this.snapshot = snapshot;
    this.lastReadable = snapshot;
    this.top = snapshot.topLevel ?? cwd;
    this.entry = entry;
    this.intended = this.comparison(snapshot);
    this.since = resetBase && snapshot.base !== undefined ? "base" : "entry";
    this.start = this.since === "base" ? this.intended : this.entry;
    this.seen = this.start;
  }

  get captureBaseline(): TreeSnapshot | undefined {
    // A successful edit is positive evidence of a write. A shell call alone may
    // just be the cleanup that removed an already captured clean checkout.
    return this.editPending ? undefined : this.snapshot;
  }

  get comparisonBase(): TreeSnapshot["base"] {
    return this.snapshot.base ?? (this.start === this.entry ? undefined : this.start.base);
  }

  private comparison(snapshot: TreeSnapshot): TreeSnapshot {
    return snapshot.base === undefined ? this.entry : { ...snapshot, tree: snapshot.base.commit };
  }

  private replacement(
    cwd: string,
    next: TreeSnapshot,
    entry: TreeSnapshot,
    resetBase: boolean,
  ): Checkout {
    const replacement = new Checkout(cwd, next, entry, resetBase);
    replacement.touched = this.touched;
    replacement.unattributed = this.unattributed;
    replacement.inspected = this.inspected;
    for (const file of this.ownFiles) {
      replacement.ownFiles.add(file);
    }
    for (const file of this.shellFiles) {
      replacement.shellFiles.add(file);
    }
    if (next.tree === this.rejectedTree) {
      replacement.rejectedTree = this.rejectedTree;
    }
    return replacement;
  }

  markShell(event: ToolResultEvent): void {
    if (typeof event.input.command === "string" && INSPECTION.test(event.input.command.trim())) {
      this.inspected = true;
      return;
    }
    this.bashTurnMutated = true;
    // A background process can write after this turn's snapshot.
    if (event.toolName === "background_command") {
      this.unattributed = true;
    }
  }

  async attributeShellEdits(
    next: TreeSnapshot,
    signal: AbortSignal,
    from: TreeSnapshot,
  ): Promise<void> {
    this.bashTurnMutated = false;
    const delta = await diffSnapshots(this.top, from, next, { excerptLimit: 0, signal });
    if (delta.unreadable) {
      this.unattributed = true;
      return;
    }
    for (const file of delta.files) {
      // A sibling can write during this turn even if the shell only read files.
      if (!this.ownFiles.has(file)) {
        this.shellFiles.add(file);
      }
    }
  }

  private async followsUpstream(next: TreeSnapshot, signal: AbortSignal): Promise<boolean> {
    const previous = this.snapshot;
    const { branch, head, commonGitDir } = previous;
    if (head === undefined || next.head === undefined || head === next.head) {
      return false;
    }
    if (branch === undefined || branch !== next.branch || commonGitDir === undefined) {
      return false;
    }
    if (previous.base !== undefined || next.base !== undefined) {
      return false;
    }
    const advances = await trackedAdvances(historyReader(commonGitDir, signal), head, {
      branch,
      head: next.head,
      clean: cleanSnapshot(previous) && cleanSnapshot(next),
    });
    return advances.has(next.head);
  }

  private canRefreshEntry(next: TreeSnapshot): boolean {
    return (
      !this.snapshot.unreadable &&
      !next.unreadable &&
      !this.editPending &&
      this.rejectedTree === undefined &&
      this.entry.clean === true &&
      this.entry.head === this.snapshot.head &&
      this.seen.tree === this.entry.tree &&
      this.start.tree === this.entry.tree
    );
  }

  private async refreshUpstream(next: TreeSnapshot, signal: AbortSignal): Promise<void> {
    const { branch, head, commonGitDir } = next;
    const { entry, lastReadable, start, seen } = this;
    if (
      next.base !== undefined ||
      branch === undefined ||
      commonGitDir === undefined ||
      head === undefined ||
      head === lastReadable.head ||
      entry.head === undefined
    ) {
      return;
    }
    const git = historyReader(commonGitDir, signal);
    const baseline = await upstreamBaseline(git, this, { branch, initial: entry.head, head });
    if (baseline === start) {
      return;
    }
    this.start = baseline;
    this.intended = baseline;
    this.since = baseline === entry ? "entry" : "base";
    this.seen = this.acknowledged ? await carryChanges(git, start, seen, baseline) : baseline;
    this.skeptic = undefined;
  }

  async update(cwd: string, next: TreeSnapshot, signal: AbortSignal): Promise<Checkout> {
    // Refresh only the committed baseline. Autostash can leave local edits in
    // the sampled tree, including edits to files also changed upstream.
    if (this.canRefreshEntry(next) && (await this.followsUpstream(next, signal))) {
      const entry = cleanSnapshot(next)
        ? next
        : { ...(await branchEntry(cwd, next, signal)), clean: true };
      const checkout = this.replacement(cwd, next, entry, false);
      if (this.bashTurnMutated) {
        await checkout.attributeShellEdits(next, signal, entry);
      }
      return checkout;
    }
    const { snapshot, start } = this;
    this.snapshot = next;
    const updated =
      !next.isGit || next.unreadable ? this : await this.updateComparison(cwd, next, signal);
    if (this.bashTurnMutated) {
      const from =
        start !== this.start && next.commonGitDir !== undefined
          ? await carryChanges(
              historyReader(next.commonGitDir, signal),
              start,
              snapshot,
              this.start,
            )
          : snapshot;
      await updated.attributeShellEdits(next, signal, from);
    }
    return updated;
  }

  private async updateComparison(
    cwd: string,
    next: TreeSnapshot,
    signal: AbortSignal,
  ): Promise<Checkout> {
    const previous = this.lastReadable;
    if (await switchedHistory(cwd, previous, next, signal)) {
      return this.replacement(cwd, next, await branchEntry(cwd, next, signal), false);
    }
    const changed = baseChanged(previous, next);
    if (this.entry.unreadable || (previous.branch === next.branch && changed)) {
      return this.replacement(cwd, next, this.entry.unreadable ? next : this.entry, true);
    }
    // A branch cut or amend leaves the child's work and its review history intact.
    if (changed) {
      this.intended = this.comparison(next);
    } else {
      await this.refreshUpstream(next, signal);
    }
    this.lastReadable = next;
    this.acknowledgedUnreadable = undefined;
    return this;
  }

  unreadableAcknowledged(snapshot: TreeSnapshot, final: boolean): boolean {
    const ack = this.acknowledgedUnreadable;
    return ack !== undefined && ack.key === unreadableKey(snapshot) && (!final || ack.final);
  }

  acknowledgeUnreadable(snapshot: TreeSnapshot, final: boolean): void {
    const key = unreadableKey(snapshot);
    const alreadyFinal =
      this.acknowledgedUnreadable?.key === key && this.acknowledgedUnreadable.final;
    this.acknowledgedUnreadable = { key, final: final || alreadyFinal };
  }
}

interface Selection {
  readonly snapshot: TreeSnapshot;
  readonly checkout: Checkout;
  readonly top: string;
}
export interface WorktreeReview extends Selection {
  readonly base: string;
  readonly full: TreeDelta;
  readonly focus: TreeDelta;
}

function siblings(base: string, launch: Launch, checkout: Checkout) {
  const runs = list(base).flatMap((id) => {
    if (id === launch.id) {
      return [];
    }
    const sibling = read(path.join(runDirectory(base, id), "launch.json"), launchSchema);
    if (
      sibling === undefined ||
      sibling.rootId === launch.rootId ||
      relativeToTop(checkout.top, safeRealpath(sibling.cwd)) === undefined
    ) {
      return [];
    }
    const result = readCanonicalResult(base, sibling);
    // A PR-base diff can include earlier siblings' changes from before entry.
    if (
      checkout.entry.tree === checkout.intended.tree &&
      result &&
      result.endedAt <= launch.createdAt
    ) {
      return [];
    }
    const { name, prompt, createdAt } = sibling;
    return [{ id, name, prompt, createdAt, endedAt: result?.endedAt }];
  });
  return { ids: runs.map(({ id }) => id), siblingAssignments: describeSiblings(runs) };
}

const editsFile = (base: string, id: string) =>
  path.join(runDirectory(base, id), "review-edits.json");
const editsSchema = obj({
  version: lit(1),
  edits: arr(obj({ top: str(), file: str(), tree: str({ pattern: "^[a-f0-9]{40,64}$" }) })),
});
type ReviewEdit = Readonly<Static<typeof editsSchema>["edits"][number]>;
const editKey = ({ top, file }: ReviewEdit) => `${top}\0${file}`;

function readEdits(file: string) {
  try {
    return read(file, editsSchema)?.edits ?? [];
  } catch {
    // Corrupt metadata cannot establish ownership. The next edit can rebuild it.
    return [];
  }
}

// Do not transfer ownership by path alone: a later shell edit to the same
// file must still be reviewed. Compare against the sibling's actual edit tree.
function siblingTrees(base: string, ids: readonly string[], review: WorktreeReview) {
  const { top, checkout, full, focus } = review;
  const changed = new Set([...full.files, ...focus.files]);
  const byTree = new Map<string, string[]>();
  for (const id of ids) {
    for (const { top: root, file, tree } of readEdits(editsFile(base, id))) {
      if (top === root && changed.has(file) && !checkout.ownFiles.has(file)) {
        const paths = byTree.get(tree) ?? [];
        paths.push(file);
        byTree.set(tree, paths);
      }
    }
  }
  return byTree;
}

async function siblingEdits(
  base: string,
  ids: readonly string[],
  review: WorktreeReview,
  signal: AbortSignal,
) {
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

export function shouldSkipFinalPause(
  review: WorktreeReview,
  blocking: boolean,
  structuralCheckpoints: boolean,
): boolean {
  if (unchangedRejection(review) || blocking) {
    return false;
  }
  if (review.focus.files.length === 0) {
    return true;
  }
  if (review.focus.unreadable || review.full.unreadable) {
    const { entry } = review.checkout;
    const inherited =
      entry.intermediateKey !== undefined &&
      entry.intermediateKey === review.snapshot.intermediateKey;
    return inherited || review.checkout.unreadableAcknowledged(review.snapshot, true);
  }
  return !structuralCheckpoints;
}

async function reviewDeltas(
  checkout: Checkout,
  signal: AbortSignal,
  paths?: readonly string[],
  deferPatch = false,
) {
  const start = performance.now();
  const { snapshot, top, seen, intended } = checkout;
  const options = {
    signal,
    excerptLimit: ESCALATION_EXCERPT_CHARS,
    deferPatch,
    ...(paths === undefined ? {} : { paths }),
  };
  const pending = diffSnapshots(top, seen, snapshot, options);
  const [focus, full] = await Promise.all([
    pending,
    seen.tree === intended.tree ? pending : diffSnapshots(top, intended, snapshot, options),
  ]);
  recordPhase("diff", start);
  return { full, focus };
}

// Structural checks must still see unreadable patches, including a huge
// single-line change with tiny numstat. Other turns only need paths and churn.
export async function materializeTurn(
  review: WorktreeReview,
  structural: boolean,
): Promise<WorktreeReview | undefined> {
  const { focus, full } = review;
  if (focus.files.length === 0 || (!structural && !checkpointDue(review, false))) {
    return;
  }
  const start = performance.now();
  const focusPatch = focus.materialize?.() ?? focus;
  const [incremental, intendedChange] = await Promise.all([
    focusPatch,
    focus === full ? focusPatch : (full.materialize?.() ?? full),
  ]);
  recordPhase("diff", start);
  return { ...review, full: intendedChange, focus: incremental };
}

export type SharedScope =
  | "unscoped"
  | { readonly confirmed: readonly string[]; readonly inferred: readonly string[] };

function reviewScope(review: WorktreeReview, foreign: ReadonlySet<string>) {
  const { checkout, full, focus } = review;
  const confirmed = [...checkout.ownFiles];
  const inferred = [...checkout.shellFiles].filter((file) => !foreign.has(file));
  if (
    checkout.unattributed ||
    (!checkout.inspected && confirmed.length + checkout.shellFiles.size === 0)
  ) {
    // Without a reliable shell baseline keep every change except verified sibling versions.
    const files = new Set([...full.files, ...focus.files]);
    return { paths: [...files].filter((file) => !foreign.has(file)), scope: "unscoped" as const };
  }
  return { paths: [...confirmed, ...inferred], scope: { confirmed, inferred } };
}

export async function skepticEvidence(
  base: string,
  launch: Launch,
  review: WorktreeReview,
  signal: AbortSignal,
): Promise<ChildEvidence & { changedFiles: string[]; sharedScope: SharedScope | undefined }> {
  const { checkout } = review;
  let { full, focus } = review;
  let sharedScope: SharedScope | undefined;
  const { ids, siblingAssignments } = siblings(base, launch, checkout);
  if (ids.length > 0) {
    sharedScope = "unscoped";
    const foreign = await siblingEdits(base, ids, review, signal);
    const { paths, scope } = reviewScope(review, foreign);
    if (scope !== "unscoped" || foreign.size > 0) {
      const scoped = await reviewDeltas(checkout, signal, paths);
      if (!scoped.full.unreadable && !scoped.focus.unreadable) {
        ({ full, focus } = scoped);
        sharedScope = scope;
      }
    }
  }
  return {
    changedFiles: [...new Set([...full.files, ...focus.files])],
    diff: full.diff,
    focus: focus.diff === full.diff ? undefined : focus.diff,
    sharedScope,
    siblingAssignments,
  };
}

/** Entry, acknowledged focus and reviewer verdicts belong to one worktree and comparison base. */
export class ReviewWorktrees {
  private readonly checkouts = new Map<string, Checkout>();
  private readonly unpublishedEdits = new Map<string, ReviewEdit>();
  private readonly departed = new Set<string>();
  private revision = 0;
  private backgroundWriter = false;
  private reviewed: Checkout | undefined;
  private active: { readonly cwd: string; readonly key: string } | undefined;
  private readonly excludePaths: readonly string[];
  private readonly signal: AbortSignal;
  private readonly run: { base: string; launch: Launch } | undefined;
  constructor(
    excludePaths: readonly string[],
    signal: AbortSignal,
    run?: { base: string; launch: Launch },
  ) {
    this.excludePaths = excludePaths;
    this.signal = signal;
    this.run = run;
  }

  private publishEdits(previous: Checkout | undefined, checkout: Checkout): void {
    const {
      top,
      snapshot: { tree },
    } = checkout;
    const rows = this.unpublishedEdits;
    if (previous?.editPending === true && tree !== undefined) {
      for (const file of previous.pendingFiles) {
        const edit = { top, file, tree };
        rows.set(editKey(edit), edit);
      }
      previous.pendingFiles.clear();
    }
    if (rows.size === 0 || this.run === undefined) {
      return;
    }
    const file = editsFile(this.run.base, this.run.launch.id);
    const edits = readEdits(file).filter((edit) => !rows.has(editKey(edit)));
    try {
      write(file, { version: 1, edits: [...edits, ...rows.values()] });
      rows.clear();
    } catch {
      // Retry the captured tree, never a later snapshot that may include a sibling's rewrite.
    }
  }

  private async capture(
    cwd: string,
    previousKey?: string,
    signal: AbortSignal = this.signal,
  ): Promise<{ key: string; checkout: Checkout }> {
    const known = previousKey === undefined ? undefined : this.checkouts.get(previousKey);
    const snapshot = await captureSnapshot(cwd, this.excludePaths, signal, known?.captureBaseline);
    const key = snapshot.gitDir ?? previousKey ?? cwd;
    const previous = this.checkouts.get(key);
    const checkout =
      previous === undefined
        ? new Checkout(cwd, snapshot)
        : await previous.update(cwd, snapshot, signal);
    this.publishEdits(previous, checkout);
    this.checkouts.set(key, checkout);
    return { key, checkout };
  }

  /** Capture the previous checkout before following the new directory. */
  async select(cwd: string, signal: AbortSignal = this.signal): Promise<Checkout> {
    this.reviewed = undefined;
    const active = this.active;
    if (active !== undefined && active.cwd !== cwd) {
      const prev = await this.capture(active.cwd, active.key, signal);
      const { snapshot, start, seen } = prev.checkout;
      if (snapshot.unreadable || snapshot.tree !== start.tree || snapshot.tree !== seen.tree) {
        prev.checkout.touched = true;
      }
      this.departed.add(prev.key);
    }
    const selected = await this.capture(cwd, active?.cwd === cwd ? active.key : undefined, signal);
    this.active = { cwd, key: selected.key };
    return selected.checkout;
  }

  markActiveTouched(event: ToolResultEvent): void {
    const active = this.active;
    if (active === undefined) {
      return;
    }
    const checkout = this.checkouts.get(active.key);
    if (checkout === undefined) {
      return;
    }
    checkout.touched = true;
    if (!EDIT_TOOLS.has(event.toolName)) {
      checkout.markShell(event);
      return;
    }
    if (event.isError || event.input.preview === true) {
      return;
    }
    for (const file of editedPaths(event)) {
      const absolute = path.resolve(active.cwd, file);
      const target = path.join(safeRealpath(path.dirname(absolute)), path.basename(absolute));
      const relative = relativeToTop(checkout.top, target);
      if (relative !== undefined) {
        checkout.pendingFiles.add(relative);
        checkout.shellFiles.delete(relative);
        checkout.ownFiles.add(relative);
      }
    }
  }

  /** A directory change may be reported by both tool_result and the outer result. */
  async enter(cwd: string): Promise<void> {
    if (cwd !== this.active?.cwd) {
      await this.select(cwd);
    }
  }

  private async review(checkout: Checkout, deferPatch = false): Promise<WorktreeReview> {
    const { snapshot, top } = checkout;
    const { full, focus } = await reviewDeltas(checkout, this.signal, undefined, deferPatch);
    const comparison = checkout.comparisonBase;
    const base =
      comparison === undefined
        ? "since entry; PR base unknown"
        : `${comparison.ref} (${comparison.commit})`;
    return { snapshot, checkout, top, base, full, focus };
  }

  /** A tool-error pause inspects only the active checkout, leaving the rest queued. */
  async reviewActive(cwd: string, deferPatch = false): Promise<WorktreeReview> {
    const active = await this.select(cwd);
    const review = await this.review(active, deferPatch);
    if (this.active !== undefined) {
      this.departed.delete(this.active.key);
    }
    return review;
  }

  async reviewTurn(cwd: string | undefined): Promise<WorktreeReview[]> {
    if (cwd === undefined) {
      return [];
    }
    const active = await this.reviewActive(cwd, true);
    active.checkout.touched = true;
    const reviews = [active];
    for (const key of this.departed) {
      const checkout = this.checkouts.get(key);
      if (checkout !== undefined) {
        reviews.push(await this.review(checkout, true));
      }
      this.departed.delete(key);
    }
    return reviews;
  }

  private async *refreshOthers(active: Checkout, signal: AbortSignal): AsyncGenerator<Checkout> {
    for (const [key, checkout] of this.checkouts) {
      if (checkout === active) {
        yield active;
      } else if (checkout.touched || checkout.rejectedTree !== undefined) {
        yield (await this.capture(checkout.top, key, signal)).checkout;
      }
    }
  }

  /** A new turn, tool, pause or judge wait breaks the immediate final-to-terminal handoff. */
  invalidateFinal(event?: ToolResultEvent): void {
    this.revision++;
    this.reviewed = undefined;
    if (event?.toolName === "background_command" && event.input.action === "start") {
      this.backgroundWriter = true;
    }
  }

  async *reviewAll(cwd: string): AsyncGenerator<WorktreeReview> {
    const revision = this.revision;
    const active = await this.select(cwd);
    for await (const checkout of this.refreshOthers(active, this.signal)) {
      const { snapshot, start, seen } = checkout;
      if (
        checkout === active ||
        checkout.rejectedTree !== undefined ||
        snapshot.unreadable ||
        snapshot.isGit !== start.isGit ||
        snapshot.tree !== start.tree ||
        snapshot.tree !== seen.tree
      ) {
        yield this.review(checkout);
      }
    }
    if (revision === this.revision && !this.backgroundWriter) {
      this.reviewed = active;
    }
  }

  async changedFiles(
    cwd: string,
    signal: AbortSignal = this.signal,
  ): Promise<string[] | undefined> {
    // Departed checkouts can still have background writers. Always refresh those.
    const recent = !this.signal.aborted && this.active?.cwd === cwd ? this.reviewed : undefined;
    this.reviewed = undefined;
    const active =
      recent && (await stillClean(recent.snapshot, signal))
        ? recent
        : await this.select(cwd, signal);
    const files = new Set<string>();
    for await (const { snapshot, start, top } of this.refreshOthers(active, signal)) {
      for (const file of (await diffSnapshots(top, start, snapshot, { excerptLimit: 0, signal }))
        .files) {
        files.add(file);
      }
    }
    return files.size === 0 ? undefined : [...files].toSorted().slice(0, 100);
  }

  markRejected(review: WorktreeReview): void {
    const { checkout, snapshot } = review;
    checkout.rejectedTree = snapshot.tree;
    checkout.skeptic = undefined;
  }

  invalidatePendingReviews(notes: ReadonlyMap<string, unknown>): void {
    for (const checkout of this.checkouts.values()) {
      if (notes.has(checkout.top)) {
        checkout.skeptic = undefined;
      }
    }
  }

  async acknowledge(review: WorktreeReview, final = false): Promise<void> {
    const { checkout, snapshot, top } = review;
    checkout.rejectedTree = undefined;
    // Retry a transient unreadable or lost repository at the reviewed path only.
    const next =
      snapshot.unreadable || (!snapshot.isGit && checkout.seen.isGit)
        ? await captureSnapshot(top, this.excludePaths, this.signal, checkout.captureBaseline)
        : snapshot;
    if (!next.unreadable && next.gitDir === checkout.seen.gitDir) {
      checkout.snapshot = next;
      checkout.seen = next;
      checkout.lastAttemptLines = 0;
      checkout.acknowledgedUnreadable = undefined;
    } else if (review.focus.unreadable) {
      checkout.acknowledgeUnreadable(next.unreadable ? next : snapshot, final);
    }
    checkout.acknowledged = true;
  }
}
