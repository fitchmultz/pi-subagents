const MAX_SEEN_IDS = 512;
const MAX_QUEUED_INBOUND = 64;

interface QueuedInbound extends InboundQueueCallbacks {
  readonly id: string;
  readonly text: string;
}

export interface InboundQueueCallbacks {
  readonly onDrain?: (() => void) | undefined;
  readonly onEvict?: (() => void) | undefined;
}

export interface PendingInboundBatch {
  readonly text: string;
  readonly commit: () => void;
  readonly rollback: () => void;
}

export class InboundQueue {
  private readonly items: QueuedInbound[] = [];
  private readonly seen = new Map<string, string | undefined>();
  private outstanding = 0;

  get hasPending(): boolean {
    return this.items.length > 0 || this.outstanding > 0;
  }

  get length(): number {
    return this.items.length;
  }

  isReply(address: string): boolean {
    const normalized = address.toLowerCase();
    return this.seen.values().some((target) => target === normalized);
  }

  remember(messageId: string, replyAddress?: string): boolean {
    if (this.seen.has(messageId)) {
      return false;
    }
    this.seen.set(messageId, replyAddress?.toLowerCase());
    if (this.seen.size > MAX_SEEN_IDS) {
      const oldest = this.seen.keys().next().value;
      if (oldest !== undefined) {
        this.seen.delete(oldest);
      }
    }
    return true;
  }

  forget(messageId: string): void {
    this.seen.delete(messageId);
  }

  enqueue(id: string, text: string, callbacks?: InboundQueueCallbacks): void {
    if (this.items.length >= MAX_QUEUED_INBOUND) {
      const evicted = this.items.shift();
      if (evicted !== undefined) {
        this.seen.delete(evicted.id);
        evicted.onEvict?.();
      }
    }
    this.items.push({
      id,
      text,
      onDrain: callbacks?.onDrain,
      onEvict: callbacks?.onEvict,
    });
  }

  take(): PendingInboundBatch | undefined {
    if (this.items.length === 0) {
      return undefined;
    }
    const taken = this.items.splice(0, this.items.length);
    this.outstanding += 1;
    let settled = false;
    return {
      text: taken.map((item) => item.text).join("\n\n---\n\n"),
      commit: () => {
        if (settled) {
          return;
        }
        settled = true;
        this.outstanding -= 1;
        for (const item of taken) {
          item.onDrain?.();
        }
      },
      rollback: () => {
        if (settled) {
          return;
        }
        settled = true;
        this.outstanding -= 1;
        this.items.unshift(...taken);
        while (this.items.length > MAX_QUEUED_INBOUND) {
          const evicted = this.items.shift();
          if (evicted !== undefined) {
            this.seen.delete(evicted.id);
            evicted.onEvict?.();
          }
        }
      },
    };
  }

  clear(): void {
    const remaining = this.items.splice(0, this.items.length);
    for (const item of remaining) {
      this.seen.delete(item.id);
      item.onEvict?.();
    }
  }
}
