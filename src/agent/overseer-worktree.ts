import { execFile } from "node:child_process";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import type { ToolCallEvent, ToolResultEvent, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import {
  CheckoutWrites,
  type CompletedJob,
  completedJobs,
  EditPublisher,
  hasParentEdits,
  mutates,
  mutationPaths,
  mutationStart,
  observedMutation,
  sharesWorktree,
  siblingEdits,
  startedJob,
  unverifiedMutation,
  type MutationStart,
} from "./overseer-mutations.ts";
import {
  launchSchema,
  type Launch,
  type Escalation,
  type FinalNotes,
  type SkepticFinding,
} from "./contracts.ts";
import { recordPhase } from "./timing.ts";
import { inventoryReader, read, runDirectory } from "./storage.ts";
import { readCanonicalResult } from "./usage.ts";
import { switchedLanding, trackedAdvances } from "./overseer-commits.ts";
import { distinctFocus } from "./overseer-evidence.ts";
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

async function retryDelay(signal: AbortSignal): Promise<void> {
  try {
    await delay(100, undefined, { signal });
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  }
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

export function unchangedRejection({ checkout, identity }: WorktreeReview): boolean {
  return checkout.rejection !== undefined && checkout.rejection.identity === identity;
}

function alreadyJudged(review: WorktreeReview, final: boolean): boolean {
  const previous = review.checkout.skeptic;
  return (
    previous !== undefined && previous.identity === review.identity && (!final || previous.final)
  );
}

export function shouldRunSkeptic(review: WorktreeReview, final: boolean): boolean {
  return (review.full.diff !== "" || review.focus.diff !== "") && checkpointDue(review, final);
}

// Resetting the PR base can repopulate focus without changing the entry tree.
// Actual work after entry may be visible only through Git, without a tool receipt.
function untouchedInheritedPR(review: WorktreeReview): boolean {
  const { checkout, focus, snapshot } = review;
  return (
    !checkout.touched &&
    !checkout.unattributed &&
    (focus.files.length === 0 || checkout.entry.tree === snapshot.tree) &&
    checkout.comparisonBase !== undefined
  );
}

function checkpointDue(review: WorktreeReview, final: boolean): boolean {
  const { full, focus, checkout } = review;
  if (final && untouchedInheritedPR(review)) {
    return false;
  }
  if (full.unreadable || focus.unreadable) {
    return false;
  }
  if (unchangedRejection(review) || alreadyJudged(review, final)) {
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

async function switchedEntry(
  cwd: string,
  previous: TreeSnapshot,
  next: TreeSnapshot,
  signal: AbortSignal,
): Promise<TreeSnapshot> {
  const { gitDir, head } = next;
  if (
    previous.gitDir !== gitDir ||
    gitDir === undefined ||
    previous.head === undefined ||
    head === undefined
  ) {
    return branchEntry(cwd, next, signal);
  }
  const landing = await switchedLanding(
    historyReader(gitDir, signal),
    { head: previous.head, branch: previous.branch },
    { head, branch: next.branch },
  );
  return landing === undefined
    ? branchEntry(cwd, next, signal)
    : { ...next, head: landing.head, tree: landing.tree, clean: true };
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

interface Rejection {
  readonly identity: string | undefined;
  readonly model?: string | undefined;
  readonly findings?: readonly SkepticFinding[] | undefined;
  readonly notes?: FinalNotes["reviews"][number] | undefined;
}

class Checkout extends CheckoutWrites {
  snapshot: TreeSnapshot;
  lastReadable: TreeSnapshot;
  seen: TreeSnapshot;
  acknowledged = false;
  rejection: Rejection | undefined;
  writes = 0;
  steered: Pick<WorktreeReview, "snapshot" | "writes" | "paths" | "sharedScope"> | undefined;
  acknowledgedUnreadable: { readonly key: string; readonly final: boolean } | undefined;
  turnsSinceAttempt = 0;
  lastAttemptLines = 0;
  lastTurnIdentity: string | undefined;
  skeptic: { readonly identity: string | undefined; readonly final: boolean } | undefined;
  readonly entry: TreeSnapshot;
  start: TreeSnapshot;
  intended: TreeSnapshot;
  since: "entry" | "base";
  readonly top: string;
  constructor(cwd: string, snapshot: TreeSnapshot, entry = snapshot, resetBase = false) {
    super();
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

  recordWrite(): void {
    this.writes++;
  }

  get comparisonBase(): TreeSnapshot["base"] {
    return this.snapshot.base ?? (this.start === this.entry ? undefined : this.start.base);
  }

  // A base reset can move start/seen without changing the worktree. Compare
  // entry so inherited PR-base work is not treated as an unreceipted change.
  get changedFromEntry(): boolean {
    return this.snapshot.unreadable || this.snapshot.tree !== this.entry.tree;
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
    replacement.inheritWrites(this);
    replacement.rejection = this.rejection;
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
      this.rejection === undefined &&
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
      return this.replacement(cwd, next, await switchedEntry(cwd, previous, next, signal), false);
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

export interface WorktreeReview {
  readonly snapshot: TreeSnapshot;
  readonly checkout: Checkout;
  readonly top: string;
  readonly writes: number;
  readonly base: string;
  readonly full: TreeDelta;
  readonly focus: TreeDelta;
  readonly identity: string | undefined;
  readonly paths?: readonly string[] | undefined;
  readonly sharedScope?: SharedScope | undefined;
  readonly assignments?: Parameters<typeof describeSiblings>[0];
}

function siblings(base: string, launch: Launch, checkout: Checkout) {
  const inventory = inventoryReader(launch, base, launch.owner);
  const runs = inventory.ids.flatMap((id) => {
    if (id === launch.id) {
      return [];
    }
    const sibling = inventory.launch(id);
    if (
      sibling === undefined ||
      sibling.rootId === launch.rootId ||
      !sharesWorktree(base, sibling, checkout.top)
    ) {
      return [];
    }
    const result = inventory.result(id, () => readCanonicalResult(base, sibling));
    // A PR-base diff can include earlier siblings' changes from before entry.
    if (
      checkout.entry.tree === checkout.intended.tree &&
      result &&
      result.endedAt <= launch.createdAt
    ) {
      return [];
    }
    const { name, createdAt } = sibling;
    return [
      {
        id,
        name,
        createdAt,
        endedAt: result?.endedAt,
        // Inventory deliberately omits prompts. Read only the assignments
        // selected for a real reviewer request, not on each mutating turn.
        get prompt() {
          return read(path.join(runDirectory(base, id), "launch.json"), launchSchema)?.prompt ?? "";
        },
      },
    ];
  });
  return { ids: runs.map(({ id }) => id), assignments: runs };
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
  if (untouchedInheritedPR(review)) {
    return true;
  }
  return !structuralCheckpoints;
}

async function reviewDeltas(
  checkout: Checkout,
  signal: AbortSignal,
  { snapshot, paths }: Pick<WorktreeReview, "snapshot" | "paths">,
  deferPatch = false,
) {
  const start = performance.now();
  const { top, seen, intended } = checkout;
  const options = { signal, excerptLimit: ESCALATION_EXCERPT_CHARS, deferPatch, paths };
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
  if (
    unchangedRejection(review) ||
    focus.files.length === 0 ||
    (!structural && !checkpointDue(review, false))
  ) {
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

async function reviewScope(
  run: { base: string; launch: Launch } | undefined,
  checkout: Checkout,
  signal: AbortSignal,
): Promise<Pick<WorktreeReview, "snapshot" | "paths" | "sharedScope" | "assignments">> {
  const { top, snapshot, entry, intended, seen, start } = checkout;
  if (run === undefined) {
    return { snapshot };
  }
  const { base, launch } = run;
  const { ids, assignments } = siblings(base, launch, checkout);
  const since = entry.tree === intended.tree ? launch.createdAt : 0;
  if (ids.length === 0 && !hasParentEdits(base, top, since)) {
    return { snapshot };
  }
  // Another writer can change the same path or even remove it from inferred
  // scope. Replay the child's rejected Git comparison until this child writes.
  if (checkout.steered?.writes === checkout.writes && snapshot.tree !== undefined) {
    return { ...checkout.steered, assignments };
  }
  const foreign = await siblingEdits(base, ids, { top, snapshot, checkout }, signal);
  if (checkout.unattributed) {
    // A lost baseline or outstanding background writer cannot be scoped by
    // observed writes alone. Exclude only versions attributable to others.
    if (foreign.size === 0) {
      return { snapshot, sharedScope: "unscoped", assignments };
    }
    const bases = new Set([intended, seen, start]);
    const deltas = await Promise.all(
      [...bases].map((from) => diffSnapshots(top, from, snapshot, { signal, excerptLimit: 0 })),
    );
    const files = new Set(deltas.flatMap((delta) => delta.files));
    return {
      snapshot,
      paths: [...files].filter((file) => !foreign.has(file)),
      sharedScope: "unscoped",
      assignments,
    };
  }
  const confirmed = [...checkout.ownFiles];
  const inferred = [...checkout.shellFiles].filter((file) => !foreign.has(file));
  const paths = [...confirmed, ...inferred];
  return { snapshot, paths, sharedScope: { confirmed, inferred }, assignments };
}

export function skepticEvidence({
  full,
  focus,
  sharedScope,
  assignments,
}: Pick<WorktreeReview, "full" | "focus" | "sharedScope" | "assignments">): ChildEvidence & {
  changedFiles: string[];
  sharedScope: SharedScope | undefined;
} {
  return {
    changedFiles: [...new Set([...full.files, ...focus.files])],
    diff: full.diff,
    focus: distinctFocus(full.diff, focus.diff),
    sharedScope,
    siblingAssignments: describeSiblings(assignments ?? []),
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
    succeeded?: ReadonlySet<string>,
  ): Promise<{ key: string; checkout: Checkout }> {
    const known = previousKey === undefined ? undefined : this.checkouts.get(previousKey);
    const snapshot = await captureSnapshot(cwd, this.excludePaths, signal, known?.captureBaseline);
    const key = snapshot.gitDir ?? previousKey ?? cwd;
    const previous = this.checkouts.get(key);
    let checkout =
      previous === undefined
        ? new Checkout(cwd, snapshot)
        : await previous.update(cwd, snapshot, signal);
    if (snapshot.tree !== undefined) {
      checkout.editPending = false;
    }
    const latest = await this.refreshJobs(checkout, snapshot, signal, succeeded);
    if (latest !== snapshot) {
      checkout = await checkout.update(cwd, latest, signal);
    }
    if (this.run) {
      if (previous === undefined) {
        this.publisher.entered(this.run.launch, checkout.top);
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
      if (prev.checkout.changedFromEntry) {
        prev.checkout.touched = true;
      }
      this.departed.add(prev.key);
    }
    const selected = await this.capture(cwd, active?.cwd === cwd ? active.key : undefined, signal);
    this.active = { cwd, key: selected.key };
    return selected.checkout;
  }

  private async refreshJobs(
    checkout: Checkout,
    snapshot: TreeSnapshot,
    signal: AbortSignal,
    succeeded?: ReadonlySet<string>,
  ): Promise<TreeSnapshot> {
    let latest = snapshot;
    for (const [id, job] of checkout.jobs) {
      if (job.snapshot.tree === latest.tree) {
        continue;
      }
      const verified = succeeded?.has(id) === true;
      const start = verified
        ? { ...job.start, snapshot: job.snapshot }
        : unverifiedMutation({ ...job.start, snapshot: job.snapshot });
      const result = await this.attributeEdits(checkout, start, latest, { signal });
      latest = result.snapshot;
      checkout.jobs.set(id, { start: job.start, snapshot: latest });
    }
    return latest;
  }

  async completed(jobs: readonly CompletedJob[], signal: AbortSignal = this.signal): Promise<void> {
    const ids = jobs.map(({ id }) => id);
    const succeeded = new Set(jobs.filter((job) => job.succeeded).map((job) => job.id));
    for (const [key, checkout] of this.checkouts) {
      if (ids.some((id) => checkout.jobs.has(id))) {
        const current = await this.capture(checkout.top, key, signal, succeeded);
        for (const { id, succeeded: didSucceed } of jobs) {
          const job = current.checkout.jobs.get(id);
          if (job === undefined) {
            continue;
          }
          if (didSucceed) {
            await current.checkout.confirmLiteralOutputs(job.start, current.checkout.snapshot, {
              observed: Date.now(),
              signal,
              publisher: this.publisher,
            });
          }
          current.checkout.jobs.delete(id);
        }
      }
    }
    if (this.run) {
      this.publisher.publish(this.run.base, this.run.launch.id);
    }
  }

  async beginMutation(event: ToolCallEvent, cwd: string): Promise<void> {
    await this.enter(cwd);
    const active = this.active;
    const previous = active === undefined ? undefined : this.checkouts.get(active.key);
    let snapshot = await captureSnapshot(
      cwd,
      this.excludePaths,
      this.signal,
      previous?.captureBaseline,
    );
    if (snapshot.unreadable && snapshot.intermediate === undefined) {
      await retryDelay(this.signal);
      snapshot = await captureSnapshot(cwd, this.excludePaths, this.signal);
    }
    this.calls.set(event.toolCallId, mutationStart(cwd, snapshot, event));
  }

  async markActiveTouched(event: ToolResultEvent): Promise<boolean> {
    const completed = completedJobs(event);
    // A fast job can finish before its start receipt. Its initial window still
    // needs to be sampled even though there's no pending job to close.
    if (completed.length > 0 && event.input.action !== "start") {
      await this.completed(completed);
      return false;
    }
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
    const start = call ?? { cwd: active.cwd, snapshot: checkout.snapshot, started: 0 };
    return this.finishMutation({ event, checkout, start });
  }

  private async finishMutation({
    event,
    checkout,
    start,
  }: {
    event: ToolResultEvent;
    checkout: Checkout;
    start: MutationStart;
  }): Promise<boolean> {
    const paths = mutationPaths(event, start);
    if (paths?.length === 0) {
      return false;
    }
    const snapshot = await captureSnapshot(
      start.cwd,
      this.excludePaths,
      this.signal,
      paths === undefined ? start.snapshot : undefined,
    );
    const id = startedJob(event);
    if (id !== undefined) {
      checkout.addJob(id, start, snapshot);
    }
    const attribution = observedMutation(start, event);
    const result = await this.attributeEdits(checkout, attribution, snapshot, {
      paths,
      signal: this.signal,
    });
    if (id !== undefined) {
      checkout.jobs.set(id, { start, snapshot: result.snapshot });
    }
    if (this.run) {
      this.publisher.publish(this.run.base, this.run.launch.id);
    }
    return result.changed;
  }

  private async attributeEdits(
    checkout: Checkout,
    start: MutationStart,
    captured: TreeSnapshot,
    options: {
      paths?: readonly string[] | undefined;
      signal: AbortSignal;
      countWrite?: boolean;
    },
  ): Promise<{ changed: boolean; snapshot: TreeSnapshot }> {
    const { paths, signal } = options;
    let observed = Date.now();
    const { top } = checkout;
    let before = start.snapshot;
    const compare = async (after: TreeSnapshot) => {
      before =
        paths === undefined ? await shellBaseline(checkout, start, after, signal) : start.snapshot;
      return diffSnapshots(top, before, after, { signal, paths, excerptLimit: 0 });
    };
    let snapshot = captured;
    let delta = await compare(snapshot);
    if (
      delta.unreadable &&
      start.snapshot.intermediate === undefined &&
      snapshot.intermediate === undefined
    ) {
      await retryDelay(signal);
      // Retry a failed comparison against the original endpoint, not a later writer's tree.
      if (snapshot.unreadable) {
        snapshot = await captureSnapshot(
          start.cwd,
          this.excludePaths,
          signal,
          paths === undefined ? start.snapshot : undefined,
        );
        observed = Date.now();
      }
      delta = await compare(snapshot);
    }
    let peers;
    if (this.run && paths === undefined && delta.files.length > 0) {
      const { base, launch } = this.run;
      const { ids } = siblings(base, launch, checkout);
      peers = { base, ids };
    }
    const changed = await checkout.attribute(delta, snapshot, {
      ...options,
      observed,
      peers,
      start: before === start.snapshot ? start : { ...start, snapshot: before },
      publisher: this.publisher,
    });
    if (changed && options.countWrite !== false) {
      checkout.recordWrite();
    }
    return { changed, snapshot };
  }

  /** A directory change may be reported by both tool_result and the outer result. */
  async enter(cwd: string): Promise<void> {
    if (cwd !== this.active?.cwd) {
      await this.select(cwd);
    }
  }

  private async review(checkout: Checkout, deferPatch = false): Promise<WorktreeReview> {
    const { top, writes } = checkout;
    const scope = await reviewScope(this.run, checkout, this.signal);
    const { full, focus } = await reviewDeltas(checkout, this.signal, scope, deferPatch);
    const identity =
      full.digest ??
      focus.digest ??
      (full.unreadable || focus.unreadable
        ? (scope.snapshot.tree ?? unreadableKey(scope.snapshot))
        : undefined);
    const comparison = checkout.comparisonBase;
    const base =
      comparison === undefined
        ? "since entry; PR base unknown"
        : `${comparison.ref} (${comparison.commit})`;
    return { checkout, top, writes, base, full, focus, identity, ...scope };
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
    if (active.checkout.changedFromEntry) {
      active.checkout.touched = true;
    }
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
      } else if (checkout.touched || checkout.jobs.size > 0 || checkout.rejection !== undefined) {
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
        checkout.rejection !== undefined ||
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
    for await (const checkout of this.refreshOthers(active, signal)) {
      // The receipt reports the live net change, not the tree shown at a rejection.
      const { snapshot, start, top } = checkout;
      const { paths } = await reviewScope(this.run, checkout, signal);
      const delta = await diffSnapshots(top, start, snapshot, { excerptLimit: 0, signal, paths });
      for (const file of delta.files) {
        files.add(file);
      }
    }
    return files.size === 0 ? undefined : [...files].toSorted().slice(0, 100);
  }

  markRejected(review: WorktreeReview, evidence: Omit<Rejection, "identity"> = {}): void {
    const { checkout, identity, snapshot, writes, paths, sharedScope } = review;
    checkout.rejection = { identity, ...evidence };
    checkout.steered =
      review.full.unreadable || review.focus.unreadable
        ? undefined
        : { snapshot, writes, paths, sharedScope };
  }

  invalidatePendingReviews(notes: ReadonlyMap<string, unknown>): void {
    for (const checkout of this.checkouts.values()) {
      if (notes.has(checkout.top) && checkout.rejection?.identity !== checkout.skeptic?.identity) {
        checkout.skeptic = undefined;
      }
    }
  }

  async acknowledge(review: WorktreeReview, final = false): Promise<void> {
    const { checkout, snapshot, top } = review;
    checkout.rejection = undefined;
    // Retry a transient unreadable or lost repository at the reviewed path only.
    const next =
      snapshot.unreadable || (!snapshot.isGit && checkout.seen.isGit)
        ? await captureSnapshot(top, this.excludePaths, this.signal, checkout.captureBaseline)
        : snapshot;
    if (!next.unreadable && next.gitDir === checkout.seen.gitDir) {
      if (next !== snapshot) {
        checkout.snapshot = next;
      }
      checkout.seen = next;
      checkout.lastAttemptLines = 0;
      checkout.acknowledgedUnreadable = undefined;
    } else if (review.focus.unreadable) {
      checkout.acknowledgeUnreadable(next.unreadable ? next : snapshot, final);
    }
    checkout.acknowledged = true;
  }
}
