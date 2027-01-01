import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { hash } from "node:crypto";
import { getDeferredBranch, getDeferredEntries } from "../shared/session-entries.ts";
import { isContextRequest, type IntercomLifecycle } from "./lifecycle.ts";
import {
  INBOUND_CHECKPOINT_TYPE,
  type InboundCheckpoint,
  type InboundMessageEntry,
  type PendingInboundMessage,
} from "./runtime-types.ts";
import {
  checkpointMessageId,
  isInboundCheckpoint,
  publicationMetadata,
  readInboundEntry,
  replyAddress,
} from "./inbound-record.ts";
import {
  isReceiptQuery,
  type NativeReceipt,
  type ReceiptQuery,
  type ReceiptResult,
} from "./types.ts";
import { inboundIdFromCustomMessage } from "./message-format.ts";

/** Owns durable delivery stages, receipts and completion tombstones. */
type Lifecycle = Readonly<Pick<IntercomLifecycle, "currentSessionId" | "live">>;

type ActiveMessageState =
  | {
      readonly kind: "queued";
      readonly entry: PendingInboundMessage & { readonly stage: "queued" };
    }
  | {
      readonly kind: "handoff" | "queue-owned";
      readonly entry: PendingInboundMessage & { readonly stage: "native" };
    };

/** A restore builds a complete record set off to the side before making it visible. */
class InboundRecords {
  readonly active = new Map<string, ActiveMessageState>();
  readonly retired = new Map<string, string | undefined>();
  readonly retiredTargets = new Map<string, number>();

  get(id: string): PendingInboundMessage | undefined {
    return this.active.get(id)?.entry;
  }
  private removeRetired(id: string): void {
    const target = this.retired.get(id);
    this.retired.delete(id);
    if (target !== undefined) {
      const remaining = (this.retiredTargets.get(target) ?? 0) - 1;
      if (remaining > 0) {
        this.retiredTargets.set(target, remaining);
      } else {
        this.retiredTargets.delete(target);
      }
    }
  }
  consume(id: string, entry: InboundMessageEntry | undefined = this.get(id)): void {
    const target = entry ? replyAddress(entry.from)?.toLowerCase() : this.retired.get(id);
    this.active.delete(id);
    this.removeRetired(id);
    this.retired.set(id, target);
    if (target !== undefined) {
      this.retiredTargets.set(target, (this.retiredTargets.get(target) ?? 0) + 1);
    }
  }
  store(entry: PendingInboundMessage): void {
    const id = entry.message.id;
    this.removeRetired(id);
    if (entry.stage === "queued") {
      this.active.set(id, { kind: "queued", entry: { ...entry, stage: "queued" } });
    } else {
      this.active.set(id, {
        kind: this.active.get(id)?.kind === "queue-owned" ? "queue-owned" : "handoff",
        entry: { ...entry, stage: "native" },
      });
    }
  }
  releaseNative(id: string): void {
    const state = this.active.get(id);
    if (state?.kind === "queue-owned") {
      this.active.set(id, { kind: "handoff", entry: state.entry });
    }
  }
  markNative(id: string): void {
    const state = this.active.get(id);
    if (state?.kind === "handoff") {
      this.active.set(id, { kind: "queue-owned", entry: state.entry });
    }
  }
}

export class InboundJournal {
  private records = new InboundRecords();

  private get active() {
    return this.records.active;
  }
  private reconciledLeaf: string | null = null;
  private readonly pi: ExtensionAPI;
  private readonly lifecycle: Lifecycle;
  constructor(pi: ExtensionAPI, lifecycle: Lifecycle) {
    this.pi = pi;
    this.lifecycle = lifecycle;
    pi.events.on("pi-intercom:provenance-query", (request) => {
      if (!isContextRequest(request)) {
        return;
      }
      request.respond(
        request["version"] === 1 && isReceiptQuery(request)
          ? this.receipt(request)
          : { error: "publication_unavailable" },
      );
    });
  }
  receipt(query: ReceiptQuery): ReceiptResult {
    const ctx = this.lifecycle.live();
    if (!ctx || ctx.sessionManager.getSessionId() !== query.rootSessionId) {
      return { error: "publication_unavailable" };
    }
    let receipt: NativeReceipt | undefined;
    for (const item of getDeferredEntries(ctx.sessionManager)) {
      receipt = this.receiptEntry(receipt, query, item);
    }
    return receipt ? { receipt } : { error: "receipt_not_found" };
  }
  private receiptEntry(
    receipt: NativeReceipt | undefined,
    query: ReceiptQuery,
    item: SessionEntry,
  ): NativeReceipt | undefined {
    if (
      item.type === "custom" &&
      item.customType === INBOUND_CHECKPOINT_TYPE &&
      checkpointMessageId(item.data) === query.messageId &&
      isInboundCheckpoint(item.data) &&
      item.data.sessionId === query.rootSessionId
    ) {
      return this.receiptCheckpoint(receipt, query, item.id, item.data);
    }
    return receipt && inboundIdFromCustomMessage(item) === query.messageId
      ? { ...receipt, placementEntryId: item.id }
      : receipt;
  }
  private receiptCheckpoint(
    receipt: NativeReceipt | undefined,
    query: ReceiptQuery,
    entryId: string,
    data: InboundCheckpoint,
  ): NativeReceipt | undefined {
    if ("entry" in data) {
      if (receipt) {
        return receipt;
      }
      const { from, message, stage, receivedAt } = data.entry;
      return {
        version: 1,
        rootSessionId: query.rootSessionId,
        messageId: query.messageId,
        sender: {
          peerId: from.id,
          rootSessionId: from.rootSessionId,
          incarnation: from.incarnation,
        },
        textSha256: hash("sha256", message.content.text, "hex"),
        ...publicationMetadata(message),
        checkpointEntryId: entryId,
        receivedAt,
        queued: stage === "queued",
        nativeHandoff: stage === "native",
        placementEntryId: null,
        discarded: false,
      };
    }
    if (!receipt) {
      return receipt;
    }
    return {
      ...receipt,
      queued: receipt.queued || data.stage === "queued",
      nativeHandoff: receipt.nativeHandoff || data.stage === "native",
      discarded: receipt.discarded || data.stage === "discarded",
    };
  }
  get size(): number {
    return this.active.size;
  }
  entries(): readonly PendingInboundMessage[] {
    return [...this.active.values()].map((state) => state.entry);
  }
  get hasQueued(): boolean {
    return this.active.size > 0 && this.active.values().some((state) => state.kind === "queued");
  }
  queued(includeHandoffs = false, startingId?: string): readonly PendingInboundMessage[] {
    const result: PendingInboundMessage[] = [];
    for (const state of this.active.values()) {
      if (
        state.entry.message.id !== startingId &&
        (state.kind === "queued" || (includeHandoffs && state.kind === "handoff"))
      ) {
        result.push(state.entry);
      }
    }
    return result;
  }
  get(id: string): PendingInboundMessage | undefined {
    return this.active.get(id)?.entry;
  }
  pendingKind(id: string): "queued" | "handoff" | "queue-owned" | undefined {
    return this.active.get(id)?.kind;
  }
  owns(entry: InboundMessageEntry): boolean {
    const id = entry.message.id;
    return "stage" in entry
      ? this.get(id) === entry
      : !this.active.has(id) && !this.records.retired.has(id);
  }
  checkpoint(update: InboundCheckpoint): void {
    const sessionId = this.lifecycle.currentSessionId;
    if (sessionId !== null) {
      this.pi.appendEntry(INBOUND_CHECKPOINT_TYPE, { sessionId, ...update });
    }
  }
  consume(id: string, entry: InboundMessageEntry | undefined = this.get(id)): void {
    this.records.consume(id, entry);
  }
  /** Only an address received on this branch proves that a name or prefix is a reply. */
  isReply(ctx: ExtensionContext, address: string): boolean {
    const normalized = address.toLowerCase();
    if (!this.records.retiredTargets.has(normalized)) {
      return false;
    }
    return getDeferredBranch(ctx.sessionManager).some((item) => {
      if (item.type !== "custom_message" || item.customType !== "intercom_message") {
        return false;
      }
      const entry = readInboundEntry(item);
      return entry !== undefined && replyAddress(entry.from)?.toLowerCase() === normalized;
    });
  }
  clearNative(): void {
    for (const [id, state] of this.active) {
      if (state.kind === "queue-owned") {
        this.active.set(id, { kind: "handoff", entry: state.entry });
      }
    }
  }
  prepareReload(ctx: Pick<ExtensionContext, "isIdle">): void {
    for (const entry of this.entries()) {
      if (entry.stage !== "native") {
        continue;
      }
      if (this.pendingKind(entry.message.id) === "queue-owned") {
        this.checkpoint({ messageId: entry.message.id, stage: "native", queueOwned: true });
      } else if (!ctx.isIdle()) {
        this.checkpoint({ messageId: entry.message.id, stage: "native", queueOwned: false });
      } else {
        this.setStage(entry, "queued");
      }
    }
  }
  reset(): void {
    this.records = new InboundRecords();
    this.reconciledLeaf = null;
  }
  setStage(entry: PendingInboundMessage, stage: PendingInboundMessage["stage"]): void {
    if (entry.stage === stage) {
      return;
    }
    this.checkpoint({ messageId: entry.message.id, stage });
    this.records.store({ ...entry, stage });
  }
  remember(entry: InboundMessageEntry, stage: PendingInboundMessage["stage"]): void {
    const pending = this.get(entry.message.id);
    if (pending) {
      this.setStage(pending, stage);
      return;
    }
    const { from, message } = entry;
    const saved: PendingInboundMessage = { from, message, stage, receivedAt: Date.now() };
    this.checkpoint({ entry: saved });
    this.records.store(saved);
  }
  releaseNative(id: string): void {
    this.records.releaseNative(id);
  }
  markNative(id: string): void {
    this.records.markNative(id);
  }
  freshRuntime(): void {
    for (const entry of this.entries()) {
      this.setStage(entry, "queued");
    }
  }
  unconsumed(): readonly PendingInboundMessage[] {
    const result: PendingInboundMessage[] = [];
    for (const state of this.active.values()) {
      if (state.kind === "handoff") {
        result.push(state.entry);
      }
    }
    return result;
  }
  private restoreCheckpoint(
    records: InboundRecords,
    data: unknown,
    reload: boolean,
    explicitHandoffs: Set<string>,
  ): void {
    if (!isInboundCheckpoint(data) || data.sessionId !== this.lifecycle.currentSessionId) {
      return;
    }
    if ("entry" in data) {
      const { from, message, stage, receivedAt } = data.entry;
      if (!records.retired.has(message.id)) {
        records.store({ from, message, stage, receivedAt });
      }
      return;
    }
    if (data.stage === "discarded") {
      records.consume(data.messageId);
      return;
    }
    if (data.stage === "native" && data.queueOwned === false) {
      explicitHandoffs.add(data.messageId);
    }
    const pending = records.get(data.messageId);
    if (pending) {
      records.store({ ...pending, stage: data.stage });
      if (data.stage === "native") {
        if (data.queueOwned === false) {
          records.releaseNative(data.messageId);
        } else if (reload) {
          records.markNative(data.messageId);
        }
      }
    }
  }
  private restoreEntry(
    records: InboundRecords,
    item: SessionEntry,
    reload: boolean,
    explicitHandoffs: Set<string>,
  ): void {
    if (item.type === "custom_message") {
      const id = inboundIdFromCustomMessage(item);
      if (id !== undefined) {
        records.consume(id, readInboundEntry(item));
      }
    } else if (item.type === "custom" && item.customType === INBOUND_CHECKPOINT_TYPE) {
      this.restoreCheckpoint(records, item.data, reload, explicitHandoffs);
    }
  }
  *restore(
    ctx: ExtensionContext,
    generation: number,
    reload = false,
    signal?: AbortSignal,
  ): Generator<undefined | "yield", void> {
    const live = () => signal?.aborted !== true && this.lifecycle.live(ctx, generation) !== null;
    if (!live()) {
      return;
    }
    const next = new InboundRecords();
    const leaf = ctx.sessionManager.getLeafId();
    const explicitHandoffs = new Set<string>();
    let skipped = 0;
    let sliceStarted = performance.now();
    for (const metadata of getDeferredEntries(ctx.sessionManager)) {
      if (!this.isRelevant(metadata)) {
        // Cheap metadata filtering doesn't consume a delivery slot. Still let input
        // run on large scans that spend a full slice without finding a record.
        if ((++skipped & 1023) === 0 && performance.now() - sliceStarted >= 4) {
          yield "yield";
          if (!live()) {
            return;
          }
          sliceStarted = performance.now();
        }
        continue;
      }
      yield;
      if (!live()) {
        return;
      }
      this.restoreEntry(
        next,
        ctx.sessionManager.getEntry(metadata.id) ?? metadata,
        reload,
        explicitHandoffs,
      );
    }
    if (!live()) {
      return;
    }
    if (reload) {
      // Legacy native entries/checkpoints (queueOwned undefined) only survived a reload
      // upgrade from releases whose prepareReload demoted every non-queue-owned handoff to
      // "queued"; remaining legacy native entries were already queue-owned retained steers.
      for (const { entry } of next.active.values()) {
        if (entry.stage === "native" && !explicitHandoffs.has(entry.message.id)) {
          next.markNative(entry.message.id);
        }
      }
    }
    this.records = next;
    this.reconciledLeaf = leaf;
  }
  private isRelevant(entry: SessionEntry): boolean {
    return (
      (entry.type === "custom_message" &&
        ["intercom_message", "subagent-human-message"].includes(entry.customType)) ||
      (entry.type === "custom" && entry.customType === INBOUND_CHECKPOINT_TYPE)
    );
  }
  private recentEntries(
    ctx: ExtensionContext,
    fullScan: boolean,
    leaf: string | null,
  ): readonly SessionEntry[] {
    if (fullScan) {
      return getDeferredEntries(ctx.sessionManager);
    }
    if (leaf === this.reconciledLeaf) {
      return [];
    }
    const branch = getDeferredBranch(ctx.sessionManager);
    if (this.reconciledLeaf === null) {
      return branch;
    }
    const entries: SessionEntry[] = [];
    for (let i = branch.length - 1; i >= 0; i--) {
      const entry = branch[i];
      if (!entry) {
        continue;
      }
      if (entry.id === this.reconciledLeaf) {
        return entries;
      }
      entries.push(entry);
    }
    return getDeferredEntries(ctx.sessionManager);
  }
  reconcileConsumed(ctx: ExtensionContext, fullScan = false): void {
    const leaf = ctx.sessionManager.getLeafId();
    if (this.size > 0) {
      for (const metadata of this.recentEntries(ctx, fullScan, leaf)) {
        if (
          metadata.type !== "custom_message" ||
          !["intercom_message", "subagent-human-message"].includes(metadata.customType)
        ) {
          continue;
        }
        const id = inboundIdFromCustomMessage(metadata);
        if (id !== undefined) {
          this.consume(id);
        }
      }
    }
    this.reconciledLeaf = leaf;
  }
}
