import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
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
  private observed = new Map<string, string>();
  private binding?: AttachmentBinding | undefined;
  private observer?: Observer | undefined;
  private observerLoading?: Promise<Observer | undefined> | undefined;
  private unsubscribeInventory?: (() => void) | undefined;
  private childrenActive = false;
  private unconsumedBytes = 0;
  private deferred = false;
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
      this.inputs.size > 0 ||
      this.observer?.needsRefresh === true ||
      this.watches.observesLateNotes;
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
    const expiry = this.watches.lateNoteExpiry;
    if (expiry !== undefined && Date.now() >= expiry) {
      this.wake();
      return;
    }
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
    this.schedule.afterScan(reconciled, this.watches.update(base, this.inputs));
    this.observer?.scan();
    this.refreshProbe();
  };
  private reconcile(binding: AttachmentBinding, check?: WatchdogCheck): boolean {
    const { base, context, owner } = binding;
    const interactive = context.mode === "tui";
    let reconciled = true;
    let showInventory = true;
    let failure: string | undefined;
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
      const { watchPaths, outcome, active } = result;
      this.inputs = watchPaths;
      if (outcome.kind === "complete") {
        showInventory = active.length > 0;
        if (this.childrenActive !== showInventory) {
          this.childrenActive = showInventory;
          this.pi.events.emit("pi-subagents:children-active", this.childrenActive);
        }
        if (interactive && showInventory) {
          this.inputs = new Set([...watchPaths, ...observerInputs(base, active)]);
        }
      } else {
        reconciled = outcome.retryRunIds.size === 0;
        failure = errorText(outcome.error);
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
    if (this.observerLoading === undefined && interactive && showInventory) {
      // Idle sessions don't need a widget; /agents can still open saved history.
      void this.getObserver().catch((error: unknown) => {
        this.reporter.report("observer-load", `Agent observer: ${errorText(error)}`);
      });
    }
    return reconciled;
  }
  private deliverNotices(
    binding: AttachmentBinding,
    { notices, outcome, active }: ReturnType<CompletionWatches["scan"]>,
    check?: WatchdogCheck,
  ): void {
    const { base, context } = binding;
    const now = Date.now();
    this.watchdog.sync(active, now, outcome.kind === "partial");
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
  consumed(): void {
    this.unconsumedBytes = 0;
    if (this.deferred) {
      this.wake();
    }
  }
  readonly settled = (): void => {
    this.unconsumedBytes = 0;
    if (this.binding === undefined || !fs.existsSync(this.binding.base)) {
      return;
    }
    this.scan("boundary");
  };
  close(): void {
    this.binding = undefined;
    this.unconsumedBytes = 0;
    this.deferred = false;
    this.watchdog.close();
    this.schedule.cancel();
    this.observed.clear();
    this.watches.close();
    this.inputs = new Set();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    this.observer?.dispose();
    this.observer = undefined;
    this.observerLoading = undefined;
  }
}
