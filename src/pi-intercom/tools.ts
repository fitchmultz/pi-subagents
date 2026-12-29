import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomTransport } from "./transport.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomOutbound } from "./outbound.ts";
import type { IntercomInspection } from "./inspection.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { sendCancelled } from "./outbound-results.ts";
import {
  remoteLastError,
  validateIntercomArguments,
  toolError,
  toolText,
} from "./tool-arguments.ts";
import { normalizeLine } from "./message-format.ts";
import { errorMessage, MAX_WORKING_ON_LENGTH } from "./validation.ts";
import type { LastMessageResult, SessionInfo } from "./types.ts";

export function withReaderStatus(peer: SessionInfo): SessionInfo {
  return peer.lastReader === false
    ? { ...peer, status: [peer.status, "no last reader"].filter(Boolean).join(", ") }
    : peer;
}

/** Render availability without rewriting the status stored in presence or used for routing. */
function listingView(active: IntercomTransport): IntercomTransport {
  return {
    sessionId: active.sessionId,
    brokerVersion: active.brokerVersion,
    brokerCommit: active.brokerCommit,
    brokerRoot: active.brokerRoot,
    send: active.send.bind(active),
    last: active.last.bind(active),
    isConnected: active.isConnected.bind(active),
    updatePresence: active.updatePresence.bind(active),
    async listSessions() {
      return (await active.listSessions()).map(withReaderStatus);
    },
  };
}

export function formatLastPage(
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
      : `\nNext page: intercom(${JSON.stringify({ action: "last", to: result.session.id, entryId: result.entryId, offset: result.nextOffset, ...(limit !== undefined ? { limit } : {}) })})`;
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

function cancelledSend(params: IntercomToolParams, signal?: AbortSignal): boolean {
  return params.action === "send" && signal?.aborted === true;
}

interface ToolOwners {
  readonly connection: Readonly<
    Pick<
      IntercomConnection,
      "ensure" | "setWorkingOn" | "syncGitContextIfCwdChanged" | "syncIdentity"
    >
  >;
  readonly outbound: Readonly<Pick<IntercomOutbound, "destination" | "send">>;
  readonly inspection: Readonly<Pick<IntercomInspection, "list" | "listDevices" | "status">>;
}
export class IntercomTools {
  private readonly owners: ToolOwners;
  constructor(owners: ToolOwners) {
    this.owners = owners;
  }
  private claim(params: IntercomToolParams): ToolResultLike {
    const normalized = normalizeLine(params.message);
    if (normalized !== undefined && normalized.length > MAX_WORKING_ON_LENGTH) {
      return toolError(`Shorten the claim to ${MAX_WORKING_ON_LENGTH} UTF-16 code units or fewer.`);
    }
    this.owners.connection.setWorkingOn(normalized);
    if (normalized === undefined) {
      return toolText("Cleared workingOn claim.", { workingOn: null });
    }
    return toolText(`Updated workingOn claim: ${normalized}`, { workingOn: normalized });
  }
  private async list(
    active: IntercomTransport,
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    if (params.device !== undefined) {
      return await this.owners.inspection.listDevices(params.device, params.to, signal);
    }
    return await this.owners.inspection.list(listingView(active), {
      scope: params.scope,
      query: params.to,
      children: params.children,
    });
  }
  private async last(
    active: IntercomTransport,
    params: IntercomToolParams,
  ): Promise<ToolResultLike> {
    if (params.to === undefined) {
      return toolError("Missing 'to' parameter");
    }
    try {
      const address = this.owners.outbound.destination(params.to);
      if (address?.kind === "remote") {
        return remoteLastError(address, params);
      }
      const name = address?.name ?? params.to;
      const target = (await resolveConnectedTarget(active, name, address?.suffix)) ?? name;
      const result = await active.last(target, {
        entryId: params.entryId,
        offset: params.offset,
        limit: params.limit,
      });
      if ("error" in result) {
        return toolError(result.error);
      }
      return formatLastPage(result, params.offset, params.limit);
    } catch (error) {
      return toolError(`Failed to read last response: ${errorMessage(error)}`);
    }
  }
  async execute(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
  ): Promise<ToolResultLike> {
    const invalid = validateIntercomArguments(params);
    if (invalid) {
      return invalid;
    }
    if (cancelledSend(params, signal)) {
      return sendCancelled();
    }
    let active: IntercomTransport;
    try {
      active = await this.owners.connection.ensure();
    } catch (error) {
      return toolError(`Intercom not connected: ${errorMessage(error)}`);
    }
    await this.owners.connection.syncGitContextIfCwdChanged(ctx);
    this.owners.connection.syncIdentity(ctx.sessionManager.getSessionId());

    switch (params.action) {
      case "list":
        return await this.list(active, params, signal);
      case "status":
        return await this.owners.inspection.status(listingView(active), params.scope ?? "all", ctx);
      case "last":
        return await this.last(active, params);
      case "send":
        return await this.owners.outbound.send(active, params, { ctx, signal });
      case "claim":
        return this.claim(params);
    }
  }
}
