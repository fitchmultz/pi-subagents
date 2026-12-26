import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { ToolCallEvent, ToolResultEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import { isRecord } from "../shared/unknown.ts";
import {
  EditPublisher,
  hasParentEdits,
  mutates,
  mutationPaths,
  mutationStart,
  onlyLiteralOutputs,
  sharesWorktree,
  shellTargets,
  siblingEdits,
  type MutationStart,
  type ShellWindow,
} from "./overseer-mutations.ts";
import { launchSchema, type Launch, type Escalation } from "./contracts.ts";
import { recordPhase } from "./timing.ts";
import { list, read, runDirectory } from "./storage.ts";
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
  type TreeDelta,
  type TreeSnapshot,
} from "./overseer-diff.ts";

export { mutates };
const SKEPTIC_TURN_INTERVAL = 12;
const SKEPTIC_DIFF_DELTA = 400;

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
  readonly shellFiles = new Set<string>();
  readonly shellWindows = new Map<string, ShellWindow>();
  background: MutationStart | undefined;
  inspected = false;
  editPending = false;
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
    replacement.background = this.background;
    for (const [file, window] of this.shellWindows) {
      replacement.shellWindows.set(file, window);
    }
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
      return this.replacement(cwd, next, entry, false);
    }
    this.snapshot = next;
    return !next.isGit || next.unreadable ? this : this.updateComparison(cwd, next, signal);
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

// Reuse the ordinary upstream and branch comparison logic when a command
// moved HEAD, without advancing the live checkout during a parallel tool batch.
async function shellBaseline(
  checkout: Checkout,
  { cwd, snapshot }: MutationStart,
  next: TreeSnapshot,
  signal: AbortSignal,
): Promise<TreeSnapshot> {
  if (snapshot.head === next.head || next.commonGitDir === undefined || next.unreadable) {
    return snapshot;
  }
  const comparison = new Checkout(cwd, snapshot, checkout.entry);
  const original = comparison.start;
  const updated = await comparison.update(cwd, next, signal);
  if (updated !== comparison) {
    return updated.start;
  }
  return updated.start === original
    ? snapshot
    : carryChanges(historyReader(next.commonGitDir, signal), original, snapshot, updated.start);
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
      !sharesWorktree(base, sibling, checkout.top)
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
  if (ids.length > 0 || hasParentEdits(base, checkout.top)) {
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
  private readonly publisher = new EditPublisher();
  private readonly calls = new Map<string, MutationStart>();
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
    if (snapshot.tree !== undefined) {
      checkout.editPending = false;
    }
    if (checkout.background !== undefined && checkout.background.snapshot.tree !== snapshot.tree) {
      await this.attributeEdits(checkout, checkout.background, snapshot, {
        signal,
        observed: Date.now(),
      });
      checkout.background = { ...checkout.background, snapshot };
    }
    if (this.run) {
      if (snapshot.topLevel !== undefined && previous === undefined) {
        this.publisher.entered(this.run.launch, snapshot.topLevel);
      }
      this.publisher.publish(this.run.base, this.run.launch.id);
    }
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

  async beginMutation(event: ToolCallEvent, cwd: string): Promise<void> {
    if (!mutates(event.toolName, event.input)) {
      return;
    }
    await this.enter(cwd);
    const active = this.active;
    const previous = active === undefined ? undefined : this.checkouts.get(active.key);
    const snapshot = await captureSnapshot(
      cwd,
      this.excludePaths,
      this.signal,
      previous?.captureBaseline,
    );
    this.calls.set(event.toolCallId, mutationStart(cwd, snapshot, event));
  }

  async markActiveTouched(event: ToolResultEvent): Promise<boolean> {
    const active = this.active;
    const call = this.calls.get(event.toolCallId);
    this.calls.delete(event.toolCallId);
    if (!active || !mutates(event.toolName, event.input)) {
      return false;
    }
    const checkout = this.checkouts.get(call?.snapshot.gitDir ?? active.key);
    if (!checkout) {
      return false;
    }
    checkout.inspected = true;
    const start = call ?? { cwd: active.cwd, snapshot: checkout.snapshot, started: 0 };
    const paths = mutationPaths(event, start);
    if (paths?.length === 0) {
      return false;
    }
    const observed = Date.now();
    const snapshot = await captureSnapshot(
      start.cwd,
      this.excludePaths,
      this.signal,
      paths === undefined ? start.snapshot : undefined,
    );
    if (
      event.toolName === "background_command" &&
      !event.isError &&
      !(isRecord(event.details) && typeof event.details.finishedAt === "string")
    ) {
      checkout.touched = true;
      checkout.background ??= { ...start, snapshot };
    }
    const changed = await this.attributeEdits(checkout, start, snapshot, {
      observed,
      paths,
      signal: this.signal,
    });
    if (this.run) {
      this.publisher.publish(this.run.base, this.run.launch.id);
    }
    return changed;
  }

  private async attributeEdits(
    checkout: Checkout,
    start: MutationStart,
    snapshot: TreeSnapshot,
    options: { observed: number; paths?: readonly string[] | undefined; signal: AbortSignal },
  ): Promise<boolean> {
    const { observed, paths, signal } = options;
    const before =
      paths === undefined ? await shellBaseline(checkout, start, snapshot, signal) : start.snapshot;
    const delta = await diffSnapshots(checkout.top, before, snapshot, {
      signal,
      excerptLimit: 0,
      ...(paths === undefined ? {} : { paths }),
    });
    if (delta.unreadable) {
      checkout.unattributed = true;
      checkout.touched = true;
      return true;
    }
    if (delta.files.length === 0) {
      return false;
    }
    if (paths !== undefined) {
      for (const file of delta.files) {
        checkout.shellFiles.delete(file);
        checkout.shellWindows.delete(file);
        checkout.ownFiles.add(file);
      }
      checkout.editPending = true;
      checkout.touched = true;
      this.publisher.record(snapshot, delta.files, { observed });
      return true;
    }
    const targets = await shellTargets(start, snapshot, signal);
    return this.attributeShellEdits(
      { checkout, snapshot, top: checkout.top },
      onlyLiteralOutputs(start.command)
        ? delta.files.filter((file) => targets.has(file))
        : delta.files,
      { started: start.started, observed, targets },
      signal,
    );
  }

  private async attributeShellEdits(
    selection: Selection,
    files: readonly string[],
    window: ShellWindow & { targets: ReadonlySet<string> },
    signal: AbortSignal,
  ): Promise<boolean> {
    const { checkout, snapshot } = selection;
    for (const file of files) {
      if (!checkout.ownFiles.has(file)) {
        checkout.shellFiles.add(file);
        checkout.shellWindows.set(file, {
          started: window.started,
          observed: window.observed,
          targeted: window.targets.has(file),
        });
      }
    }
    let edits = files;
    if (this.run) {
      const { base, launch } = this.run;
      const { ids } = siblings(base, launch, checkout);
      const foreign = await siblingEdits(base, ids, selection, signal);
      edits = files.filter((file) => !foreign.has(file));
      for (const file of files) {
        if (foreign.has(file)) {
          checkout.shellFiles.delete(file);
          checkout.shellWindows.delete(file);
        }
      }
    }
    this.publisher.record(
      snapshot,
      edits.filter((file) => window.targets.has(file)),
      { observed: window.observed },
    );
    checkout.touched ||= edits.length > 0;
    return edits.length > 0;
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
