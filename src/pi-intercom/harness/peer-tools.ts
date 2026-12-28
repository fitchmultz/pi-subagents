import { resolveConnectedTarget } from "../connected-target.ts";
import type { RemoteDevices } from "../devices.ts";
import { normalizeLine } from "../message-format.ts";
import {
  deliveryFailure,
  formatSendReceipt,
  missingLocalTarget,
  sendFailure,
} from "../outbound-results.ts";
import { resolveSendTarget, type SendTarget, targetsSelf } from "../outbound-target.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import {
  remoteLastError,
  sendOptions,
  toolError,
  toolText,
  validateIntercomArguments,
} from "../tool-arguments.ts";
import { failureDetails, type SendProgress } from "../tool-results.ts";
import type { IntercomTransport } from "../transport.ts";
import type { LastMessageResult, SendResult, SessionInfo } from "../types.ts";
import {
  formatBrokerStatus,
  formatDeviceListings,
  formatSessionListSections,
  sessionsForScope,
} from "../ui/session-format.ts";
import { errorMessage, MAX_WORKING_ON_LENGTH } from "../validation.ts";

export interface ExternalToolPeer {
  readonly ensureConnected: () => Promise<IntercomTransport>;
  readonly devices: RemoteDevices;
  readonly wakeStatusNote: () => string;
  readonly queuedInboundCount: () => number;
  readonly setWorkingOn: (value: string | undefined) => void;
  readonly markActivity: () => void;
  readonly syncPresence: () => void;
  readonly senderInfo?: () => Pick<SessionInfo, "id" | "name" | "cwd">;
}

function withReaderStatus(peer: SessionInfo): SessionInfo {
  return peer.lastReader === false
    ? { ...peer, status: [peer.status, "no last reader"].filter(Boolean).join(", ") }
    : peer;
}

function formatLastPage(
  result: Exclude<LastMessageResult, { readonly error: string }>,
  requested = 0,
  limit?: number,
): ToolResultLike {
  const identity = `${result.session.name ?? result.session.id} (${result.session.id})`;
  const page =
    result.entryId === null
      ? "No completed assistant response."
      : `Entry: ${result.entryId}\nCharacters (UTF-16): ${result.offset}–${result.offset + result.text.length} of ${result.totalLength}`;
  const end =
    requested > result.totalLength
      ? `\nOffset ${requested} is past the end; valid offsets: 0–${result.totalLength} (UTF-16 code units).`
      : "";
  const failure =
    result.latestTurnError === undefined
      ? ""
      : `\nLatest turn failed (${result.latestTurnError.entryId}): ${result.latestTurnError.error}`;
  const next =
    result.nextOffset === undefined
      ? ""
      : `\nNext page: intercom(${JSON.stringify({
          action: "last",
          to: result.session.id,
          entryId: result.entryId,
          offset: result.nextOffset,
          ...(limit === undefined ? {} : { limit }),
        })})`;
  return {
    content: [
      { type: "text", text: result.text },
      {
        type: "text",
        text: `Session: ${identity}\nStatus: ${result.session.status ?? "unknown"}${failure}\n${page}${end}${next}`,
      },
    ],
    details: { ...result },
  };
}

async function executeList(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  if (params.device !== undefined) {
    const result = await peer.devices.list(params.device, signal);
    if ("refusal" in result) {
      return toolError(result.refusal);
    }
    return toolText(formatDeviceListings(result.listings, params.to), {
      sessionCount: result.listings.reduce(
        (count, listing) => count + ("sessions" in listing ? listing.sessions.length : 0),
        0,
      ),
    });
  }
  try {
    const id = active.sessionId;
    if (id === null || id === "") {
      throw new Error("Current intercom session id is unavailable.");
    }
    const all = (await active.listSessions()).map(withReaderStatus);
    const view = { scope: params.scope, query: params.to, children: params.children };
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

async function executeLast(
  peer: ExternalToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  if (params.to === undefined || params.to === "") {
    return toolError("Missing 'to' parameter");
  }
  try {
    const address = peer.devices.destination(params.to);
    if (address?.kind === "remote") {
      return remoteLastError(address, params);
    }
    const { name, suffix } = address ?? { name: params.to, suffix: "" };
    const target = (await resolveConnectedTarget(active, name, suffix)) ?? name;
    signal?.throwIfAborted();
    const result = await active.last(target, {
      entryId: params.entryId,
      offset: params.offset,
      limit: params.limit,
    });
    return "error" in result
      ? toolError(result.error)
      : formatLastPage(result, params.offset, params.limit);
  } catch (error) {
    return toolError(`Failed to read last response: ${errorMessage(error)}`);
  }
}

function executeClaim(peer: ExternalToolPeer, params: IntercomToolParams): ToolResultLike {
  const normalized = normalizeLine(params.message);
  if (normalized !== undefined && normalized.length > MAX_WORKING_ON_LENGTH) {
    return toolError(`Shorten the claim to ${MAX_WORKING_ON_LENGTH} UTF-16 code units or fewer.`);
  }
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
      return await executeLast(peer, active, params, signal);
    case "send":
      return await executeSend(peer, active, params, signal);
    case "claim":
      return executeClaim(peer, params);
  }
}
