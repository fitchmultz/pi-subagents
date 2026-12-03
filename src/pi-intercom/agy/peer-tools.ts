import { resolveConnectedTarget } from "../connected-target.ts";
import { resolveSendTarget } from "../outbound-target.ts";
import type { RemoteDevices } from "../devices.ts";
import { normalizeLine } from "../message-format.ts";
import {
  deliveryFailure,
  missingLocalTarget,
  SEND_HINT,
  sendFailure,
} from "../outbound-results.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { sendOptions, toolError, toolText, validateIntercomArguments } from "../tool-arguments.ts";
import type { SendProgress } from "../tool-results.ts";
import type { IntercomTransport } from "../transport.ts";
import type { LastMessageResult, SendResult } from "../types.ts";
import {
  formatDeviceListings,
  formatSessionListSections,
  sessionsForScope,
} from "../ui/session-format.ts";
import { errorMessage, MAX_WORKING_ON_LENGTH } from "../validation.ts";

export interface AgyToolPeer {
  readonly ensureConnected: () => Promise<IntercomTransport>;
  readonly devices: RemoteDevices;
  readonly wakeReady: () => boolean;
  readonly queuedInboundCount: () => number;
  readonly setWorkingOn: (value: string | undefined) => void;
  readonly markActivity: () => void;
  readonly syncPresence: () => void;
}

function formatLastPage(
  result: Exclude<LastMessageResult, { readonly error: string }>,
): ToolResultLike {
  const identity = `${result.session.name ?? result.session.id} (${result.session.id})`;
  const page =
    result.entryId === null
      ? "No completed assistant response."
      : `Entry: ${result.entryId}\nCharacters (UTF-16): ${result.offset}–${result.offset + result.text.length} of ${result.totalLength}`;
  const failure =
    result.latestTurnError === undefined
      ? ""
      : `\nLatest turn failed (${result.latestTurnError.entryId}): ${result.latestTurnError.error}`;
  const next =
    result.nextOffset === undefined
      ? ""
      : `\nNext page: intercom(${JSON.stringify({ action: "last", to: result.session.id, entryId: result.entryId, offset: result.nextOffset })})`;
  return {
    content: [
      { type: "text", text: result.text },
      {
        type: "text",
        text: `Session: ${identity}\nStatus: ${result.session.status ?? "unknown"}${failure}\n${page}${next}`,
      },
    ],
    details: { ...result },
  };
}

async function executeList(
  peer: AgyToolPeer,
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
    const all = await active.listSessions();
    const view = { scope: params.scope, query: params.to, children: params.children };
    return toolText(formatSessionListSections(all, id, view), {
      sessionCount: sessionsForScope(all, id, params.scope ?? "all").length,
    });
  } catch (error) {
    return toolError(`Failed to list sessions: ${errorMessage(error)}`);
  }
}

async function executeStatus(
  peer: AgyToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
): Promise<ToolResultLike> {
  try {
    const id = active.sessionId;
    if (id === null || id === "") {
      throw new Error("Current intercom session id is unavailable.");
    }
    const scope = params.scope ?? "all";
    const all = await active.listSessions();
    const wakeNote = peer.wakeReady()
      ? "Idle wake: Ready (agentapi)"
      : "Idle wake: Pending first shell command (active-turn hook delivery active)";
    return toolText(
      [
        "**Intercom Status:**",
        "Connected: Yes",
        `Session ID: ${id}`,
        wakeNote,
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
  active: IntercomTransport,
  params: IntercomToolParams,
): Promise<ToolResultLike> {
  if (params.to === undefined || params.to === "") {
    return toolError("Missing 'to' parameter");
  }
  try {
    const target = (await resolveConnectedTarget(active, params.to)) ?? params.to;
    const result = await active.last(target, {
      entryId: params.entryId,
      offset: params.offset,
      limit: params.limit,
    });
    return "error" in result ? toolError(result.error) : formatLastPage(result);
  } catch (error) {
    return toolError(`Failed to read last response: ${errorMessage(error)}`);
  }
}

function executeClaim(peer: AgyToolPeer, params: IntercomToolParams): ToolResultLike {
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

function formatSentResult(peer: AgyToolPeer, to: string, result: SendResult): ToolResultLike {
  peer.markActivity();
  peer.syncPresence();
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

async function executeSend(
  peer: AgyToolPeer,
  active: IntercomTransport,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  const to = params.to ?? "";
  if (to === "" || (params.message ?? "") === "") {
    return toolError("Missing 'to' or 'message' parameter");
  }
  let progress: SendProgress = { kind: "not-sent" };
  try {
    const target = await resolveSendTarget(active, peer.devices, to);
    if (target === null) {
      return missingLocalTarget(to);
    }
    if (target === active.sessionId) {
      return toolError("Cannot message the current session");
    }
    const options = sendOptions(params);
    const local = typeof target === "string";
    progress = { kind: "unconfirmed" };
    const result = await (local
      ? active.send(target, options)
      : peer.devices.send(active, target, { options, signal }));
    progress = { kind: "acknowledged", result };
    if (!result.accepted) {
      return deliveryFailure(to, result);
    }
    return formatSentResult(peer, to, result);
  } catch (error) {
    return sendFailure(error, progress);
  }
}

export async function executeAgyIntercomTool(
  peer: AgyToolPeer,
  params: IntercomToolParams,
  signal: AbortSignal | undefined,
): Promise<ToolResultLike> {
  const invalid = validateIntercomArguments(params);
  if (invalid) {
    return invalid;
  }
  let active: IntercomTransport;
  try {
    active = await peer.ensureConnected();
  } catch (error) {
    return toolError(`Intercom not connected: ${errorMessage(error)}`);
  }
  switch (params.action) {
    case "list":
      return await executeList(peer, active, params, signal);
    case "status":
      return await executeStatus(peer, active, params);
    case "last":
      return await executeLast(active, params);
    case "send":
      return await executeSend(peer, active, params, signal);
    case "claim":
      return executeClaim(peer, params);
  }
}
