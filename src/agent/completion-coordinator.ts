import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type {
  AgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { getDeferredBranch, lastAssistantMessage } from "../shared/session-entries.ts";
import type { AttachmentBinding } from "./attachment.ts";
import { stalledMarker } from "./activity.ts";
import type { Launch } from "./contracts.ts";
import { errorText } from "./host.ts";
import { deliver } from "./notifications.ts";
import { ownedCompletion } from "./receipts.ts";
import { confirmsReportConsumption } from "./reports.ts";
import { CompletionWatches, observerInputs } from "./completion-watches.ts";
import { CompletionSchedule } from "./completion-schedule.ts";
import {
  committedWaveTokens,
  createCompactionBudgetReader,
  steeringBytes,
} from "./completion-budget.ts";
import { SteeringBudget, type CommittedAdmission } from "./steering-budget.ts";
import { ChildWatchdog } from "./watchdog.ts";
import { subscribeInventory } from "./inventory-events.ts";
import { invalidateInventoryMembership, runDirectory } from "./storage.ts";
import type { ScanTrigger } from "./observe-store.ts";
import type { Observer } from "./observe.ts";

export type ObserverFactory = (binding: AttachmentBinding, changed: () => void) => Observer;
type WatchdogCheck = "expiry" | "boundary";
type BeforeRequestGate = { readonly kind: "before-request" };
type AssistantReply = Extract<AgentMessage, { readonly role: "assistant" }>;
type DeferredPhase =
  | "compaction"
  | "compacted"
  | "threshold-compacted"
  | "failed"
  | "tree"
  | BeforeRequestGate;
// Fitch Pi can defer threshold-rollover admission to the real next provider request,
// or expose optional pending-input previews on earlier fork builds.
interface RolloverAdmission {
  readonly pendingMessages: readonly AgentMessage[];
  readonly remainingTokens: number | undefined;
}
interface PendingSteeringPreview {
  readonly pendingMessages?: readonly AgentMessage[];
}
interface RolloverAdmissionEvent extends PendingSteeringPreview {
  readonly beforeRequest?: (handler: (admission: RolloverAdmission) => void) => void;
}

/** Reconciles completion delivery and inventory for the current attachment. */
export class CompletionCoordinator {
  private readonly watches: CompletionWatches;
  private readonly watchdog: ChildWatchdog;
  private readonly schedule = new CompletionSchedule(
    () => this.scanCurrent(),
    () => this.recover(),
  );
  private inputs: ReadonlyMap<string, ReadonlySet<string>> = new Map();
  private probeRequired = false;
  private binding?: AttachmentBinding | undefined;
  private observer?: Observer | undefined;
  private observerLoading?: Promise<Observer | undefined> | undefined;
  private observerNeedsInventory = false;
  private unsubscribeInventory?: (() => void) | undefined;
  private childrenActive = false;
  private activeLaunches: readonly Launch[] = [];
  private activityRunIds = new Set<string>();
  private stalledRuns = new Set<string>();
  private activeChildrenCount = 0;
  private stalledChildrenCount = 0;
  private readonly queuedReports = new Map<string, number>();
  private assistantDebitReceipt:
    | { readonly message: AssistantReply; readonly after: string | null }
    | undefined;
  private unconsumedBytes = 0;
  private hasReports = false;
  private deferred = false;
  private stopped = false;
  private deferredPhase?: DeferredPhase | undefined;
  private flush?: NodeJS.Immediate | undefined;
  private flushRecheck?: NodeJS.Timeout | undefined;
  private treeAbort?: (() => void) | undefined;
  private treeRecheck?: NodeJS.Timeout | undefined;
  private readonly pi: ExtensionAPI;
  private readonly steering: SteeringBudget;
  private readonly compactionSettings: ReturnType<typeof createCompactionBudgetReader>;
  private readonly reporter: BackgroundReporter;
  private readonly loadObserver: () => Promise<ObserverFactory>;

  constructor(
    pi: ExtensionAPI,
    reporter: BackgroundReporter,
    loadObserver: () => Promise<ObserverFactory>,
    steering = new SteeringBudget(),
  ) {
    this.pi = pi;
    this.steering = steering;
    this.compactionSettings = createCompactionBudgetReader(pi);
    this.reporter = reporter;
    this.watchdog = new ChildWatchdog(() => this.scan("expiry"), reporter);
    this.loadObserver = loadObserver;
    this.watches = new CompletionWatches(reporter, this.wake, this.stallChanged);
  }

  start(binding: AttachmentBinding): void {
    const { context } = binding;
    // Reattach before polling without turning a saved Stop into an idle wake.
    this.stopped =
      context.signal === undefined &&
      lastAssistantMessage(getDeferredBranch(context.sessionManager))?.stopReason === "aborted";
    this.binding = binding;
    this.unsubscribeInventory = subscribeInventory(
      binding.base,
      (runId) => {
        invalidateInventoryMembership(binding);
        this.watches.invalidate(runId);
        if (runId !== undefined) {
          this.observer?.prioritize(runId);
        }
        this.wake();
      },
      (runId) => this.watches.enroll(runId),
    );
    this.schedule.pollIn();
  }

  getObserver(): Promise<Observer | undefined> {
    const binding = this.binding;
    if (binding?.context.mode !== "tui") {
      return Promise.resolve(undefined);
    }
    if (this.observerLoading === undefined) {
      const loading = this.loadObserver().then((create) => {
        if (this.binding !== binding || this.observerLoading !== loading) {
          return;
        }
        this.observer = create(binding, this.refreshProbe);
        this.observerNeedsInventory = true;
        this.wake();
        return this.observer;
      });
      this.observerLoading = loading;
    }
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
      this.schedule.probeIn(5000);
    } else {
      this.schedule.stopProbe();
    }
  };
  private readonly recover = (): void => {
    const binding = this.binding;
    if (binding === undefined) {
      return;
    }
    const changed = this.watches.recover();
    if (!this.syncChildrenActivity(binding)) {
      return;
    }
    if (changed) {
      this.wake();
    }
    // Named changes can coexist with a dropped usage hint for a different run.
    this.observer?.recoverActivity(changed);
  };
  /** Synchronous boundaries may run before the OS reports an already saved result. */
  readonly scan = (check?: WatchdogCheck): void => this.scanCurrent(check, true);

  private scanCurrent(check?: WatchdogCheck, verifyPending = false): void {
    this.schedule.cancelPoll();
    const binding = this.binding;
    if (binding === undefined) {
      return;
    }
    const { base } = binding;
    const { reconciled, observerTrigger } = this.reconcile(binding, check, verifyPending);
    if (this.binding !== binding) {
      return;
    }
    const state = this.watches.update(
      base,
      this.inputs,
      binding.context.mode === "tui" ? observerInputs(base, this.activeLaunches) : undefined,
    );
    this.probeRequired ||= state === "poll" && this.inputs.size > 0;
    this.schedule.afterScan(reconciled, state);
    if (this.observerNeedsInventory) {
      this.observerNeedsInventory = false;
      this.observer?.scan(observerTrigger ?? "continue");
    } else if (observerTrigger !== undefined) {
      this.observer?.scan(observerTrigger);
    }
    this.refreshProbe();
  }
  private reconcile(
    binding: AttachmentBinding,
    check: WatchdogCheck | undefined,
    verifyPending: boolean,
  ): { reconciled: boolean; observerTrigger: ScanTrigger | undefined } {
    const { base, context, owner } = binding;
    const interactive = context.mode === "tui";
    let reconciled = true;
    let showInventory = true;
    let failure: string | undefined;
    let observerTrigger: ScanTrigger | undefined = "invalidate";
    try {
      this.releaseJournaledReportDebit(context.sessionManager);
      const { compactionSettings, unconsumedBytes, steering } = this;
      const deferNotices = this.deliveryDeferred(context);
      const result = this.watches.scan(
        context,
        base,
        owner,
        {
          hasReports: this.hasReports,
          // Pi projects the entire branch to estimate usage. Most scans have no reports.
          get availableBytes() {
            return steeringBytes(steering.current, context, unconsumedBytes, compactionSettings);
          },
        },
        deferNotices,
        verifyPending,
      );
      this.deferred = result.deferredCount > 0;
      const { paths, outcome, active, observerRunIds, observerMembershipIds } = result;
      if (observerRunIds !== undefined) {
        observerTrigger =
          observerRunIds.size > 0
            ? { runIds: observerRunIds, membershipIds: observerMembershipIds }
            : undefined;
      }
      this.probeRequired = result.awaitedRunIds.size > 0 || outcome.kind === "partial";
      this.inputs = paths;
      if (outcome.kind === "complete") {
        showInventory = active.length > 0;
      } else {
        reconciled = outcome.retryRunIds.size === 0;
        failure = errorText(outcome.error);
      }
      this.activeLaunches = active;
      if (!this.syncChildrenActivity(binding, result.invalidated)) {
        return { reconciled: true, observerTrigger };
      }
      this.deliverNotices(binding, result, check);
    } catch (error) {
      reconciled = false;
      failure = errorText(error);
    }
    if (this.binding !== binding) {
      return { reconciled, observerTrigger };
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
    return { reconciled, observerTrigger };
  }
  private readonly stallChanged = (runId: string): void => {
    const binding = this.binding;
    if (binding !== undefined && this.activityRunIds.has(runId)) {
      this.syncChildrenActivity(binding, new Set([runId]));
    }
  };
  private syncChildrenActivity(
    binding: AttachmentBinding,
    invalidated?: ReadonlySet<string>,
  ): boolean {
    const activeCount = this.activeLaunches.length;
    const active = activeCount > 0;
    if (this.childrenActive !== active) {
      this.childrenActive = active;
      this.pi.events.emit("pi-subagents:children-active", this.childrenActive);
      if (this.binding !== binding) {
        return false;
      }
    }
    const activeIds = new Set(this.activeLaunches.map(({ id }) => id));
    this.stalledRuns = this.stalledRuns.intersection(activeIds);
    for (const id of activeIds) {
      if (invalidated === undefined || invalidated.has(id) || !this.activityRunIds.has(id)) {
        if (fs.existsSync(path.join(runDirectory(binding.base, id), stalledMarker))) {
          this.stalledRuns.add(id);
        } else {
          this.stalledRuns.delete(id);
        }
      }
    }
    this.activityRunIds = activeIds;
    const stalledCount = this.stalledRuns.size;
    if (this.activeChildrenCount !== activeCount || this.stalledChildrenCount !== stalledCount) {
      this.activeChildrenCount = activeCount;
      this.stalledChildrenCount = stalledCount;
      this.pi.events.emit(
        "pi-subagents:children-count",
        stalledCount > 0 ? { activeCount, stalledCount } : { activeCount },
      );
      if (this.binding !== binding) {
        return false;
      }
    }
    return true;
  }
  private deliveryDeferred(context: ExtensionContext): boolean {
    if (this.stopped || context.signal?.aborted === true) {
      return true;
    }
    if (this.deferredPhase === undefined) {
      return false;
    }
    // A cancelled tree navigation or failed pre-prompt run emits no completion event;
    // the next idle reconcile clears the stale deferral.
    if ((this.deferredPhase === "tree" || this.awaitingBeforeRequest) && context.isIdle()) {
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
    this.watchdog.sync(
      active,
      now,
      outcome.kind === "partial",
      outcome.kind === "partial" ? outcome.failedRunIds : undefined,
    );
    if (this.deliveryDeferred(context)) {
      if (notices.length > 0 || this.watchdog.pending) {
        this.deferred = true;
      }
      this.scheduleTreeRecheck();
      return;
    }
    deliver(
      this.pi,
      context,
      notices,
      (bytes, id, triggerTurn) => {
        if (this.binding === binding) {
          // Idle batch prefixes append directly; the SDK does not send extension message_end.
          if (triggerTurn) {
            this.queuedReports.set(id, bytes);
          }
          this.unconsumedBytes += bytes;
          this.hasReports = true;
        }
      },
      () => this.binding === binding,
    );
    if (
      this.binding === binding &&
      this.watchdog.pending &&
      notices.length === 0 &&
      (check === "expiry" || check === "boundary" || context.isIdle())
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
  endDeferredPhase(
    event: (SessionCompactEvent & RolloverAdmissionEvent) | SessionCompactFailedEvent,
    context: ExtensionContext,
  ): void {
    if (event.willRetry) {
      // Overflow retries stay deferred inside the same run until settlement or terminal failure.
      this.deferredPhase = "compaction";
      return;
    }
    if (this.binding === undefined) {
      this.clearDeferredPhase();
      return;
    }
    if (this.deferredPhase === "compaction") {
      if (event.type === "session_compact_failed") {
        this.deferredPhase = "failed";
      } else if (event.reason === "threshold" && typeof event.beforeRequest === "function") {
        const binding = this.binding;
        const gate: BeforeRequestGate = { kind: "before-request" };
        this.cancelFlush();
        this.steering.clear();
        this.deferredPhase = gate;
        event.beforeRequest((admission) => {
          this.admitBeforeRequest(gate, binding, admission);
        });
        return;
      } else {
        this.deferredPhase = event.reason === "threshold" ? "threshold-compacted" : "compacted";
        if (
          event.reason === "threshold" &&
          this.admitAfterCompaction(context, event.pendingMessages)
        ) {
          return;
        }
      }
    }
    this.steering.clear();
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
  startAgent(event: AgentStartEvent & PendingSteeringPreview, context: ExtensionContext): void {
    if (this.stopped) {
      this.stopped = false;
      this.scan();
    }
    if (this.awaitingBeforeRequest) {
      return;
    }
    if (this.deferredPhase === "threshold-compacted" && context.signal !== undefined) {
      const pending = event.pendingMessages;
      if (pending !== undefined) {
        this.admitAfterCompaction(context, pending);
      }
      // Official Pi emits the starting message before journaling it; endInput admits once visible.
      return;
    }
    this.endCompactionIfComplete();
  }
  startAssistant(): void {
    if (this.awaitingBeforeRequest) {
      // A provider request began without invoking our gate (e.g. a prior failed pre-prompt run).
      this.clearDeferredPhase();
      this.wake();
    }
  }
  endInput(context: ExtensionContext, message: AgentMessage): void {
    if (
      this.binding !== undefined &&
      message.role === "custom" &&
      message.customType === "agent-completion" &&
      ownedCompletion(message.details, this.binding.owner)
    ) {
      this.queuedReports.delete(message.details.id);
    }
    if (this.deferredPhase === "threshold-compacted") {
      this.admitAfterCompaction(context, [message]);
    }
  }
  endAssistant(message: AssistantReply): void {
    const manager = this.binding?.context.sessionManager;
    if (
      manager !== undefined &&
      this.unconsumedBytes > this.queuedReportBytes() &&
      confirmsReportConsumption(message)
    ) {
      // The SDK appends this exact object after all message_end handlers.
      this.assistantDebitReceipt = { message, after: manager.getLeafId() };
    }
  }
  private releaseJournaledReportDebit(manager: ExtensionContext["sessionManager"]): void {
    const receipt = this.assistantDebitReceipt;
    if (receipt === undefined) {
      return;
    }
    let entry = manager.getLeafEntry();
    while (entry !== undefined && entry.id !== receipt.after) {
      if (entry.type === "message" && entry.message === receipt.message) {
        this.assistantDebitReceipt = undefined;
        this.unconsumedBytes = this.queuedReportBytes();
        return;
      }
      entry = entry.parentId === null ? undefined : manager.getEntry(entry.parentId);
    }
  }
  private admitBeforeRequest(
    gate: BeforeRequestGate,
    binding: AttachmentBinding,
    admission: RolloverAdmission,
  ): void {
    if (this.deferredPhase !== gate || this.binding !== binding) {
      return;
    }
    const { remainingTokens } = admission;
    if (remainingTokens === undefined) {
      // Unknown target context window: stay deferred until turn_end or settlement
      // observes provider usage rather than spending an unbounded byte ceiling.
      this.deferredPhase = "compacted";
      return;
    }
    const committed = this.steering.commitCompaction(
      binding.context,
      admission.pendingMessages,
      () => remainingTokens,
      this.unconsumedBytes > 0,
    );
    if (committed === undefined) {
      return;
    }
    this.finishCompactionAdmission(binding.owner, committed);
  }
  private admitAfterCompaction(
    context: ExtensionContext,
    messages?: readonly AgentMessage[],
  ): boolean {
    const binding = this.binding;
    if (binding === undefined) {
      return false;
    }
    const committed = this.steering.commitCompaction(
      context,
      messages,
      (input) => committedWaveTokens(context, input, this.compactionSettings),
      this.unconsumedBytes > 0,
    );
    if (committed === undefined) {
      return false;
    }
    this.finishCompactionAdmission(binding.owner, committed);
    return true;
  }
  private finishCompactionAdmission(owner: string, committed: CommittedAdmission): void {
    const unpricedQueued = this.unpricedQueuedReportBytes(owner, committed.pending);
    this.clearDeferredPhase();
    this.assistantDebitReceipt = undefined;
    this.unconsumedBytes = committed.pricedBytes + unpricedQueued;
    this.hasReports ||= this.unconsumedBytes > 0;
    this.schedule.cancelWake();
    this.scan();
  }
  private get awaitingBeforeRequest(): boolean {
    return typeof this.deferredPhase === "object";
  }
  private queuedReportBytes(): number {
    let bytes = 0;
    for (const size of this.queuedReports.values()) {
      bytes += size;
    }
    return bytes;
  }
  private unpricedQueuedReportBytes(owner: string, pending: readonly AgentMessage[]): number {
    if (this.queuedReports.size === 0) {
      return 0;
    }
    const priced = new Set<string>();
    for (const message of pending) {
      if (
        message.role === "custom" &&
        message.customType === "agent-completion" &&
        ownedCompletion(message.details, owner)
      ) {
        priced.add(message.details.id);
      }
    }
    let bytes = 0;
    for (const [id, size] of this.queuedReports) {
      if (!priced.has(id)) {
        bytes += size;
      }
    }
    return bytes;
  }
  private get compacted(): boolean {
    return this.deferredPhase === "compacted" || this.deferredPhase === "threshold-compacted";
  }
  private resetWave(): void {
    this.queuedReports.clear();
    this.assistantDebitReceipt = undefined;
    this.unconsumedBytes = 0;
    this.hasReports = false;
  }
  private rebaseWave(boundary: SteeringBudget["current"]): void {
    if (
      boundary.kind === "draft" ||
      this.compacted ||
      (boundary.kind === "ordinary" && this.deferredPhase !== "failed")
    ) {
      this.assistantDebitReceipt = undefined;
      // One-at-a-time previews can omit reports still behind earlier input.
      const selected = "pendingBytes" in boundary ? boundary.pendingBytes : 0;
      this.unconsumedBytes = Math.max(selected, this.queuedReportBytes());
      // Consuming a report or cutting context doesn't grant another floor in the same run.
      this.hasReports ||= this.unconsumedBytes > 0;
    }
  }
  endCompactionIfComplete(at: "agent_start" | "turn_end" = "agent_start"): void {
    if (
      this.binding === undefined ||
      this.deferredPhase === "compaction" ||
      this.deferredPhase === "tree" ||
      (at === "agent_start" && this.awaitingBeforeRequest)
    ) {
      return;
    }
    const boundary = this.steering.current;
    if (at === "turn_end") {
      this.rebaseWave(boundary);
    }
    if (this.deferredPhase === undefined && boundary.kind !== "draft") {
      if (at === "turn_end") {
        this.reconcileContinuingTurn(boundary);
      }
      return;
    }
    const compacted = this.compacted;
    this.clearDeferredPhase();
    if (at === "turn_end") {
      this.schedule.cancelWake();
      this.scan();
      return;
    }
    if (compacted) {
      this.consumed();
    }
    this.wake();
  }
  private reconcileContinuingTurn(boundary: SteeringBudget["current"]): void {
    // Pi drains steering after turn_end. Reconcile saved results even when
    // the watch has not fired, and retry any previously budget-deferred wave.
    // Settlement owns delivery when Pi is not already continuing.
    if (
      boundary.kind === "ordinary" &&
      boundary.continuing &&
      (this.watches.checkResultPublications() || this.deferred)
    ) {
      this.schedule.cancelWake();
      this.scanCurrent();
    }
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
    this.resetWave();
    this.refreshProbe();
    if (this.deferred) {
      this.wake();
    }
  }
  readonly settled = (aborted = false): void => {
    // A fresh delivery wave or watchdog decision must see publications ahead of
    // their watch hints. A drained completion turn can take the ordinary path.
    const verifyPending = !this.hasReports || this.deferred || this.watchdog.pending;
    this.stopped = aborted;
    this.resetWave();
    this.clearDeferredPhase();
    if (this.binding === undefined || !fs.existsSync(this.binding.base)) {
      return;
    }
    this.scanCurrent("boundary", verifyPending);
  };
  close(): void {
    this.binding = undefined;
    this.childrenActive = false;
    this.activeLaunches = [];
    this.activityRunIds.clear();
    this.stalledRuns.clear();
    this.activeChildrenCount = 0;
    this.stalledChildrenCount = 0;
    this.resetWave();
    this.deferred = false;
    this.stopped = false;
    this.clearDeferredPhase();
    this.watchdog.close();
    this.schedule.cancel();
    this.probeRequired = false;
    this.watches.close();
    this.inputs = new Map();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    this.observer?.dispose();
    this.observer = undefined;
    this.observerLoading = undefined;
    this.observerNeedsInventory = false;
  }
}
