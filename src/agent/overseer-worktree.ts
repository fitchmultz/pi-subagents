import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  captureSnapshot,
  diffSnapshots,
  rewrittenHead,
  type TreeDelta,
  type TreeSnapshot,
} from "./overseer-diff.ts";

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
  readonly start: TreeSnapshot;
  intended: TreeSnapshot;
  readonly since: "entry" | "base";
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
    if (next.tree === this.rejectedTree) {
      replacement.rejectedTree = this.rejectedTree;
    }
    return replacement;
  }

  async update(cwd: string, next: TreeSnapshot, signal: AbortSignal): Promise<Checkout> {
    this.snapshot = next;
    if (!next.isGit || next.unreadable) {
      return this;
    }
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

/** Entry, acknowledged focus and reviewer verdicts belong to one worktree and comparison base. */
export class ReviewWorktrees {
  private readonly checkouts = new Map<string, Checkout>();
  private readonly departed = new Set<string>();
  private active: { readonly cwd: string; readonly key: string } | undefined;
  private readonly excludePaths: readonly string[];
  private readonly signal: AbortSignal;
  constructor(excludePaths: readonly string[], signal: AbortSignal) {
    this.excludePaths = excludePaths;
    this.signal = signal;
  }

  private async capture(
    cwd: string,
    previousKey?: string,
    signal: AbortSignal = this.signal,
  ): Promise<{ key: string; checkout: Checkout }> {
    const snapshot = await captureSnapshot(cwd, this.excludePaths, signal);
    const key = snapshot.gitDir ?? previousKey ?? cwd;
    const previous = this.checkouts.get(key);
    const checkout =
      previous === undefined
        ? new Checkout(cwd, snapshot)
        : await previous.update(cwd, snapshot, signal);
    this.checkouts.set(key, checkout);
    return { key, checkout };
  }

  /** Capture the previous checkout before following the new directory. */
  async select(cwd: string, signal: AbortSignal = this.signal): Promise<Checkout> {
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

  markActiveTouched(): void {
    const key = this.active?.key;
    const checkout = key === undefined ? undefined : this.checkouts.get(key);
    if (checkout !== undefined) {
      checkout.touched = true;
    }
  }

  /** A directory change may be reported by both tool_result and the outer result. */
  async enter(cwd: string): Promise<void> {
    if (cwd !== this.active?.cwd) {
      await this.select(cwd);
    }
  }

  private async review(checkout: Checkout): Promise<WorktreeReview> {
    const { snapshot, top } = checkout;
    const focus = await diffSnapshots(top, checkout.seen, snapshot, {
      excerptLimit: ESCALATION_EXCERPT_CHARS,
      signal: this.signal,
    });
    const full =
      checkout.seen.tree === checkout.intended.tree
        ? focus
        : await diffSnapshots(top, checkout.intended, snapshot, {
            excerptLimit: ESCALATION_EXCERPT_CHARS,
            signal: this.signal,
          });
    const base =
      snapshot.base === undefined
        ? "since entry; PR base unknown"
        : `${snapshot.base.ref} (${snapshot.base.commit})`;
    return { snapshot, checkout, top, base, full, focus };
  }

  /** A tool-error pause inspects only the active checkout, leaving the rest queued. */
  async reviewActive(cwd: string): Promise<WorktreeReview> {
    const active = await this.select(cwd);
    const review = await this.review(active);
    if (this.active !== undefined) {
      this.departed.delete(this.active.key);
    }
    return review;
  }

  async reviewTurn(cwd: string | undefined): Promise<WorktreeReview[]> {
    if (cwd === undefined) {
      return [];
    }
    const active = await this.reviewActive(cwd);
    active.checkout.touched = true;
    const reviews = [active];
    for (const key of this.departed) {
      const checkout = this.checkouts.get(key);
      if (checkout !== undefined) {
        reviews.push(await this.review(checkout));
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

  async *reviewAll(cwd: string): AsyncGenerator<WorktreeReview> {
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
  }

  async changedFiles(
    cwd: string,
    signal: AbortSignal = this.signal,
  ): Promise<string[] | undefined> {
    const active = await this.select(cwd, signal);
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

  async acknowledge(review: WorktreeReview, final = false): Promise<void> {
    const { checkout, snapshot, top } = review;
    checkout.rejectedTree = undefined;
    // Retry a transient unreadable or lost repository at the reviewed path only.
    const next =
      snapshot.unreadable || (!snapshot.isGit && checkout.seen.isGit)
        ? await captureSnapshot(top, this.excludePaths, this.signal)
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
