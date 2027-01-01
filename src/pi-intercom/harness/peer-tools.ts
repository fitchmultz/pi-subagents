import { COMPACT_PREVIEW_LINES } from "../../shared/compact-card-preview.ts";
import type { RemoteDevices } from "../devices.ts";
import { listDeviceSessions, readLocalRoster } from "../inspection.ts";
import { normalizeLine, previewText } from "../message-format.ts";
import { executeSendBatch } from "../outbound-batch.ts";
import {
  acceptedSendReceipt,
  deliveryFailure,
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
import { formatBrokerStatus } from "../ui/session-format.ts";
import { errorMessage, isUnknownArray } from "../validation.ts";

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
        firstMatch: params.firstMatch,
        repoKey: peer.senderInfo?.().repoKey,
      },
      signal,
    );
  }
  try {
    const view = { scope: params.scope, query, children: params.children };
    const { text, details } = await readLocalRoster(active, view, signal);
    return toolText(text, details);
  } catch (error) {
    return toolError(`Failed to list sessions: ${errorMessage(error)}`);
  }
}

async function executeStatus(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  try {
    const { id, text, details } = await readLocalRoster(active, { scope: params.scope }, signal);
    return toolText(
      [
        "**Intercom Status:**",
        "Connected: Yes",
        formatBrokerStatus(active),
        `Session ID: ${id}`,
        peer.wakeStatusNote(),
        `Queued inbound messages: ${peer.queuedInboundCount()}`,
        `Connected sessions in scope: ${details.sessionCount}`,
        "",
        text,
      ].join("\n"),
      details.recovery === undefined ? undefined : details,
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

function sentResult(
  peer: ExternalToolPeer,
  to: string,
  result: SendResult,
  recipient: string | undefined,
): ToolResultLike {
  if (!result.accepted) {
    return deliveryFailure(to, result);
  }
  peer.markActivity();
  peer.syncPresence();
  return acceptedSendReceipt(to, result, recipient, peer.devices);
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
) {
  const options = sendOptions(call.params);
  return target.kind === "local"
    ? { ...(await active.send(target, options, call.signal)), recipient: target.to }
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
      intent: { exact: params.exact },
      accepted: (name, result, recipient) => sentResult(peer, name, result, recipient),
    });
  }
  let progress: SendProgress = { kind: "not-sent" };
  try {
    const target = await resolveSendTarget(
      active,
      peer.devices,
      to,
      { exact: params.exact },
      signal,
    );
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
    return sentResult(peer, to, result, result.recipient);
  } catch (error) {
    return sendError(error, progress, signal, params);
  }
}

export async function executeExternalIntercomTool(
  peer: ExternalToolPeer,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
  onProgress?: ReportToolProgress,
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
      return await executeStatus(peer, active, params, signal);
    case "last":
      return await executeLastTool(
        active,
        peer.devices,
        params,
        signal,
        onProgress === undefined ? undefined : (result) => reportLastPreview(result, onProgress),
      );
    case "send":
      return await executeSend(peer, active, params, signal);
    case "claim":
      return executeClaim(peer, params);
  }
}

export interface ToolProgress {
  readonly progress: number;
  readonly message: string;
}

export type ReportToolProgress = (update: ToolProgress) => void;

function reportLastPreview(result: ToolResultLike, report: ReportToolProgress): void {
  const rows = result.details?.["results"];
  const text = result.content[0]?.text;
  if (isUnknownArray(rows) && text !== undefined) {
    // Reuse the native compact preview: counts and the latest row, never the whole snapshot.
    const message = text
      .split("\n", COMPACT_PREVIEW_LINES)
      .map((line) => previewText(line) ?? "")
      .join("\n")
      .trimEnd();
    report({ progress: rows.length, message });
  }
}
