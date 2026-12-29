import type { CompletionWatches } from "./completion-watches.ts";

const pollMs = 200;

/** Completion reconciliation timers, cleared together by their owner. */
export class CompletionSchedule {
  private poll?: NodeJS.Timeout | undefined;
  private retryMs = pollMs;
  private hint?: NodeJS.Immediate | undefined;
  private expiry?: NodeJS.Timeout | undefined;
  private probe?: NodeJS.Timeout | undefined;
  private probeMs?: number | undefined;
  private readonly scan: () => void;
  private readonly checkHints: () => void;
  constructor(scan: () => void, checkHints: () => void) {
    this.scan = scan;
    this.checkHints = checkHints;
  }
  /** One coalesced reconcile for every hint published before it runs. */
  wake(): void {
    this.hint ??= setImmediate(() => {
      this.hint = undefined;
      this.scan();
    }).unref();
  }
  cancelPoll(): void {
    clearTimeout(this.poll);
    this.poll = undefined;
  }
  pollIn(ms = pollMs): void {
    this.cancelPoll();
    this.poll = setTimeout(this.scan, ms).unref();
  }
  afterScan(reconciled: boolean, next: ReturnType<CompletionWatches["update"]>): void {
    if (reconciled) {
      this.retryMs = pollMs;
    }
    if (next === "poll") {
      this.pollIn();
    } else if (!reconciled) {
      this.pollIn(this.retryMs);
      this.retryMs = Math.min(15_000, this.retryMs * 2);
    } else if (next === "rescan") {
      this.wake();
    }
  }
  /** Recovers change hints the operating system dropped. */
  probeIn(ms: number): void {
    if (ms === this.probeMs) {
      return;
    }
    clearInterval(this.probe);
    this.probeMs = ms;
    this.probe = setInterval(this.checkHints, ms).unref();
  }
  stopProbe(): void {
    clearInterval(this.probe);
    this.probe = undefined;
    this.probeMs = undefined;
  }
  expireNotes(through: number | undefined): void {
    clearTimeout(this.expiry);
    // The window includes its last millisecond. The final scan also recovers missed hints.
    this.expiry =
      through === undefined
        ? undefined
        : setTimeout(
            this.scan,
            Math.max(1, Math.min(2_147_483_647, through + 1 - Date.now())),
          ).unref();
  }
  cancel(): void {
    this.cancelPoll();
    this.expireNotes(undefined);
    this.retryMs = pollMs;
    this.stopProbe();
    clearImmediate(this.hint);
    this.hint = undefined;
  }
}
