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
  private readonly seenIds = new Set<string>();
  private outstanding = 0;
  private clearEpoch = 0;

  get hasPending(): boolean {
    return this.items.length > 0 || this.outstanding > 0;
  }

  get length(): number {
    return this.items.length;
  }

  remember(messageId: string): boolean {
    if (this.seenIds.has(messageId)) {
      return false;
    }
    this.seenIds.add(messageId);
    if (this.seenIds.size > MAX_SEEN_IDS) {
      const oldest = this.seenIds.values().next().value;
      if (oldest !== undefined) {
        this.seenIds.delete(oldest);
      }
    }
    return true;
  }

  forget(messageId: string): void {
    this.seenIds.delete(messageId);
  }

  enqueue(id: string, text: string, callbacks?: InboundQueueCallbacks): void {
    if (this.items.length >= MAX_QUEUED_INBOUND) {
      const evicted = this.items.shift();
      if (evicted !== undefined) {
        this.seenIds.delete(evicted.id);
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
    const epoch = this.clearEpoch;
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
        if (this.clearEpoch !== epoch) {
          for (const item of taken) {
            this.seenIds.delete(item.id);
            item.onEvict?.();
          }
          return;
        }
        this.items.unshift(...taken);
        while (this.items.length > MAX_QUEUED_INBOUND) {
          const evicted = this.items.shift();
          if (evicted !== undefined) {
            this.seenIds.delete(evicted.id);
            evicted.onEvict?.();
          }
        }
      },
    };
  }

  clear(): void {
    this.clearEpoch += 1;
    const remaining = this.items.splice(0, this.items.length);
    for (const item of remaining) {
      this.seenIds.delete(item.id);
      item.onEvict?.();
    }
  }
}
