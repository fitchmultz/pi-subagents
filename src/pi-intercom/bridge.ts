import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import { TLSSocket } from "node:tls";
import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { getBrokerSocketPath } from "./broker/paths.ts";
import { Handshakes, verdict } from "./bridge-admission.ts";
import {
  loadConfig,
  sameListener,
  type Config,
  type Identity,
  type WakePolicy,
} from "./bridge-config.ts";
import { MailboxPool } from "./bridge-mailbox.ts";
import { Fault, auditTo, log } from "./bridge-protocol.ts";
import { Session } from "./bridge-session.ts";
import { cancellationScopeFor, operationFor, routeFor } from "./bridge-routes.ts";
import { reply, replyFault } from "./bridge-http.ts";
import { PersistentPresence } from "./bridge-presence.ts";
import { WakeDeliveries } from "./bridge-wake.ts";
import { spawnBrokerIfNeeded } from "./broker/spawn.ts";
import { loadConfig as loadIntercomConfig } from "./config.ts";

const MAX_CONNECTIONS = 128;

function sameWakePolicy(left: WakePolicy | undefined, right: WakePolicy | undefined): boolean {
  if (left === right) {
    return true;
  }
  return (
    left !== undefined &&
    right !== undefined &&
    left.envFile === right.envFile &&
    left.url === right.url &&
    left.key === right.key
  );
}

interface Connection {
  readonly fingerprint: string;
  readonly expires: number;
  timer: NodeJS.Timeout;
}

/** One HTTP request's progress: the admitted session, its deadline, peer and cancellation scope. */
class RequestProgress {
  private readonly started = Date.now();
  session?: Session | undefined;
  controller?: AbortController | undefined;
  peer?: string | undefined;
  emptyInboxTimeout = false;
  private deadline?: NodeJS.Timeout | undefined;
  private scope: ReturnType<typeof cancellationScopeFor> = "session";
  admit(session: Session, scope: ReturnType<typeof cancellationScopeFor>): AbortController {
    this.scope = scope;
    this.session = session;
    this.controller = session.begin();
    return this.controller;
  }
  cancel(fault: Readonly<Fault>): void {
    if (this.scope === "request") {
      this.controller?.abort(fault);
    } else {
      this.session?.close(fault);
    }
  }
  deadlineIn(ms: number): void {
    clearTimeout(this.deadline);
    this.deadline = setTimeout(
      () =>
        this.cancel(
          new Fault(
            504,
            "request_timeout",
            "HTTP operation deadline exceeded; delivery may be unknown.",
          ),
        ),
      Math.max(1, ms - (Date.now() - this.started)),
    );
  }
  settle(): void {
    clearTimeout(this.deadline);
    if (this.controller && this.session) {
      this.session.end(this.controller);
    }
  }
}

class Bridge {
  private config: Config;
  private readonly configPath: string;
  private readonly sessions = new Map<string, Session>();
  private readonly losses = new Map<string, number>();
  private readonly sockets = new Set<Socket>();
  private readonly handshakes = new Handshakes();
  private readonly connections = new Map<TLSSocket, Connection>();
  private readonly server: Server;
  private stopping = false;
  private readonly handlers = new Set<Promise<void>>();
  private readonly mailboxes: MailboxPool;
  private readonly presence?: PersistentPresence;
  private readonly deliveries: WakeDeliveries;

  constructor(config: Config, configPath: string) {
    this.config = config;
    this.configPath = configPath;
    this.mailboxes = new MailboxPool(config.stateDir);
    this.deliveries = new WakeDeliveries(
      config.stateDir,
      (identity) => this.allowed(identity),
      (fp, notifications) => this.mailboxes.acquire(fp, notifications),
    );
    if (config.stateDir !== undefined) {
      this.presence = new PersistentPresence({
        stateDir: config.stateDir,
        clients: () => this.config.clients,
        restored: (identity, expires) => this.deliveries.session(identity, expires),
        connect: async (identity, expires) => {
          if (!this.allowed(identity) || expires <= Date.now()) {
            return;
          }
          if (this.sessions.get(identity.fingerprint256)?.needsConnection !== false) {
            const intercom = loadIntercomConfig();
            await spawnBrokerIfNeeded(intercom.brokerCommand, intercom.brokerArgs);
            if (!this.allowed(identity) || expires <= Date.now()) {
              return;
            }
          }
          await this.session(identity, expires).connect();
        },
      });
    }
    this.server = createServer(
      {
        ...config.tls,
        minVersion: "TLSv1.2",
        requestCert: true,
        // Node exposes a presented certificate only after a completed handshake.
        // authenticate() rejects and records unauthorized ones; admission() re-checks requests.
        rejectUnauthorized: false,
        handshakeTimeout: 10000,
      },
      (req, res) => {
        const handler = this.handle(req, res).catch(() => {
          // A response write can fail after route handling; close transport and retain metadata only.
          res.destroy();
          log("request", { result: "transport_failed" });
        });
        this.handlers.add(handler);
        handler
          .finally(() => {
            this.handlers.delete(handler);
          })
          .catch(() => {
            res.destroy();
          });
      },
    );
    this.server.maxConnections = MAX_CONNECTIONS;
    this.server.requestTimeout = 10000;
    this.server.headersTimeout = 10000;
    this.server.keepAliveTimeout = 5000;
    this.server.maxRequestsPerSocket = 1000;
    this.server.maxHeadersCount = 32;
    this.server.on("connection", (socket: Socket) => {
      if (this.stopping || this.sockets.size >= MAX_CONNECTIONS) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      this.handshakes.opened(socket);
      socket.once("close", () => {
        this.sockets.delete(socket);
      });
    });
    this.server.on("secureConnection", (socket: TLSSocket) => this.authenticate(socket));
    // Runs before node:https turns the error into `clientError`, while the remote end is readable.
    this.server.prependListener("tlsClientError", (error, socket) =>
      this.handshakes.failed(error, socket),
    );
    this.server.on("clientError", (_error, socket) => {
      socket.destroy();
    });
    this.server.on("error", () => {
      log("server_error", { result: "listener_failed" });
      process.exitCode = 1;
      this.stop();
    });
  }
  private allowed(identity: Identity): boolean {
    const current = this.config.clients.get(identity.fingerprint256);
    return (
      !this.stopping &&
      current?.name === identity.name &&
      current.cwd === identity.cwd &&
      sameWakePolicy(identity.wake, current.wake)
    );
  }
  private lost(fp: string, count = 1): void {
    if (count > 0 && this.config.clients.has(fp)) {
      this.losses.set(fp, Math.min(Number.MAX_SAFE_INTEGER, (this.losses.get(fp) ?? 0) + count));
    }
  }
  private session(identity: Identity, expires: number): Session {
    this.deliveries.session(identity, expires);
    let session = this.sessions.get(identity.fingerprint256);
    if (!session) {
      session = new Session(
        {
          stateDir: this.config.stateDir,
          notifications: identity.wake !== undefined,
          acquireMailbox: (fp, notifications) => this.mailboxes.acquire(fp, notifications),
          mailboxChanged: () => this.deliveries.changed("mailbox-commit"),
          allowed: (candidate) => this.allowed(candidate),
          lost: (fp, count) => this.lost(fp, count),
          losses: (fp) => this.losses.get(fp) ?? 0,
          retired: (fp, generation) => {
            if (this.sessions.get(fp)?.generation === generation) {
              this.sessions.delete(fp);
              this.presence?.retired(fp);
            }
          },
        },
        identity,
        expires,
      );
      this.sessions.set(identity.fingerprint256, session);
    }
    return session;
  }
  private authenticate(socket: TLSSocket): void {
    const remote = this.handshakes.decided(socket);
    const decision = verdict(socket, this.config.clients, this.stopping);
    if ("reason" in decision) {
      log("connection_rejected", {
        remote,
        name: decision.name,
        fingerprint: decision.fingerprint,
        result: "unauthorized",
        reason: decision.reason,
      });
      socket.destroy();
      return;
    }
    const { identity, expires } = decision;
    const fp = identity.fingerprint256;
    try {
      this.presence?.authenticated(identity, expires);
    } catch {
      log("connection_rejected", {
        remote,
        name: identity.name,
        fingerprint: fp,
        result: "presence_storage_failed",
      });
      socket.destroy();
      return;
    }
    const expiry = () => {
      if (expires <= Date.now()) {
        this.drop(fp, new Fault(403, "certificate_expired", "Client certificate expired."));
        return;
      }
      connection.timer = setTimeout(expiry, Math.min(expires - Date.now(), 0x7fffffff));
    };
    // Node timers must recheck long-lived certificates in INT32_MAX-bounded slices.
    const connection: Connection = {
      fingerprint: fp,
      expires,
      timer: setTimeout(expiry, Math.min(expires - Date.now(), 0x7fffffff)),
    };
    this.connections.set(socket, connection);
    socket.once("close", () => {
      clearTimeout(connection.timer);
      this.connections.delete(socket);
    });
  }
  private drop(fp: string, error: Readonly<Fault>): void {
    this.deliveries.drop(fp);
    this.sessions.get(fp)?.close(error);
    for (const [socket, connection] of this.connections) {
      if (connection.fingerprint === fp) {
        socket.destroy();
      }
    }
  }
  start(): void {
    this.server.listen(this.config.port, "127.0.0.1", () => {
      const address = this.server.address();
      log("listening", {
        result: "ready",
        host: "127.0.0.1",
        pid: process.pid,
        port: typeof address === "object" && address ? address.port : this.config.port,
        brokerSocket: getBrokerSocketPath(),
      });
      this.presence?.start();
    });
    process.on("SIGHUP", () => this.reload());
    // Retain listeners during dispatch: selected SDK dependencies use signal-exit's listener check.
    process.on("SIGINT", () => this.stop());
    process.on("SIGTERM", () => this.stop());
  }
  private reload(): void {
    if (this.stopping) {
      return;
    }
    try {
      const next = loadConfig(this.configPath);
      if (!sameListener(next, this.config)) {
        throw new Error("TLS/listener rotation requires restarting the helper.");
      }
      this.config = next;
      this.revokeRemoved();
      this.deliveries.rearm();
      log("allowlist_reloaded", { result: "accepted", clients: next.clients.size });
    } catch {
      this.config = { ...this.config, clients: new Map() };
      this.presence?.restoreAll();
      this.deliveries.reload();
      for (const session of this.sessions.values()) {
        session.close(
          new Fault(
            503,
            "configuration_invalid",
            "Configuration reload failed; all identities denied.",
          ),
        );
      }
      this.handshakes.clear();
      for (const socket of this.sockets) {
        socket.destroy();
      }
      this.losses.clear();
      log("allowlist_reloaded", { result: "failed_closed" });
    }
  }
  private revokeRemoved(): void {
    this.deliveries.reload();
    for (const [fp, session] of this.sessions) {
      if (!this.allowed(session.identity)) {
        this.drop(
          fp,
          new Fault(403, "revoked", "Identity revoked or changed by configuration reload."),
        );
      }
    }
    for (const connection of this.connections.values()) {
      if (!this.config.clients.has(connection.fingerprint)) {
        this.drop(connection.fingerprint, new Fault(403, "revoked", "Identity revoked."));
      }
    }
    for (const fp of this.losses.keys()) {
      if (!this.config.clients.has(fp)) {
        this.losses.delete(fp);
      }
    }
    // Retire stale sessions before publishing replacement delivery membership for the same pin.
    this.presence?.restoreAll();
  }
  private stop(): void {
    this.shutdown().catch(() => {
      process.exitCode = 1;
      log("shutdown", { result: "cleanup_failed" });
    });
  }
  private async shutdown(): Promise<void> {
    if (this.stopping) {
      return;
    }
    this.stopping = true;
    this.server.close();
    const sessions = [...this.sessions.values()];
    for (const session of sessions) {
      session.close(new Fault(503, "shutting_down", "Bridge is shutting down."));
    }
    this.handshakes.clear();
    for (const socket of this.sockets) {
      socket.destroy();
    }
    const [settlements] = await Promise.all([
      Promise.all(sessions.map((session) => session.settled())),
      Promise.all(this.handlers),
      this.presence?.stop(),
      this.deliveries.stop(),
    ]);
    if (settlements.some((outcome) => outcome.kind !== "retired")) {
      throw new Error("Bridge session cleanup failed.");
    }
    log("shutdown", { result: "closed" });
  }
  private admission(req: IncomingMessage): {
    readonly identity: Identity;
    readonly expires: number;
  } {
    const socket = req.socket;
    const connection = socket instanceof TLSSocket ? this.connections.get(socket) : undefined;
    const identity = connection && this.config.clients.get(connection.fingerprint);
    if (
      !connection ||
      !identity ||
      !(socket instanceof TLSSocket) ||
      !socket.authorized ||
      this.stopping
    ) {
      throw new Fault(403, "unauthorized", "Client certificate is not authorized.");
    }
    if (connection.expires <= Date.now()) {
      const fault = new Fault(403, "certificate_expired", "Client certificate expired.");
      this.drop(connection.fingerprint, fault);
      throw fault;
    }
    return {
      identity,
      expires: connection.expires,
    };
  }
  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const requestId = randomUUID();
    const progress = new RequestProgress();
    const abort = () =>
      progress.cancel(
        new Fault(499, "client_aborted", "HTTP client disconnected; delivery may be unknown."),
      );
    const onClose = () => {
      if (!res.writableFinished) {
        abort();
      }
    };
    try {
      const { identity, expires } = this.admission(req);
      const route = routeFor(req);
      const session = this.session(identity, expires);
      const controller = progress.admit(session, cancellationScopeFor(route));
      const signal = controller.signal;
      req.once("aborted", abort);
      res.once("close", onClose);
      progress.deadlineIn(15000);
      const operation = await operationFor(req, route, signal);
      const data = await session.execute(operation, {
        signal,
        requestId,
        onEmptyInboxTimeout: () => {
          progress.emptyInboxTimeout = true;
        },
        onPeer: (id) => {
          progress.peer = id;
        },
      });
      session.guard(signal);
      if (progress.emptyInboxTimeout) {
        session.countEmptyPoll();
      } else {
        log("request", { ...session.fields(), requestId, peer: progress.peer, result: "ok" });
      }
      reply(res, requestId, 200, { ok: true, ...data });
    } catch (error) {
      const fault =
        error instanceof Fault
          ? error
          : new Fault(503, "broker_unavailable", "Local broker operation failed.");
      log("request", {
        ...progress.session?.fields(),
        requestId,
        peer: progress.peer,
        result: fault.code,
      });
      replyFault(res, requestId, fault);
    } finally {
      req.off("aborted", abort);
      res.off("close", onClose);
      progress.settle();
    }
  }
}

type Command =
  | { readonly help: true }
  | { readonly config: string; readonly audit: string | undefined };

function command(): Command | undefined {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        config: { type: "string" },
        audit: { type: "string" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch {
    return;
  }
  const { config, audit, help } = parsed.values;
  if (help === true) {
    return config === undefined && audit === undefined ? { help } : undefined;
  }
  return config === undefined || config === "" || audit === "" ? undefined : { config, audit };
}

function main(): void {
  const args = command();
  if (args !== undefined && "help" in args) {
    process.stdout.write(
      "Usage: node dist/pi-intercom/bridge.js --config PATH [--audit PATH]\n\nOptional loopback HTTPS/mTLS bridge for the local pi-intercom broker.\nConfig and TLS key must be owned by you with mode 0600.\nJSONL metadata goes to stdout, or with --audit to that owned 0600 file, which\nmoves to PATH.1 before it would pass 8 MiB.\nWithout stateDir, messaging never starts the broker. Durable presence safely starts\none when none is running and upgrades an older healthy versioned broker (0.52.88+)\nin place, transferring parked mail. Startup leaves pre-version brokers (<=0.52.87)\nrunning: drain parked work first, then run broker.js --upgrade explicitly.\nCurrent, newer, unhealthy, or uncertain owners are never replaced.\nSIGHUP reloads the client allowlist and re-arms held or parked wakes (invalid reload denies all clients).\nRestart this helper for TLS/listener rotation. SIGINT/SIGTERM disconnect peers.\n\nExample: node dist/pi-intercom/bridge.js --config ~/.pi/agent/intercom/bridge.json\n",
    );
    return;
  }
  if (args === undefined) {
    process.stderr.write(
      "Usage: node dist/pi-intercom/bridge.js --config PATH [--audit PATH] (or --help)\n",
    );
    process.exitCode = 2;
    return;
  }
  try {
    if (args.audit !== undefined) {
      auditTo(resolve(args.audit));
    }
    const path = resolve(args.config);
    new Bridge(loadConfig(path), path).start();
  } catch (error) {
    if (error instanceof Fault) {
      process.stderr.write(`${error.message}\n`);
    }
    process.stderr.write(
      "Bridge startup failed: check config schema, file ownership/mode 0600 (config, TLS key, audit file), absolute TLS/cwd paths, TLS credentials, and stateDir (owned 0700 directory).\n",
    );
    process.exitCode = 1;
  }
}
main();
