import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomTransport } from "./transport.ts";
import { resolveConnectedTarget } from "./connected-target.ts";
import type { IntercomConnection } from "./connection.ts";
import type { DeviceAddress, RemoteDevices } from "./devices.ts";
import type { IntercomOutbound } from "./outbound.ts";
import type { IntercomInspection } from "./inspection.ts";
import type { IntercomToolParams, ToolResultLike } from "./runtime-types.ts";
import { sendCancelled } from "./outbound-results.ts";
import { validateIntercomArguments, toolError, toolText } from "./tool-arguments.ts";
import { dispatchToolBatch, type TargetPlan } from "./tool-batch.ts";
import { RecoveryError } from "./tool-results.ts";
import { normalizeLine } from "./message-format.ts";
import { errorMessage } from "./validation.ts";
import type { LastMessageQuery, LastMessageResult } from "./types.ts";
import { withReaderStatus } from "./ui/session-format.ts";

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
  device?: string,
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
  const recipient = device === undefined ? result.session.id : `${result.session.id}@${device}`;
  const next =
    result.nextOffset === undefined
      ? ""
      : `\nNext page: intercom(${JSON.stringify({ action: "last", to: recipient, exact: true, entryId: result.entryId, offset: result.nextOffset, ...(limit !== undefined ? { limit } : {}) })})`;
  return {
    content: [
      { type: "text", text: result.text },
      {
        type: "text",
        text: `Session: ${identity}\nStatus: ${result.session.status ?? "unknown"}${failure}\n${page}${end}${next}`,
      },
    ],
    details: { ...result, recipient },
  };
}

type LastDevices = Readonly<
  Pick<RemoteDevices, "destination" | "resolveBatch" | "last" | "lastBatch">
>;

function lastFailure(error: unknown, remote = false): ToolResultLike {
  return toolError(
    `Failed to read last response: ${errorMessage(error)}`,
    remote && error instanceof RecoveryError ? { error: true, reasonCode: error.code } : undefined,
  );
}

export async function executeLastTool(
  active: IntercomTransport,
  devices: LastDevices,
  params: IntercomToolParams,
  signal?: AbortSignal,
): Promise<ToolResultLike> {
  const { to, exact, entryId, offset, limit } = params;
  if (to === undefined) {
    return toolError("Missing 'to' parameter");
  }
  const query: LastMessageQuery = { entryId, offset, limit };
  const render = (result: LastMessageResult, device?: string) =>
    "error" in result ? toolError(result.error) : formatLastPage(result, offset, limit, device);
  async function plan(
    name: string,
    lookup: Pick<IntercomTransport, "listSessions">,
  ): Promise<TargetPlan<DeviceAddress>> {
    const address = devices.destination(name);
    if (address?.kind === "remote") {
      return { remote: exact === true ? { ...address, exact } : address };
    }
    try {
      signal?.throwIfAborted();
      const targetName = address?.name ?? name.trim();
      const resolved =
        exact === true
          ? targetName
          : await resolveConnectedTarget(lookup, targetName, address?.suffix);
      if (resolved === null) {
        signal?.throwIfAborted();
        return { result: toolError("Session not found") };
      }
      return {
        local: resolved,
        run: async () => {
          try {
            signal?.throwIfAborted();
            return render(await active.last({ to: resolved, exact: true }, query, signal));
          } catch (error) {
            return lastFailure(error);
          }
        },
      };
    } catch (error) {
      return { result: lastFailure(error) };
    }
  }
  if (typeof to === "string") {
    const target = await plan(to, active);
    if ("result" in target) {
      return target.result;
    }
    if ("local" in target) {
      return await target.run();
    }
    try {
      return render(await devices.last(target.remote, query, signal), target.remote.device);
    } catch (error) {
      return lastFailure(error, true);
    }
  }
  return await dispatchToolBatch(to, plan, {
    active,
    devices,
    // The remote batch validates exact IDs against its broker before reading.
    resolve: exact === true ? undefined : (group) => devices.resolveBatch(group, signal),
    failed: (error) => lastFailure(error, true),
    async dispatch(group) {
      try {
        const results = await devices.lastBatch(
          group.map(({ target }) => target),
          query,
          signal,
        );
        return group.map(({ target }, index) => {
          const result = results[index];
          return result?.ok === true
            ? render(result.value, target.device)
            : lastFailure(result?.error, true);
        });
      } catch (error) {
        return group.map(() => lastFailure(error, true));
      }
    },
  });
}

interface ToolOwners {
  readonly connection: Readonly<
    Pick<
      IntercomConnection,
      "ensure" | "setWorkingOn" | "syncGitContextIfCwdChanged" | "syncIdentity"
    >
  >;
  readonly outbound: Readonly<Pick<IntercomOutbound, "send">>;
  readonly devices: LastDevices;
  readonly inspection: Readonly<Pick<IntercomInspection, "list" | "listDevices" | "status">>;
}

function actionCancelled(action: IntercomToolParams["action"]): ToolResultLike {
  return action === "send"
    ? sendCancelled()
    : toolError("Intercom action cancelled.", { reasonCode: "cancelled" });
}

export class IntercomTools {
  private readonly owners: ToolOwners;
  constructor(owners: ToolOwners) {
    this.owners = owners;
  }
  private claim(params: IntercomToolParams): ToolResultLike {
    const normalized = normalizeLine(params.message);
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
    onUpdate?: (result: ToolResultLike) => void,
  ): Promise<ToolResultLike> {
    const query = typeof params.to === "string" ? params.to : undefined;
    if (params.device !== undefined) {
      return await this.owners.inspection.listDevices(
        params.device,
        { scope: params.scope, query, firstMatch: params.firstMatch },
        signal,
        onUpdate,
      );
    }
    return await this.owners.inspection.list(listingView(active), {
      scope: params.scope,
      query,
      children: params.children,
    });
  }
  async execute(
    params: IntercomToolParams,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
    onUpdate?: (result: ToolResultLike) => void,
  ): Promise<ToolResultLike> {
    const invalid = validateIntercomArguments(params);
    if (invalid) {
      return invalid;
    }
    let active: IntercomTransport;
    try {
      signal?.throwIfAborted();
      active = await this.owners.connection.ensure();
    } catch (error) {
      return signal?.aborted === true
        ? actionCancelled(params.action)
        : toolError(`Intercom not connected: ${errorMessage(error)}`);
    }
    try {
      await this.owners.connection.syncGitContextIfCwdChanged(ctx, signal);
      signal?.throwIfAborted();
    } catch (error) {
      if (signal?.aborted === true) {
        return actionCancelled(params.action);
      }
      throw error;
    }
    this.owners.connection.syncIdentity(ctx.sessionManager.getSessionId());

    switch (params.action) {
      case "list":
        return await this.list(active, params, signal, onUpdate);
      case "status":
        return await this.owners.inspection.status(listingView(active), params.scope ?? "all", ctx);
      case "last":
        return await executeLastTool(active, this.owners.devices, params, signal);
      case "send":
        return await this.owners.outbound.send(active, params, { ctx, signal });
      case "claim":
        return this.claim(params);
    }
  }
}
