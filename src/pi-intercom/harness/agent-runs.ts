import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { arr, lit, obj, str } from "@earendil-works/pi-schema";
import { publishAttachment } from "../../agent/attachment.ts";
import { CompletionSchedule } from "../../agent/completion-schedule.ts";
import { CompletionWatches } from "../../agent/completion-watches.ts";
import { errorText } from "../../agent/host.ts";
import { subscribeInventory } from "../../agent/inventory-events.ts";
import { prepareHeadlessLaunch } from "../../agent/launch.ts";
import { assertReasoningChoice } from "../../agent/persistent.ts";
import {
  hold,
  release,
  type Completion,
  type CompletionInventory,
  type ReceiptSource,
} from "../../agent/notifications.ts";
import { resolveAgentDir } from "../agent-dir.ts";
import { ParkedChildren } from "../../agent/parking.ts";
import { ownIdentity } from "../../agent/process.ts";
import {
  assertContinueOnlyOverrides,
  executeOwnerDelegate,
  executeOwnerRuns,
  releaseOwnerAttachment,
} from "../../agent/run-controls.ts";
import { invalidateInventoryMembership, ownerDirectory, read, write } from "../../agent/storage.ts";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { renderInventory, type ToolReply } from "../../agent/view.ts";
import { pathStamp } from "../../agent/wake.ts";
import { BackgroundReporter } from "../../shared/background-reporting.ts";
import type { WakeResult } from "../../shared/parking.ts";
import { isRecord } from "../../shared/unknown.ts";
import type { NativeHistory } from "../last-message.ts";
import type { ToolResultLike } from "../runtime-types.ts";
import { toolError } from "../tool-arguments.ts";
import type { SessionInfo } from "../types.ts";
import { ExternalSubagentsStatusPublisher } from "./subagents-status.ts";
import { harnessDisplayLabel, parseExternalPeerId, type HarnessKind } from "./types.ts";

const receiptsSchema = obj(
  {
    version: lit(1),
    completions: arr(str()),
  },
  { open: true },
);

const DELIVERY_DRAIN_MS = 400;
const receiptsUnavailable: ReceiptSource = { where: "file", completions: () => new Map() };

class ExternalReceiptLedger implements ReceiptSource {
  readonly where = "file";
  private readonly harness: HarnessKind;
  private readonly file: string;
  private readonly completionMap = new Map<string, string | undefined>();
  private loaded = false;

  constructor(base: string, harness: HarnessKind) {
    this.harness = harness;
    this.file = path.join(base, `${harness}-receipts.json`);
  }

  private ensureLoaded(): void {
    if (this.loaded) {
      return;
    }
    const saved = read(this.file, receiptsSchema);
    if (saved) {
      for (const id of saved.completions) {
        this.completionMap.set(id, this.harness);
      }
    }
    this.loaded = true;
  }

  completions(): ReadonlyMap<string, string | undefined> {
    this.ensureLoaded();
    return this.completionMap;
  }

  record(noticeId: string): void {
    this.ensureLoaded();
    if (this.completionMap.has(noticeId)) {
      return;
    }
    write(this.file, {
      version: 1,
      completions: [...this.completionMap.keys(), noticeId],
    });
    this.completionMap.set(noticeId, this.harness);
  }

  prune(live: CompletionInventory): void {
    this.ensureLoaded();
    const completions = [...this.completionMap.keys()].filter((id) => live.completedIds.has(id));
    if (completions.length === this.completionMap.size) {
      return;
    }
    write(this.file, {
      version: 1,
      completions,
    });
    this.completionMap.clear();
    for (const id of completions) {
      this.completionMap.set(id, this.harness);
    }
  }
}

export interface ExternalNoticeCallbacks {
  readonly commit: () => boolean;
  readonly release: () => void;
}

export type ExternalNoticeDeliverer = (
  notice: Completion,
  callbacks: ExternalNoticeCallbacks,
) => Promise<void>;

function toToolResult(reply: ToolReply): ToolResultLike {
  return {
    content: reply.content,
    ...(isRecord(reply.details) ? { details: reply.details } : {}),
    ...(reply.isError === true ? { isError: true } : {}),
  };
}

export class ExternalAgentOwner {
  readonly harness: HarnessKind;
  readonly owner: string;
  readonly base: string;
  private readonly label: string;
  private readonly agentDir: string;
  private readonly cwd: () => string;
  private readonly deliverNotice: ExternalNoticeDeliverer;
  private readonly reporter = new BackgroundReporter(() => undefined);
  private readonly receipts: ExternalReceiptLedger;
  private readonly watches: CompletionWatches;
  private readonly schedule: CompletionSchedule;
  private readonly statusPublisher: ExternalSubagentsStatusPublisher;
  private readonly shutdown = new AbortController();
  private readonly parked: ParkedChildren;
  private readonly heldIds = new Set<string>();
  private inputs: ReadonlySet<string> = new Set();
  private awaitedRunIds: ReadonlySet<string> = new Set();
  private observed = new Map<string, string>();
  private generation: string | null = null;
  private attaching: Promise<void> | null = null;
  private closePromise: Promise<void> | null = null;
  private unsubscribeInventory?: (() => void) | undefined;
  private readonly inflightDeliveries = new Set<Promise<void>>();

  constructor(options: {
    readonly harness?: HarnessKind | undefined;
    readonly sessionId?: string | undefined;
    readonly owner: string;
    readonly cwd: () => string;
    readonly deliverNotice: ExternalNoticeDeliverer;
  }) {
    const parsed = parseExternalPeerId(options.owner);
    this.harness = options.harness ?? parsed?.harness ?? "agy";
    this.label = harnessDisplayLabel(this.harness);
    this.owner = options.owner;
    this.cwd = options.cwd;
    this.deliverNotice = options.deliverNotice;
    this.agentDir = resolveAgentDir();
    this.base = ownerDirectory(this.agentDir, this.owner);
    this.receipts = new ExternalReceiptLedger(this.base, this.harness);
    this.watches = new CompletionWatches(this.reporter, this.wake);
    this.schedule = new CompletionSchedule(
      () => this.scan(),
      () => this.recover(),
    );
    this.statusPublisher = new ExternalSubagentsStatusPublisher({
      harness: this.harness,
      sessionId: options.sessionId ?? parsed?.sessionId,
      owner: this.owner,
      base: this.base,
    });
    this.parked = new ParkedChildren(
      () =>
        this.generation !== null && !this.shutdown.signal.aborted
          ? { base: this.base, owner: this.owner }
          : undefined,
      this.shutdown.signal,
    );
  }

  private isStopping(): boolean {
    return this.shutdown.signal.aborted;
  }

  hasActiveWork(): boolean {
    return (
      !this.isStopping() &&
      this.generation !== null &&
      (this.awaitedRunIds.size > 0 || this.inflightDeliveries.size > 0)
    );
  }

  resumeIfPresent(): void {
    if (this.isStopping() || !fs.existsSync(this.base)) {
      return;
    }
    void this.ensureAttached().catch((error: unknown) => {
      this.reporter.report(
        `${this.harness}-attach`,
        `${this.label} agent attachment: ${errorText(error)}`,
      );
    });
  }

  private readonly wake = (): void => {
    if (!this.isStopping() && this.generation !== null) {
      this.schedule.wake();
    }
  };

  private refreshProbe(): void {
    if (this.inputs.size > 0 || this.statusPublisher.hasStaleState()) {
      this.schedule.probeIn(1000);
    } else {
      this.schedule.stopProbe();
    }
  }

  private recover(): void {
    this.watches.checkRemoteActors();
    if (this.statusPublisher.hasStaleState()) {
      this.wake();
      return;
    }
    for (const [file, seen] of this.observed) {
      if (pathStamp(file) !== seen) {
        this.wake();
        return;
      }
    }
  }

  private dispatchNotice(notice: Completion): void {
    const currentGen = this.generation;
    hold(notice.owner, notice.id);
    this.heldIds.add(notice.id);
    let settled = false;
    const clearHold = () => {
      if (settled) {
        return;
      }
      settled = true;
      this.heldIds.delete(notice.id);
      release(notice.owner, notice.id);
    };
    const callbacks: ExternalNoticeCallbacks = {
      commit: () => {
        if (this.isStopping() || this.generation !== currentGen) {
          clearHold();
          return false;
        }
        if (settled) {
          return true;
        }
        let recorded = false;
        try {
          this.receipts.record(notice.id);
          recorded = true;
        } catch (error) {
          this.reporter.report(
            `${this.harness}-receipt`,
            `${this.label} completion receipt save failed: ${errorText(error)}`,
          );
          if (!this.isStopping() && this.generation !== null) {
            this.schedule.pollIn();
          }
        } finally {
          clearHold();
        }
        return recorded;
      },
      release: clearHold,
    };
    // Invoke the deliverer in this scan, while still catching a synchronous throw.
    const attempt = async () => this.deliverNotice(notice, callbacks);
    const delivery = attempt()
      .catch((error: unknown) => {
        clearHold();
        this.reporter.report(
          `${this.harness}-delivery`,
          `${this.label} completion delivery failed: ${errorText(error)}`,
        );
        if (!this.isStopping() && this.generation !== null) {
          this.schedule.pollIn();
        }
      })
      .finally(() => {
        this.inflightDeliveries.delete(delivery);
      });
    this.inflightDeliveries.add(delivery);
  }

  readonly scan = (): void => {
    this.schedule.cancelPoll();
    if (this.isStopping() || this.generation === null) {
      return;
    }
    const inputs = () => [...this.inputs, ...this.statusPublisher.extraObservedPaths()];
    const before = new Map([this.base, ...inputs()].map((file) => [file, pathStamp(file)]));
    const reconciled = this.reconcile();
    const after = new Set(inputs());
    this.observed = new Map([this.base, ...after].map((file) => [file, before.get(file) ?? ""]));
    this.schedule.afterScan(reconciled, this.watches.update(this.base, after));
    this.refreshProbe();
  };

  private reconcile(): boolean {
    try {
      const receipts = this.readReceipts();
      const { notices, awaitedRunIds, watchPaths, outcome } = this.watches.scan(
        receipts ?? receiptsUnavailable,
        this.base,
        this.owner,
      );
      this.inputs = watchPaths;
      // A retry can extend a wait, never promote a historical repair watch.
      this.awaitedRunIds =
        outcome.kind === "partial"
          ? awaitedRunIds.union(this.awaitedRunIds.intersection(outcome.retryRunIds))
          : awaitedRunIds;
      if (outcome.kind === "complete") {
        this.syncStatus(outcome.unfinished);
      }
      if (receipts !== undefined) {
        for (const notice of notices) {
          this.dispatchNotice(notice);
        }
      }
      if (outcome.kind === "partial") {
        this.reportScanError(outcome.error);
        return outcome.retryRunIds.size === 0;
      }
      this.reporter.recover(`${this.harness}-completion-scan`);
      if (receipts === undefined) {
        return false;
      }
      try {
        receipts.prune(outcome);
        this.reporter.recover(`${this.harness}-receipt`);
      } catch (error) {
        this.reporter.report(
          `${this.harness}-receipt`,
          `${this.label} completion receipt prune failed: ${errorText(error)}`,
        );
      }
      return true;
    } catch (error) {
      this.reportScanError(error);
      return false;
    }
  }

  private readReceipts(): ExternalReceiptLedger | undefined {
    try {
      this.receipts.completions();
      return this.receipts;
    } catch (error) {
      this.reporter.report(
        `${this.harness}-receipt`,
        `${this.label} completion receipt load failed: ${errorText(error)}`,
      );
      return undefined;
    }
  }

  private syncStatus(unfinished: Parameters<ExternalSubagentsStatusPublisher["sync"]>[0]): void {
    try {
      this.statusPublisher.sync(unfinished);
    } catch (error) {
      this.reporter.report(
        `${this.harness}-status`,
        `${this.label} subagent status failed: ${errorText(error)}`,
      );
    }
  }

  private reportScanError(error: unknown): void {
    this.reporter.report(
      `${this.harness}-completion-scan`,
      `${this.label} completion reconciliation: ${errorText(error)}`,
    );
  }

  private async attachOnce(): Promise<void> {
    if (this.isStopping()) {
      throw new Error(`${this.label} session is closing.`);
    }
    this.reporter.start(this.agentDir);
    const nextGeneration = randomUUID();
    await fs.promises.mkdir(this.base, { recursive: true, mode: 0o700 });
    if (this.isStopping()) {
      throw new Error(`${this.label} session is closing.`);
    }
    publishAttachment(this.base, ownIdentity(), nextGeneration, false);
    this.generation = nextGeneration;
    this.unsubscribeInventory = subscribeInventory(this.base, (runId) => {
      invalidateInventoryMembership(this.shutdown.signal);
      this.watches.invalidate(runId);
      this.wake();
    });
    this.schedule.pollIn();
  }

  private async ensureAttached(): Promise<void> {
    if (this.isStopping()) {
      throw new Error(`${this.label} session is closing.`);
    }
    if (this.generation !== null) {
      return;
    }
    if (this.attaching) {
      await this.attaching;
      return;
    }
    const task = this.attachOnce();
    this.attaching = task;
    try {
      await task;
    } finally {
      if (this.attaching === task) {
        this.attaching = null;
      }
    }
  }

  async delegate(input: DelegateInput, signal: AbortSignal | undefined): Promise<ToolResultLike> {
    try {
      signal?.throwIfAborted();
      assertReasoningChoice(input);
      if (input.context === "fork" || input.forkEntryId !== undefined) {
        return toolError(
          `${this.label} sessions do not have a native Pi session journal to fork. Omit forkEntryId and pass context: "fresh" (or omit context) when calling delegate from ${this.label}.`,
        );
      }
      await this.ensureAttached();
      const diagnostics: string[] = [];
      const reply = await executeOwnerDelegate({
        base: this.base,
        shutdown: this.shutdown.signal,
        signal,
        diagnostics,
        prepareLaunch: (preparation) =>
          prepareHeadlessLaunch({
            signal: preparation,
            input,
            base: this.base,
            owner: this.owner,
            agentDir: this.agentDir,
            executionCwd: this.cwd(),
            onDiagnostic: (message) => {
              diagnostics.push(message);
              this.reporter.report(`${this.harness}-launch:${message}`, message, "warning");
            },
          }),
        assertAttached: () => {
          if (this.isStopping() || this.generation === null) {
            throw new Error(`${this.label} agent runtime is not attached.`);
          }
        },
        onLaunched: () => this.scan(),
      });
      return toToolResult(reply);
    } catch (error) {
      return toolError(errorText(error));
    }
  }

  async runs(input: RunsInput, signal?: AbortSignal): Promise<ToolResultLike> {
    try {
      signal?.throwIfAborted();
      assertContinueOnlyOverrides(input);
      if (input.action === "list" && this.generation === null && !fs.existsSync(this.base)) {
        return toToolResult(await renderInventory(this.base, [], undefined, input));
      }
      await this.ensureAttached();
      const reply = await executeOwnerRuns(
        {
          base: this.base,
          owner: this.owner,
          shutdown: this.shutdown.signal,
          executionCwd: this.cwd,
          scanCompletions: () => this.scan(),
          report: (message) => this.reporter.report(undefined, message),
        },
        input,
        signal,
      );
      if (input.action === "continue" || input.action === "stop") {
        this.scan();
      }
      return toToolResult(reply);
    } catch (error) {
      return toolError(errorText(error));
    }
  }

  async wakeParked(peer: string, registered?: AbortSignal): Promise<WakeResult> {
    await this.ensureAttached();
    return await this.parked.wake(peer, registered);
  }

  async parkedHistory(peer: SessionInfo): Promise<NativeHistory | undefined> {
    await this.ensureAttached();
    return await this.parked.history(peer.id);
  }

  private stopTracking(): void {
    this.reporter.shutdown();
    this.schedule.cancel();
    this.statusPublisher.close();
    this.observed.clear();
    this.watches.close();
    this.inputs = new Set();
    this.awaitedRunIds = new Set();
    this.unsubscribeInventory?.();
    this.unsubscribeInventory = undefined;
    for (const id of this.heldIds) {
      release(this.owner, id);
    }
    this.heldIds.clear();
  }

  close(): Promise<void> {
    this.closePromise ??= this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.shutdown.abort();
    const inflightAttach = this.attaching;
    await Promise.allSettled([inflightAttach]);
    if (this.inflightDeliveries.size > 0) {
      const timeout = new AbortController();
      try {
        await Promise.race([
          Promise.allSettled(this.inflightDeliveries),
          delay(DELIVERY_DRAIN_MS, undefined, { signal: timeout.signal }),
        ]);
      } finally {
        timeout.abort();
      }
    }
    const currentGen = this.generation;
    this.generation = null;
    this.stopTracking();
    if (currentGen === null) {
      return;
    }
    await releaseOwnerAttachment({
      base: this.base,
      owner: this.owner,
      matches: (attachment) => attachment.generation === currentGen,
      report: (message) => this.reporter.report(undefined, message),
    });
  }
}
