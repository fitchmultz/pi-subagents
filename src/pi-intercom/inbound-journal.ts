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

export class InboundJournal {
  private readonly active = new Map<string, ActiveMessageState>();
  private readonly retired = new Map<string, string | undefined>();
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
        request.version === 1 && isReceiptQuery(request)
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
  queued(): readonly PendingInboundMessage[] {
    const result: PendingInboundMessage[] = [];
    for (const state of this.active.values()) {
      if (state.kind === "queued") {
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
      : !this.active.has(id) && !this.retired.has(id);
  }
  checkpoint(update: InboundCheckpoint): void {
    const sessionId = this.lifecycle.currentSessionId;
    if (sessionId !== null) {
      this.pi.appendEntry(INBOUND_CHECKPOINT_TYPE, { sessionId, ...update });
    }
  }
  consume(id: string, entry: InboundMessageEntry | undefined = this.get(id)): void {
    this.active.delete(id);
    this.retired.set(id, entry ? replyAddress(entry.from)?.toLowerCase() : this.retired.get(id));
  }
  /** Only an address received on this branch proves that a name or prefix is a reply. */
  isReply(ctx: ExtensionContext, address: string): boolean {
    const normalized = address.toLowerCase();
    if (!this.retired.values().some((target) => target === normalized)) {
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
    this.active.clear();
    this.retired.clear();
    this.reconciledLeaf = null;
  }
  keep(entry: PendingInboundMessage): void {
    this.store(entry);
  }
  private store(entry: PendingInboundMessage): void {
    this.retired.delete(entry.message.id);
    if (entry.stage === "queued") {
      this.active.set(entry.message.id, {
        kind: "queued",
        entry: { ...entry, stage: "queued" },
      });
      return;
    }
    this.active.set(entry.message.id, {
      kind: this.active.get(entry.message.id)?.kind === "queue-owned" ? "queue-owned" : "handoff",
      entry: { ...entry, stage: "native" },
    });
  }
  setStage(entry: PendingInboundMessage, stage: PendingInboundMessage["stage"]): void {
    if (entry.stage === stage) {
      return;
    }
    this.store({ ...entry, stage });
    this.checkpoint({ messageId: entry.message.id, stage });
  }
  remember(entry: InboundMessageEntry, stage: PendingInboundMessage["stage"]): void {
    const pending = this.get(entry.message.id);
    if (pending) {
      this.setStage(pending, stage);
      return;
    }
    const { from, message } = entry;
    const saved: PendingInboundMessage = { from, message, stage, receivedAt: Date.now() };
    this.keep(saved);
    this.checkpoint({ entry: saved });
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
  private restoreCheckpoint(data: unknown, reload: boolean, explicitHandoffs: Set<string>): void {
    if (!isInboundCheckpoint(data) || data.sessionId !== this.lifecycle.currentSessionId) {
      return;
    }
    if ("entry" in data) {
      const { from, message, stage, receivedAt } = data.entry;
      if (!this.retired.has(message.id)) {
        this.keep({ from, message, stage, receivedAt });
      }
      return;
    }
    if (data.stage === "discarded") {
      this.consume(data.messageId);
      return;
    }
    if (data.stage === "native" && data.queueOwned === false) {
      explicitHandoffs.add(data.messageId);
    }
    const pending = this.get(data.messageId);
    if (pending) {
      this.store({ ...pending, stage: data.stage });
      if (data.stage === "native") {
        if (data.queueOwned === false) {
          this.releaseNative(data.messageId);
        } else if (reload) {
          this.markNative(data.messageId);
        }
      }
    }
  }
  private restoreEntry(item: SessionEntry, reload: boolean, explicitHandoffs: Set<string>): void {
    if (item.type === "custom_message") {
      const id = inboundIdFromCustomMessage(item);
      if (id !== undefined) {
        this.consume(id, readInboundEntry(item));
      }
    } else if (item.type === "custom" && item.customType === INBOUND_CHECKPOINT_TYPE) {
      this.restoreCheckpoint(item.data, reload, explicitHandoffs);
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
    this.retired.clear();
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
      for (const entry of this.entries()) {
        if (entry.stage === "native" && !explicitHandoffs.has(entry.message.id)) {
          this.markNative(entry.message.id);
        }
      }
    }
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
      return [...branch].reverse();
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
