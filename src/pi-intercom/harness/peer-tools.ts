import type { RemoteDevices } from "../devices.ts";
import { listDeviceSessions } from "../inspection.ts";
import { normalizeLine } from "../message-format.ts";
import { executeSendBatch } from "../outbound-batch.ts";
import {
  deliveryFailure,
  formatSendReceipt,
  missingLocalTarget,
  sendFailure,
} from "../outbound-results.ts";
import { resolveSendTarget, type SendTarget, targetsSelf } from "../outbound-target.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { sendOptions, toolError, toolText, validateIntercomArguments } from "../tool-arguments.ts";
import { failureDetails, type SendProgress } from "../tool-results.ts";
import { executeLastTool } from "../tools.ts";
import type { IntercomTransport } from "../transport.ts";
import type { SendResult, SessionInfo } from "../types.ts";
import {
  formatBrokerStatus,
  formatSessionListSections,
  sessionsForScope,
  withReaderStatus,
} from "../ui/session-format.ts";
import { errorMessage } from "../validation.ts";

export interface ExternalToolPeer {
  readonly ensureConnected: () => Promise<IntercomTransport>;
  readonly devices: RemoteDevices;
  readonly wakeStatusNote: () => string;
  readonly queuedInboundCount: () => number;
  readonly setWorkingOn: (value: string | undefined) => void;
  readonly markActivity: () => void;
  readonly syncPresence: () => void;
  readonly senderInfo?: () => Pick<SessionInfo, "id" | "name" | "cwd" | "repoKey">;
}

async function executeList(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  const query = typeof params.to === "string" ? params.to : undefined;
  if (params.device !== undefined) {
    return await listDeviceSessions(
      peer.devices,
      params.device,
      {
        scope: params.scope,
        query,
        repoKey: peer.senderInfo?.().repoKey,
      },
      signal,
    );
  }
  try {
    const id = active.sessionId;
    if (id === null || id === "") {
      throw new Error("Current intercom session id is unavailable.");
    }
    const all = (await active.listSessions()).map(withReaderStatus);
    const view = { scope: params.scope, query, children: params.children };
    return toolText(formatSessionListSections(all, id, view), {
      sessionCount: sessionsForScope(all, id, params.scope ?? "all").length,
    });
  } catch (error) {
    return toolError(`Failed to list sessions: ${errorMessage(error)}`);
  }
}

async function executeStatus(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
): Promise<ToolResultLike> {
  try {
    const id = active.sessionId;
    if (id === null || id === "") {
      throw new Error("Current intercom session id is unavailable.");
    }
    const scope = params.scope ?? "all";
    const all = (await active.listSessions()).map(withReaderStatus);
    return toolText(
      [
        "**Intercom Status:**",
        "Connected: Yes",
        formatBrokerStatus(active),
        `Session ID: ${id}`,
        peer.wakeStatusNote(),
        `Queued inbound messages: ${peer.queuedInboundCount()}`,
        `Connected sessions in scope: ${sessionsForScope(all, id, scope).length}`,
        "",
        formatSessionListSections(all, id, { scope }),
      ].join("\n"),
    );
  } catch (error) {
    return toolError(`Failed to get status: ${errorMessage(error)}`);
  }
}

function executeClaim(peer: ExternalToolPeer, params: IntercomToolParams): ToolResultLike {
  const normalized = normalizeLine(params.message);
  peer.setWorkingOn(normalized);
  if (normalized === undefined) {
    return toolText("Cleared workingOn claim.", { workingOn: null });
  }
  return toolText(`Updated workingOn claim: ${normalized}`, { workingOn: normalized });
}

function sentResult(peer: ExternalToolPeer, to: string, result: SendResult): ToolResultLike {
  if (!result.accepted) {
    return deliveryFailure(to, result);
  }
  peer.markActivity();
  peer.syncPresence();
  return toolText(formatSendReceipt(to, result), {
    messageId: result.id,
    accepted: result.accepted,
    delivered: result.delivered,
    queued: result.queued === true,
    reasonCode: result.queued === true ? "message_queued" : "message_accepted",
  });
}

function cancelled(params: IntercomToolParams): ToolResultLike {
  if (params.action !== "send") {
    return toolError("Intercom call cancelled.");
  }
  return toolError(
    "Send cancelled. Message not sent.",
    failureDetails("not_sent", [], {
      deliveryUnknown: false,
      accepted: false,
      delivered: false,
    }),
  );
}

function sendError(
  error: unknown,
  progress: SendProgress,
  signal: AbortSignal | undefined,
  params: IntercomToolParams,
): ToolResultLike {
  if (progress.kind === "not-sent" && signal?.aborted === true) {
    return cancelled(params);
  }
  return sendFailure(error, progress);
}

async function dispatchExternalSend(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  target: SendTarget,
  call: { readonly params: IntercomToolParams; readonly signal: AbortSignal | undefined },
): Promise<SendResult> {
  const options = sendOptions(call.params);
  return target.kind === "local"
    ? await active.send(target, options)
    : await peer.devices.send(active, target, {
        options,
        signal: call.signal,
        from: peer.senderInfo?.(),
      });
}

async function executeSend(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  const to = params.to ?? "";
  if (typeof to !== "string") {
    return await executeSendBatch(to, {
      active,
      devices: peer.devices,
      options: sendOptions(params),
      signal,
      from: peer.senderInfo?.(),
      isReply: () => params.exact === true,
      accepted: (name, result) => sentResult(peer, name, result),
    });
  }
  let progress: SendProgress = { kind: "not-sent" };
  try {
    const target = await resolveSendTarget(active, peer.devices, to, () => params.exact === true);
    signal?.throwIfAborted();
    if (target === null) {
      return missingLocalTarget(to);
    }
    if (targetsSelf(target, active.sessionId)) {
      return toolError("Cannot message the current session");
    }
    progress = { kind: "unconfirmed" };
    const result = await dispatchExternalSend(peer, active, target, { params, signal });
    progress = { kind: "acknowledged", result };
    return sentResult(peer, to, result);
  } catch (error) {
    return sendError(error, progress, signal, params);
  }
}

export async function executeExternalIntercomTool(
  peer: ExternalToolPeer,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  const invalid = validateIntercomArguments(params);
  if (invalid) {
    return invalid;
  }
  let active: IntercomTransport;
  try {
    signal?.throwIfAborted();
    active = await peer.ensureConnected();
    signal?.throwIfAborted();
  } catch (error) {
    return signal?.aborted === true
      ? cancelled(params)
      : toolError(`Intercom not connected: ${errorMessage(error)}`);
  }
  switch (params.action) {
    case "list":
      return await executeList(peer, active, params, signal);
    case "status":
      return await executeStatus(peer, active, params);
    case "last":
      return await executeLastTool(active, peer.devices, params, signal);
    case "send":
      return await executeSend(peer, active, params, signal);
    case "claim":
      return executeClaim(peer, params);
  }
}
