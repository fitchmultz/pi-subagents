import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import type {
  InboundDelivery,
  InboundMessageEntry,
  PendingInboundMessage,
} from "./runtime-types.ts";
import { runCooperatively } from "../shared/cooperative.ts";
import { textSpan } from "../shared/message-text.ts";
import type { Attributed, MessageOrigin } from "../shared/message-origin.ts";
import { asError } from "./validation.ts";
import { formatInboundHeader, formatMessageBody } from "./message-format.ts";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { nativePeerId } from "./session-targets.ts";

type Lifecycle = Pick<Readonly<IntercomLifecycle>, "generation" | "deliveryMode" | "live"> &
  Partial<Pick<Readonly<IntercomLifecycle>, "lastTurnAborted" | "parentSessionId">>;
type Journal = Readonly<
  Pick<
    InboundJournal,
    | "freshRuntime"
    | "hasQueued"
    | "markNative"
    | "owns"
    | "queued"
    | "reconcileConsumed"
    | "remember"
    | "reset"
    | "restore"
    | "size"
    | "unconsumed"
  >
>;

interface DeliveryHooks {
  readonly syncStatus: () => void;
  readonly reporter: BackgroundReporter;
}

type TaskSlot =
  | { readonly kind: "idle" }
  | { readonly kind: "owned"; readonly task: Promise<void> };
interface DeliveryWork {
  restoration:
    | { readonly kind: "idle" }
    | {
        readonly kind: "owned";
        readonly task: Promise<void>;
        readonly controller: AbortController;
      };
  batch: TaskSlot;
}
type DeliveryPhase = DeliveryWork &
  ({ readonly kind: "active" } | { readonly kind: "draining"; readonly task: Promise<void> });

const QUEUE_FALLBACK_DELAYS_MS = [200, 500, 1000, 2000] as const;

// Pi can finish a trigger started by the outgoing extension after reload. The
// native manager survives reload even though the new owner missed before_agent_start.
const preparingTriggersKey = Symbol.for("@fitchmultz/pi-subagents/intercom-preparing-triggers");
const processState: typeof globalThis & {
  [preparingTriggersKey]?: WeakMap<ExtensionContext["sessionManager"], string>;
} = globalThis;
processState[preparingTriggersKey] ??= new WeakMap();
const preparingTriggers = processState[preparingTriggersKey];

/** Owns cooperative inbound batches, restoration and the flush timer. */
export class InboundDeliveryOwner {
  private timer: NodeJS.Timeout | null = null;
  private queueBackoffStep = 0;
  private paused = false;
  private phase: DeliveryPhase = {
    kind: "active",
    restoration: { kind: "idle" },
    batch: { kind: "idle" },
  };
  private readonly pi: ExtensionAPI;
  private readonly lifecycle: Lifecycle;
  private readonly parentPeerId: string | undefined;
  private readonly journal: Journal;
  private readonly hooks: DeliveryHooks;
  constructor(pi: ExtensionAPI, lifecycle: Lifecycle, journal: Journal, hooks: DeliveryHooks) {
    this.pi = pi;
    this.lifecycle = lifecycle;
    this.parentPeerId =
      lifecycle.parentSessionId === undefined ? undefined : nativePeerId(lifecycle.parentSessionId);
    this.journal = journal;
    this.hooks = hooks;
  }
  get restoring(): Promise<void> | undefined {
    return this.phase.restoration.kind === "owned" ? this.phase.restoration.task : undefined;
  }
  private get batchTask(): Promise<void> | undefined {
    return this.phase.batch.kind === "owned" ? this.phase.batch.task : undefined;
  }
  get batching(): boolean {
    return this.batchTask !== undefined;
  }
  clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }
  drain(): Promise<void> {
    const phase = this.phase;
    if (phase.kind === "draining") {
      return phase.task;
    }
    this.clearTimer();
    if (phase.restoration.kind === "owned") {
      phase.restoration.controller.abort();
    }
    const task = Promise.allSettled([this.restoring, this.batchTask]).then(() => {
      this.clearTimer();
      if (this.phase.kind === "draining" && this.phase.task === task) {
        this.phase = {
          kind: "active",
          restoration: this.phase.restoration,
          batch: this.phase.batch,
        };
      }
      return;
    });
    this.phase = { kind: "draining", restoration: phase.restoration, batch: phase.batch, task };
    return task;
  }
  reset(): void {
    this.phase = { kind: "active", restoration: { kind: "idle" }, batch: { kind: "idle" } };
    this.queueBackoffStep = 0;
    this.clearTimer();
  }
  async start(ctx: ExtensionContext, reason: string, generation: number): Promise<void> {
    this.paused = ctx.signal === undefined && this.lifecycle.lastTurnAborted === true;
    this.journal.reset();
    const controller = new AbortController();
    const task = Promise.resolve().then(() =>
      this.restore(ctx, generation, reason === "reload", controller.signal),
    );
    this.phase.restoration = { kind: "owned", task, controller };
    try {
      await task;
    } finally {
      if (this.restoring === task) {
        this.phase.restoration = { kind: "idle" };
      }
    }
    if (controller.signal.aborted || !this.lifecycle.live(ctx, generation)) {
      return;
    }
    if (reason !== "reload" && !ctx.signal && !ctx.hasPendingMessages()) {
      this.journal.freshRuntime();
    }
    if (this.journal.hasQueued) {
      this.schedule();
    } else if (this.journal.unconsumed().length > 0) {
      this.scheduleQueueFallback();
    }
  }
  private async restore(
    ctx: ExtensionContext,
    generation: number,
    reload: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    await runCooperatively(this.journal.restore(ctx, generation, reload, signal));
    if (signal.aborted || !this.lifecycle.live(ctx, generation)) {
      return;
    }
    this.journal.reconcileConsumed(ctx);
  }
  schedule(delayMs = 200): void {
    if (this.paused || !this.lifecycle.live()) {
      return;
    }
    if (delayMs === 0) {
      this.queueBackoffStep = 0;
    }
    const generation = this.lifecycle.generation;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.flush(generation)?.catch((error: unknown) =>
        this.hooks.reporter.report(
          "inbound-delivery",
          `Intercom inbound delivery failed: ${asError(error).message}`,
        ),
      );
    }, delayMs);
    this.timer.unref();
  }
  pause(): void {
    this.paused = true;
    this.clearTimer();
  }
  resume(): void {
    this.paused = false;
  }
  preparing(ctx: ExtensionContext, id: string | undefined): void {
    if (id === undefined) {
      preparingTriggers.delete(ctx.sessionManager);
    } else {
      preparingTriggers.set(ctx.sessionManager, id);
    }
  }
  private scheduleQueueFallback(): void {
    const delayMs =
      QUEUE_FALLBACK_DELAYS_MS[
        Math.min(this.queueBackoffStep, QUEUE_FALLBACK_DELAYS_MS.length - 1)
      ] ?? 2000;
    this.queueBackoffStep += 1;
    this.schedule(delayMs);
  }
  queue(entry: InboundMessageEntry, delayMs?: number): void {
    if (!this.journal.owns(entry)) {
      return;
    }
    this.journal.remember(entry, "queued");
    this.hooks.syncStatus();
    if (delayMs !== undefined) {
      this.schedule(delayMs);
    } else if (this.timer === null) {
      this.scheduleQueueFallback();
    }
  }
  private runBatch(deliver: () => Promise<void>, generation: number): Promise<void> {
    if (this.batchTask) {
      return this.batchTask;
    }
    // Native appends emit subscribers synchronously; publish ownership first.
    const task = Promise.resolve().then(deliver);
    this.phase.batch = { kind: "owned", task };
    const finish = (failed: boolean) => {
      if (this.batchTask !== task) {
        return;
      }
      this.phase.batch = { kind: "idle" };
      if (this.live(generation)) {
        const hasQueued = this.journal.hasQueued;
        if (failed && (hasQueued || this.journal.unconsumed().length > 0)) {
          this.scheduleQueueFallback();
        } else if (hasQueued) {
          this.schedule(0);
        } else if (!failed) {
          this.queueBackoffStep = 0;
        }
      }
      this.hooks.reporter.recover("inbound-cleanup");
    };
    task
      .then(
        () => {
          this.hooks.reporter.recover("inbound-delivery");
          finish(false);
        },
        () => finish(true),
      )
      .catch((error: unknown) => {
        this.hooks.reporter.report(
          "inbound-cleanup",
          `Intercom inbound cleanup failed: ${asError(error).message}`,
        );
      });
    return task;
  }
  private *sendTriggerLast(
    entries: readonly PendingInboundMessage[],
    generation: number,
    triggerDelivery: "trigger" | "deferred-trigger" = "trigger",
  ): Generator<void, void> {
    if (!this.live(generation) || entries.length === 0) {
      return;
    }
    const rest = entries.slice(0, -1);
    const trigger = entries.at(-1);
    for (const entry of rest) {
      if (!this.live(generation)) {
        return;
      }
      this.send(entry, "steer", generation);
      yield;
    }
    if (trigger && this.live(generation)) {
      this.send(trigger, triggerDelivery, generation);
    }
  }
  private live(generation: number): boolean {
    return (
      this.phase.kind !== "draining" &&
      !this.paused &&
      this.lifecycle.generation === generation &&
      this.lifecycle.live() !== null
    );
  }
  private *sendSteers(
    entries: readonly PendingInboundMessage[],
    generation: number,
  ): Generator<void, void> {
    for (const entry of entries) {
      if (!this.live(generation)) {
        return;
      }
      const ctx = this.lifecycle.live();
      if (!ctx || this.lifecycle.deliveryMode(ctx) !== "steer") {
        return;
      }
      if (!this.journal.owns(entry)) {
        continue;
      }
      this.send(entry, "steer", generation);
      yield;
    }
  }
  flush(generation = this.lifecycle.generation): Promise<void> | undefined {
    if (this.batchTask) {
      return this.batchTask;
    }
    if (this.journal.size === 0) {
      return;
    }
    const ctx = this.lifecycle.live();
    if (!ctx || !this.live(generation)) {
      return;
    }
    const mode = this.lifecycle.deliveryMode(ctx);
    const startingId = mode === "trigger" ? undefined : preparingTriggers.get(ctx.sessionManager);
    const entries = this.journal.queued(true, startingId);
    if (mode === "queue") {
      // session_compact fires before the SDK clears busy, and later hooks may still be awaiting.
      if (entries.length > 0) {
        this.scheduleQueueFallback();
      }
      return;
    }
    if (mode === "trigger") {
      if (entries.length === 0) {
        return;
      }
      return this.runBatch(
        () => runCooperatively(this.sendTriggerLast(entries, generation)),
        generation,
      );
    }
    if (entries.length === 0) {
      return;
    }
    return this.runBatch(() => runCooperatively(this.sendSteers(entries, generation)), generation);
  }
  private messageOptions(delivery: InboundDelivery): {
    readonly triggerTurn?: boolean;
    readonly deliverAs: "steer";
  } {
    return delivery === "steer"
      ? { deliverAs: "steer" }
      : { triggerTurn: true, deliverAs: "steer" };
  }
  send(
    entry: InboundMessageEntry,
    delivery: InboundDelivery,
    generation = this.lifecycle.generation,
  ): void {
    const ctx = this.lifecycle.live(undefined, generation);
    if (!ctx || !this.journal.owns(entry)) {
      return;
    }
    if (this.phase.kind === "draining" || this.paused || ctx.signal?.aborted === true) {
      this.queue(entry);
      return;
    }
    // A cooperative batch can yield across a compaction boundary.
    if (this.lifecycle.deliveryMode(ctx) === "queue") {
      this.queue(entry);
      return;
    }
    this.journal.remember(entry, "native");
    try {
      this.pi.sendMessage(this.nativeMessage(entry), this.messageOptions(delivery));
    } catch (error) {
      if (!this.batchTask && this.timer === null) {
        this.scheduleQueueFallback();
      }
      throw error;
    }
    if (delivery !== "trigger") {
      this.journal.markNative(entry.message.id);
    }
  }
  private nativeMessage(
    entry: InboundMessageEntry,
  ): Attributed<Parameters<ExtensionAPI["sendMessage"]>[0]> {
    const hint = entry.message.replyHint;
    const publication = hint
      ? `\n\nTo publish a correlated reply, use ${hint.tool} with commandId ${hint.commandId}.`
      : "";
    const header = `${formatInboundHeader(entry.from, entry.message, "pi")}${publication}\n\n`;
    const { content, ...message } = entry.message;
    let kind: MessageOrigin["kind"] = "agent";
    if (entry.from.id === this.parentPeerId) {
      kind = "parent";
    } else if (
      entry.from.durableMailbox === true ||
      (entry.from.relaySenderId !== undefined && entry.from.nativeSender !== true)
    ) {
      kind = "unknown";
    }
    return {
      customType: "intercom_message",
      origin: {
        kind,
        name: entry.from.name ?? entry.from.originPeer ?? entry.from.id,
      },
      content: header + formatMessageBody(entry.message),
      display: true,
      // The transport text excludes formatted attachments, even when it contains their delimiters.
      details: { ...entry, message, ...textSpan(header, content.text) },
    };
  }
  async redeliver(ctx: ExtensionContext, generation: number): Promise<void> {
    if (this.batchTask) {
      await this.batchTask;
    }
    if (!this.lifecycle.live(ctx, generation)) {
      return;
    }
    this.journal.reconcileConsumed(ctx);
    if (this.journal.size === 0 || ctx.hasPendingMessages()) {
      return;
    }
    const entries = this.journal.queued(true);
    if (entries.length === 0) {
      return;
    }
    // Pi queues the trigger submitted from agent_settled, even while reporting idle.
    await this.runBatch(
      () => runCooperatively(this.sendTriggerLast(entries, generation, "deferred-trigger")),
      generation,
    );
  }
}
