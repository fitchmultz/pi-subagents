import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { isInboundEntry } from "./inbound-record.ts";
import type { SendResult } from "./broker/client.ts";
import type { IntercomTransport } from "./transport.ts";
import { resolveSendTarget } from "./outbound-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { formatAttachments } from "./message-format.ts";
import type { SendProgress } from "./tool-results.ts";
import {
  deliveryFailure,
  missingLocalTarget,
  sendCancelled,
  SEND_HINT,
  sendFailure,
} from "./outbound-results.ts";
import type { DeviceTarget, RemoteDevices } from "./devices.ts";
import { sendOptions, toolError, toolText } from "./tool-arguments.ts";

type Lifecycle = Readonly<Pick<IntercomLifecycle, "markActivity">>;
type Connection = Readonly<Pick<IntercomConnection, "syncStatus">>;
type Devices = Readonly<Pick<RemoteDevices, "address" | "destination" | "send">>;

interface Dispatch {
  readonly to: string;
  readonly target: string | DeviceTarget;
  readonly signal: AbortSignal | undefined;
}

interface OutboundOwners {
  readonly pi: ExtensionAPI;
  readonly lifecycle: Lifecycle;
  readonly connection: Connection;
  readonly devices: Devices;
}

/** Harness IDs, displayed prefixes and ordinary names overlap. Only a
 * received return address proves this is a reply. Keep that fact on reload. */
function destination(ctx: ExtensionContext, target: Dispatch["target"]): Dispatch["target"] {
  if (typeof target === "string") {
    return target;
  }
  const address = `${target.name}@${target.device}`.toLowerCase();
  const reply = getDeferredBranch(ctx.sessionManager).findLast(
    (entry) =>
      entry.type === "custom_message" &&
      entry.customType === "intercom_message" &&
      isInboundEntry(entry.details) &&
      entry.details.from.originPeer?.toLowerCase() === address,
  );
  return reply ? { ...target, exact: true } : target;
}

export class IntercomOutbound {
  private readonly owners: OutboundOwners;
  private readonly config: IntercomConfig;
  constructor(owners: OutboundOwners, config: IntercomConfig) {
    this.owners = owners;
    this.config = config;
  }
  private recordSent(
    to: string,
    options: Readonly<Record<string, unknown>>,
    result: SendResult,
  ): void {
    this.owners.pi.appendEntry("intercom_sent", {
      to,
      message: options,
      messageId: result.id,
      timestamp: Date.now(),
    });
  }
  destination(to: string): ReturnType<Devices["destination"]> {
    return this.owners.devices.destination(to);
  }
  private async confirm(
    params: IntercomToolParams,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    if (!this.config.confirmSend || !ctx.hasUI) {
      return true;
    }
    const attachmentText = formatAttachments(params.attachments ?? []);
    return await ctx.ui.confirm(
      "Send Message",
      `Send to "${params.to ?? ""}":\n\n${params.message ?? ""}${attachmentText}`,
      signal ? { signal } : undefined,
    );
  }
  private sent(to: string, params: IntercomToolParams, result: SendResult): ToolResultLike {
    this.owners.lifecycle.markActivity();
    this.recordSent(to, sendOptions(params), result);
    this.owners.connection.syncStatus();
    return toolText(
      result.queued === true
        ? `Message queued for ${to} (${result.reason ?? "queued"})`
        : `Message sent to ${to}${SEND_HINT}`,
      {
        messageId: result.id,
        accepted: result.accepted,
        delivered: result.delivered,
        queued: result.queued === true,
        reasonCode: result.queued === true ? "message_queued" : "message_accepted",
      },
    );
  }
  async send(
    active: IntercomTransport,
    params: IntercomToolParams,
    call: { readonly ctx: ExtensionContext; readonly signal: AbortSignal | undefined },
  ): Promise<ToolResultLike> {
    const to = params.to;
    if (to === undefined) {
      return toolError("Missing 'to' or 'message' parameter");
    }
    let target: Dispatch["target"] | null;
    try {
      call.signal?.throwIfAborted();
      target = await resolveSendTarget(active, this.owners.devices, to);
      call.signal?.throwIfAborted();
      if (target === null) {
        return missingLocalTarget(to);
      }
      if (target === active.sessionId) {
        return toolError("Cannot message the current session");
      }
      target = destination(call.ctx, target);
      if (!(await this.confirm(params, call.ctx, call.signal))) {
        return sendCancelled();
      }
    } catch (error) {
      return call.signal?.aborted === true
        ? sendCancelled()
        : sendFailure(error, { kind: "not-sent" });
    }
    return await this.dispatch(active, params, { to, target, signal: call.signal });
  }
  private async dispatch(
    active: IntercomTransport,
    params: IntercomToolParams,
    { to, target, signal }: Dispatch,
  ): Promise<ToolResultLike> {
    let progress: SendProgress = { kind: "not-sent" };
    try {
      const options = sendOptions(params);
      const local = typeof target === "string";
      if (signal?.aborted === true) {
        return sendCancelled();
      }
      progress = { kind: "unconfirmed" };
      const result = await (local
        ? active.send(target, options)
        : this.owners.devices.send(active, target, { options, signal }));
      progress = { kind: "acknowledged", result };
      if (!result.accepted) {
        return deliveryFailure(to, result);
      }
      return this.sent(to, params, result);
    } catch (error) {
      return sendFailure(error, progress);
    }
  }
}
