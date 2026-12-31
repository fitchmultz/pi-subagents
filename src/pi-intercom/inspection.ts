import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomTransport } from "./transport.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import type { IntercomSessionScope, ToolResultLike } from "./runtime-types.ts";
import {
  deviceRoster,
  deviceSessionsForScope,
  formatBrokerStatus,
  formatDeviceListings,
  formatSessionListSections,
  sessionsForScope,
  withReaderStatus,
  type SessionListView,
  type DeviceListView,
} from "./ui/session-format.ts";
import type { DeviceListing, RemoteDevices } from "./devices.ts";
import { toolError, toolText } from "./tool-arguments.ts";
import { errorMessage } from "./validation.ts";
import { formatMessageBody } from "./message-format.ts";
type Journal = Readonly<Pick<InboundJournal, "entries" | "pendingKind" | "reconcileConsumed">>;
type Devices = Readonly<Pick<RemoteDevices, "list">>;

export async function listDeviceSessions(
  devices: Devices,
  device: string,
  view: DeviceListView,
  signal: AbortSignal | undefined,
  onUpdate?: (result: ToolResultLike) => void,
): Promise<ToolResultLike> {
  const format = (
    rows: readonly DeviceListing[],
    pending: readonly string[] = [],
    skippedDevices?: readonly string[],
  ): ToolResultLike => {
    const listings = rows.map((listing) =>
      "sessions" in listing
        ? { ...listing, sessions: listing.sessions.map(withReaderStatus) }
        : listing,
    );
    const text = formatDeviceListings(listings, view.query, view);
    const summary =
      skippedDevices === undefined
        ? text
        : `${text}\n\n**Skipped devices (stopped after a match):** ${skippedDevices.join(", ")}. Use the full ID@device with \`exact: true\`.`;
    return toolText(
      pending.length === 0
        ? summary
        : `**Devices:** ${listings.length} of ${listings.length + pending.length} finished (${pending.length} pending).\n\n${text}\n\n**Waiting for:** ${pending.join(", ")}`,
      {
        sessionCount: rows.reduce(
          (count, listing) =>
            count +
            ("sessions" in listing ? deviceSessionsForScope(listing.sessions, view).length : 0),
          0,
        ),
        ...(pending.length > 0 ? { pendingDevices: pending } : {}),
        ...(skippedDevices === undefined ? {} : { skippedDevices }),
      },
    );
  };
  const result = await devices.list(
    device,
    signal,
    onUpdate === undefined ? undefined : (rows, pending) => onUpdate(format(rows, pending)),
    view.firstMatch === true
      ? (listing) => "sessions" in listing && deviceRoster(listing, view).peers.length > 0
      : undefined,
  );
  if ("refusal" in result) {
    return toolError(result.refusal);
  }
  if (result.skippedDevices !== undefined && signal?.aborted === true) {
    return toolError("Intercom action cancelled.", { reasonCode: "cancelled" });
  }
  return format(result.listings, [], result.skippedDevices);
}

export class IntercomInspection {
  private readonly journal: Journal;
  private readonly devices: Devices;
  private readonly repoKey: () => string | undefined;
  constructor(journal: Journal, devices: Devices, repoKey: () => string | undefined) {
    this.journal = journal;
    this.devices = devices;
    this.repoKey = repoKey;
  }
  async list(active: IntercomTransport, view: SessionListView): Promise<ToolResultLike> {
    try {
      const id = active.sessionId;
      if (id === null || id === "") {
        throw new Error("Current intercom session id is unavailable.");
      }
      const all = await active.listSessions();
      return toolText(formatSessionListSections(all, id, view), {
        sessionCount: sessionsForScope(all, id, view.scope ?? "all").length,
      });
    } catch (error) {
      return toolError(`Failed to list sessions: ${errorMessage(error)}`);
    }
  }
  /** The mains of the owner's other devices: `device` is one alias or "all". */
  async listDevices(
    device: string,
    view: DeviceListView,
    signal: AbortSignal | undefined,
    onUpdate?: (result: ToolResultLike) => void,
  ): Promise<ToolResultLike> {
    return await listDeviceSessions(
      this.devices,
      device,
      { ...view, repoKey: this.repoKey() },
      signal,
      onUpdate,
    );
  }
  async status(
    active: IntercomTransport,
    scope: IntercomSessionScope,
    ctx: ExtensionContext,
  ): Promise<ToolResultLike> {
    try {
      const id = active.sessionId;
      if (id === null || id === "") {
        throw new Error("Current intercom session id is unavailable.");
      }
      const all = await active.listSessions();
      this.journal.reconcileConsumed(ctx);
      const pending = this.journal.entries();
      const lines = pending.map((entry) => {
        let stage: string;
        if (this.journal.pendingKind(entry.message.id) === "handoff") {
          stage = "handoff unconfirmed; not yet accepted by the model";
        } else if (entry.stage === "queued") {
          stage = "queued; not yet delivered to model";
        } else {
          stage = "delivered to model queue; not yet consumed";
        }
        return `- ${entry.from.name === undefined || entry.from.name === "" ? entry.from.id : entry.from.name} [${entry.message.id}] (${stage})\n${formatMessageBody(entry.message)}`;
      });
      const text =
        pending.length > 0
          ? `\n\nPending inbound messages: ${pending.length}\n${lines.join("\n\n")}`
          : "\n\nPending inbound messages: 0";
      return toolText(
        `**Intercom Status:**\nConnected: Yes\n${formatBrokerStatus(active)}\nSession ID: ${id}\nConnected sessions in scope: ${sessionsForScope(all, id, scope).length}\n\n${formatSessionListSections(all, id, { scope })}${text}`,
      );
    } catch (error) {
      return toolError(`Failed to get status: ${errorMessage(error)}`);
    }
  }
}
