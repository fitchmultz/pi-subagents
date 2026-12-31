import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import type { InboundJournal } from "./inbound-journal.ts";
import type { SendResult } from "./broker/client.ts";
import type { IntercomTransport } from "./transport.ts";
import { resolveSendTarget, type SendTarget, targetsSelf } from "./outbound-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomConfig } from "./config.ts";
import type { IntercomLifecycle } from "./lifecycle.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { formatAttachments } from "./message-format.ts";
import type { SendProgress } from "./tool-results.ts";
import { executeSendBatch } from "./outbound-batch.ts";
import {
  deliveryFailure,
  formatSendReceipt,
  missingLocalTarget,
  sendCancelled,
  sendFailure,
} from "./outbound-results.ts";
import type { RemoteDevices } from "./devices.ts";
import { sendOptions, toolError, toolText } from "./tool-arguments.ts";
import type { BackgroundReporter } from "../shared/background-reporting.ts";
import { errorMessage } from "./validation.ts";

type Lifecycle = Readonly<
  Pick<IntercomLifecycle, "currentCwd" | "gitContext" | "identity" | "markActivity">
>;
type Connection = Readonly<Pick<IntercomConnection, "syncStatus">>;
type Devices = Readonly<
  Pick<RemoteDevices, "address" | "destination" | "resolveBatch" | "send" | "sendBatch">
>;

interface Dispatch {
  readonly to: string;
  readonly target: SendTarget;
  readonly ctx: ExtensionContext;
  readonly signal: AbortSignal | undefined;
}

interface OutboundOwners {
  readonly pi: ExtensionAPI;
  readonly lifecycle: Lifecycle;
  readonly connection: Connection;
  readonly devices: Devices;
  readonly journal: Pick<InboundJournal, "isReply">;
  readonly reporter: BackgroundReporter;
}

export class IntercomOutbound {
  private readonly owners: OutboundOwners;
  private readonly config: IntercomConfig;
  constructor(owners: OutboundOwners, config: IntercomConfig) {
    this.owners = owners;
    this.config = config;
  }
  private recordStart(ctx: ExtensionContext, requestId: string): void {
    const { device } = this.config;
    this.owners.pi.appendEntry("intercom_send_start", {
      requestId,
      sessionId: ctx.sessionManager.getSessionId(),
      ...(device === undefined ? {} : { device }),
    });
  }
  private async confirm(
    params: IntercomToolParams,
    ctx: ExtensionContext,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const attachmentText = formatAttachments(params.attachments ?? []);
    const to = params.to;
    const recipients = typeof to === "string" || to === undefined ? (to ?? "") : to.join('", "');
    return await ctx.ui.confirm(
      "Send Message",
      `Send to "${recipients}":\n\n${params.message ?? ""}${attachmentText}`,
      signal ? { signal } : undefined,
    );
  }
  private async pinForConfirmation(
    target: SendTarget,
    signal: AbortSignal | undefined,
  ): Promise<SendTarget | null> {
    if (target.kind === "local") {
      return target.exact === true ? target : null;
    }
    const [resolved] = await this.owners.devices.resolveBatch([target], signal);
    if (resolved === undefined) {
      throw new Error("No target resolution returned.");
    }
    if (!resolved.ok) {
      throw resolved.error instanceof Error
        ? resolved.error
        : new Error(errorMessage(resolved.error));
    }
    return resolved.value;
  }
  private sent(
    to: string,
    recipient: string | undefined,
    options: ReturnType<typeof sendOptions>,
    result: SendResult,
    requestId: string,
  ): ToolResultLike {
    const address = this.owners.devices.destination(to);
    const requested =
      address?.kind === "remote"
        ? `${address.name}@${address.device}`
        : (address?.name ?? to.trim());
    const resolved = recipient === undefined ? {} : { recipient };
    const receipt = formatSendReceipt(to, result, recipient === requested ? undefined : recipient);
    const outcome = toolText(receipt, {
      messageId: result.id,
      accepted: result.accepted,
      delivered: result.delivered,
      queued: result.queued === true,
      reasonCode: result.queued === true ? "message_queued" : "message_accepted",
      ...resolved,
    });
    const { lifecycle, connection, reporter } = this.owners;
    try {
      this.owners.pi.appendEntry("intercom_sent", {
        to,
        message: options,
        messageId: result.id,
        timestamp: Date.now(),
        requestId,
        ...resolved,
      });
    } catch (error) {
      reporter.report(
        undefined,
        `Intercom couldn't record the send: ${errorMessage(error)}`,
        "warning",
      );
    }
    try {
      lifecycle.markActivity();
      connection.syncStatus();
    } catch (error) {
      reporter.report(
        undefined,
        `Intercom couldn't update send status: ${errorMessage(error)}`,
        "warning",
      );
    }
    return outcome;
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
    if (typeof to !== "string") {
      return await this.sendBatch(active, to, params, call);
    }
    let target: Dispatch["target"] | null;
    try {
      call.signal?.throwIfAborted();
      target = await resolveSendTarget(active, this.owners.devices, to, (address) =>
        this.owners.journal.isReply(call.ctx, address),
      );
      call.signal?.throwIfAborted();
      if (target === null) {
        return missingLocalTarget(to);
      }
      if (targetsSelf(target, active.sessionId)) {
        return toolError("Cannot message the current session");
      }
      if (this.config.confirmSend && call.ctx.hasUI) {
        target = await this.pinForConfirmation(target, call.signal);
        if (target === null) {
          return missingLocalTarget(to);
        }
        call.signal?.throwIfAborted();
        if (!(await this.confirm(params, call.ctx, call.signal))) {
          return sendCancelled();
        }
      }
    } catch (error) {
      return call.signal?.aborted === true
        ? sendCancelled()
        : sendFailure(error, { kind: "not-sent" });
    }
    return await this.dispatch(active, params, { to, target, ctx: call.ctx, signal: call.signal });
  }
  private async sendBatch(
    active: IntercomTransport,
    targets: readonly string[],
    params: IntercomToolParams,
    { ctx, signal }: { readonly ctx: ExtensionContext; readonly signal: AbortSignal | undefined },
  ): Promise<ToolResultLike> {
    const options = sendOptions(params);
    const requestId = randomUUID();
    const confirm = async (sendable: readonly string[]) => {
      try {
        signal?.throwIfAborted();
        return (await this.confirm({ ...params, to: sendable }, ctx, signal))
          ? undefined
          : sendCancelled();
      } catch (error) {
        return signal?.aborted === true
          ? sendCancelled()
          : sendFailure(error, { kind: "not-sent" });
      }
    };
    return await executeSendBatch(targets, {
      active,
      devices: this.owners.devices,
      options,
      signal,
      from: this.senderInfo(active, ctx),
      isReply: (to) => this.owners.journal.isReply(ctx, to),
      accepted: (to, result, recipient) => this.sent(to, recipient, options, result, requestId),
      confirm: this.config.confirmSend && ctx.hasUI ? confirm : undefined,
      begin: () => {
        signal?.throwIfAborted();
        this.recordStart(ctx, requestId);
      },
    });
  }
  private senderInfo(active: IntercomTransport, ctx: ExtensionContext) {
    if (active.sessionId === null) {
      return;
    }
    const { name } = this.owners.lifecycle.identity(ctx.sessionManager.getSessionId());
    const cwd = this.owners.lifecycle.gitContext?.cwd ?? this.owners.lifecycle.currentCwd(ctx);
    return { id: active.sessionId, ...(name !== undefined ? { name } : {}), cwd };
  }
  private async dispatch(
    active: IntercomTransport,
    params: IntercomToolParams,
    { to, target, ctx, signal }: Dispatch,
  ): Promise<ToolResultLike> {
    const options = sendOptions(params);
    let progress: SendProgress = { kind: "not-sent" };
    try {
      if (signal?.aborted === true) {
        return sendCancelled();
      }
      const from = target.kind === "remote" ? this.senderInfo(active, ctx) : undefined;
      const requestId = randomUUID();
      this.recordStart(ctx, requestId);
      progress = { kind: "unconfirmed" };
      const result =
        target.kind === "local"
          ? { ...(await active.send({ ...target, exact: true }, options)), recipient: target.to }
          : await this.owners.devices.send(active, target, { options, signal, from });
      progress = { kind: "acknowledged", result };
      return result.accepted
        ? this.sent(to, result.recipient, options, result, requestId)
        : deliveryFailure(to, result);
    } catch (error) {
      return sendFailure(error, progress);
    }
  }
}
