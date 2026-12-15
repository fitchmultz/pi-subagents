import * as fs from "node:fs";
import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, TurnEndEvent } from "@earendil-works/pi-coding-agent";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import type { AttachmentBinding } from "./attachment.ts";
import { errorText } from "./host.ts";
import { notifications, deliver, flushBuffered, release } from "./notifications.ts";
import { inspectionReceipt } from "./receipts.ts";
import type { ToolReply } from "./view.ts";
import { pathStamp } from "./wake.ts";
import { CompletionWatches, observerInputs } from "./completion-watches.ts";
import { CompletionSchedule } from "./completion-schedule.ts";
import { subscribeInventory } from "./inventory-events.ts";
import { observeAlive, type ActorIdentity } from "./process.ts";
import { actorKey } from "./actor-spawn.ts";
import type { Observer } from "./observe.ts";

export type ObserverFactory = (binding: AttachmentBinding, changed: () => void) => Observer;

type Inspection = NonNullable<ToolReply["inspection"]>;
type ReceiptBoundary = TurnEndEvent & {
  acknowledgeFollowUp?: (customType: string, key: string, entryId: string) => boolean;
};

/** Reconciles completion delivery and inventory for the current attachment. */
export class CompletionCoordinator {
  private readonly watches: CompletionWatches;
  private readonly schedule = new CompletionSchedule(
    () => this.scan(),
    () => this.recover(),
  );
  private inputs: ReadonlySet<string> = new Set();
  private observed = new Map<string, string>();
  private remoteActors: readonly ActorIdentity[] = [];
  private readonly observedExits = new Map<string, number>();
  private checkingActors = false;
  private binding?: AttachmentBinding | undefined;
  private readonly inspections = new Map<string, Inspection[]>();
  private submitted: { id: string; key: string; entryId: string }[] = [];
  private observer?: Observer | undefined;
  private observerLoading?: Promise<Observer | undefined> | undefined;
  private unsubscribeInventory?: (() => void) | undefined;
  private readonly pi: ExtensionAPI;
  private readonly reporter: BackgroundReporter;
  private readonly loadObserver: () => Promise<ObserverFactory>;

  constructor(
    pi: ExtensionAPI,
    reporter: BackgroundReporter,
    loadObserver: () => Promise<ObserverFactory>,
  ) {
    this.pi = pi;
    this.reporter = reporter;
    this.loadObserver = loadObserver;
    this.watches = new CompletionWatches(reporter, this.wake);
  }

  start(binding: AttachmentBinding): void {
    this.binding = binding;
    this.unsubscribeInventory = subscribeInventory(binding.base, (runId) => {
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
    const active = this.inputs.size > 0 || this.observer?.needsRefresh === true;
    if (active) {
      this.schedule.probeIn(1000);
    } else {
      this.schedule.stopProbe();
    }
  };
  private readonly recover = (): void => {
    this.checkRemoteActors();
    for (const [file, seen] of this.observed) {
      if (pathStamp(file) !== seen) {
        this.wake();
        return;
      }
    }
    if (this.observer?.needsRefresh === true) {
      this.observer.scan();
    }
  };
  /** A restart can lose the handle that writes exit receipts. A verdict only belongs
   * to the exact directory, PID and token we observed, even if a scan replaced the list. */
  private checkRemoteActors(): void {
    const actors = this.remoteActors;
    const binding = this.binding;
    if (actors.length === 0 || this.checkingActors) {
      return;
    }
    this.checkingActors = true;
    void observeAlive(actors)
      .then((live) => {
        if (this.binding === binding) {
          actors.forEach((claim, index) => {
            if (live[index] === false) {
              this.observedExits.set(actorKey(claim), Date.now());
              this.wake();
            }
          });
        }
      }, this.wake)
      .finally(() => {
        this.checkingActors = false;
      });
  }
  readonly scan = (): void => {
    this.schedule.cancelPoll();
    if (this.binding === undefined) {
      return;
    }
    const { base } = this.binding;
    const inputs = () => [base, ...this.inputs];
    const before = new Map(inputs().map((file) => [file, pathStamp(file)]));
    const reconciled = this.reconcile(this.binding);
    this.observed = new Map(inputs().map((file) => [file, before.get(file) ?? ""]));
    this.schedule.afterScan(reconciled, this.watches.update(base, this.inputs));
    this.observer?.scan();
    this.refreshProbe();
  };
  private reconcile({ base, context, owner }: AttachmentBinding): boolean {
    const interactive = context.mode === "tui";
    let reconciled = true;
    let showInventory = true;
    let failure: string | undefined;
    try {
      const { notices, watchPaths, outcome, remoteActors } = notifications(
        context,
        base,
        owner,
        this.observedExits,
      );
      const firstRemote = this.remoteActors.length === 0;
      this.remoteActors = remoteActors;
      if (firstRemote) {
        this.checkRemoteActors();
      }
      this.inputs = watchPaths;
      if (outcome.kind === "complete") {
        showInventory = outcome.unfinished.length > 0;
        if (interactive && showInventory) {
          this.inputs = new Set([...watchPaths, ...observerInputs(base, outcome.unfinished)]);
        }
      } else {
        reconciled = outcome.retryRunIds.size === 0;
        failure = errorText(outcome.error);
      }
      deliver(this.pi, context, notices);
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
  inspected(callId: string, inspection: Inspection): void {
    const reports = this.inspections.get(callId) ?? [];
    reports.push(inspection);
    this.inspections.set(callId, reports);
  }

  // Nested executions are not direct results. An inspection is eligible only
  // when the exact report survived result hooks and reached the parent journal.
  private publishedInspection(binding: AttachmentBinding, entryId: string): Inspection | undefined {
    const entry = binding.context.sessionManager.getEntry(entryId);
    if (entry?.type !== "message" || entry.message.role !== "toolResult") {
      return;
    }
    const { toolName, toolCallId, content, isError } = entry.message;
    if (toolName !== "agent_runs" || isError) {
      return;
    }
    // Parallel calls can share a provider ID. A non-unique match is not proof.
    const reports = this.inspections
      .get(toolCallId)
      ?.filter((inspection) =>
        isDeepStrictEqual(content, [{ type: "text", text: inspection.text }]),
      );
    return reports?.length === 1 ? reports[0] : undefined;
  }

  turnEnd(event: ReceiptBoundary): void {
    const binding = this.binding;
    const previous = this.submitted;
    this.submitted = [];
    try {
      if (!binding || !event.acknowledgeFollowUp) {
        return;
      }
      const { owner } = binding;
      if (this.inspections.size > 0) {
        this.submitted = event.toolResultEntryIds.flatMap((entryId) => {
          const report = this.publishedInspection(binding, entryId);
          return report ? [{ id: report.id, key: report.key, entryId }] : [];
        });
      }
      // The following request must have actually included that result unchanged.
      for (const { id, key, entryId } of previous) {
        if (!event.acknowledgeFollowUp("agent-completion", key, entryId)) {
          continue;
        }
        try {
          this.pi.appendEntry(inspectionReceipt, {
            version: 1,
            owner,
            id,
            completed: true,
            entryId,
          });
        } finally {
          release(owner, id);
          this.wake();
        }
      }
    } finally {
      this.inspections.clear();
    }
  }

  readonly settled = (): void => {
    this.inspections.clear();
    this.submitted = [];
    if (this.binding === undefined) {
      return;
    }
    flushBuffered(this.binding.owner);
    if (!fs.existsSync(this.binding.base)) {
      return;
    }
    this.scan();
  };
  close(): void {
    if (this.binding !== undefined) {
      flushBuffered(this.binding.owner);
    }
    this.binding = undefined;
    this.schedule.cancel();
    this.observed.clear();
    this.remoteActors = [];
    this.observedExits.clear();
    this.watches.close();
    this.inputs = new Set();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    this.observer?.dispose();
    this.observer = undefined;
    this.observerLoading = undefined;
  }
}
