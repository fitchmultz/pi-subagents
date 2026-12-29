import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { arr, lit, obj, str } from "@earendil-works/pi-schema";
import { publishAttachment } from "../../agent/attachment.ts";
import { CompletionSchedule } from "../../agent/completion-schedule.ts";
import { CompletionWatches } from "../../agent/completion-watches.ts";
import type { Launch } from "../../agent/contracts.ts";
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
import {
  activeOverseer,
  readGlobalOverseerEnabled,
  resolveAgentDir,
} from "../../agent/overseer.ts";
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
    escalations: arr(str()),
    notes: arr(str()),
  },
  { open: true },
);

class ExternalReceiptLedger implements ReceiptSource {
  readonly where = "file";
  private readonly harness: HarnessKind;
  private readonly file: string;
  private readonly completionMap = new Map<string, string | undefined>();
  private readonly escalationSet = new Set<string>();
  private readonly noteSet = new Set<string>();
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
      for (const id of saved.escalations) {
        this.escalationSet.add(id);
      }
      for (const id of saved.notes) {
        this.noteSet.add(id);
      }
    }
    this.loaded = true;
  }

  private save(): void {
    write(this.file, {
      version: 1,
      completions: [...this.completionMap.keys()],
      escalations: [...this.escalationSet],
      notes: [...this.noteSet],
    });
  }

  completions(): ReadonlyMap<string, string | undefined> {
    this.ensureLoaded();
    return this.completionMap;
  }

  escalations(): ReadonlySet<string> {
    this.ensureLoaded();
    return this.escalationSet;
  }

  notes(): ReadonlySet<string> {
    this.ensureLoaded();
    return this.noteSet;
  }

  record(noticeId: string): void {
    this.ensureLoaded();
    if (noticeId.startsWith("escalation:")) {
      this.escalationSet.add(noticeId.slice("escalation:".length));
    } else if (noticeId.startsWith("note:")) {
      this.noteSet.add(noticeId.slice("note:".length));
    } else {
      this.completionMap.set(noticeId, this.harness);
    }
    this.save();
  }

  prune(live: CompletionInventory): void {
    this.ensureLoaded();
    if (this.completionMap.size === 0 && this.escalationSet.size === 0 && this.noteSet.size === 0) {
      return;
    }
    const completions = [...this.completionMap.keys()].filter((id) => live.completedIds.has(id));
    const escalations = [...this.escalationSet].filter((id) => live.liveEscalations.has(id));
    const notes = [...this.noteSet].filter((id) => live.liveNotes.has(id));
    if (
      completions.length === this.completionMap.size &&
      escalations.length === this.escalationSet.size &&
      notes.length === this.noteSet.size
    ) {
      return;
    }
    write(this.file, {
      version: 1,
      completions,
      escalations,
      notes,
    });
    this.completionMap.clear();
    for (const id of completions) {
      this.completionMap.set(id, this.harness);
    }
    this.escalationSet.clear();
    for (const id of escalations) {
      this.escalationSet.add(id);
    }
    this.noteSet.clear();
    for (const id of notes) {
      this.noteSet.add(id);
    }
  }
}

export interface ExternalNoticeCallbacks {
  readonly commit: () => void;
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
  private readonly initialGlobalOverseer: boolean | null;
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
  private unsubscribeInventory?: (() => void) | undefined;
  private inflightDeliveries = 0;

  constructor(options: {
    readonly harness?: HarnessKind | undefined;
    readonly sessionId?: string | undefined;
    readonly initialGlobalOverseer?: boolean | null | undefined;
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
    this.initialGlobalOverseer =
      options.initialGlobalOverseer !== undefined
        ? options.initialGlobalOverseer
        : (readGlobalOverseerEnabled(this.agentDir) ?? null);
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
      (this.awaitedRunIds.size > 0 || this.inflightDeliveries > 0)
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
    hold(notice.owner, notice.id);
    this.heldIds.add(notice.id);
    this.inflightDeliveries += 1;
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
        if (settled) {
          return;
        }
        try {
          this.receipts.record(notice.id);
        } catch (error) {
          this.reporter.report(
            `${this.harness}-receipt`,
            `${this.label} completion receipt save failed: ${errorText(error)}`,
          );
        } finally {
          clearHold();
        }
      },
      release: clearHold,
    };
    void this.deliverNotice(notice, callbacks)
      .catch((error: unknown) => {
        clearHold();
        this.reporter.report(
          `${this.harness}-delivery`,
          `${this.label} completion delivery failed: ${errorText(error)}`,
        );
      })
      .finally(() => {
        this.inflightDeliveries = Math.max(0, this.inflightDeliveries - 1);
      });
  }

  readonly scan = (): void => {
    this.schedule.cancelPoll();
    if (this.isStopping() || this.generation === null) {
      return;
    }
    const tracked = () => [this.base, ...this.inputs, ...this.statusPublisher.extraObservedPaths()];
    const before = new Map(tracked().map((file) => [file, pathStamp(file)]));
    const reconciled = this.reconcile();
    this.observed = new Map(tracked().map((file) => [file, before.get(file) ?? ""]));
    this.schedule.afterScan(reconciled, this.watches.update(this.base, this.inputs));
    this.refreshProbe();
  };

  private reconcile(): boolean {
    try {
      const { notices, awaitedRunIds, watchPaths, outcome, warnings } = this.watches.scan(
        this.receipts,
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
        this.statusPublisher.sync(outcome.unfinished);
      }
      for (const notice of notices) {
        this.dispatchNotice(notice);
      }
      if (warnings.length === 0) {
        this.reporter.recover(`${this.harness}-completion-optional`);
      } else {
        this.reporter.report(
          `${this.harness}-completion-optional`,
          `${this.label} completion reconciliation: ${warnings.join("\n")}`,
          "warning",
        );
      }
      if (outcome.kind === "partial") {
        this.reportScanError(outcome.error);
        return outcome.retryRunIds.size === 0;
      }
      this.reporter.recover(`${this.harness}-completion-scan`);
      try {
        this.receipts.prune(outcome);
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
    this.reporter.start();
    const nextGeneration = randomUUID();
    await fs.promises.mkdir(this.base, { recursive: true, mode: 0o700 });
    if (this.isStopping()) {
      throw new Error(`${this.label} session is closing.`);
    }
    publishAttachment(this.base, ownIdentity(), nextGeneration, false);
    this.generation = nextGeneration;
    this.unsubscribeInventory = subscribeInventory(this.base, () => {
      invalidateInventoryMembership(this.shutdown.signal);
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

  private activeOverseerFor(launch: Launch) {
    const live = activeOverseer(this.base, launch);
    return live.enabled
      ? {
          enabled: true as const,
          judge: live.judge,
          ...(live.structuralCheckpoints ? { structuralCheckpoints: true as const } : {}),
        }
      : null;
  }

  async delegate(input: DelegateInput, signal: AbortSignal | undefined): Promise<ToolResultLike> {
    try {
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
            globalOverseerEnabled: this.initialGlobalOverseer,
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
          activeOverseer: (launch) => this.activeOverseerFor(launch),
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

  async close(): Promise<void> {
    if (this.isStopping()) {
      return;
    }
    this.shutdown.abort();
    const inflightAttach = this.attaching;
    await Promise.allSettled([inflightAttach]);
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
