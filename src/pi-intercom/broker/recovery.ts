import { isRecord } from "../../shared/unknown.ts";
import { isLeadSignals } from "../lead-signals.ts";
import { REMOTE_CLI_MODEL } from "../remote-metadata.ts";
import { BROKER_RECOVERING, type RosterRecovery } from "../roster.ts";
import { nativePeerId } from "../session-targets.ts";
import type { SessionInfo } from "../types.ts";
import { optionalLabel, optionalProjectId, safeLabel } from "../validation.ts";
import { reachable, type ActiveLead, type ParkablePeer } from "./parked.ts";
import { matchesRecoveringLead } from "./project-leads.ts";
import {
  canSeeSession,
  matchesParkedMain,
  type BrokerTarget,
  type SessionScope,
} from "./targets.ts";

export { BROKER_RECOVERING } from "../roster.ts";

type ExpectedInfo = SessionScope &
  Pick<SessionInfo, "incarnation" | "gitRepo" | "projectId" | "machineKey">;
interface ExpectedPeer {
  readonly info: ExpectedInfo;
  readonly lead?: Pick<ActiveLead, "signals">;
  readonly until?: number;
  connected?: true;
}

function expectedInfo(value: unknown): value is ExpectedInfo {
  return (
    isRecord(value) &&
    safeLabel(value["id"]) &&
    ["rootSessionId", "parentSessionId", "incarnation", "gitRepo", "machineKey"].every((key) =>
      optionalLabel(value[key]),
    ) &&
    optionalProjectId(value["projectId"])
  );
}

function pendingDeadline(until: number | undefined): until is number {
  return until !== undefined && until > Date.now();
}

/** Expectations are never SessionInfo rows, mailbox owners, or protocol recipients. */
export class RecoveryRoster {
  private readonly stable = new WeakSet<NonNullable<ParkablePeer["socket"]>>();
  private readonly expected = new Map<string, ExpectedPeer>();
  private unknownUntil: number | undefined;

  remember(peer: ParkablePeer, requestedId: unknown): boolean {
    if (
      reachable(peer) &&
      peer.info.id === requestedId &&
      peer.info.model !== REMOTE_CLI_MODEL &&
      !peer.info.nativeSender &&
      peer.info.relaySenderId === undefined
    ) {
      this.stable.add(peer.socket);
    }
    const expected = this.expected.get(peer.info.id);
    if (expected !== undefined) {
      expected.connected = true;
      if (peer.lead !== undefined) {
        this.leadUpdated(peer.info.id);
      }
    }
    return expected !== undefined;
  }

  eligible(peer: ParkablePeer): boolean {
    return reachable(peer) && this.stable.has(peer.socket);
  }

  assertClaimable(id: unknown, info: Omit<SessionInfo, "id">): void {
    this.expire();
    const peer = typeof id === "string" ? this.expected.get(id) : undefined;
    if (
      peer !== undefined &&
      (peer.connected ||
        peer.info.rootSessionId !== info.rootSessionId ||
        peer.info.parentSessionId !== info.parentSessionId ||
        peer.info.incarnation !== info.incarnation)
    ) {
      throw new Error(BROKER_RECOVERING);
    }
  }

  // Keep returned identities reserved until the cohort settles. A second socket
  // cannot silently take a random ID in the same alias set during recovery.
  departed(id: string): void {
    this.expected.delete(id);
  }

  leadUpdated(id: string): boolean {
    const peer = this.expected.get(id);
    if (peer?.lead !== undefined) {
      const { lead: _lead, ...withoutLead } = peer;
      this.expected.set(id, withoutLead);
      return true;
    }
    return false;
  }

  *snapshot(peers: Iterable<ParkablePeer>): Iterable<ExpectedPeer> {
    const carried = new Map(this.expected);
    for (const peer of peers) {
      if (peer.parked !== undefined) {
        carried.delete(peer.info.id);
      } else if (this.eligible(peer)) {
        const { id, rootSessionId, parentSessionId, incarnation, gitRepo, projectId, machineKey } =
          peer.info;
        const lead = peer.lead ?? carried.get(id)?.lead;
        carried.delete(id);
        yield {
          info: { id, rootSessionId, parentSessionId, incarnation, gitRepo, projectId, machineKey },
          ...(lead && { lead: { signals: lead.signals } }),
        };
      }
    }
    for (const peer of carried.values()) {
      if (!peer.connected && pendingDeadline(peer.until)) {
        yield peer;
      }
    }
  }

  import({ info, lead, until }: Record<string, unknown>): void {
    const signals = isRecord(lead) ? lead["signals"] : undefined;
    if (
      !expectedInfo(info) ||
      this.expected.has(info.id) ||
      (lead !== undefined && !isRecord(lead)) ||
      (signals !== undefined && !isLeadSignals(signals)) ||
      (until !== undefined && (typeof until !== "number" || !Number.isSafeInteger(until)))
    ) {
      throw new Error("Invalid broker recovery identity");
    }
    this.expected.set(info.id, {
      info,
      ...(lead && { lead: { signals } }),
      ...(until !== undefined && { until }),
    });
  }

  start(until: number, unknownUntil: number | undefined): void {
    for (const [id, peer] of this.expected) {
      this.expected.set(id, { ...peer, until: Math.min(peer.until ?? until, until) });
    }
    this.unknownUntil = unknownUntil;
    this.expire();
  }

  expire(): void {
    for (const [id, peer] of this.expected) {
      if (!pendingDeadline(peer.until)) {
        this.expected.delete(id);
      }
    }
    if (!pendingDeadline(this.unknownUntil)) {
      this.unknownUntil = undefined;
    }
  }

  nextExpiry(): number | undefined {
    let next = this.unknownUntil;
    for (const { until } of this.expected.values()) {
      if (until !== undefined) {
        next = Math.min(next ?? until, until);
      }
    }
    return next;
  }

  unknownDeadline(): number | undefined {
    return pendingDeadline(this.unknownUntil) ? this.unknownUntil : undefined;
  }

  get pending(): boolean {
    return (
      this.unknownUntil !== undefined ||
      [...this.expected.values()].some((peer) => !peer.connected || peer.lead !== undefined)
    );
  }

  get exportPending(): boolean {
    return (
      this.unknownUntil !== undefined ||
      [...this.expected.values()].some((peer) => peer.lead?.signals !== undefined)
    );
  }

  projectPending(from: ParkablePeer): boolean {
    return (
      this.unknownUntil !== undefined ||
      [...this.expected.values()].some(
        (peer) =>
          peer.info.id !== from.info.id &&
          canSeeSession(from.info, peer.info) &&
          matchesRecoveringLead(from, peer),
      )
    );
  }

  visible(from: SessionScope, siblings = false): RosterRecovery | undefined {
    let until = 0;
    let reconnecting = 0;
    for (const peer of this.expected.values()) {
      if (
        !peer.connected &&
        peer.until !== undefined &&
        canSeeSession(from, peer.info) &&
        (!siblings || from.parentSessionId === peer.info.parentSessionId)
      ) {
        until = Math.max(until, peer.until);
        reconnecting++;
      }
    }
    if (this.unknownUntil !== undefined) {
      return { until: Math.max(until, this.unknownUntil) };
    }
    return reconnecting > 0 ? { until, reconnecting } : undefined;
  }

  hasExact(from: SessionScope, id: string): boolean {
    const peer = this.expected.get(id);
    return peer !== undefined && !peer.connected && canSeeSession(from, peer.info);
  }

  expectedParkedMain(from: SessionScope, child: SessionScope): string | undefined {
    const eligible = (peer: ExpectedPeer): boolean =>
      !peer.connected && canSeeSession(from, peer.info) && matchesParkedMain(peer.info, child);
    const root = child.rootSessionId ?? child.parentSessionId;
    if (root !== undefined) {
      const direct = this.expected.get(nativePeerId(root)) ?? this.expected.get(root);
      if (direct !== undefined && eligible(direct)) {
        return direct.info.id;
      }
    }
    for (const peer of this.expected.values()) {
      if (eligible(peer)) {
        return peer.info.id;
      }
    }
    return undefined;
  }

  refuses(
    from: SessionScope | undefined,
    address: BrokerTarget,
    live: readonly { info: SessionScope }[],
  ): boolean {
    if (from === undefined || live[0]?.info.id === address.to) {
      return false;
    }
    if (this.hasExact(from, address.to)) {
      return true;
    }
    if (address.exact) {
      return this.unknownUntil !== undefined;
    }
    return live.length < 2 && this.visible(from) !== undefined;
  }
}
