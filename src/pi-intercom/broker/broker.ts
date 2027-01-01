import net from "node:net";
import { randomUUID } from "node:crypto";
import { chmodSync, rmSync } from "node:fs";
import { once } from "node:events";
import { getPiAgentDir } from "../agent-dir.ts";
import { brokerCliArgs, runningBrokerArtifact, sealBrokerArtifact } from "./artifact.ts";
import { brokerPackageBuild, parseBrokerBuild, shouldUpgrade } from "./version.ts";
import { prepareHandoff, sendHandoff } from "./handoff.ts";
import { join } from "node:path";
import {
  encodeFrame,
  frameSizeError,
  serializeFrame,
  writeFrame,
  writeMessage,
} from "./framing.ts";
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
import { PlacementReceipts } from "./placement-receipts.ts";
import { assertMainParent, canSeeSession, findSessions, parseBrokerTarget } from "./targets.ts";
import { projectChanged, updateProjectLead } from "./project-leads.ts";
import { SessionLists } from "./session-list.ts";
import { DeviceLeads } from "./device-leads.ts";
import { ParkedSessions, reachable, type ParkablePeer } from "./parked.ts";
import { acceptBrokerConnection, registeredSessionInfo } from "./server-connection.ts";
import { safeLabel } from "../validation.ts";
import { guardedDeliveryError } from "./guard.ts";
import { assertSessionInfoFitsFrame, releaseMessageSlots, updatedPresence } from "./presence.ts";
import { SiblingGroups } from "./sibling-groups.ts";
import { BROKER_RECOVERING, RecoveryRoster } from "./recovery.ts";
import { StandbyCandidate, type StandbyProof } from "./standby-candidate.ts";
import { StandbyIncumbent } from "./standby-incumbent.ts";
import {
  clearBrokerTransition,
  readBrokerTransition,
  rollbackBrokerTransition,
  type TransitionRecord,
} from "./transition.ts";
import {
  messageSender,
  normalizeMessage,
  type SessionInfo,
  type Message,
  type BrokerMessage,
} from "../types.ts";

import { errorMessage, isRecord, type UnknownRecord } from "../../shared/unknown.ts";

const PID_PATH = join(getBrokerRuntimeDir(), "broker.pid");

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

function invalidDelivery(socket: net.Socket, raw: unknown): void {
  const frame = {
    type: "delivery_failed",
    messageId: isRecord(raw) && safeLabel(raw["id"]) ? raw["id"] : "unknown",
    reason: "Invalid message format",
  };
  const serialized = serializeFrame(frame);
  if (frameSizeError(serialized.size) === null) {
    writeFrame(socket, serialized);
  } else {
    writeMessage(socket, { ...frame, messageId: "unknown" });
  }
}

interface UpgradeControl {
  readonly socket: net.Socket;
  readonly pid: number;
  readonly version: string;
  readonly phase: "staging" | "prepared" | "switched" | "published";
  readonly standby?: StandbyIncumbent;
}

class IntercomBroker {
  private readonly build = brokerPackageBuild();
  private readonly generation = randomUUID();
  private readonly sessions = new Map<string, ParkablePeer>();
  private readonly groups = new SiblingGroups();
  private readonly siblingSubscribers = new WeakSet<net.Socket>();
  private readonly recovery = new RecoveryRoster();
  private readonly deviceLeads = new DeviceLeads(this.sessions, () => this.recovery.exportPending);
  private readonly sockets = new Set<net.Socket>();
  private readonly deferred = new Map<net.Socket, () => void>();
  private readonly standbyCapable = new WeakSet<net.Socket>();
  private readonly standby = new StandbyCandidate(
    this.generation,
    (socket, msg, setId, proof, lead) => this.register(socket, msg, setId, proof, lead),
  );
  private control: UpgradeControl | undefined;
  private replacing = false;
  private serving = false;
  private stopping = false;
  private readonly lastMessages = new LastMessageRelay(this.sessions);
  private readonly placements = new PlacementReceipts();
  private readonly parking = new ParkedSessions(
    this.sessions,
    (id, from, message) =>
      guardedDeliveryError(this.sessions, id, message) ?? this.deliverMessage(id, from, message),
  );
  private readonly lists = new SessionLists({
    sessions: this.sessions,
    groups: this.groups,
    deviceLeads: this.deviceLeads,
    recovery: this.recovery,
    parking: this.parking,
    generation: this.generation,
  });
  private readonly server: net.Server;
  private shutdownTimer: NodeJS.Timeout | null = null;
  private recoveryTimer?: NodeJS.Timeout;
  private transition?: TransitionRecord;
  private orphanTimer: NodeJS.Timeout | null = null;
  private nextOrphanSweepAt: number | null = null;
  private readonly socketPath: string;
  private publication?: BrokerPublication;

  constructor() {
    this.socketPath = prepareBrokerSocketPath();
    this.server = net.createServer(this.handleConnection.bind(this));
  }

  private indexSession(peer: ParkablePeer): void {
    this.groups.add(peer);
    this.lists.index(peer.info.id);
  }

  private setSession(id: string, peer: ParkablePeer): void {
    this.sessions.set(id, peer);
    this.indexSession(peer);
  }

  private deleteSession(peer: ParkablePeer): void {
    const { id } = peer.info;
    this.sessions.delete(id);
    this.groups.remove(peer);
    this.lists.delete(id);
  }

  private clearSessions(): void {
    this.sessions.clear();
    this.groups.clear();
    this.lists.clear();
  }

  async start(replacePid: number | undefined, upgrade: boolean): Promise<void> {
    const previous =
      replacePid === undefined ? undefined : await takeoverOwner(replacePid, upgrade);
    this.replacing = previous !== undefined;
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
        const until = await prepareHandoff(
          this.sessions,
          this.recovery,
          this.standby,
          this.generation,
          { ...candidate, upgrade },
          this.publication,
          previous,
        );
        this.transition = { until, pid: process.pid };
        if (this.stopping) {
          return;
        }
        for (const peer of this.sessions.values()) {
          this.indexSession(peer);
        }
        this.parking.backfillOrphans();
      } else {
        const transition = readBrokerTransition();
        if (transition !== undefined) {
          if (transition.until > Date.now()) {
            this.transition = transition;
            this.recovery.start(transition.until, transition.until);
          } else if (transition.pid !== undefined) {
            clearBrokerTransition(transition.pid, transition.until);
          }
        }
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
    const promoted = this.standby.start();
    for (const socket of this.sockets) {
      socket.resume();
    }
    // Drain pre-publication frames through the same registration gate as fresh connections.
    for (const admit of this.deferred.values()) {
      admit();
    }
    this.deferred.clear();
    process.on("SIGTERM", () => this.shutdown());
    process.on("SIGINT", () => this.shutdown());
    console.log(`Intercom broker started (pid: ${process.pid})`);
    this.scheduleRecoveryExpiry();
    this.scheduleShutdownCheck();
    this.scheduleOrphanSweep();
    await promoted;
  }

  private handleConnection(socket: net.Socket): void {
    if (this.stopping) {
      socket.on("error", () => socket.destroy());
      writeMessage(socket, { type: "reconnect" });
      socket.end();
      return;
    }
    this.sockets.add(socket);
    socket.once("close", () => {
      this.sockets.delete(socket);
      this.deferred.delete(socket);
      this.standby.discardRegistration(socket);
    });
    if ((!this.serving && !this.replacing) || this.fenced) {
      socket.pause();
    }
    acceptBrokerConnection(socket, this.handleMessage.bind(this), this.removeSession.bind(this));
  }

  private get fenced(): boolean {
    return this.control !== undefined && this.control.phase !== "staging";
  }

  private prepareUpgrade(socket: net.Socket, msg: UnknownRecord): void {
    const build = parseBrokerBuild(msg);
    if (this.control || !build || !shouldUpgrade(this.build, build, msg["upgrade"] === true)) {
      socket.end();
      return;
    }
    const pid = upgradeCandidatePid(msg);
    const recovery = msg["rosterRecovery"] === 1 ? this.recovery : undefined;
    const prepare = (): void => this.freezeUpgrade(socket, recovery);
    const standby = this.openStandby(socket, pid, msg, prepare);
    this.control = {
      socket,
      pid,
      version: build.version,
      phase: "staging",
      ...(standby && { standby }),
    };
    socket.setTimeout(5000);
    socket.once("close", () => {
      if (this.stopping) {
        return;
      }
      try {
        this.publication?.rollback();
        rollbackBrokerTransition(pid, this.transition);
      } catch (error) {
        console.error("Broker upgrade rollback failed:", error);
      } finally {
        standby?.stop();
        this.control = undefined;
        for (const peer of this.sockets) {
          peer.resume();
        }
        this.scheduleRecoveryExpiry();
        this.scheduleShutdownCheck();
      }
    });
    if (standby === undefined) {
      prepare();
    }
  }

  private openStandby(
    socket: net.Socket,
    pid: number,
    msg: UnknownRecord,
    prepare: () => void,
  ): StandbyIncumbent | undefined {
    const generation = msg["standby"];
    if (!safeLabel(generation)) {
      return;
    }
    const standby = new StandbyIncumbent({
      socket,
      socketPath: candidatePaths(PID_PATH, pid).socketPath,
      generation,
      leads: msg["standbyLead"] === 1,
      peers: this.sessions.values(),
      capable: (peer) =>
        reachable(peer) && this.standbyCapable.has(peer.socket) && this.recovery.eligible(peer),
      prepare,
    });
    return standby.open() ? standby : undefined;
  }

  private freezeUpgrade(socket: net.Socket, recovery: RecoveryRoster | undefined): void {
    const control = this.control;
    if (control?.socket !== socket || socket.destroyed || this.stopping) {
      return;
    }
    this.control = { ...control, phase: "prepared" };
    for (const peer of this.sockets) {
      if (peer !== socket) {
        peer.pause();
      }
    }
    this.recovery.expire();
    sendHandoff(socket, this.sessions, recovery);
  }

  private scheduleRecoveryExpiry(): void {
    clearTimeout(this.recoveryTimer);
    if (this.transition !== undefined && this.transition.until <= Date.now() && !this.control) {
      this.clearTransition();
    }
    const markerExpiry = this.control ? undefined : this.transition?.until;
    const peerExpiry = this.recovery.nextExpiry();
    const next = Math.min(markerExpiry ?? Infinity, peerExpiry ?? Infinity);
    if (next !== Infinity) {
      this.recoveryTimer = setTimeout(
        () => {
          this.recovery.expire();
          this.deviceLeads.changed();
          this.scheduleRecoveryExpiry();
          this.scheduleShutdownCheck();
        },
        Math.max(0, next - Date.now()),
      ).unref();
    }
  }

  private clearTransition(): void {
    const transition = this.transition;
    if (transition === undefined) {
      return;
    }
    delete this.transition;
    try {
      clearBrokerTransition(transition.pid ?? process.pid, transition.until);
    } catch (error) {
      console.error("Could not clear broker transition:", error);
    }
  }

  private scheduleShutdownCheck(): void {
    if (this.shutdownTimer) {
      return;
    }

    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      this.recovery.expire();
      if (!this.control && !this.recovery.pending && this.parking.exited) {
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
      this.admit(socket, msg, setId);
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
      case "standby_fenced":
        this.control?.standby?.acknowledge(socket, msg["ticket"]);
        break;
      case "list":
        this.flushExpiredOrphans();
        this.lists.list(socket, msg, currentId, this.siblingSubscribers.has(socket));
        break;
      case "send":
        this.send(socket, msg, currentId);
        break;
      case "message_staged":
        this.placements.respond(socket, msg);
        break;
      case "last_request":
        // Reads never spawn a parked child.
        this.recovery.expire();
        this.lastMessages.request(
          currentId,
          msg,
          (id) => this.parking.reader(id),
          this.lists.visibleCandidates(currentId),
          (from, target, candidates) =>
            this.recovery.refuses(from, target, candidates) ? BROKER_RECOVERING : undefined,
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
      case "unpark": {
        const peer = this.sessions.get(currentId);
        const wasParked = peer?.parked !== undefined;
        this.parking.handle(socket, currentId, msg);
        if (peer) {
          this.groups.parkingChanged(peer, wasParked);
        }
        break;
      }
      case "wake_result":
        this.parking.handle(socket, currentId, msg);
        break;
      default:
        throw new Error(`Unknown client message type: ${msg["type"]}`);
    }
  }

  private admit(socket: net.Socket, msg: UnknownRecord, setId: (id: string) => void): void {
    if (this.standby.receive(socket, msg, setId)) {
      return;
    }
    if (this.serving) {
      this.beforeRegistration(socket, msg, setId);
      return;
    }
    if (this.deferred.has(socket)) {
      throw new Error("Unexpected frame before broker publication");
    }
    socket.pause();
    this.deferred.set(socket, () => {
      try {
        this.beforeRegistration(socket, msg, setId);
      } catch (error) {
        socket.destroy(error instanceof Error ? error : undefined);
      }
    });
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
      if (this.control.standby?.control(msg) !== true) {
        this.advanceUpgrade(this.control, msg["type"]);
      }
      return;
    }
    if (msg["type"] === "broker_status") {
      writeMessage(socket, {
        type: "broker_status",
        pid: process.pid,
        ...this.build,
        artifact: runningBrokerArtifact(),
        agentDir: getPiAgentDir(),
        generation: this.generation,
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
    const admit = () => this.register(socket, msg, setId);
    if (!this.standby.deferRegistration(socket, admit)) {
      admit();
    }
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
      try {
        const transition = readBrokerTransition();
        if (transition?.pid === control.pid) {
          this.deviceLeads.handoff(transition.until);
        }
      } finally {
        this.shutdown(true);
      }
    } else {
      throw new Error("Unexpected broker upgrade phase");
    }
  }

  private register(
    socket: net.Socket,
    msg: UnknownRecord,
    setId: (id: string) => void,
    standby?: StandbyProof,
    restoredLead?: ParkablePeer["lead"],
  ): void {
    this.flushExpiredOrphans();
    const registered = registeredSessionInfo(msg);
    this.assertStandbyClaim(msg["requestedId"], standby);
    this.recovery.assertClaimable(msg["requestedId"], registered);
    const { id, resumed } = this.parking.claim(msg["requestedId"], registered);
    const info: SessionInfo = { ...registered, id };
    assertMainParent(info, this.sessions);
    assertSessionInfoFitsFrame(info);
    const slots =
      msg["hookWindow"] === undefined ? undefined : releaseMessageSlots(0, msg["hookWindow"]);
    resumed?.socket?.destroy();
    const peer: ParkablePeer = {
      socket,
      info,
      lead: restoredLead ?? this.resumedLead(resumed, info),
      lastMessages: msg["lastMessages"] === true,
      ...(slots === undefined ? {} : { messageSlots: slots }),
      ...this.parking.features(msg),
      receiptReads: msg["receiptReads"] === 1,
    };
    this.setSession(id, peer);
    this.recovery.remember(peer, msg["requestedId"]);
    this.placements.register(socket, msg);
    this.rememberStandby(socket, msg["standby"]);
    setId(id);
    if (msg["siblingChanges"] === 1 && info.parentSessionId !== undefined) {
      this.siblingSubscribers.add(socket);
    }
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
      ...(slots === undefined ? {} : { hookWindow: slots }),
      ...(this.siblingSubscribers.has(socket) ? { siblingChanges: 1 } : {}),
      lastMessages: true,
      lastCancel: 1,
      parking: msg["parking"] === true,
      ...this.parking.capabilities(msg),
      receiptReads: 1,
      ...(msg["guardedDelivery"] === 1 ? { guardedDelivery: 1 } : {}),
      standby,
    });
    this.parking.registered(id, resumed);
    if ((peer.lead ?? resumed?.lead) !== undefined) {
      this.deviceLeads.changed();
    }
    this.scheduleOrphanSweep();
  }

  private resumedLead(resumed: ParkablePeer | undefined, info: SessionInfo): ParkablePeer["lead"] {
    return resumed?.lead ? updateProjectLead(this.sessions, resumed, info, {}) : undefined;
  }

  private assertStandbyClaim(id: unknown, standby: StandbyProof | undefined): void {
    if (standby === undefined && this.standby.reserved(id)) {
      throw new Error(BROKER_RECOVERING);
    }
  }

  private rememberStandby(socket: net.Socket, capability: unknown): void {
    if (capability === 1) {
      this.standbyCapable.add(socket);
    }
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
      this.deleteSession(orphan);
      this.broadcast({ type: "session_left", sessionId: orphan.info.id }, orphan.info);
    }
    this.scheduleOrphanSweep();
    if (expired.length > 0) {
      this.scheduleShutdownCheck();
    }
  }

  private removeSession(sessionId: string, socket: net.Socket): void {
    this.standbyCapable.delete(socket);
    this.control?.standby?.disconnected(socket);
    this.siblingSubscribers.delete(socket);
    this.placements.disconnected(socket);
    const session = this.sessions.get(sessionId);
    if (session?.socket !== socket) {
      return;
    }
    this.lastMessages.disconnected(sessionId);
    this.recovery.departed(sessionId);
    if (session.lead !== undefined) {
      projectChanged(this.sessions, session);
      this.deviceLeads.changed();
    }
    if (this.parking.closed(sessionId)) {
      this.groups.unwatch(session.info);
    } else {
      this.deleteSession(session);
      this.broadcast({ type: "session_left", sessionId }, session.info);
    }
    this.parking.mainDisconnected(session.info, socket);
    this.flushExpiredOrphans();
    this.scheduleOrphanSweep();
    this.scheduleShutdownCheck();
  }

  private send(socket: net.Socket, msg: UnknownRecord, currentId: string): void {
    this.flushExpiredOrphans();
    this.recovery.expire();
    const raw = msg["message"];
    if (isRecord(raw) && safeLabel(raw["id"])) {
      this.placements.supersede(socket, raw["id"]);
    }
    const message = normalizeMessage(raw);
    const address = parseBrokerTarget(msg);
    if (!address || !message) {
      invalidDelivery(socket, raw);
      return;
    }
    const targets = findSessions(
      this.lists.visibleCandidates(currentId),
      address.to,
      currentId,
      address.exact,
    );
    const target = targets[0];
    const fromSession = this.sessions.get(currentId);
    if (this.recovery.refuses(fromSession?.info, address, targets)) {
      writeMessage(socket, {
        type: "delivery_failed",
        messageId: message.id,
        reason: BROKER_RECOVERING,
      });
      return;
    }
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
      if (!fromSession) {
        writeMessage(socket, {
          type: "delivery_failed",
          messageId: message.id,
          reason: "Sender session not found",
        });
        return;
      }
      this.touchActivity(currentId, true);
      this.sendToSession(socket, target, fromSession.info, message);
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
    const released = msg["messageSlots"];
    if (session.messageSlots !== undefined && released !== undefined) {
      session.messageSlots = releaseMessageSlots(session.messageSlots, released);
      return;
    }
    const nextInfo = updatedPresence(msg, session.info);
    assertSessionInfoFitsFrame(nextInfo);
    this.updateLeadPresence(session, nextInfo, msg);
    this.groups.presence(session, nextInfo);
    session.info = nextInfo;
  }

  private updateLeadPresence(
    session: ParkablePeer,
    nextInfo: SessionInfo,
    msg: UnknownRecord,
  ): void {
    const previous = session.lead;
    session.lead = updateProjectLead(this.sessions, session, nextInfo, msg);
    const settledLead = msg["leadPaths"] !== undefined && this.recovery.leadUpdated(nextInfo.id);
    if (
      settledLead ||
      previous !== session.lead ||
      (previous && session.info.name !== nextInfo.name)
    ) {
      this.deviceLeads.changed();
    }
  }

  private sendToSession(
    sender: net.Socket,
    target: ParkablePeer,
    from: SessionInfo,
    message: Message,
  ): void {
    const messageId = message.id;
    const receipt = { type: "delivered", messageId } satisfies BrokerMessage;
    const frame = serializeFrame({ ...receipt, recipient: target.info.id } satisfies BrokerMessage);
    const delivered = () =>
      writeFrame(sender, frameSizeError(frame.size) === null ? frame : serializeFrame(receipt));
    const token =
      target.parked === undefined && reachable(target)
        ? this.placements.begin(sender, target.socket, messageId, delivered)
        : undefined;
    if (token === null) {
      writeMessage(sender, {
        type: "delivery_failed",
        messageId,
        reason:
          "This connection cannot track more unconfirmed deliveries. Reconnect or upgrade Intercom.",
      } satisfies BrokerMessage);
      return;
    }
    const reason = this.deliverMessage(target.info.id, from, message, token);
    if (reason !== null) {
      if (token !== undefined) {
        this.placements.cancel(token);
      }
      writeMessage(sender, { type: "delivery_failed", messageId, reason } satisfies BrokerMessage);
    } else if (target.parked !== undefined) {
      writeFrame(sender, this.parking.queueAcknowledgement(target, messageId));
    } else if (token === undefined) {
      delivered();
    }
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

  private deliverMessage(
    toId: string,
    from: SessionInfo,
    message: Message,
    placementToken?: string,
  ): string | null {
    const target = this.sessions.get(toId);
    // Size the frame we actually send. Parked mail retains the connection for handoff and wakes.
    const sender = target?.parked === undefined ? messageSender(from) : from;
    const frame = serializeFrame({
      type: "message",
      from: sender,
      message,
      ...(placementToken === undefined ? {} : { placementToken }),
    } satisfies BrokerMessage);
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
    if (target.messageSlots === 0) {
      return "Recipient hook queue is full.";
    }
    this.touchActivity(toId, true);
    try {
      writeFrame(target.socket, frame);
      if (target.messageSlots !== undefined) {
        target.messageSlots--;
      }
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : errorMessage(error);
    }
  }

  private broadcast(msg: BrokerMessage, from: SessionInfo): void {
    const recipients =
      from.parentSessionId === undefined ? this.sessions : this.groups.members(from);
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
    const flushed = [this.deviceLeads[Symbol.asyncDispose]()];
    if (this.shutdownTimer) {
      clearTimeout(this.shutdownTimer);
      this.shutdownTimer = null;
    }
    this.clearOrphanTimer();
    console.log("Broker shutting down");
    clearTimeout(this.recoveryTimer);
    if (!reconnect && !this.control && !this.recovery.pending) {
      this.clearTransition();
    }
    this.placements.interrupt();
    for (const socket of this.sockets) {
      if (!socket.writable || socket.writableEnded) {
        continue;
      }
      if (reconnect) {
        this.finishUpgradeSocket(socket);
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

  private finishUpgradeSocket(socket: net.Socket): void {
    if (
      socket !== this.control?.socket &&
      this.control?.standby?.commit(socket) !== true &&
      this.placements.canReplayAfterUpgrade(socket)
    ) {
      writeMessage(socket, { type: "reconnect" });
    }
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

const values = brokerCliArgs(import.meta.main ? process.argv.slice(2) : []);
if (values["artifact-probe"] === true) {
  console.log(JSON.stringify({ ...brokerPackageBuild(), artifact: await sealBrokerArtifact() }));
} else if (values.help === true) {
  console.log(
    "Usage: node broker.js [--upgrade]\nUpgrade an older or same-version different-commit broker in place; print a JSON receipt without starting an idle broker.",
  );
} else if (values.upgrade === true && values["replace-pid"] === undefined) {
  console.log(JSON.stringify(await upgradeRunningBroker()));
} else {
  void sealBrokerArtifact().catch(() => undefined);
  await startDaemon(values["replace-pid"], values.upgrade === true);
}
