import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { IntercomTransport } from "./transport.ts";
import type { InboundJournal } from "./inbound-journal.ts";
import type { RosterRecovery } from "./roster.ts";
import type { IntercomSessionScope, ToolResultLike } from "./runtime-types.ts";
import {
  deviceRoster,
  deviceSessionsForScope,
  formatBrokerStatus,
  formatDeviceListings,
  formatSessionListSections,
  rosterRecoveryForView,
  sessionsForScope,
  withReaderStatus,
  type PeerListPreview,
  type SessionListView,
  type DeviceListView,
} from "./ui/session-format.ts";
import type { DeviceListing } from "./device-list.ts";
import type { RemoteDevices } from "./devices.ts";
import { intercomCancelled, toolError, toolText } from "./tool-arguments.ts";
import { errorMessage } from "./validation.ts";
import { formatMessageBody } from "./message-format.ts";
type Journal = Readonly<Pick<InboundJournal, "entries" | "pendingKind" | "reconcileConsumed">>;
type Devices = Readonly<Pick<RemoteDevices, "list">>;

export async function readLocalRoster(
  active: IntercomTransport,
  view: SessionListView,
  signal: AbortSignal | undefined,
  preview?: PeerListPreview,
): Promise<{
  readonly id: string;
  readonly text: string;
  readonly details: { readonly sessionCount: number; readonly recovery?: RosterRecovery };
}> {
  const id = active.sessionId;
  if (id === null || id === "") {
    throw new Error("Current intercom session id is unavailable.");
  }
  const roster = await active.discoverSessions(signal === undefined ? undefined : { signal });
  const sessions = roster.sessions.map(withReaderStatus);
  const recovery = rosterRecoveryForView(roster.recovery, view);
  return {
    id,
    text: formatSessionListSections(sessions, id, view, recovery, recovery ? undefined : preview),
    details: {
      sessionCount: sessionsForScope(sessions, id, view.scope ?? "all").length,
      ...(recovery === undefined ? {} : { recovery }),
    },
  };
}

function deviceListingSummary(
  text: string,
  finished: number,
  pending: readonly string[],
  skippedDevices: readonly string[] | undefined,
): string {
  const summary =
    pending.length === 0
      ? text
      : `**Devices:** ${finished} of ${finished + pending.length} finished (${pending.length} pending).\n\n${text}\n\n**Waiting for:** ${pending.join(", ")}`;
  return skippedDevices === undefined
    ? summary
    : `${summary}\n\n**Skipped devices (stopped after a match):** ${skippedDevices.join(", ")}. Use the full ID@device with \`exact: true\`.`;
}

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
    cancelledDevices?: readonly string[],
  ): ToolResultLike => {
    const listings = rows.map((listing) =>
      "sessions" in listing
        ? { ...listing, sessions: listing.sessions.map(withReaderStatus) }
        : listing,
    );
    const recovering = listings.flatMap((listing) => {
      const recovery =
        "sessions" in listing ? rosterRecoveryForView(listing.recovery, view) : undefined;
      return recovery === undefined ? [] : [[listing.device, recovery] as const];
    });
    const idleDevices = listings
      .filter((listing) => "sessions" in listing && listing.idle === true)
      .map((listing) => listing.device);
    const preview: PeerListPreview = { count: 0, rows: [] };
    const text = formatDeviceListings(
      listings,
      view.query,
      view,
      pending.length === 0 &&
        skippedDevices === undefined &&
        cancelledDevices === undefined &&
        recovering.length === 0 &&
        listings.every((listing) => "sessions" in listing)
        ? preview
        : undefined,
    );
    const summary = deviceListingSummary(text, listings.length, pending, skippedDevices);
    const details = {
      sessionCount: rows.reduce(
        (count, listing) =>
          count +
          ("sessions" in listing ? deviceSessionsForScope(listing.sessions, view).length : 0),
        0,
      ),
      ...(pending.length > 0 ? { pendingDevices: pending } : {}),
      ...(skippedDevices === undefined ? {} : { skippedDevices }),
      ...(recovering.length > 0 ? { recoveringDevices: Object.fromEntries(recovering) } : {}),
      ...(idleDevices.length > 0 ? { idleDevices } : {}),
      ...(preview.count === 0 ? {} : { peerListPreview: preview }),
    };
    if (cancelledDevices === undefined) {
      return toolText(summary, details);
    }
    const cancelled = `**Device listing cancelled before finishing:** ${cancelledDevices.join(", ")}.`;
    return toolError(rows.length === 0 ? cancelled : `${cancelled}\n\n${summary}`, {
      ...details,
      reasonCode: "cancelled",
      cancelledDevices,
    });
  };
  const result = await devices.list(
    device,
    signal,
    onUpdate === undefined ? undefined : (rows, pending) => onUpdate(format(rows, pending)),
    view.firstMatch === true
      ? (listing) => "sessions" in listing && deviceRoster(listing, view).peers.length > 0
      : undefined,
  );
  return "refusal" in result
    ? toolError(result.refusal)
    : format(result.listings, [], result.skippedDevices, result.cancelledDevices);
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
  async list(
    active: IntercomTransport,
    view: SessionListView,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    try {
      const preview: PeerListPreview = { count: 0, rows: [] };
      const { text, details } = await readLocalRoster(active, view, signal, preview);
      return toolText(
        text,
        preview.count === 0 ? details : { ...details, peerListPreview: preview },
      );
    } catch (error) {
      return signal?.aborted === true
        ? intercomCancelled()
        : toolError(`Failed to list sessions: ${errorMessage(error)}`);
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
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    try {
      const { id, text: roster, details } = await readLocalRoster(active, { scope }, signal);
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
        `**Intercom Status:**\nConnected: Yes\n${formatBrokerStatus(active)}\nSession ID: ${id}\nConnected sessions in scope: ${details.sessionCount}\n\n${roster}${text}`,
        details.recovery === undefined ? undefined : details,
      );
    } catch (error) {
      return signal?.aborted === true
        ? intercomCancelled()
        : toolError(`Failed to get status: ${errorMessage(error)}`);
    }
  }
}
