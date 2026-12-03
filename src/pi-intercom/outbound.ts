import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SendResult } from "./broker/client.ts";
import type { IntercomTransport } from "./transport.ts";
import { resolveSendTarget } from "./outbound-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { formatAttachments } from "./message-format.ts";
import type { SendProgress } from "./tool-results.ts";
import { deliveryFailure, missingLocalTarget, SEND_HINT, sendFailure } from "./outbound-results.ts";
import type { RemoteDevices } from "./devices.ts";
import { sendOptions, toolError, toolText } from "./tool-arguments.ts";

type Lifecycle = Readonly<Pick<IntercomLifecycle, "markActivity">>;
type Connection = Readonly<Pick<IntercomConnection, "syncStatus">>;
type Devices = Readonly<Pick<RemoteDevices, "address" | "send">>;

interface OutboundOwners {
  readonly pi: ExtensionAPI;
  readonly lifecycle: Lifecycle;
  readonly connection: Connection;
  readonly devices: Devices;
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
  private messageTarget(params: IntercomToolParams): string | undefined {
    if ((params.to ?? "") === "" || (params.message ?? "") === "") {
      return;
    }
    return params.to;
  }
  private async confirm(params: IntercomToolParams, ctx: ExtensionContext): Promise<boolean> {
    if (!this.config.confirmSend || !ctx.hasUI) {
      return true;
    }
    const attachmentText = formatAttachments(params.attachments ?? []);
    return await ctx.ui.confirm(
      "Send Message",
      `Send to "${params.to ?? ""}":\n\n${params.message ?? ""}${attachmentText}`,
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
    const to = this.messageTarget(params);
    if (to === undefined) {
      return toolError("Missing 'to' or 'message' parameter");
    }
    let progress: SendProgress = { kind: "not-sent" };
    try {
      const target = await resolveSendTarget(active, this.owners.devices, to);
      if (target === null) {
        return missingLocalTarget(to);
      }
      if (target === active.sessionId) {
        return toolError("Cannot message the current session");
      }
      if (!(await this.confirm(params, call.ctx))) {
        return toolText("Message cancelled by user");
      }
      const options = sendOptions(params);
      const local = typeof target === "string";
      progress = { kind: "unconfirmed" };
      const result = await (local
        ? active.send(target, options)
        : this.owners.devices.send(active, target, { options, signal: call.signal }));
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
