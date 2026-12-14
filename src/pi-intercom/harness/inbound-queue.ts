const MAX_SEEN_IDS = 512;
const MAX_QUEUED_INBOUND = 64;

interface QueuedInbound {
  readonly id: string;
  readonly text: string;
  readonly wake: boolean;
  readonly onDrain?: (() => void) | undefined;
  readonly onEvict?: (() => void) | undefined;
}

export interface InboundQueueCallbacks {
  readonly wake?: boolean | undefined;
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

  get length(): number {
    return this.items.length;
  }

  hasWaking(): boolean {
    return this.items.some((item) => item.wake);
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
      wake: callbacks?.wake !== false,
      onDrain: callbacks?.onDrain,
      onEvict: callbacks?.onEvict,
    });
  }

  take(
    options: { readonly requireWake?: boolean | undefined } = {},
  ): PendingInboundBatch | undefined {
    if (this.items.length === 0) {
      return undefined;
    }
    if (options.requireWake === true && !this.hasWaking()) {
      return undefined;
    }
    const taken = this.items.splice(0, this.items.length);
    let settled = false;
    return {
      text: taken.map((item) => item.text).join("\n\n---\n\n"),
      commit: () => {
        if (settled) {
          return;
        }
        settled = true;
        for (const item of taken) {
          item.onDrain?.();
        }
      },
      rollback: () => {
        if (settled) {
          return;
        }
        settled = true;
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

  drain(options: { readonly requireWake?: boolean | undefined } = {}): string | undefined {
    const batch = this.take(options);
    if (!batch) {
      return undefined;
    }
    batch.commit();
    return batch.text;
  }

  clear(): void {
    const remaining = this.items.splice(0, this.items.length);
    for (const item of remaining) {
      this.seenIds.delete(item.id);
      item.onEvict?.();
    }
  }
}
