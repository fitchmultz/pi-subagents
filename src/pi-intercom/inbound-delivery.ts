import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import type { ReplyTracker } from "./reply-tracker.ts";
import type {
  InboundDelivery,
  InboundMessageEntry,
  PendingInboundMessage,
} from "./runtime-types.ts";
import { requestedDelivery } from "./inbound-record.ts";
import { runCooperatively } from "../shared/cooperative.ts";
import { asError } from "./validation.ts";
import { REMOTE_BRIDGE_MODEL, REMOTE_CLI_MODEL } from "./remote-metadata.ts";
import type { BackgroundReporter } from "../shared/background-reporting.ts";

type Lifecycle = Pick<Readonly<IntercomLifecycle>, "generation" | "isIdle" | "live" | "toolCount">;
type Journal = Readonly<
  Pick<
    InboundJournal,
    | "freshRuntime"
    | "get"
    | "markNative"
    | "owns"
    | "queued"
    | "reconcileConsumed"
    | "reload"
    | "remember"
    | "reset"
    | "restore"
    | "size"
    | "unconsumed"
  >
>;
type Replies = Readonly<Pick<ReplyTracker, "queueTurnContext" | "reset">>;

interface DeliveryHooks {
  readonly replies: Replies;
  readonly syncStatus: () => void;
  readonly reporter: BackgroundReporter;
}

function senderHeader({ from, message }: InboundMessageEntry): string {
  const sender = from.name ?? from.id.slice(0, 8);
  if (
    from.model === REMOTE_CLI_MODEL &&
    from.nativeSender !== true &&
    message.expectsReply !== true
  ) {
    const route =
      message.returnAddress === undefined
        ? "no Intercom reply address"
        : `Reply via intercom send to \`${message.returnAddress}\``;
    return `**📨 Forwarded by ${sender}** · ${route}`;
  }
  const location =
    from.model === REMOTE_BRIDGE_MODEL
      ? "Intercom bridge mailbox"
      : `Native session cwd: ${from.cwd}`;
  return `**📨 From ${sender}** (${location})`;
}

type TaskSlot =
  | { readonly kind: "idle" }
  | { readonly kind: "owned"; readonly task: Promise<void> };
interface DeliveryWork {
  restoration: TaskSlot;
  batch: TaskSlot;
}
type DeliveryPhase = DeliveryWork &
  ({ readonly kind: "active" } | { readonly kind: "draining"; readonly task: Promise<void> });

/** Owns cooperative inbound batches, restoration and the flush timer. */
export class InboundDeliveryOwner {
  private timer: NodeJS.Timeout | null = null;
  private phase: DeliveryPhase = {
    kind: "active",
    restoration: { kind: "idle" },
    batch: { kind: "idle" },
  };
  private readonly pi: ExtensionAPI;
  private readonly lifecycle: Lifecycle;
  private readonly journal: Journal;
  private readonly hooks: DeliveryHooks;
  constructor(pi: ExtensionAPI, lifecycle: Lifecycle, journal: Journal, hooks: DeliveryHooks) {
    this.pi = pi;
    this.lifecycle = lifecycle;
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
    this.clearTimer();
  }
  async start(ctx: ExtensionContext, reason: string, generation: number): Promise<void> {
    this.journal.reset();
    this.hooks.replies.reset();
    const task = Promise.resolve().then(() => this.restore(ctx, generation));
    this.phase.restoration = { kind: "owned", task };
    await task;
    if (!this.lifecycle.live(ctx, generation)) {
      return;
    }
    if (this.restoring === task) {
      this.phase.restoration = { kind: "idle" };
    }
    if (reason === "reload") {
      this.journal.reload();
    }
    if (reason !== "reload" && !ctx.signal && !ctx.hasPendingMessages()) {
      this.journal.freshRuntime();
    }
    if (this.journal.queued().length > 0) {
      this.schedule();
    }
  }
  private async restore(ctx: ExtensionContext, generation: number): Promise<void> {
    await runCooperatively(this.journal.restore(ctx, generation));
    if (!this.lifecycle.live(ctx, generation)) {
      return;
    }
    this.journal.reconcileConsumed(ctx);
  }
  schedule(delayMs = 200): void {
    if (!this.lifecycle.live()) {
      return;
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
  queue(
    entry: InboundMessageEntry,
    flushDelivery: PendingInboundMessage["flushDelivery"] = "auto",
    delayMs = 200,
  ): void {
    if (!this.journal.owns(entry)) {
      return;
    }
    this.journal.remember(entry, "queued", flushDelivery);
    this.hooks.syncStatus();
    this.schedule(delayMs);
  }
  private runBatch(deliver: () => Promise<void>, generation: number): Promise<void> {
    if (this.batchTask) {
      return this.batchTask;
    }
    // Native appends emit subscribers synchronously; publish ownership first.
    const task = Promise.resolve().then(deliver);
    this.phase.batch = { kind: "owned", task };
    const finish = () => {
      if (this.batchTask !== task) {
        return;
      }
      this.phase.batch = { kind: "idle" };
      if (
        this.lifecycle.generation === generation &&
        this.lifecycle.live() &&
        this.journal.queued().length > 0
      ) {
        this.schedule(0);
      }
      this.hooks.reporter.recover("inbound-cleanup");
    };
    task
      .then(() => {
        this.hooks.reporter.recover("inbound-delivery");
        finish();
      }, finish)
      .catch((error: unknown) => {
        this.hooks.reporter.report(
          "inbound-cleanup",
          `Intercom inbound cleanup failed: ${asError(error).message}`,
        );
      });
    return task;
  }
  private triggerIndex(entries: readonly PendingInboundMessage[]): number {
    const canTrigger = (entry: PendingInboundMessage) =>
      entry.flushDelivery !== "passive" && requestedDelivery(entry.message) !== "passive";
    return entries.findLastIndex(canTrigger);
  }
  private *sendTriggerLast(
    entries: readonly PendingInboundMessage[],
    generation: number,
  ): Generator<void, void> {
    const passives = entries.filter((entry) => entry.flushDelivery === "passive");
    const rest = entries.filter((entry) => entry.flushDelivery !== "passive");
    yield* this.sendPassives(passives, generation);
    if (!this.live(generation)) {
      return;
    }
    const index = this.triggerIndex(rest);
    const trigger = index === -1 ? undefined : rest.splice(index, 1)[0];
    const replyTarget = entries.find((entry) => entry.message.expectsReply === true) ?? trigger;
    if (replyTarget && this.journal.get(replyTarget.message.id) === replyTarget) {
      this.hooks.replies.queueTurnContext(replyTarget.message.id);
    }
    for (const entry of rest) {
      if (!this.live(generation)) {
        return;
      }
      this.send(
        entry,
        requestedDelivery(entry.message) === "queue" ? "followUp" : "steer",
        generation,
      );
      yield;
    }
    if (trigger) {
      this.send(trigger, "trigger", generation);
    }
  }
  private *sendPassives(
    entries: readonly PendingInboundMessage[],
    generation: number,
  ): Generator<void, void> {
    for (const entry of entries) {
      if (!this.live(generation)) {
        return;
      }
      this.send(entry, "passive", generation);
      yield;
    }
  }
  private live(generation: number): boolean {
    return this.lifecycle.generation === generation && this.lifecycle.live() !== null;
  }
  private *sendSteers(
    entries: readonly PendingInboundMessage[],
    generation: number,
  ): Generator<void, void> {
    for (const entry of entries) {
      if (!this.live(generation)) {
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
    const entries = this.journal.queued();
    const ctx = this.lifecycle.live();
    if (entries.length === 0 || !ctx || !this.live(generation)) {
      return;
    }
    if (this.lifecycle.isIdle(ctx)) {
      return this.runBatch(
        () => runCooperatively(this.sendTriggerLast(entries, generation)),
        generation,
      );
    }
    const steers = entries.filter(
      (entry) =>
        entry.flushDelivery === "steer" &&
        (requestedDelivery(entry.message) === "steer" ||
          (!ctx.hasUI && this.lifecycle.toolCount === 0)),
    );
    if (steers.length === 0) {
      this.schedule(500);
      return;
    }
    return this.runBatch(() => runCooperatively(this.sendSteers(steers, generation)), generation);
  }
  private messageOptions(delivery: InboundDelivery): {
    readonly triggerTurn?: boolean;
    readonly deliverAs?: "steer" | "followUp";
  } {
    if (delivery === "trigger") {
      return { triggerTurn: true };
    }
    if (delivery === "followUp" || delivery === "steer") {
      return { deliverAs: delivery };
    }
    return { triggerTurn: false };
  }
  send(
    entry: InboundMessageEntry,
    delivery: InboundDelivery,
    generation = this.lifecycle.generation,
  ): void {
    if (!this.live(generation)) {
      return;
    }
    if (!this.journal.owns(entry)) {
      return;
    }
    this.trackNative(entry, delivery);
    this.pi.sendMessage(this.nativeMessage(entry), this.messageOptions(delivery));
    const ctx = this.lifecycle.live();
    if (delivery === "passive" && ctx) {
      this.journal.reconcileConsumed(ctx);
    }
  }
  private trackNative(entry: InboundMessageEntry, delivery: InboundDelivery): void {
    this.journal.remember(entry, "native", delivery === "passive" ? "passive" : "auto");
    if (delivery === "steer" || delivery === "followUp") {
      this.journal.markNative(entry.message.id);
    }
    if (delivery !== "passive") {
      this.hooks.replies.queueTurnContext(entry.message.id);
    }
  }
  private nativeMessage(entry: InboundMessageEntry): Parameters<ExtensionAPI["sendMessage"]>[0] {
    const command = entry.replyCommand ?? "";
    const reply = command === "" ? "" : `\n\nTo reply, use the intercom tool: ${command}`;
    const hint = entry.message.replyHint;
    const publication = hint
      ? `\n\nTo publish a correlated reply, use ${hint.tool} with commandId ${hint.commandId}. This is not an intercom ask.`
      : "";
    return {
      customType: "intercom_message",
      content: `${senderHeader(entry)}${reply}${publication}\n\n${entry.bodyText}`,
      display: true,
      details: { ...entry, bodyText: entry.bodyText },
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
    await this.runBatch(
      () => runCooperatively(this.sendTriggerLast(this.journal.unconsumed(), generation)),
      generation,
    );
  }
}
