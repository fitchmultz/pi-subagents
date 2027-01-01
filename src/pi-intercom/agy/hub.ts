import net from "node:net";
import { basename, dirname } from "node:path";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { DirectoryWatch } from "../../agent/wake.ts";
import { loadConfig, type IntercomConfig } from "../config.ts";
import type { ReportToolProgress } from "../harness/peer-tools.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { toolError } from "../tool-arguments.ts";
import {
  isSocketLive,
  type HookDispatchOutcome,
  writeHookResponse,
  writeJsonLineAndEnd,
} from "../harness/daemon-protocol.ts";
import { closeControlServer, listenControlServer } from "../harness/paths.ts";
import { errorMessage, isRecord, isUnknownArray } from "../validation.ts";
import { inspectConversationLineage } from "./delivery.ts";
import {
  agyWakeDir,
  captureEndpointIdentity,
  isValidConversationId,
  prepareAgyControlSocketPath,
  preparePrivateDir,
  pruneStaleAgyFiles,
  readWakeCredentials,
  removeOwnedEndpoint,
  writeConversationIndex,
  type OwnedEndpoint,
} from "./paths.ts";
import { AgyPeer, type AgyHookInput } from "./peer.ts";

const MAX_CONTROL_LINE_BYTES = 256 * 1024;
const SOCKET_PROBE_TIMEOUT_MS = 250;
const CONTROL_RECLAIM_FALLBACK_MS = 5000;
const MAX_SUBAGENT_IDS = 512;
const SUBAGENT_TRIGGER_TOOLS = new Set(["invoke_subagent", "swarm", "run_workflow"]);

function isControlSocketLive(socketPath: string): Promise<boolean> {
  return isSocketLive(socketPath, SOCKET_PROBE_TIMEOUT_MS);
}

export interface AgyToolCallContext {
  readonly conversationId?: string | undefined;
  readonly rootConversationId?: string | undefined;
  readonly artifactsDir?: string | undefined;
}

interface ControlHookRequest {
  readonly type: "hook";
  readonly payload: AgyHookInput;
}

interface ControlTitleRequest {
  readonly type: "title";
  readonly conversationId: string;
  readonly title?: string | undefined;
  readonly cwd?: string | undefined;
  readonly modelName?: string | undefined;
}

type ControlRequest = ControlHookRequest | ControlTitleRequest;

function optionalString(
  record: Readonly<Record<string, unknown>>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

function parseHookInput(raw: unknown): AgyHookInput {
  if (!isRecord(raw)) {
    return {};
  }
  const toolCall = isRecord(raw["toolCall"]) ? raw["toolCall"] : undefined;
  const workspacePaths = isUnknownArray(raw["workspacePaths"])
    ? raw["workspacePaths"].filter((item): item is string => typeof item === "string")
    : undefined;
  return {
    hookEventName: optionalString(raw, "hookEventName"),
    conversationId: optionalString(raw, "conversationId"),
    rootConversationId: optionalString(raw, "rootConversationId"),
    cwd: optionalString(raw, "cwd"),
    workspacePaths,
    transcriptPath: optionalString(raw, "transcriptPath"),
    modelName: optionalString(raw, "modelName"),
    toolName: toolCall ? optionalString(toolCall, "name") : undefined,
    terminationReason: optionalString(raw, "terminationReason"),
    fullyIdle: typeof raw["fullyIdle"] === "boolean" ? raw["fullyIdle"] : undefined,
  };
}

function parseControlRequest(raw: unknown): ControlRequest | undefined {
  if (!isRecord(raw) || typeof raw["type"] !== "string") {
    return;
  }
  if (raw["type"] === "hook") {
    return { type: "hook", payload: parseHookInput(raw["payload"]) };
  }
  if (raw["type"] === "title" && isValidConversationId(raw["conversationId"])) {
    return {
      type: "title",
      conversationId: raw["conversationId"],
      title: typeof raw["title"] === "string" ? raw["title"] : undefined,
      cwd: typeof raw["cwd"] === "string" ? raw["cwd"] : undefined,
      modelName: typeof raw["modelName"] === "string" ? raw["modelName"] : undefined,
    };
  }
  return;
}

function inferTranscriptPath(artifactsDir: string | undefined): string | undefined {
  if (artifactsDir === undefined || artifactsDir === "") {
    return;
  }
  return `${artifactsDir}/.system_generated/logs/transcript.jsonl`;
}

export class AgyBridgeHub {
  private readonly lsPid: number;
  private readonly config: IntercomConfig;
  private readonly peers = new Map<string, AgyPeer>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly closingPeers = new Set<Promise<void>>();
  private failedServerClose: Promise<void> | undefined;
  private closePromise?: Promise<void>;
  private readonly subagentIds = new Set<string>();
  private readonly ownedIndexFiles = new Map<string, OwnedEndpoint>();
  private activeMainId: string | null = null;
  private server: net.Server | null = null;
  private ownedSocket: OwnedEndpoint | null = null;
  private socketPath: string | null = null;
  private reclaimTimer: NodeJS.Timeout | null = null;
  private reclaimWatcher: DirectoryWatch | null = null;
  private binding: Promise<string | null> | null = null;
  private reclaimPending = false;
  private closed = false;

  constructor(
    lsPid = process.ppid,
    config = loadConfig(() => {
      /* Silence config noise on MCP stderr. */
    }),
  ) {
    this.lsPid = lsPid;
    this.config = config;
  }

  get controlSocketPath(): string | null {
    return this.socketPath;
  }

  async start(): Promise<string | null> {
    preparePrivateDir(agyWakeDir());
    pruneStaleAgyFiles();
    const bound = await this.tryBindControlSocket();
    if (bound === null && !this.closed) {
      this.watchForControlReclaim();
    }
    return bound;
  }

  private stopControlReclaim(): void {
    this.reclaimPending = false;
    if (this.reclaimTimer !== null) {
      clearTimeout(this.reclaimTimer);
      this.reclaimTimer = null;
    }
    if (this.reclaimWatcher !== null) {
      this.reclaimWatcher.close();
      this.reclaimWatcher = null;
    }
  }

  private attemptControlReclaim(): void {
    if (this.closed || this.server !== null || this.binding !== null) {
      return;
    }
    try {
      this.reclaimWatcher?.ensure();
    } catch {
      this.reclaimWatcher?.close();
    }
    void this.tryBindControlSocket()
      .catch(() => null)
      .finally(() => {
        if (this.reclaimPending) {
          this.reclaimPending = false;
          this.attemptControlReclaim();
        } else {
          this.scheduleReclaimFallback();
        }
      });
  }

  private scheduleReclaimFallback(): void {
    if (this.closed || this.server !== null || this.reclaimTimer !== null) {
      return;
    }
    this.reclaimTimer = setTimeout(() => {
      this.reclaimTimer = null;
      this.attemptControlReclaim();
    }, CONTROL_RECLAIM_FALLBACK_MS);
    this.reclaimTimer.unref();
  }

  private watchForControlReclaim(): void {
    if (this.closed || this.server !== null) {
      return;
    }
    if (this.reclaimWatcher === null) {
      const targetPath = prepareAgyControlSocketPath(this.lsPid);
      const targetName = basename(targetPath);
      let observed = captureEndpointIdentity(targetPath);
      this.reclaimWatcher = new DirectoryWatch(
        dirname(targetPath),
        (file) => {
          if (file !== null) {
            return file === targetName;
          }
          const current = captureEndpointIdentity(targetPath);
          const changed = current?.dev !== observed?.dev || current?.ino !== observed?.ino;
          observed = current;
          return changed;
        },
        () => {
          this.reclaimPending ||= this.binding !== null;
          this.attemptControlReclaim();
        },
      );
    }
    // Arm before checking again: the incumbent may have left while the first probe ran.
    this.attemptControlReclaim();
  }

  private tryBindControlSocket(): Promise<string | null> {
    if (this.closed || this.server !== null) {
      return Promise.resolve(this.socketPath);
    }
    this.binding ??= this.bindControlSocket().finally(() => {
      this.binding = null;
    });
    return this.binding;
  }

  private async bindControlSocket(): Promise<string | null> {
    const socketPath = prepareAgyControlSocketPath(this.lsPid);
    const existing = captureEndpointIdentity(socketPath);
    if (existing) {
      if ((await isControlSocketLive(socketPath)) || this.closed) {
        return null;
      }
      removeOwnedEndpoint(existing);
    }
    const server = net.createServer((socket) => this.handleControlConnection(socket));
    let owned: OwnedEndpoint;
    try {
      owned = await listenControlServer(server, socketPath);
    } catch (error) {
      await server[Symbol.asyncDispose]();
      if (await isControlSocketLive(socketPath)) {
        return null;
      }
      throw error;
    }
    if (this.closed) {
      await closeControlServer(server, owned, this.activeSockets);
      return null;
    }
    this.stopControlReclaim();
    this.server = server;
    this.ownedSocket = owned;
    this.socketPath = socketPath;
    server.on("error", (failure) => this.handleControlServerError(server, failure));
    for (const conversationId of this.peers.keys()) {
      this.publishIndex(conversationId);
    }
    return socketPath;
  }

  private handleControlServerError(server: net.Server, error: Error): void {
    if (this.server !== server || this.closed) {
      return;
    }
    const staleOwned = this.ownedSocket;
    this.server = null;
    this.ownedSocket = null;
    this.socketPath = null;
    process.stderr.write(`pi-intercom agy control server error: ${errorMessage(error)}\n`);
    this.failedServerClose = closeControlServer(server, staleOwned, this.activeSockets)
      .catch(() => {
        // Ignore cleanup errors after control server failure.
      })
      .finally(() => {
        this.failedServerClose = undefined;
        if (!this.closed) {
          this.watchForControlReclaim();
        }
      });
  }

  private handleControlConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.activeSockets.add(socket);
    socket.once("close", () => {
      this.activeSockets.delete(socket);
    });
    let buffer = "";
    let bufferedBytes = 0;
    let handled = false;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (handled || this.closed) {
        return;
      }
      bufferedBytes += Buffer.byteLength(chunk);
      if (bufferedBytes > MAX_CONTROL_LINE_BYTES) {
        handled = true;
        buffer = "";
        bufferedBytes = 0;
        socket.end("{}\n");
        return;
      }
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      handled = true;
      const line = buffer.slice(0, newline);
      buffer = "";
      bufferedBytes = 0;
      void this.dispatchControlLine(socket, line).catch(() => {
        writeJsonLineAndEnd(socket, {});
      });
    });
    socket.on("error", () => {
      // Short-lived hook connections may abort on timeout.
    });
  }

  private async dispatchControlLine(socket: net.Socket, line: string): Promise<void> {
    const request = parseControlRequest(JSON.parse(line));
    if (!request || request.type === "title") {
      if (request) {
        this.handleTitleUpdate(request);
      }
      writeJsonLineAndEnd(socket, {});
      return;
    }
    await this.handleHookRequest(socket, request.payload);
  }

  private activeSubagentTool(active: AgyPeer): boolean {
    if (!active.currentStatus.startsWith("tool: ")) {
      return false;
    }
    return SUBAGENT_TRIGGER_TOOLS.has(active.currentStatus.slice("tool: ".length));
  }

  private rememberSubagent(conversationId: string): void {
    if (this.subagentIds.has(conversationId)) {
      this.subagentIds.delete(conversationId);
    } else if (this.subagentIds.size >= MAX_SUBAGENT_IDS) {
      const oldest = this.subagentIds.values().next().value;
      if (oldest !== undefined) {
        this.subagentIds.delete(oldest);
      }
    }
    this.subagentIds.add(conversationId);
  }

  private async isSubagentConversation(conversationId: string): Promise<boolean> {
    if (this.subagentIds.has(conversationId)) {
      this.rememberSubagent(conversationId);
      return true;
    }
    if (this.peers.has(conversationId)) {
      return false;
    }
    const active = this.activeMainId !== null ? this.peers.get(this.activeMainId) : undefined;
    if (!active || active.isIdle) {
      return false;
    }
    if (this.activeSubagentTool(active)) {
      this.rememberSubagent(conversationId);
      return true;
    }
    const creds = readWakeCredentials(active.conversationId);
    const lineage = creds ? await inspectConversationLineage(creds, conversationId) : undefined;
    if (lineage?.isSubagent === true) {
      this.rememberSubagent(conversationId);
      return true;
    }
    return false;
  }

  private retireIdlePeers(primaryKeepId: string | null, secondaryKeepId?: string | null): void {
    const idleIds: string[] = [];
    for (const [id, peer] of this.peers) {
      if (id !== primaryKeepId && id !== secondaryKeepId && peer.canRetireWhenIdle) {
        idleIds.push(id);
      }
    }
    for (const id of idleIds) {
      this.retirePeer(id);
    }
  }

  private retirePeer(conversationId: string): void {
    const existing = this.peers.get(conversationId);
    if (!existing) {
      return;
    }
    this.peers.delete(conversationId);
    if (this.activeMainId === conversationId) {
      this.activeMainId = null;
    }
    try {
      removeOwnedEndpoint(this.ownedIndexFiles.get(conversationId));
    } catch {
      // Best-effort title index cleanup must not interrupt peer shutdown.
    }
    this.ownedIndexFiles.delete(conversationId);
    const closing = existing
      .close()
      .catch(() => {
        // Ignore cleanup errors for retired peers.
      })
      .finally(() => {
        this.closingPeers.delete(closing);
      });
    this.closingPeers.add(closing);
  }

  private publishIndex(conversationId: string): void {
    if (this.socketPath === null) {
      return;
    }
    try {
      const indexEndpoint = writeConversationIndex(conversationId, {
        socketPath: this.socketPath,
        lsPid: this.lsPid,
        mcpPid: process.pid,
      });
      if (indexEndpoint) {
        this.ownedIndexFiles.set(conversationId, indexEndpoint);
      }
    } catch {
      // Title index is best-effort.
    }
  }

  private ensureMainPeer(
    conversationId: string,
    initial: {
      readonly cwd?: string | undefined;
      readonly transcriptPath?: string | undefined;
      readonly modelName?: string | undefined;
      readonly title?: string | undefined;
    },
  ): AgyPeer {
    const existing = this.peers.get(conversationId);
    if (existing) {
      this.retireIdlePeers(this.activeMainId, conversationId);
      return existing;
    }
    this.retireIdlePeers(conversationId);
    const peer = new AgyPeer(conversationId, this.config, {
      cwd: initial.cwd !== undefined && initial.cwd !== "" ? initial.cwd : process.cwd(),
      transcriptPath: initial.transcriptPath,
      modelName: initial.modelName,
      title: initial.title,
    });
    this.peers.set(conversationId, peer);
    this.activeMainId = conversationId;
    this.publishIndex(conversationId);
    peer.start();
    return peer;
  }

  private settleHookRetirements(peer: AgyPeer, payload: AgyHookInput): void {
    if (payload.hookEventName === "Stop" && payload.fullyIdle === false) {
      return;
    }
    if (payload.hookEventName === "Stop" || payload.fullyIdle === true) {
      this.retireIdlePeers(this.activeMainId);
    } else if (peer.conversationId !== this.activeMainId && peer.canRetireWhenIdle) {
      this.retirePeer(peer.conversationId);
    }
  }

  private async finishHookRequest(
    socket: net.Socket,
    peer: AgyPeer,
    payload: AgyHookInput,
    outcome: HookDispatchOutcome,
  ): Promise<void> {
    const hasBatch = outcome.batch !== undefined;
    if (hasBatch) {
      await writeHookResponse(socket, outcome);
    }
    this.settleHookRetirements(peer, payload);
    if (!hasBatch) {
      // With nothing to commit, reflect retirement before the hook observes its reply.
      writeJsonLineAndEnd(socket, outcome.response);
    }
  }

  private isClosed(): boolean {
    return this.closed;
  }

  private async handleHookRequest(socket: net.Socket, payload: AgyHookInput): Promise<void> {
    const convId = payload.conversationId;
    const isPreTool = payload.hookEventName === "PreToolUse";
    if (!isValidConversationId(convId) || this.closed) {
      writeJsonLineAndEnd(socket, isPreTool ? { decision: "allow" } : {});
      return;
    }
    const rootId = payload.rootConversationId;
    if (isValidConversationId(rootId)) {
      if (rootId !== convId) {
        this.rememberSubagent(convId);
        this.retirePeer(convId);
        writeJsonLineAndEnd(socket, isPreTool ? { decision: "allow" } : {});
        return;
      }
      this.subagentIds.delete(convId);
    } else if (await this.isSubagentConversation(convId)) {
      writeJsonLineAndEnd(socket, isPreTool ? { decision: "allow" } : {});
      return;
    }
    if (this.isClosed()) {
      writeJsonLineAndEnd(socket, isPreTool ? { decision: "allow" } : {});
      return;
    }
    const cwd =
      payload.cwd !== undefined && payload.cwd !== "" ? payload.cwd : payload.workspacePaths?.[0];
    const peer = this.ensureMainPeer(convId, {
      cwd,
      transcriptPath: payload.transcriptPath,
      modelName: payload.modelName,
    });
    const outcome = peer.onHookEvent(payload);
    if (payload.hookEventName === "SessionStart") {
      await peer.ensureConnected().catch(() => {
        // Reconnect timer will retry if broker startup is temporarily unavailable.
      });
    }
    await this.finishHookRequest(socket, peer, payload, outcome);
  }

  private handleTitleUpdate(request: ControlTitleRequest): void {
    if (this.subagentIds.has(request.conversationId)) {
      return;
    }
    const peer = this.ensureMainPeer(request.conversationId, {
      cwd: request.cwd,
      modelName: request.modelName,
      title: request.title,
    });
    peer.updateMetadata({
      cwd: request.cwd,
      modelName: request.modelName,
      title: request.title,
    });
  }

  private resolveToolConversation(context: AgyToolCallContext): string | undefined {
    if (isValidConversationId(context.conversationId)) {
      return context.conversationId;
    }
    if (this.activeMainId !== null) {
      return this.activeMainId;
    }
    return this.peers.size === 1 ? this.peers.keys().next().value : undefined;
  }

  private resolveMainPeerForTool(
    toolName: string,
    context: AgyToolCallContext,
  ): AgyPeer | ToolResultLike {
    if (this.closed) {
      return toolError("The Antigravity hub is shutting down.");
    }
    const subagentRefusal = () =>
      toolError(
        `${toolName} is available only to main agy sessions. Ask the main session to coordinate.`,
      );
    const hasConvId = isValidConversationId(context.conversationId);
    const hasRootId = isValidConversationId(context.rootConversationId);
    if (hasRootId) {
      if (!hasConvId) {
        return subagentRefusal();
      }
      if (context.conversationId !== context.rootConversationId) {
        this.rememberSubagent(context.conversationId);
        this.retirePeer(context.conversationId);
        return subagentRefusal();
      }
      this.subagentIds.delete(context.conversationId);
    }
    const conversationId = this.resolveToolConversation(context);
    if (conversationId === undefined) {
      return toolError(`Could not determine Antigravity conversation ID for ${toolName}.`);
    }
    if (!hasRootId && this.subagentIds.has(conversationId)) {
      return subagentRefusal();
    }
    const transcriptPath = inferTranscriptPath(context.artifactsDir);
    const peer = this.ensureMainPeer(conversationId, { transcriptPath });
    if (transcriptPath !== undefined) {
      peer.updateMetadata({ transcriptPath });
    }
    return peer;
  }

  async executeTool(
    params: IntercomToolParams,
    context: AgyToolCallContext,
    signal: AbortSignal | undefined,
    onProgress?: ReportToolProgress,
  ): Promise<ToolResultLike> {
    const resolved = this.resolveMainPeerForTool("intercom", context);
    if (!(resolved instanceof AgyPeer)) {
      return resolved;
    }
    return await resolved.executeTool(params, signal, onProgress);
  }

  async executeDelegate(
    params: DelegateInput,
    context: AgyToolCallContext,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const resolved = this.resolveMainPeerForTool("delegate", context);
    if (!(resolved instanceof AgyPeer)) {
      return resolved;
    }
    return await resolved.executeDelegate(params, signal);
  }

  async executeAgentRuns(
    params: RunsInput,
    context: AgyToolCallContext,
    signal?: AbortSignal,
  ): Promise<ToolResultLike> {
    const resolved = this.resolveMainPeerForTool("agent_runs", context);
    if (!(resolved instanceof AgyPeer)) {
      return resolved;
    }
    return await resolved.executeAgentRuns(params, signal);
  }

  close(): Promise<void> {
    this.closePromise ??= this.shutdown();
    return this.closePromise;
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    this.stopControlReclaim();
    const stopped = closeControlServer(this.server, this.ownedSocket, this.activeSockets);
    this.server = null;
    this.ownedSocket = null;
    this.socketPath = null;
    for (const conversationId of this.peers.keys()) {
      this.retirePeer(conversationId);
    }
    await Promise.allSettled([stopped, this.binding, this.failedServerClose, ...this.closingPeers]);
  }
}
