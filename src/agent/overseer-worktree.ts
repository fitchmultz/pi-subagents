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

async function changedComparison(
  checkout: Checkout,
  next: TreeSnapshot,
  cwd: string,
  signal: AbortSignal,
): Promise<boolean> {
  const { lastReadable: previous, seen } = checkout;
  return (
    previous.branch !== next.branch ||
    previous.base?.ref !== next.base?.ref ||
    previous.base?.commit !== next.base?.commit ||
    (next.tree !== seen.tree && (await rewrittenHead(cwd, previous, next, signal)))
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
async function needsNewBase(
  checkout: Checkout,
  snapshot: TreeSnapshot,
  cwd: string,
  signal: AbortSignal,
): Promise<boolean> {
  return (
    snapshot.isGit &&
    !snapshot.unreadable &&
    (checkout.entry.unreadable || (await changedComparison(checkout, snapshot, cwd, signal)))
  );
}

/** Entry, acknowledged focus and skeptic verdicts belong to one worktree and comparison base. */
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
    let checkout = this.checkouts.get(key);
    if (checkout === undefined || (await needsNewBase(checkout, snapshot, cwd, signal))) {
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
  async select(cwd: string, signal: AbortSignal = this.signal): Promise<Checkout> {
    const active = this.active;
    if (active !== undefined && active.cwd !== cwd) {
      this.departed.add((await this.capture(active.cwd, active.key, signal)).key);
    }
    const selected = await this.capture(cwd, active?.cwd === cwd ? active.key : undefined, signal);
    this.active = { cwd, key: selected.key };
    return selected.checkout;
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
    const reviews = [await this.reviewActive(cwd)];
    for (const key of this.departed) {
      const checkout = this.checkouts.get(key);
      if (checkout !== undefined) {
        reviews.push(await this.review(checkout));
      }
      this.departed.delete(key);
    }
    return reviews;
  }

  async *reviewAll(cwd: string): AsyncGenerator<WorktreeReview> {
    const active = await this.select(cwd);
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

  async changedFiles(
    cwd: string,
    signal: AbortSignal = this.signal,
  ): Promise<string[] | undefined> {
    await this.select(cwd, signal);
    const files = new Set<string>();
    for (const { snapshot, start, top } of this.checkouts.values()) {
      for (const file of (await diffSnapshots(top, start, snapshot, { excerptLimit: 0, signal }))
        .files) {
        files.add(file);
      }
    }
    return files.size === 0 ? undefined : [...files].toSorted().slice(0, 100);
  }

  async acknowledge(review: WorktreeReview, final = false): Promise<void> {
    const { checkout, snapshot, top } = review;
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
