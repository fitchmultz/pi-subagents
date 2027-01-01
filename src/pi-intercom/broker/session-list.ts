import type net from "node:net";
import { errorMessage, type UnknownRecord } from "../../shared/unknown.ts";
import { resolveSessionTarget } from "../session-targets.ts";
import type { RosterVersion, SessionInfo, SessionListRow } from "../types.ts";
import type { DeviceLeads } from "./device-leads.ts";
import {
  frameSizeError,
  intercomMessageSizeBytes,
  serializeFrame,
  sessionListFrames,
  writeFrame,
} from "./framing.ts";
import type { ParkablePeer, ParkedSessions } from "./parked.ts";
import { isRemoteReader, projectLeads, ProjectRoster, projectRead } from "./project-leads.ts";
import { BROKER_RECOVERING, type RecoveryRoster } from "./recovery.ts";
import type { SiblingGroups } from "./sibling-groups.ts";
import { canSeeSession } from "./targets.ts";

export const STREAM_SESSION_FRAME_OVERHEAD = intercomMessageSizeBytes({
  type: "sessions",
  requestId: "00000000-0000-0000-0000-000000000000",
  more: true,
  sessions: [],
});

interface ListState {
  readonly sessions: ReadonlyMap<string, ParkablePeer>;
  readonly groups: SiblingGroups;
  readonly deviceLeads: DeviceLeads;
  readonly recovery: RecoveryRoster;
  readonly parking: ParkedSessions<ParkablePeer>;
  readonly generation: string;
}

type RosterKind = "siblings" | "project";

export class SessionLists {
  private readonly lowerSessionIds = new Map<string, Set<string>>();
  private readonly ordered = new Map<string, number>();
  private readonly siblingReads = new WeakMap<ParkablePeer, number>();
  private readonly projectReads = new WeakMap<ParkablePeer, number>();
  private readonly state: ListState;
  readonly projects: ProjectRoster;
  private order = 0;
  // Order completed snapshots from different connections within this broker generation.
  private revision = 0;

  constructor(state: ListState) {
    this.state = state;
    this.projects = new ProjectRoster(state.sessions);
  }

  index(id: string): void {
    const lower = id.toLowerCase();
    const bucket = this.lowerSessionIds.get(lower) ?? new Set<string>();
    this.lowerSessionIds.set(lower, bucket.add(id));
    if (!this.ordered.has(id)) {
      this.ordered.set(id, ++this.order);
    }
  }

  delete(id: string): void {
    this.ordered.delete(id);
    const lower = id.toLowerCase();
    const bucket = this.lowerSessionIds.get(lower);
    bucket?.delete(id);
    if (bucket?.size === 0) {
      this.lowerSessionIds.delete(lower);
    }
  }

  clear(): void {
    this.lowerSessionIds.clear();
    this.ordered.clear();
  }

  private listed(entry: ParkablePeer): SessionInfo {
    // A parked child delegates history to its main. Older peers have unknown reader capability.
    const reader =
      entry.parked?.kind === "parked" ? this.state.parking.reader(entry.info.id) : entry;
    const lastReader = reader?.lastMessages === true ? reader.info.lastReader : false;
    return { ...entry.info, lastReader };
  }

  private uniqueExactSession(
    session: ParkablePeer,
    resolveTarget: unknown,
  ): SessionInfo | undefined {
    if (typeof resolveTarget !== "string") {
      return undefined;
    }
    const trimmed = resolveTarget.trim();
    const bucket = this.lowerSessionIds.get(trimmed.toLowerCase());
    if (bucket?.size !== 1) {
      return undefined;
    }
    const [onlyId] = bucket;
    const exact = onlyId === undefined ? undefined : this.state.sessions.get(onlyId);
    return exact !== undefined && canSeeSession(session.info, exact.info)
      ? this.listed(exact)
      : undefined;
  }

  visibleCandidates(id: string): ReadonlyMap<string, ParkablePeer> {
    const from = this.state.sessions.get(id);
    return from?.info.parentSessionId === undefined
      ? this.state.sessions
      : this.state.groups.members(from.info);
  }

  private listedRows(session: ParkablePeer, resolveTarget: unknown): readonly SessionInfo[] {
    const exact = this.uniqueExactSession(session, resolveTarget);
    if (exact !== undefined) {
      return [exact];
    }
    const infos = [...this.visibleCandidates(session.info.id).values()]
      .filter((entry) => canSeeSession(session.info, entry.info))
      .map((entry) => this.listed(entry));
    // Resolve only among visible peers. Ambiguity diagnostics need the entire
    // snapshot to print safe prefixes; older brokers always send that snapshot.
    const match =
      typeof resolveTarget === "string" ? resolveSessionTarget(infos, resolveTarget) : undefined;
    return match?.status === "found" || match?.status === "none" ? match.matches : infos;
  }

  list(socket: net.Socket, msg: UnknownRecord, currentId: string, canWatch: boolean): void {
    if (typeof msg["requestId"] !== "string") {
      throw new Error("Invalid list message");
    }
    const requestId = msg["requestId"];
    try {
      this.state.recovery.expire();
      const session = this.state.sessions.get(currentId);
      if (!session) {
        throw new Error("Sender session not found");
      }
      this.writeList(socket, session, msg, requestId, this.rosterKind(session, msg, canWatch));
    } catch (error) {
      const frame = serializeFrame({
        type: "sessions",
        requestId,
        sessions: [],
        error: errorMessage(error),
      });
      if (frameSizeError(frame.size) === null) {
        writeFrame(socket, frame);
      } else {
        socket.destroy();
      }
    }
  }

  private rosterKind(
    peer: ParkablePeer,
    msg: UnknownRecord,
    canWatch: boolean,
  ): RosterKind | undefined {
    if (
      msg["siblings"] === true &&
      msg["siblingChanges"] === 1 &&
      msg["stream"] === true &&
      canWatch
    ) {
      if (this.state.recovery.visible(peer.info, true) !== undefined) {
        throw new Error(BROKER_RECOVERING);
      }
      return "siblings";
    }
    if (msg["projectLeads"] === true && msg["siblings"] !== true && !isRemoteReader(peer.info)) {
      if (this.state.recovery.projectPending(peer)) {
        throw new Error(BROKER_RECOVERING);
      }
      return "project";
    }
    return;
  }

  private writeList(
    socket: net.Socket,
    session: ParkablePeer,
    msg: UnknownRecord,
    requestId: string,
    kind: RosterKind | undefined,
  ): void {
    const reads = kind === "siblings" ? this.siblingReads : this.projectReads;
    const delta =
      kind !== undefined && msg["roster"] === 1 && msg["stream"] === true
        ? this.rosterQuery(session, kind, requestId, reads.get(session), msg["rosterRevision"])
        : undefined;
    let frames = delta?.frames;
    frames ??=
      kind === "siblings"
        ? sessionListFrames(requestId, this.state.groups.activeSiblings(session.info), true)
        : this.listFrames(session, msg, requestId);
    for (const frame of frames) {
      writeFrame(socket, frame);
    }
    if (kind === undefined) {
      return;
    }
    if (delta === undefined) {
      reads.delete(session);
    } else {
      reads.set(session, delta.version.revision);
    }
    if (kind === "siblings") {
      this.state.groups.watch(session.info);
    } else {
      projectRead(session);
    }
  }

  private rosterQuery(
    session: ParkablePeer,
    kind: RosterKind,
    requestId: string,
    last: number | undefined,
    supplied: unknown,
  ): { frames: string[]; version: RosterVersion } | undefined {
    const since = last === supplied ? last : undefined;
    const { rows, version } =
      kind === "siblings"
        ? this.state.groups.roster(session.info, since)
        : this.projects.roster(session, since);
    const payload: SessionListRow[] = rows.map((row) => {
      if (typeof row === "string") {
        return row;
      }
      const order = this.ordered.get(row.id);
      if (order === undefined) {
        throw new Error("Unindexed roster row");
      }
      return [order, row];
    });
    if (kind === "project" && session.lead !== undefined) {
      payload.push(...this.state.deviceLeads.matches(session));
    }
    try {
      return {
        frames: sessionListFrames(requestId, payload, true, undefined, { roster: version }),
        version,
      };
    } catch {
      // An old-format row at the frame limit can still fit without its rank.
      return;
    }
  }

  private listFrames(session: ParkablePeer, msg: UnknownRecord, requestId: string) {
    if (
      msg["siblings"] === true &&
      msg["stream"] === true &&
      session.info.parentSessionId !== undefined
    ) {
      if (this.state.recovery.visible(session.info, true) !== undefined) {
        throw new Error(BROKER_RECOVERING);
      }
      const revision = this.state.groups.revision(session.info);
      const rows =
        revision === msg["siblingRevision"]
          ? []
          : [...this.state.groups.members(session.info).values()]
              .filter((peer) => peer.info.parentSessionId === session.info.parentSessionId)
              .map((peer) => this.listed(peer));
      return sessionListFrames(requestId, rows, true, revision);
    }
    const stream = msg["stream"] === true;
    if (msg["projectLeads"] === true) {
      if (this.state.recovery.projectPending(session)) {
        throw new Error(BROKER_RECOVERING);
      }
      return sessionListFrames(
        requestId,
        projectLeads(
          this.state.sessions,
          session,
          this.state.deviceLeads,
          STREAM_SESSION_FRAME_OVERHEAD,
          msg["publishTo"],
        ),
        stream,
      );
    }
    return this.rosterFrames(session, msg, requestId, stream);
  }

  private rosterFrames(
    session: ParkablePeer,
    msg: UnknownRecord,
    requestId: string,
    stream: boolean,
  ) {
    const hint = msg["resolveTarget"];
    const recovery = this.state.recovery.visible(session.info);
    const discovery =
      msg["recovery"] === 1 && stream && hint === undefined && msg["siblings"] !== true;
    if (recovery !== undefined && !discovery) {
      const exact = typeof hint === "string" ? this.state.sessions.get(hint.trim()) : undefined;
      if (exact === undefined || !canSeeSession(session.info, exact.info)) {
        throw new Error(BROKER_RECOVERING);
      }
      return sessionListFrames(requestId, [this.listed(exact)], stream);
    }
    return sessionListFrames(
      requestId,
      this.listedRows(session, hint),
      stream,
      undefined,
      discovery
        ? { generation: this.state.generation, revision: ++this.revision, recovery }
        : undefined,
    );
  }
}
