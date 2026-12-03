import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomTransport } from "./transport.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { IntercomOutbound } from "./outbound.ts";
import type { IntercomInspection } from "./inspection.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { validateIntercomArguments, toolError, toolText } from "./tool-arguments.ts";
import { normalizeLine } from "./message-format.ts";
import { errorMessage, MAX_WORKING_ON_LENGTH } from "./validation.ts";
import type { LastMessageResult } from "./types.ts";

function lastPage(result: Exclude<LastMessageResult, { readonly error: string }>): ToolResultLike {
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

interface ToolOwners {
  readonly connection: Readonly<
    Pick<
      IntercomConnection,
      "ensure" | "setWorkingOn" | "syncGitContextIfCwdChanged" | "syncIdentity"
    >
  >;
  readonly outbound: Readonly<Pick<IntercomOutbound, "send" | "ask" | "reply">>;
  readonly inspection: Readonly<
    Pick<IntercomInspection, "list" | "listDevices" | "status" | "pending">
  >;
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
    return await this.owners.inspection.list(active, {
      scope: params.scope,
      query: params.to,
      children: params.children,
    });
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
    let active: IntercomTransport;
    try {
      active = await this.owners.connection.ensure();
    } catch (error) {
      return toolError(`Intercom not connected: ${errorMessage(error)}`);
    }
    await this.owners.connection.syncGitContextIfCwdChanged(ctx);
    this.owners.connection.syncIdentity(ctx.sessionManager.getSessionId());
    const scope = params.scope ?? "all";
    switch (params.action) {
      case "list":
        return await this.list(active, params, signal);
      case "status":
        return await this.owners.inspection.status(active, scope, ctx);
      case "pending":
        return this.owners.inspection.pending();
      case "last": {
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
          if ("error" in result) {
            return toolError(result.error);
          }
          return lastPage(result);
        } catch (error) {
          return toolError(`Failed to read last response: ${errorMessage(error)}`);
        }
      }
      case "send":
        return await this.owners.outbound.send(active, params, { ctx, signal });
      case "ask":
        return await this.owners.outbound.ask(active, params, signal);
      case "reply":
        return await this.owners.outbound.reply(active, params);
      case "claim":
        return this.claim(params);
    }
  }
}
