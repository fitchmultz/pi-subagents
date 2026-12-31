import net from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { parseArgs } from "node:util";
import { once } from "node:events";
import { getPiAgentDir } from "../agent-dir.ts";
import { brokerPackageBuild, parseBrokerBuild, shouldUpgrade } from "./version.ts";
import { prepareHandoff, sendParked } from "./handoff.ts";
import { join } from "node:path";
import {
  encodeFrame,
  frameSizeError,
  intercomMessageSizeBytes,
  serializeFrame,
  sessionListFrames,
  writeFrame,
  writeMessage,
} from "./framing.ts";
import { resolveSessionTarget } from "../session-targets.ts";
import {
  getBrokerRuntimeDir,
  prepareBrokerSocketPath,
  reapStaleObservationSockets,
} from "./paths.ts";
import { BrokerPublication, candidatePaths, reapCandidates } from "./pid.ts";
import {
  assertBrokerCanStart,
  takeoverOwner,
  upgradeRunningBroker,
  waitForBroker,
} from "./spawn.ts";
import { acquireSpawnClaim } from "./spawn-claim.ts";
import { LastMessageRelay } from "./last.ts";
import { assertMainParent, canSeeSession, findSessions, parseBrokerTarget } from "./targets.ts";
import { projectChanged, projectLeads, updateProjectLead } from "./project-leads.ts";
import { DeviceLeads } from "./device-leads.ts";
import { ParkedSessions, reachable, type ParkablePeer } from "./parked.ts";
import { acceptBrokerConnection, registeredSessionInfo } from "./server-connection.ts";
import { safeLabel } from "../validation.ts";
import { guardedDeliveryError } from "./guard.ts";
import {
  messageSender,
  normalizeMessage,
  normalizeSessionInfo,
  type SessionInfo,
  type Message,
  type BrokerMessage,
  type SendResult,
} from "../types.ts";

import { errorMessage, isRecord, type UnknownRecord } from "../../shared/unknown.ts";

const PID_PATH = join(getBrokerRuntimeDir(), "broker.pid");

function resolvedWorkingOnUpdatedAt(
  msg: UnknownRecord,
  previous: SessionInfo,
): number | null | undefined {
  if (msg["workingOn"] === null) {
    return null;
  }
  if (
    typeof msg["workingOn"] === "string" &&
    msg["workingOnUpdatedAt"] === undefined &&
    (previous.workingOn !== msg["workingOn"] || previous.workingOnUpdatedAt === undefined)
  ) {
    return Date.now();
  }
  return undefined;
}

function upgradeCandidatePid(msg: UnknownRecord): number {
  const { pid } = msg;
  if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error("Invalid upgrade candidate PID");
  }
  const candidate = candidatePaths(PID_PATH, pid);
  if (msg["socketPath"] !== candidate.socketPath || msg["pidTempPath"] !== candidate.pidTempPath) {
    throw new Error("Invalid upgrade candidate paths");
  }
  return pid;
}

const STREAM_SESSION_FRAME_OVERHEAD = intercomMessageSizeBytes({
  type: "sessions",
  requestId: "00000000-0000-0000-0000-000000000000",
  more: true,
  sessions: [],
});

function assertSessionInfoFitsFrame(info: SessionInfo): void {
  const listed = {
    ...info,
    lastSeen: Number.MAX_SAFE_INTEGER,
    lastIntercomActivity: Number.MAX_SAFE_INTEGER,
    activeSubagents: Number.MAX_SAFE_INTEGER,
    activeBackgroundJobs: Number.MAX_SAFE_INTEGER,
    lastReader: false,
  };
  const error = frameSizeError(STREAM_SESSION_FRAME_OVERHEAD + intercomMessageSizeBytes(listed));
  if (error) {
    throw error;
  }
}

function siblingChanged(previous: SessionInfo, next: SessionInfo): boolean {
  return (
    previous.parentSessionId !== undefined &&
    (previous.name !== next.name ||
      previous.status !== next.status ||
      previous.workingOn !== next.workingOn)
  );
}

function deliveryAcknowledgement(receipt: SendResult): BrokerMessage {
  if (!receipt.accepted) {
    return {
      type: "delivery_failed",
      messageId: receipt.id,
      reason: receipt.reason ?? "Delivery failed",
    };
  }
  if (receipt.queued === true) {
    return {
      type: "delivery_queued",
      messageId: receipt.id,
      reason: receipt.reason ?? "Message queued",
    };
  }
  return { type: "delivered", messageId: receipt.id };
}

interface UpgradeControl {
  readonly socket: net.Socket;
  readonly pid: number;
  readonly version: string;
  readonly phase: "prepared" | "switched" | "published";
}

class IntercomBroker {
  private readonly build = brokerPackageBuild();
  private readonly sessions = new Map<string, ParkablePeer>();
  private readonly groups = new Map<
    string,
    { members: Map<string, ParkablePeer>; revision: number }
  >();
  private readonly deviceLeads = new DeviceLeads(this.sessions);
  private readonly lowerSessionIds = new Map<string, Set<string>>();
  private readonly sockets = new Set<net.Socket>();
  private control: UpgradeControl | undefined;
  private serving = false;
  private stopping = false;
  private readonly lastMessages = new LastMessageRelay(this.sessions);
  private readonly parking = new ParkedSessions(
    this.sessions,
    (id, from, message) =>
      guardedDeliveryError(this.sessions, id, message) ?? this.deliverMessage(id, from, message),
  );
  private readonly server: net.Server;
  private shutdownTimer: NodeJS.Timeout | null = null;
  private orphanTimer: NodeJS.Timeout | null = null;
  private nextOrphanSweepAt: number | null = null;
  private readonly socketPath: string;
  private publication?: BrokerPublication;

  constructor() {
    this.socketPath = prepareBrokerSocketPath();
    this.server = net.createServer(this.handleConnection.bind(this));
  }

  private group(info: SessionInfo) {
    // Registration requires a child's parentSessionId to equal its rootSessionId.
    const root = info.rootSessionId ?? info.id;
    let group = this.groups.get(root);
    if (!group) {
      group = { members: new Map(), revision: 0 };
      this.groups.set(root, group);
    }
    return group;
  }

  private indexSession(peer: ParkablePeer): void {
    const { id, parentSessionId } = peer.info;
    const group = this.group(peer.info);
    group.members.set(id, peer);
    if (parentSessionId !== undefined) {
      group.revision++;
    }
    const lower = id.toLowerCase();
    const bucket = this.lowerSessionIds.get(lower) ?? new Set<string>();
    this.lowerSessionIds.set(lower, bucket.add(id));
  }

  private setSession(id: string, peer: ParkablePeer): void {
    this.sessions.set(id, peer);
    this.indexSession(peer);
  }

  private deleteSession(info: SessionInfo): void {
    const { id } = info;
    this.sessions.delete(id);
    const group = this.group(info);
    group.members.delete(id);
    if (group.members.size === 0) {
      this.groups.delete(info.rootSessionId ?? id);
    } else if (info.parentSessionId !== undefined) {
      group.revision++;
    }
    const lower = id.toLowerCase();
    const bucket = this.lowerSessionIds.get(lower);
    bucket?.delete(id);
    if (bucket?.size === 0) {
      this.lowerSessionIds.delete(lower);
    }
  }

  private clearSessions(): void {
    this.sessions.clear();
    this.groups.clear();
    this.lowerSessionIds.clear();
  }

  async start(replacePid: number | undefined, upgrade: boolean): Promise<void> {
    const previous =
      replacePid === undefined ? undefined : await takeoverOwner(replacePid, upgrade);
    const candidate = candidatePaths(PID_PATH, process.pid);
    const path = candidate.socketPath;
    rmSync(path, { force: true });
    rmSync(candidate.pidTempPath, { force: true });
    const listening = once(this.server, "listening");
    this.server.listen(path);
    await listening;
    this.server.on("error", (error) => {
      console.error("Broker listener error:", error);
      this.shutdown();
    });
    try {
      chmodSync(path, 0o600);
      this.publication = new BrokerPublication(PID_PATH, this.socketPath, path);
      if (previous !== undefined) {
        await prepareHandoff(this.sessions, { ...candidate, upgrade }, this.publication, previous);
        if (this.stopping) {
          return;
        }
        for (const peer of this.sessions.values()) {
          this.indexSession(peer);
        }
        this.parking.backfillOrphans();
      } else {
        this.publication.publish();
      }
    } catch (error) {
      if (this.stopping) {
        return;
      }
      for (const socket of this.sockets) {
        socket.destroy();
      }
      this.server.close();
      this.publication?.remove();
      throw error;
    }
    this.serving = true;
    for (const socket of this.sockets) {
      socket.resume();
    }
    process.on("SIGTERM", () => this.shutdown());
    process.on("SIGINT", () => this.shutdown());
    console.log(`Intercom broker started (pid: ${process.pid})`);
    this.scheduleShutdownCheck();
    this.scheduleOrphanSweep();
  }

  private handleConnection(socket: net.Socket): void {
    if (this.stopping) {
      socket.on("error", () => socket.destroy());
      writeMessage(socket, { type: "reconnect" });
      socket.end();
      return;
    }
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
    if (!this.serving || this.control !== undefined) {
      socket.pause();
    }
    acceptBrokerConnection(socket, this.handleMessage.bind(this), this.removeSession.bind(this));
  }

  private prepareUpgrade(socket: net.Socket, msg: UnknownRecord): void {
    const build = parseBrokerBuild(msg);
    if (this.control || !build || !shouldUpgrade(this.build, build, msg["upgrade"] === true)) {
      socket.end();
      return;
    }
    this.control = {
      socket,
      pid: upgradeCandidatePid(msg),
      version: build.version,
      phase: "prepared",
    };
    for (const peer of this.sockets) {
      if (peer !== socket) {
        peer.pause();
      }
    }
    socket.setTimeout(5000);
    socket.once("close", () => {
      if (this.stopping) {
        return;
      }
      try {
        this.publication?.rollback();
      } catch (error) {
        console.error("Broker upgrade rollback failed:", error);
      } finally {
        this.control = undefined;
        for (const peer of this.sockets) {
          peer.resume();
        }
        this.scheduleShutdownCheck();
      }
    });
    sendParked(socket, this.sessions.values());
  }

  private scheduleShutdownCheck(): void {
    if (this.shutdownTimer) {
      return;
    }

    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      if (!this.control && this.parking.exited) {
        console.log("No sessions connected, shutting down");
        this.shutdown();
      }
    }, 5000);
  }

  private handleMessage(
    socket: net.Socket,
    msg: unknown,
    currentId: string | null,
    setId: (id: string | null) => void,
  ): void {
    if (this.stopping) {
      return;
    }
    if (!isRecord(msg) || typeof msg["type"] !== "string") {
      throw new Error("Invalid client message");
    }
    if (currentId === null) {
      this.beforeRegistration(socket, msg, setId);
      return;
    }
    if (msg["type"] === "register") {
      throw new Error("Received duplicate register message");
    }
    if (msg["type"] !== "presence") {
      this.touchActivity(currentId, false);
    }
    switch (msg["type"]) {
      case "unregister":
        this.removeSession(currentId, socket);
        setId(null);
        socket.setTimeout(5000);
        break;
      case "list":
        this.list(socket, msg, currentId);
        break;
      case "send":
        this.send(socket, msg, currentId);
        break;
      case "last_request":
        // Reads never spawn a parked child.
        this.lastMessages.request(
          currentId,
          msg,
          (id) => this.parking.reader(id),
          this.visibleCandidates(currentId),
        );
        break;
      case "last_response":
        this.lastMessages.respond(currentId, msg);
        break;
      case "last_cancel":
        this.lastMessages.cancel(currentId, msg);
        break;
      case "presence":
        this.presence(msg, currentId);
        break;
      case "park":
      case "unpark":
      case "wake_result":
        this.parking.handle(socket, currentId, msg);
        break;
      default:
        throw new Error(`Unknown client message type: ${msg["type"]}`);
    }
  }

  private beforeRegistration(
    socket: net.Socket,
    msg: UnknownRecord,
    setId: (id: string) => void,
  ): void {
    if (msg["type"] === "prepare_upgrade") {
      this.prepareUpgrade(socket, msg);
      return;
    }
    if (this.control?.socket === socket) {
      this.advanceUpgrade(this.control, msg["type"]);
      return;
    }
    if (msg["type"] === "broker_status") {
      writeMessage(socket, {
        type: "broker_status",
        pid: process.pid,
        ...this.build,
        agentDir: getPiAgentDir(),
      });
      socket.end();
      return;
    }
    if (msg["type"] === "publish-leads") {
      this.deviceLeads.receive(socket, msg);
      return;
    }
    if (msg["type"] !== "register") {
      throw new Error(`Received ${String(msg["type"])} before register`);
    }
    this.register(socket, msg, setId);
  }

  private advanceUpgrade(control: UpgradeControl, type: unknown): void {
    if (control.socket.destroyed || this.publication === undefined || this.stopping) {
      throw new Error("Broker no longer owns publication");
    }
    if (type === "ready_to_commit" && control.phase === "prepared") {
      this.publication.switchListener(control.pid, control.version);
      this.control = { ...control, phase: "switched" };
      writeMessage(control.socket, { type: "upgrade_committed" });
    } else if (type === "upgrade_ack" && control.phase === "switched") {
      this.publication.commit(control.pid, control.version);
      this.control = { ...control, phase: "published" };
      writeMessage(control.socket, { type: "upgrade_published" });
    } else if (type === "publication_ack" && control.phase === "published") {
      writeMessage(control.socket, { type: "upgrade_finished" });
      this.shutdown(true);
    } else {
      throw new Error("Unexpected broker upgrade phase");
    }
  }

  private register(socket: net.Socket, msg: UnknownRecord, setId: (id: string) => void): void {
    this.flushExpiredOrphans();
    const registered = registeredSessionInfo(msg);
    const { id, resumed } = this.parking.claim(msg["requestedId"], registered);
    const info: SessionInfo = { ...registered, id };
    assertMainParent(info, this.sessions);
    assertSessionInfoFitsFrame(info);
    resumed?.socket?.destroy();
    this.setSession(id, {
      socket,
      info,
      lead: resumed?.lead ? updateProjectLead(this.sessions, resumed, info, {}) : undefined,
      lastMessages: msg["lastMessages"] === true,
      ...this.parking.features(msg),
      receiptReads: msg["receiptReads"] === 1,
    });
    setId(id);
    socket.setTimeout(0);
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }
    writeMessage(socket, {
      type: "registered",
      sessionId: id,
      brokerVersion: this.build.version,
      brokerCommit: this.build.commit,
      brokerRoot: this.build.root,
      projectLeads: 1,
      lastMessages: true,
      lastCancel: 1,
      parking: msg["parking"] === true,
      ...this.parking.capabilities(msg),
      receiptReads: 1,
      ...(msg["guardedDelivery"] === 1 ? { guardedDelivery: 1 } : {}),
    });
    this.parking.registered(id, resumed);
    if (resumed?.lead) {
      this.deviceLeads.changed();
    }
    this.scheduleOrphanSweep();
  }

  private clearOrphanTimer(): void {
    if (this.orphanTimer) {
      clearTimeout(this.orphanTimer);
      this.orphanTimer = null;
    }
    this.nextOrphanSweepAt = null;
  }

  private scheduleOrphanSweep(): void {
    this.clearOrphanTimer();
    const nextAt = this.parking.nextOrphanExpiryAt();
    if (nextAt === undefined) {
      return;
    }
    this.nextOrphanSweepAt = nextAt;
    this.orphanTimer = setTimeout(
      () => {
        this.orphanTimer = null;
        this.nextOrphanSweepAt = null;
        this.evictExpiredOrphans();
      },
      Math.min(2_147_483_647, Math.max(0, nextAt - Date.now())),
    );
    this.orphanTimer.unref();
  }

  private flushExpiredOrphans(): void {
    if (this.nextOrphanSweepAt !== null && Date.now() >= this.nextOrphanSweepAt) {
      this.evictExpiredOrphans();
    }
  }

  private evictExpiredOrphans(): void {
    const expired = this.parking.evictExpiredOrphans();
    for (const orphan of expired) {
      this.lastMessages.disconnected(orphan.info.id);
      this.deleteSession(orphan.info);
      this.broadcast({ type: "session_left", sessionId: orphan.info.id }, orphan.info);
    }
    this.scheduleOrphanSweep();
    if (expired.length > 0) {
      this.scheduleShutdownCheck();
    }
  }

  private removeSession(sessionId: string, socket: net.Socket): void {
    const session = this.sessions.get(sessionId);
    if (session?.socket !== socket) {
      return;
    }
    this.lastMessages.disconnected(sessionId);
    if (session.lead !== undefined) {
      projectChanged(this.sessions, session);
      this.deviceLeads.changed();
    }
    if (!this.parking.closed(sessionId)) {
      this.deleteSession(session.info);
      this.broadcast({ type: "session_left", sessionId }, session.info);
    }
    this.parking.mainDisconnected(session.info, socket);
    this.flushExpiredOrphans();
    this.scheduleOrphanSweep();
    this.scheduleShutdownCheck();
  }

  private listed(entry: ParkablePeer): SessionInfo {
    // A parked child delegates history to its main. Older peers have unknown reader capability.
    const reader = entry.parked?.kind === "parked" ? this.parking.reader(entry.info.id) : entry;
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
    const exact = onlyId === undefined ? undefined : this.sessions.get(onlyId);
    return exact !== undefined && canSeeSession(session.info, exact.info)
      ? this.listed(exact)
      : undefined;
  }

  private visibleCandidates(id: string): ReadonlyMap<string, ParkablePeer> {
    const from = this.sessions.get(id);
    return from?.info.parentSessionId === undefined ? this.sessions : this.group(from.info).members;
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

  private list(socket: net.Socket, msg: UnknownRecord, currentId: string): void {
    if (typeof msg["requestId"] !== "string") {
      throw new Error("Invalid list message");
    }
    const requestId = msg["requestId"];
    try {
      this.flushExpiredOrphans();
      const session = this.sessions.get(currentId);
      if (!session) {
        throw new Error("Sender session not found");
      }
      const frames = this.listFrames(session, msg, requestId);
      for (const frame of frames) {
        writeFrame(socket, frame);
      }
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

  private listFrames(session: ParkablePeer, msg: UnknownRecord, requestId: string) {
    if (
      msg["siblings"] === true &&
      msg["stream"] === true &&
      session.info.parentSessionId !== undefined
    ) {
      const group = this.group(session.info);
      const revision = String(group.revision);
      const rows =
        revision === msg["siblingRevision"]
          ? []
          : [...group.members.values()]
              .filter((peer) => peer.info.parentSessionId === session.info.parentSessionId)
              .map((peer) => this.listed(peer));
      return sessionListFrames(requestId, rows, true, revision);
    }
    const rows =
      msg["projectLeads"] === true
        ? projectLeads(
            this.sessions,
            session,
            this.deviceLeads,
            STREAM_SESSION_FRAME_OVERHEAD,
            msg["publishTo"],
          )
        : this.listedRows(session, msg["resolveTarget"]);
    return sessionListFrames(requestId, rows, msg["stream"] === true);
  }

  private send(socket: net.Socket, msg: UnknownRecord, currentId: string): void {
    this.flushExpiredOrphans();
    const message = normalizeMessage(msg["message"]);
    const address = parseBrokerTarget(msg);
    if (!address || !message) {
      const frame = {
        type: "delivery_failed",
        messageId:
          isRecord(msg["message"]) && safeLabel(msg["message"]["id"])
            ? msg["message"]["id"]
            : "unknown",
        reason: "Invalid message format",
      };
      const serialized = serializeFrame(frame);
      if (frameSizeError(serialized.size) === null) {
        writeFrame(socket, serialized);
      } else {
        writeMessage(socket, { ...frame, messageId: "unknown" });
      }
      return;
    }
    const targets = findSessions(
      this.visibleCandidates(currentId),
      address.to,
      currentId,
      address.exact,
    );
    const target = targets[0];
    if (targets.length === 1 && target !== undefined) {
      const guardError =
        message.guard !== undefined && address.to !== target.info.id
          ? "Guarded target not found"
          : guardedDeliveryError(this.sessions, target.info.id, message);
      if (guardError !== null) {
        writeMessage(socket, {
          type: "delivery_failed",
          messageId: message.id,
          reason: guardError,
        });
        return;
      }
      const fromSession = this.sessions.get(currentId);
      if (!fromSession) {
        writeMessage(socket, {
          type: "delivery_failed",
          messageId: message.id,
          reason: "Sender session not found",
        });
        return;
      }
      this.touchActivity(currentId, true);
      const receipt = this.sendToSession(target.info.id, fromSession.info, message);
      writeMessage(socket, deliveryAcknowledgement(receipt));
      return;
    }
    writeMessage(socket, {
      type: "delivery_failed",
      messageId: message.id,
      reason:
        targets.length > 1
          ? `Multiple sessions named "${address.to}" are connected. Use the session ID instead.`
          : "Session not found",
    });
  }

  private presence(msg: UnknownRecord, currentId: string): void {
    const session = this.sessions.get(currentId);
    if (!session) {
      return;
    }
    const update: Record<string, unknown> = {
      ...session.info,
      lastSeen: Date.now(),
    };
    for (const key of [
      "name",
      "cwd",
      "status",
      "lastReader",
      "model",
      "projectId",
      "repoKey",
      "startedAt",
      "lastIntercomActivity",
      "lastTurnError",
      "gitRepo",
      "gitBranch",
      "workingOn",
      "workingOnUpdatedAt",
      "applicationGuard",
      "activeSubagents",
      "activeBackgroundJobs",
    ]) {
      if (msg[key] !== undefined) {
        update[key] = msg[key];
      }
    }
    for (const key of [
      "applicationGuard",
      "lastTurnError",
      "projectId",
      "repoKey",
      "gitRepo",
      "gitBranch",
      "workingOn",
      "workingOnUpdatedAt",
      "activeSubagents",
      "activeBackgroundJobs",
    ]) {
      if (msg[key] === null) {
        delete update[key];
      }
    }
    const updatedAt = resolvedWorkingOnUpdatedAt(msg, session.info);
    if (updatedAt === null) {
      delete update["workingOnUpdatedAt"];
    } else if (updatedAt !== undefined) {
      update["workingOnUpdatedAt"] = updatedAt;
    }
    const nextInfo = normalizeSessionInfo(update);
    if (!nextInfo) {
      throw new Error("Invalid presence update");
    }
    assertSessionInfoFitsFrame(nextInfo);
    const previous = session.lead;
    session.lead = updateProjectLead(this.sessions, session, nextInfo, msg);
    if (previous !== session.lead || (previous && session.info.name !== nextInfo.name)) {
      this.deviceLeads.changed();
    }
    if (siblingChanged(session.info, nextInfo)) {
      this.group(nextInfo).revision++;
    }
    session.info = nextInfo;
  }

  private sendToSession(toId: string, from: SessionInfo, message: Message): SendResult {
    const target = this.sessions.get(toId);
    const reason = this.deliverMessage(toId, from, message);
    if (reason !== null) {
      return { id: message.id, accepted: false, delivered: false, reason };
    }
    const queued = target?.parked !== undefined;
    return {
      id: message.id,
      accepted: true,
      delivered: !queued,
      ...(queued ? { queued, reason: this.parking.queueReason(target, message.id) } : {}),
    };
  }

  /** Update liveness/intercom-activity timestamps for a connected session. */
  private touchActivity(sessionId: string | null, comms: boolean): void {
    const session = sessionId === null ? undefined : this.sessions.get(sessionId);
    if (!session) {
      return;
    }
    const now = Date.now();
    session.info = {
      ...session.info,
      lastSeen: now,
      ...(comms ? { lastIntercomActivity: now } : {}),
    };
  }

  private deliverMessage(toId: string, from: SessionInfo, message: Message): string | null {
    const target = this.sessions.get(toId);
    // Size the frame we actually send. Parked mail retains the connection for handoff and wakes.
    const sender = target?.parked === undefined ? messageSender(from) : from;
    const frame = serializeFrame({ type: "message", from: sender, message });
    const invalid = frameSizeError(frame.size);
    if (invalid) {
      return invalid.message;
    }
    if (target?.parked !== undefined) {
      const refused = this.parking.retain(target, from, message, frame.size);
      if (refused !== null) {
        return refused;
      }
      if (this.orphanTimer !== null) {
        this.scheduleOrphanSweep();
      }
      return null;
    }
    if (!reachable(target)) {
      return "Recipient disconnected before delivery";
    }
    this.touchActivity(toId, true);
    try {
      writeFrame(target.socket, frame);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : errorMessage(error);
    }
  }

  private broadcast(msg: BrokerMessage, from: SessionInfo): void {
    const recipients =
      from.parentSessionId === undefined
        ? this.sessions
        : (this.groups.get(from.parentSessionId)?.members ?? []);
    let frame: Buffer | undefined;
    for (const [id, session] of recipients) {
      if (id !== from.id && reachable(session) && canSeeSession(session.info, from)) {
        frame ??= encodeFrame(JSON.stringify(msg));
        session.socket.write(frame);
      }
    }
  }

  private shutdown(reconnect = false): void {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.deviceLeads.stop();
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }
    this.clearOrphanTimer();
    console.log("Broker shutting down");
    const flushed: Promise<void>[] = [];
    for (const socket of this.sockets) {
      if (!socket.writable || socket.writableEnded) {
        continue;
      }
      if (reconnect && socket !== this.control?.socket) {
        writeMessage(socket, { type: "reconnect" });
      }
      socket.setTimeout(5000, () => socket.destroy());
      flushed.push(
        new Promise((resolve) => {
          socket.once("close", resolve);
          socket.end(resolve);
        }),
      );
    }
    this.clearSessions();
    this.publication?.remove();
    // Exit closes the listener without net.Server.close unlinking a successor socket.
    void Promise.all(flushed).then(
      () => process.exit(0),
      () => process.exit(1),
    );
  }
}

// Only the process that can publish endpoints owns the startup claim. Delayed
// candidates must acquire it too, even if the starter has timed out or exited.
async function startDaemon(pid: string | undefined, upgrade: boolean): Promise<void> {
  prepareBrokerSocketPath();
  const release = acquireSpawnClaim(join(getBrokerRuntimeDir(), "broker.spawn.lock"));
  if (release === undefined) {
    if (pid !== undefined) {
      throw new Error("Another broker holds the spawn claim");
    }
    await waitForBroker();
    return;
  }
  try {
    reapCandidates(getBrokerRuntimeDir());
    if (pid === undefined) {
      await assertBrokerCanStart();
    }
    await new IntercomBroker().start(pid === undefined ? undefined : Number(pid), upgrade);
  } finally {
    release();
  }
  await reapStaleObservationSockets();
}

const { values } = parseArgs({
  args: import.meta.main ? process.argv.slice(2) : [],
  options: {
    upgrade: { type: "boolean" },
    help: { type: "boolean", short: "h" },
    "replace-pid": { type: "string" },
  },
});
if (values.help === true) {
  console.log(
    "Usage: node broker.js [--upgrade]\nUpgrade an older or same-version different-commit broker in place; print a JSON receipt without starting an idle broker.",
  );
} else if (values.upgrade === true && values["replace-pid"] === undefined) {
  console.log(JSON.stringify(await upgradeRunningBroker()));
} else {
  await startDaemon(values["replace-pid"], values.upgrade === true);
}
