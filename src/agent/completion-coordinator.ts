import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import type { AttachmentBinding } from "./attachment.ts";
import { errorText } from "./host.ts";
import { deliver } from "./notifications.ts";
import { OVERSEER_NOTE_EVENTS } from "./notification-scan-cache.ts";
import { pathStamp } from "./wake.ts";
import { CompletionWatches, observerInputs } from "./completion-watches.ts";
import { CompletionSchedule } from "./completion-schedule.ts";
import { computeWaveBudget, createCompactionBudgetReader } from "./completion-budget.ts";
import { ChildWatchdog } from "./watchdog.ts";
import { subscribeInventory } from "./inventory-events.ts";
import { invalidateInventoryMembership } from "./storage.ts";
import type { Observer } from "./observe.ts";

export type ObserverFactory = (binding: AttachmentBinding, changed: () => void) => Observer;
type WatchdogCheck = "expiry" | "boundary";

/** Reconciles completion delivery and inventory for the current attachment. */
export class CompletionCoordinator {
  private readonly watches: CompletionWatches;
  private readonly watchdog: ChildWatchdog;
  private readonly schedule = new CompletionSchedule(
    () => this.scan(),
    () => this.recover(),
  );
  private inputs: ReadonlySet<string> = new Set();
  private probeRequired = false;
  private observed = new Map<string, string>();
  private binding?: AttachmentBinding | undefined;
  private observer?: Observer | undefined;
  private observerLoading?: Promise<Observer | undefined> | undefined;
  private unsubscribeInventory?: (() => void) | undefined;
  private childrenActive = false;
  private unconsumedBytes = 0;
  private deferred = false;
  private deferredPhase?: "compaction" | "tree" | undefined;
  private compactionCompleted = false;
  private flush?: NodeJS.Immediate | undefined;
  private flushRecheck?: NodeJS.Timeout | undefined;
  private treeAbort?: (() => void) | undefined;
  private treeRecheck?: NodeJS.Timeout | undefined;
  private readonly pi: ExtensionAPI;
  private readonly compactionSettings: ReturnType<typeof createCompactionBudgetReader>;
  private readonly reporter: BackgroundReporter;
  private readonly loadObserver: () => Promise<ObserverFactory>;

  constructor(
    pi: ExtensionAPI,
    reporter: BackgroundReporter,
    loadObserver: () => Promise<ObserverFactory>,
  ) {
    this.pi = pi;
    this.compactionSettings = createCompactionBudgetReader(pi);
    this.reporter = reporter;
    this.watchdog = new ChildWatchdog(() => this.scan("expiry"), reporter);
    this.loadObserver = loadObserver;
    this.watches = new CompletionWatches(reporter, this.wake);
  }

  start(binding: AttachmentBinding): void {
    this.binding = binding;
    this.unsubscribeInventory = subscribeInventory(binding.base, (runId) => {
      invalidateInventoryMembership(binding);
      this.watches.invalidate(runId);
      if (runId !== undefined) {
        this.observer?.prioritize(runId);
      }
      this.wake();
    });
    this.schedule.pollIn();
  }

  getObserver(): Promise<Observer | undefined> {
    const binding = this.binding;
    if (binding?.context.mode !== "tui") {
      return Promise.resolve(undefined);
    }
    this.observerLoading ??= this.loadObserver().then((create) => {
      if (this.binding !== binding) {
        return;
      }
      this.observer = create(binding, this.refreshProbe);
      this.wake();
      return this.observer;
    });
    return this.observerLoading;
  }

  readonly wake = (): void => {
    if (this.binding !== undefined) {
      this.schedule.wake();
    }
  };
  private readonly refreshProbe = (): void => {
    const active =
      this.probeRequired ||
      this.deferred ||
      this.unconsumedBytes > 0 ||
      this.observer?.needsRefresh === true;
    if (active) {
      this.schedule.probeIn(this.observer?.hasPendingBatch === true ? 250 : 5000);
    } else {
      this.schedule.stopProbe();
    }
  };
  private readonly recover = (): void => {
    if (this.observer?.hasPendingBatch === true) {
      this.observer.scan("continue");
      return;
    }
    this.watches.checkRemoteActors();
    for (const [file, seen] of this.observed) {
      if (pathStamp(file) !== seen) {
        this.wake();
        return;
      }
    }
    this.observer?.recoverActivity();
  };
  readonly scan = (check?: WatchdogCheck): void => {
    this.schedule.cancelPoll();
    if (this.binding === undefined) {
      return;
    }
    const { base } = this.binding;
    const noteEvents = path.join(base, OVERSEER_NOTE_EVENTS);
    const inputs = () => [base, noteEvents, ...this.inputs];
    const before = new Map(inputs().map((file) => [file, pathStamp(file)]));
    const reconciled = this.reconcile(this.binding, check);
    this.observed = new Map(inputs().map((file) => [file, before.get(file) ?? ""]));
    const state = this.watches.update(base, this.inputs);
    this.probeRequired ||= state === "poll" && this.inputs.size > 0;
    this.schedule.afterScan(reconciled, state);
    this.observer?.scan();
    this.refreshProbe();
  };
  private reconcile(binding: AttachmentBinding, check?: WatchdogCheck): boolean {
    const { base, context, owner } = binding;
    const interactive = context.mode === "tui";
    let reconciled = true;
    let showInventory = true;
    let failure: string | undefined;
    let warnings: readonly string[] = [];
    try {
      const { compactionSettings, unconsumedBytes } = this;
      const result = this.watches.scan(context, base, owner, {
        unconsumedBytes,
        // Pi projects the entire branch to estimate usage. Most scans have no reports.
        get availableBytes() {
          return computeWaveBudget(
            context.getContextUsage(),
            unconsumedBytes,
            compactionSettings(context.model),
          );
        },
      });
      this.deferred = result.deferredCount > 0;
      const { watchPaths, outcome, active, warnings: scanWarnings } = result;
      warnings = scanWarnings;
      // Awaited runs include missing results and incomplete accounting journals,
      // but not settled runs watched only for late notes.
      this.probeRequired = result.awaitedRunIds.size > 0 || outcome.kind === "partial";
      this.schedule.expireNotes(this.watches.lateNoteExpiry);
      this.inputs = watchPaths;
      if (outcome.kind === "complete") {
        showInventory = active.length > 0;
        if (this.childrenActive !== showInventory) {
          this.childrenActive = showInventory;
          this.pi.events.emit("pi-subagents:children-active", this.childrenActive);
        }
      } else {
        reconciled = outcome.retryRunIds.size === 0;
        failure = errorText(outcome.error);
      }
      if (interactive && active.length > 0) {
        this.inputs = new Set([...watchPaths, ...observerInputs(base, active)]);
      }
      this.deliverNotices(binding, result, check);
    } catch (error) {
      reconciled = false;
      failure = errorText(error);
    }
    if (failure === undefined) {
      this.reporter.recover("completion-scan");
    } else {
      this.reporter.report("completion-scan", `Agent completion reconciliation: ${failure}`);
    }
    if (warnings.length === 0) {
      this.reporter.recover("completion-optional");
    } else {
      this.reporter.report(
        "completion-optional",
        `Agent completion reconciliation: ${warnings.join("\n")}`,
        "warning",
      );
    }
    if (this.observerLoading === undefined && interactive && showInventory) {
      // Idle sessions don't need a widget; /agents can still open saved history.
      void this.getObserver().catch((error: unknown) => {
        this.reporter.report("observer-load", `Agent observer: ${errorText(error)}`);
      });
    }
    return reconciled;
  }
  private deliveryDeferred(context: ExtensionContext): boolean {
    if (this.deferredPhase === undefined) {
      return false;
    }
    // A cancelled tree navigation emits no completion event; the next idle reconcile clears it.
    if (this.deferredPhase === "tree" && context.isIdle()) {
      this.clearDeferredPhase();
      return false;
    }
    return true;
  }
  private deliverNotices(
    binding: AttachmentBinding,
    { notices, outcome, active }: ReturnType<CompletionWatches["scan"]>,
    check?: WatchdogCheck,
  ): void {
    const { base, context } = binding;
    const now = Date.now();
    this.watchdog.sync(active, now, outcome.kind === "partial");
    if (this.deliveryDeferred(context)) {
      if (notices.length > 0 || this.watchdog.pending) {
        this.deferred = true;
      }
      this.scheduleTreeRecheck();
      return;
    }
    deliver(this.pi, context, notices, (bytes) => {
      this.unconsumedBytes += bytes;
    });
    if (
      this.binding === binding &&
      this.watchdog.pending &&
      notices.length === 0 &&
      (check === "boundary" || context.isIdle()) &&
      !context.hasPendingMessages()
    ) {
      this.watchdog.deliver(this.pi, base, active, now);
    }
  }
  markInspected(ids: readonly string[]): void {
    this.watchdog.markInspected(ids, Date.now());
  }
  flushWatchdog(): void {
    if (this.watchdog.pending && this.binding && !this.binding.context.hasPendingMessages()) {
      this.scan("boundary");
    }
  }
  beginDeferredPhase(kind: "compaction" | "tree" = "compaction", signal?: AbortSignal): void {
    this.cancelFlush();
    this.clearTreeWatch();
    this.deferredPhase = kind;
    this.compactionCompleted = false;
    if (kind !== "tree") {
      return;
    }
    if (signal !== undefined) {
      const onAbort = () => {
        if (this.deferredPhase === "tree") {
          this.endTreeDeferredPhase();
        }
      };
      if (signal.aborted) {
        queueMicrotask(onAbort);
      } else {
        signal.addEventListener("abort", onAbort, { once: true });
        this.treeAbort = () => signal.removeEventListener("abort", onAbort);
      }
    }
    this.scheduleTreeRecheck();
  }
  endDeferredPhase(consume: boolean, context: ExtensionContext): void {
    if (!consume) {
      // Overflow retries stay deferred inside the same run until settlement or terminal failure.
      this.deferredPhase = "compaction";
      this.compactionCompleted = false;
      return;
    }
    if (this.binding === undefined) {
      this.clearDeferredPhase();
      return;
    }
    if (this.deferredPhase === "compaction") {
      this.compactionCompleted = true;
    }
    const binding = this.binding;
    // Pi clears compaction state only after all session_compact handlers resolve; keep rechecking
    // while another handler awaits async work so deferred notices are not stranded.
    this.cancelFlush();
    const finish = () => {
      if (this.binding !== binding) {
        return;
      }
      if (!context.isIdle()) {
        this.flushRecheck = setTimeout(() => {
          this.flushRecheck = undefined;
          finish();
        }, 50);
        this.flushRecheck.unref();
        return;
      }
      this.clearDeferredPhase();
      this.consumed();
      this.wake();
    };
    this.flush = setImmediate(() => {
      this.flush = undefined;
      finish();
    });
  }
  endTreeIfPending(): void {
    if (this.deferredPhase === "tree") {
      this.endTreeDeferredPhase();
    }
  }
  endCompactionIfComplete(): void {
    if (this.deferredPhase !== "compaction" || !this.compactionCompleted) {
      return;
    }
    this.clearDeferredPhase();
    this.consumed();
    this.wake();
  }
  private endTreeDeferredPhase(): void {
    this.clearDeferredPhase();
    this.wake();
  }
  private scheduleTreeRecheck(): void {
    if (this.treeRecheck !== undefined || this.deferredPhase !== "tree" || !this.deferred) {
      return;
    }
    this.treeRecheck = setTimeout(() => {
      this.treeRecheck = undefined;
      if (this.deferredPhase !== "tree" || !this.deferred || this.binding === undefined) {
        return;
      }
      if (!this.binding.context.isIdle()) {
        this.scheduleTreeRecheck();
        return;
      }
      this.endTreeDeferredPhase();
    }, 100);
    this.treeRecheck.unref();
  }
  private clearTreeWatch(): void {
    this.treeAbort?.();
    this.treeAbort = undefined;
    if (this.treeRecheck !== undefined) {
      clearTimeout(this.treeRecheck);
      this.treeRecheck = undefined;
    }
  }
  clearDeferredPhase(): void {
    this.cancelFlush();
    this.clearTreeWatch();
    this.deferredPhase = undefined;
    this.compactionCompleted = false;
  }
  private cancelFlush(): void {
    if (this.flush !== undefined) {
      clearImmediate(this.flush);
      this.flush = undefined;
    }
    if (this.flushRecheck !== undefined) {
      clearTimeout(this.flushRecheck);
      this.flushRecheck = undefined;
    }
  }
  branchChanged(): void {
    this.watches.invalidate();
  }
  consumed(): void {
    this.unconsumedBytes = 0;
    this.refreshProbe();
    if (this.deferred) {
      this.wake();
    }
  }
  readonly settled = (): void => {
    this.unconsumedBytes = 0;
    this.clearDeferredPhase();
    if (this.binding === undefined || !fs.existsSync(this.binding.base)) {
      return;
    }
    this.scan("boundary");
  };
  close(): void {
    this.binding = undefined;
    this.unconsumedBytes = 0;
    this.deferred = false;
    this.clearDeferredPhase();
    this.watchdog.close();
    this.schedule.cancel();
    this.observed.clear();
    this.probeRequired = false;
    this.watches.close();
    this.inputs = new Set();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    this.observer?.dispose();
    this.observer = undefined;
    this.observerLoading = undefined;
  }
}
