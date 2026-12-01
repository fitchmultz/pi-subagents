import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import type { AttachmentBinding } from "./attachment.ts";
import { errorText } from "./host.ts";
import { notifications, deliver } from "./notifications.ts";
import { legacyInputDirectories, reconcileLegacy } from "./legacy.ts";
import { pathStamp } from "./wake.ts";
import { CompletionWatches, observerInputs } from "./completion-watches.ts";
import { CompletionSchedule } from "./completion-schedule.ts";
import { subscribeInventory } from "./inventory-events.ts";
import type { Observer } from "./observe.ts";

/** Reconciles completion delivery and inventory for the current attachment. */
export class CompletionCoordinator {
  private readonly watches: CompletionWatches;
  private readonly schedule = new CompletionSchedule(
    () => this.scan(),
    () => this.recover(),
  );
  private inputs: ReadonlySet<string> = new Set();
  private observed = new Map<string, string>();
  private binding?: AttachmentBinding | undefined;
  private observer?: Observer | undefined;
  private unsubscribeInventory?: (() => void) | undefined;
  private readonly pi: ExtensionAPI;
  private readonly reporter: BackgroundReporter;
  private readonly ObserverView: typeof Observer | undefined;

  constructor(
    pi: ExtensionAPI,
    reporter: BackgroundReporter,
    ObserverView: typeof Observer | undefined,
  ) {
    this.pi = pi;
    this.reporter = reporter;
    this.ObserverView = ObserverView;
    this.watches = new CompletionWatches(reporter, this.wake);
  }

  registerView(): void {
    this.ObserverView?.register(this.pi, () => this.observer);
    this.pi.on("tool_execution_end", (event) => {
      if (this.observer && (event.toolName === "delegate" || event.toolName === "agent_runs")) {
        this.wake();
      }
    });
  }

  start(binding: AttachmentBinding): void {
    this.binding = binding;
    if (binding.context.mode === "tui" && this.ObserverView !== undefined) {
      this.observer = new this.ObserverView(binding.context, binding.base, this.refreshProbe);
    }
    this.unsubscribeInventory = subscribeInventory(binding.base, (runId) => {
      if (runId !== undefined) {
        this.observer?.prioritize(runId);
      }
      this.wake();
    });
    this.schedule.pollIn(200);
  }

  readonly wake = (): void => {
    if (this.binding !== undefined) {
      this.schedule.wake();
    }
  };
  private readonly refreshProbe = (): void => {
    const active = this.inputs.size > 0 || this.observer?.needsRefresh === true;
    this.schedule.probeIn(active ? 1000 : 15_000);
  };
  private readonly recover = (): void => {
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
  readonly scan = (): void => {
    this.schedule.cancelPoll();
    if (this.binding === undefined) {
      return;
    }
    const { base, context, owner } = this.binding;
    const legacy = legacyInputDirectories();
    const inputs = () => [base, ...legacy, ...this.inputs];
    const before = new Map(inputs().map((file) => [file, pathStamp(file)]));
    let reconciled = true;
    try {
      const { notices, awaited, unfinished } = notifications(context, base, owner);
      this.inputs = this.observer
        ? new Set([...awaited, ...observerInputs(base, unfinished)])
        : awaited;
      notices.unshift(...reconcileLegacy(context, this.reporter));
      deliver(this.pi, context, notices);
      this.reporter.recover("completion-scan");
    } catch (error) {
      reconciled = false;
      this.reporter.report(
        "completion-scan",
        `Agent completion reconciliation: ${errorText(error)}`,
      );
    }
    this.observed = new Map(inputs().map((file) => [file, before.get(file) ?? ""]));
    const next = this.watches.update(base, legacy, this.inputs);
    if (!reconciled || next === "poll") {
      this.schedule.pollIn(200);
    } else if (next === "rescan") {
      this.wake();
    }
    this.observer?.scan();
    this.refreshProbe();
  };
  close(): void {
    this.binding = undefined;
    this.schedule.cancel();
    this.observed.clear();
    this.watches.close();
    this.inputs = new Set();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    this.observer?.dispose();
    this.observer = undefined;
  }
}
