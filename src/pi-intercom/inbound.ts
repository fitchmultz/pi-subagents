import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { InboundDeliveryOwner } from "./inbound-delivery.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import type { IntercomConnection } from "./connection.ts";
import type { InboundMessageEntry } from "./runtime-types.ts";
import type { Message, SessionInfo } from "./types.ts";
import { formatAttachments } from "./message-format.ts";

type Lifecycle = Readonly<
  Pick<IntercomLifecycle, "accepts" | "generation" | "deliveryMode" | "live" | "markActivity">
>;
type InboundDeliveryHandle = Readonly<
  Pick<InboundDeliveryOwner, "batching" | "queue" | "restoring" | "send">
>;
type Connection = Readonly<Pick<IntercomConnection, "syncStatus">>;

interface InboundOwners {
  readonly delivery: InboundDeliveryHandle;
  readonly journal: Readonly<Pick<InboundJournal, "owns">>;
  readonly connection: Connection;
}
/** Validates origin and chooses admission; state/resources remain in their owners. */
export class IntercomInbound {
  private readonly lifecycle: Lifecycle;
  private readonly owners: InboundOwners;
  constructor(lifecycle: Lifecycle, owners: InboundOwners) {
    this.lifecycle = lifecycle;
    this.owners = owners;
  }
  private entry(from: SessionInfo, message: Message): InboundMessageEntry {
    const attachments = message.content.attachments;
    return {
      from,
      message,
      bodyText: `${message.content.text}${attachments !== undefined && attachments.length > 0 ? formatAttachments(attachments) : ""}`,
    };
  }
  private admit(entry: InboundMessageEntry, live: ExtensionContext, generation: number): void {
    const active = this.lifecycle.live(live, generation);
    if (!active) {
      return;
    }
    const mode = this.lifecycle.deliveryMode(active);
    if (this.owners.delivery.batching || mode === "queue") {
      this.owners.delivery.queue(entry);
      return;
    }
    this.owners.delivery.send(entry, mode, generation);
  }
  /** Counted synchronously so a parking fence observes frames received before its ack. */
  receiving = 0;
  async receive(ctx: ExtensionContext, from: SessionInfo, input: Message): Promise<void> {
    this.receiving++;
    try {
      await this.receiveCounted(ctx, from, input);
    } finally {
      this.receiving--;
    }
  }
  private async receiveCounted(
    ctx: ExtensionContext,
    from: SessionInfo,
    input: Message,
  ): Promise<void> {
    const generation = this.lifecycle.generation;
    const restore = this.owners.delivery.restoring;
    if (restore) {
      await restore;
    }
    const live = this.lifecycle.live(ctx, generation);
    if (!live) {
      return;
    }
    if (input.guard && !this.lifecycle.accepts(input.guard)) {
      return;
    }
    // Peer metadata never grants user authority.
    const message = input.human ? { ...input, human: undefined } : input;
    const entry = this.entry(from, message);
    if (!this.owners.journal.owns(entry)) {
      return;
    }
    this.lifecycle.markActivity();
    this.owners.connection.syncStatus();
    this.admit(entry, live, generation);
  }
}
