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

class Checkout {
  snapshot: TreeSnapshot;
  lastReadable: TreeSnapshot;
  seen: TreeSnapshot;
  acknowledged = false;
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
  readonly intended: TreeSnapshot;
  readonly since: "entry" | "base";
  readonly top: string;
  constructor(cwd: string, snapshot: TreeSnapshot, previous?: Checkout) {
    this.snapshot = snapshot;
    this.lastReadable = snapshot;
    this.top = snapshot.topLevel ?? cwd;
    this.entry = previous !== undefined && !previous.entry.unreadable ? previous.entry : snapshot;
    this.intended =
      snapshot.base === undefined ? this.entry : { ...snapshot, tree: snapshot.base.commit };
    this.since = previous !== undefined && snapshot.base !== undefined ? "base" : "entry";
    this.start = this.since === "base" ? this.intended : this.entry;
    this.seen = this.start;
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

function changedComparison(
  previous: TreeSnapshot,
  next: TreeSnapshot,
  seen: TreeSnapshot,
  cwd: string,
): boolean {
  return (
    previous.branch !== next.branch ||
    previous.base?.ref !== next.base?.ref ||
    previous.base?.commit !== next.base?.commit ||
    (next.tree !== seen.tree && rewrittenHead(cwd, previous, next))
  );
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
function needsNewBase(checkout: Checkout, snapshot: TreeSnapshot, cwd: string): boolean {
  return (
    snapshot.isGit &&
    !snapshot.unreadable &&
    (checkout.entry.unreadable ||
      changedComparison(checkout.lastReadable, snapshot, checkout.seen, cwd))
  );
}

/** Entry, acknowledged focus and skeptic verdicts belong to one worktree and comparison base. */
export class ReviewWorktrees {
  private readonly checkouts = new Map<string, Checkout>();
  private readonly departed = new Set<string>();
  private active: { readonly cwd: string; readonly key: string } | undefined;
  private readonly excludePaths: readonly string[];
  constructor(excludePaths: readonly string[]) {
    this.excludePaths = excludePaths;
  }

  private capture(cwd: string, previousKey?: string): { key: string; checkout: Checkout } {
    const snapshot = captureSnapshot(cwd, this.excludePaths);
    const key = snapshot.gitDir ?? previousKey ?? cwd;
    let checkout = this.checkouts.get(key);
    if (checkout === undefined || needsNewBase(checkout, snapshot, cwd)) {
      checkout = new Checkout(cwd, snapshot, checkout);
      this.checkouts.set(key, checkout);
    } else if (snapshot.isGit && !snapshot.unreadable) {
      checkout.lastReadable = snapshot;
      checkout.acknowledgedUnreadable = undefined;
    }
    checkout.snapshot = snapshot;
    return { key, checkout };
  }

  /** Capture the previous checkout before following the new directory. */
  select(cwd: string): Checkout {
    const active = this.active;
    if (active !== undefined && active.cwd !== cwd) {
      this.departed.add(this.capture(active.cwd, active.key).key);
    }
    const selected = this.capture(cwd, active?.cwd === cwd ? active.key : undefined);
    this.active = { cwd, key: selected.key };
    return selected.checkout;
  }

  private review(checkout: Checkout): WorktreeReview {
    const { snapshot, top } = checkout;
    const focus = diffSnapshots(top, checkout.seen, snapshot, ESCALATION_EXCERPT_CHARS);
    const full =
      checkout.seen.tree === checkout.intended.tree
        ? focus
        : diffSnapshots(top, checkout.intended, snapshot, ESCALATION_EXCERPT_CHARS);
    const base =
      snapshot.base === undefined
        ? "since entry; PR base unknown"
        : `${snapshot.base.ref} (${snapshot.base.commit})`;
    return { snapshot, checkout, top, base, full, focus };
  }

  /** The active checkout comes first for tool-error pauses. */
  reviewTurn(cwd: string | undefined): WorktreeReview[] {
    const active = cwd === undefined ? undefined : this.select(cwd);
    const reviews = active === undefined ? [] : [this.review(active)];
    if (active !== undefined) {
      for (const [key, checkout] of this.checkouts) {
        if (checkout !== active && this.departed.has(key)) {
          reviews.push(this.review(checkout));
        }
      }
    }
    this.departed.clear();
    return reviews;
  }

  *reviewAll(cwd: string): Generator<WorktreeReview> {
    const active = this.select(cwd);
    for (const checkout of this.checkouts.values()) {
      const { snapshot, start, seen } = checkout;
      if (
        checkout === active ||
        snapshot.unreadable ||
        snapshot.isGit !== start.isGit ||
        snapshot.tree !== start.tree ||
        snapshot.tree !== seen.tree
      ) {
        yield this.review(checkout);
      }
    }
  }

  changedFiles(cwd: string): string[] | undefined {
    this.select(cwd);
    const files = new Set<string>();
    for (const { snapshot, start, top } of this.checkouts.values()) {
      for (const file of diffSnapshots(top, start, snapshot, 0).files) {
        files.add(file);
      }
    }
    return files.size === 0 ? undefined : [...files].toSorted().slice(0, 100);
  }

  acknowledge(review: WorktreeReview, final = false): void {
    const { checkout, snapshot, top } = review;
    // Retry a transient unreadable or lost repository at the reviewed path only.
    const next =
      snapshot.unreadable || (!snapshot.isGit && checkout.seen.isGit)
        ? captureSnapshot(top, this.excludePaths)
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
