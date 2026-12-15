import * as fs from "node:fs";
import net from "node:net";
import { join } from "node:path";
import type { DelegateInput, RunsInput } from "../../agent/tool-schemas.ts";
import { MAX_FRAME_SIZE_BYTES } from "../broker/framing.ts";
import {
  getHarnessRuntimeDir,
  harnessControlSocketPath,
  preparePrivateSocketPath,
} from "../broker/paths.ts";
import { acquireSpawnClaim } from "../broker/spawn-claim.ts";
import { loadConfig, type IntercomConfig } from "../config.ts";
import type { IntercomToolParams, ToolResultLike } from "../runtime-types.ts";
import { toolError } from "../tool-arguments.ts";
import { errorMessage, isRecord } from "../validation.ts";
import {
  applyClaudeHookEvent,
  parseClaudeHookInput,
  type ClaudeToolCorrelation,
} from "../claude/hooks.ts";
import { CodexAppServerPool, defaultCodexHome } from "../codex/app-server.ts";
import { applyCodexHookEvent, parseCodexHookInput } from "../codex/hooks.ts";
import {
  buildHookDispatchOutcome,
  createManagedClaudePeer,
  createManagedCodexPeer,
  peerKey,
  type HookDispatchOutcome,
  type ManagedPeer,
} from "./daemon-peers.ts";
import {
  isSocketLive,
  optionalNonEmptyString,
  optionalPositivePid,
  writeJsonLineAndEnd,
  writeJsonLineAndEndAsync,
  type ClaudeToolContext,
  type CodexToolContext,
  type DaemonHarness,
} from "./daemon-protocol.ts";
import type { PendingInboundBatch } from "./inbound-queue.ts";
import { parseExternalToolCall } from "./mcp-server.ts";
import {
  captureEndpointIdentity,
  isOwnedEndpointCurrent,
  isPidDead,
  removeOwnedEndpoint,
} from "./paths.ts";
import type { ExternalPeer } from "./peer.ts";
import { isValidExternalSessionId, type OwnedEndpoint } from "./types.ts";

const CODEX_TITLE_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
]);

function shouldRefreshCodexTitle(event: string | undefined): boolean {
  return event !== undefined && CODEX_TITLE_EVENTS.has(event);
}

const IDLE_SHUTDOWN_MS = 5000;
const LIVENESS_SWEEP_MS = 5000;
const MAX_TOOL_CORRELATIONS = 512;

export class ExternalHarnessHub {
  private readonly config: IntercomConfig;
  private readonly autoShutdownOnIdle: boolean;
  private readonly peers = new Map<string, ManagedPeer>();
  private readonly claudeToolUses = new Map<string, ClaudeToolCorrelation>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly codexAppServers = new CodexAppServerPool();
  private server: net.Server | null = null;
  private ownedSocket: OwnedEndpoint | null = null;
  private socketPath: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    options: {
      readonly config?: IntercomConfig | undefined;
      readonly autoShutdownOnIdle?: boolean | undefined;
    } = {},
  ) {
    this.config =
      options.config ??
      loadConfig(() => {
        // Silence config warnings in detached daemon mode.
      });
    this.autoShutdownOnIdle = options.autoShutdownOnIdle ?? false;
  }

  get controlSocketPath(): string | null {
    return this.socketPath;
  }

  get peerCount(): number {
    return this.peers.size;
  }

  async start(): Promise<string | null> {
    const socketPath = preparePrivateSocketPath(harnessControlSocketPath());
    const existing = captureEndpointIdentity(socketPath);
    if (existing) {
      if (await isSocketLive(socketPath)) {
        return null;
      }
      removeOwnedEndpoint(existing);
    }
    const server = net.createServer((socket) => this.handleConnection(socket));
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, () => {
          try {
            fs.chmodSync(socketPath, 0o600);
            resolve();
          } catch (error) {
            reject(error);
          }
        });
      });
    } catch (error) {
      server.close();
      if (await isSocketLive(socketPath)) {
        return null;
      }
      throw error;
    }
    if (this.closed) {
      removeOwnedEndpoint(captureEndpointIdentity(socketPath));
      server.close();
      return null;
    }
    this.server = server;
    this.ownedSocket = captureEndpointIdentity(socketPath) ?? null;
    this.socketPath = socketPath;
    this.sweepTimer = setInterval(() => this.sweepDeadOwners(), LIVENESS_SWEEP_MS);
    this.sweepTimer.unref();
    this.scheduleIdleCheck();
    return socketPath;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private scheduleIdleCheck(): void {
    if (!this.autoShutdownOnIdle || this.closed) {
      return;
    }
    if (this.peers.size > 0 || this.activeSockets.size > 0) {
      this.clearIdleTimer();
      return;
    }
    if (this.idleTimer !== null) {
      return;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.peers.size === 0 && this.activeSockets.size === 0) {
        void this.close().catch(() => {
          // Ignore idle shutdown cleanup errors.
        });
      }
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref();
  }

  private sweepDeadOwners(): void {
    const deadKeys: string[] = [];
    for (const entry of this.peers.values()) {
      if (entry.ownerPid !== undefined && isPidDead(entry.ownerPid)) {
        deadKeys.push(entry.key);
      }
    }
    for (const key of deadKeys) {
      this.retirePeerByKey(key);
    }
  }

  private recordClaudeToolUse(correlation: ClaudeToolCorrelation): void {
    if (this.claudeToolUses.has(correlation.toolUseId)) {
      this.claudeToolUses.delete(correlation.toolUseId);
    } else if (this.claudeToolUses.size >= MAX_TOOL_CORRELATIONS) {
      const oldest = this.claudeToolUses.keys().next().value;
      if (oldest !== undefined) {
        this.claudeToolUses.delete(oldest);
      }
    }
    this.claudeToolUses.set(correlation.toolUseId, correlation);
  }

  private cancelWaiterByKey(key: string): void {
    const entry = this.peers.get(key);
    const waiter = entry?.waiter;
    if (!entry || !waiter) {
      return;
    }
    entry.waiter = undefined;
    writeJsonLineAndEnd(waiter, { wake: false });
  }

  private retirePeerByKey(key: string): void {
    const entry = this.peers.get(key);
    if (!entry) {
      return;
    }
    this.cancelWaiterByKey(key);
    this.peers.delete(key);
    void entry.peer
      .close()
      .catch(() => {
        // Ignore cleanup errors for retired peers.
      })
      .finally(() => {
        this.scheduleIdleCheck();
      });
  }

  private ensurePeer(options: {
    readonly harness: DaemonHarness;
    readonly sessionId: string;
    readonly cwd?: string | undefined;
    readonly transcriptPath?: string | undefined;
    readonly modelName?: string | undefined;
    readonly title?: string | undefined;
    readonly ownerPid?: number | undefined;
    readonly codexHome?: string | undefined;
  }): ManagedPeer {
    const key = peerKey(options.harness, options.sessionId);
    const existing = this.peers.get(key);
    if (existing) {
      if (options.ownerPid !== undefined) {
        existing.ownerPid = options.ownerPid;
      }
      if (options.codexHome !== undefined && options.codexHome !== "") {
        existing.codexHome = options.codexHome;
      }
      return existing;
    }
    this.clearIdleTimer();
    const initial = {
      cwd: options.cwd !== undefined && options.cwd !== "" ? options.cwd : process.cwd(),
      transcriptPath: options.transcriptPath,
      modelName: options.modelName,
      title: options.title,
    };
    const entry =
      options.harness === "claude"
        ? createManagedClaudePeer(this.config, options.sessionId, initial)
        : createManagedCodexPeer({
            config: this.config,
            appServers: this.codexAppServers,
            sessionId: options.sessionId,
            codexHome: options.codexHome,
            initial,
          });
    entry.ownerPid = options.ownerPid;
    this.peers.set(key, entry);
    entry.peer.start();
    if (options.harness === "codex" && options.title === undefined) {
      this.refreshCodexTitle(entry);
    }
    return entry;
  }

  private refreshCodexTitle(entry: ManagedPeer): void {
    void this.codexAppServers
      .readThreadTitle(entry.sessionId, entry.codexHome)
      .then((title) => {
        if (!this.closed && this.peers.get(entry.key) === entry && title !== undefined) {
          entry.peer.updateTitle(title);
        }
      })
      .catch(() => {
        // Codex thread titles are best-effort.
      });
  }

  private handleConnection(socket: net.Socket): void {
    this.clearIdleTimer();
    this.activeSockets.add(socket);
    let buffer = "";
    let handled = false;
    socket.setEncoding("utf8");

    socket.on("close", () => {
      this.activeSockets.delete(socket);
      this.scheduleIdleCheck();
    });
    socket.on("error", () => {
      // Short-lived hook or cancelled waiter connections may close early.
    });
    socket.on("data", (chunk: string) => {
      if (handled) {
        return;
      }
      buffer += chunk;
      if (Buffer.byteLength(buffer) > MAX_FRAME_SIZE_BYTES) {
        handled = true;
        writeJsonLineAndEnd(socket, {});
        return;
      }
      const newline = buffer.indexOf("\n");
      if (newline === -1) {
        return;
      }
      handled = true;
      const line = buffer.slice(0, newline);
      void this.dispatchLine(socket, line).catch(() => {
        writeJsonLineAndEnd(socket, {});
      });
    });
  }

  private async dispatchLine(socket: net.Socket, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      writeJsonLineAndEnd(socket, {});
      return;
    }
    if (!isRecord(parsed) || typeof parsed.type !== "string") {
      writeJsonLineAndEnd(socket, {});
      return;
    }
    switch (parsed.type) {
      case "ping":
        writeJsonLineAndEnd(socket, { ok: true });
        return;
      case "wait_inbound":
        await this.handleWaitInbound(socket, parsed);
        return;
      case "hook": {
        const outcome = await this.handleHookRequest(parsed);
        const delivered = await writeJsonLineAndEndAsync(socket, outcome.response);
        if (delivered) {
          outcome.commit?.();
        } else {
          outcome.rollback?.();
        }
        return;
      }
      case "title":
        this.handleTitleRequest(parsed);
        writeJsonLineAndEnd(socket, {});
        return;
      case "tool": {
        const controller = new AbortController();
        const onClose = () => controller.abort();
        socket.once("close", onClose);
        try {
          const result = await this.handleToolRequest(parsed, controller.signal);
          writeJsonLineAndEnd(socket, { result });
        } finally {
          socket.off("close", onClose);
        }
        return;
      }
      case "mcp_detach":
        this.handleMcpDetach(parsed);
        writeJsonLineAndEnd(socket, {});
        return;
      default:
        writeJsonLineAndEnd(socket, {});
    }
  }

  private async handleWaitInbound(
    socket: net.Socket,
    request: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    const sessionId = optionalNonEmptyString(request, "sessionId");
    if (request.harness !== "claude" || !isValidExternalSessionId(sessionId)) {
      writeJsonLineAndEnd(socket, { wake: false });
      return;
    }
    const entry = this.peers.get(peerKey("claude", sessionId));
    if (!entry) {
      writeJsonLineAndEnd(socket, { wake: false });
      return;
    }
    const ownerPid = optionalPositivePid(request, "ownerPid");
    if (ownerPid !== undefined) {
      entry.ownerPid = ownerPid;
    }
    if (entry.suppressWaitUntil !== undefined && Date.now() < entry.suppressWaitUntil) {
      writeJsonLineAndEnd(socket, { wake: false });
      return;
    }
    if (entry.peer.isIdle) {
      const batch = entry.peer.takeQueuedInbound({ requireWake: true });
      if (batch !== undefined) {
        const delivered = await writeJsonLineAndEndAsync(socket, {
          wake: true,
          text: batch.text,
        });
        if (delivered) {
          batch.commit();
          entry.peer.setStatus("working");
        } else {
          batch.rollback();
        }
        return;
      }
    }
    this.cancelWaiterByKey(entry.key);
    entry.waiter = socket;
    socket.once("close", () => {
      if (entry.waiter === socket) {
        entry.waiter = undefined;
      }
    });
  }

  private async handleHookRequest(
    request: Readonly<Record<string, unknown>>,
  ): Promise<HookDispatchOutcome> {
    if (request.harness === "claude") {
      return await this.handleClaudeHook(request.payload, optionalPositivePid(request, "ownerPid"));
    }
    if (request.harness === "codex") {
      return await this.handleCodexHook(
        request.payload,
        optionalPositivePid(request, "ownerPid"),
        optionalNonEmptyString(request, "codexHome"),
      );
    }
    return { response: {} };
  }

  private recordClaudePreToolUse(
    input: ReturnType<typeof parseClaudeHookInput>,
    sessionId: string,
  ): void {
    if (input.hookEventName === "PreToolUse" && input.toolUseId !== undefined) {
      this.recordClaudeToolUse({
        toolUseId: input.toolUseId,
        sessionId,
        agentId: input.agentId,
        cwd: input.cwd,
        transcriptPath: input.transcriptPath,
        modelName: input.modelName,
      });
    }
  }

  private async handleClaudeHook(
    rawPayload: unknown,
    ownerPid: number | undefined,
  ): Promise<HookDispatchOutcome> {
    const input = parseClaudeHookInput(rawPayload);
    const sessionId = input.sessionId;
    if (!isValidExternalSessionId(sessionId)) {
      return { response: {} };
    }
    this.recordClaudePreToolUse(input, sessionId);
    if (input.agentId !== undefined) {
      return { response: {} };
    }
    const entry = this.ensurePeer({
      harness: "claude",
      sessionId,
      cwd: input.newCwd ?? input.cwd,
      transcriptPath: input.transcriptPath,
      modelName: input.toModel ?? input.modelName,
      title: input.sessionTitle,
      ownerPid,
    });
    let batch: PendingInboundBatch | undefined;
    let rollbackStatus: string | undefined;
    const response = applyClaudeHookEvent(entry.peer, input, {
      cancelWaiter: () => this.cancelWaiterByKey(entry.key),
      closePeer: () => this.retirePeerByKey(entry.key),
      deferCommit: (pending, status) => {
        batch = pending;
        rollbackStatus = status;
      },
    });
    const blockedStop = input.hookEventName === "Stop" && "decision" in response;
    entry.suppressWaitUntil = blockedStop ? Date.now() + 2000 : undefined;
    if (input.hookEventName === "SessionStart") {
      await entry.peer.ensureConnected().catch(() => {
        // Reconnect timer retries if broker startup is temporarily unavailable.
      });
    }
    return buildHookDispatchOutcome({
      entry,
      response,
      batch,
      rollbackStatus,
      clearSuppressOnRollback: blockedStop,
    });
  }

  private async handleCodexHook(
    rawPayload: unknown,
    ownerPid: number | undefined,
    codexHome: string | undefined,
  ): Promise<HookDispatchOutcome> {
    const input = parseCodexHookInput(rawPayload);
    const sessionId = input.threadId ?? input.sessionId;
    if (!isValidExternalSessionId(sessionId) || input.agentId !== undefined) {
      return { response: {} };
    }
    const resolvedHome =
      codexHome !== undefined && codexHome !== "" ? codexHome : defaultCodexHome();
    const entry = this.ensurePeer({
      harness: "codex",
      sessionId,
      cwd: input.workspaceCwd ?? input.cwd,
      transcriptPath: input.transcriptPath,
      modelName: input.modelName,
      ownerPid,
      codexHome: resolvedHome,
    });
    let batch: PendingInboundBatch | undefined;
    let rollbackStatus: string | undefined;
    const response = applyCodexHookEvent(entry.peer, input, {
      closePeer: () => this.retirePeerByKey(entry.key),
      deferCommit: (pending, status) => {
        batch = pending;
        rollbackStatus = status;
      },
    });
    if (shouldRefreshCodexTitle(input.hookEventName)) {
      this.refreshCodexTitle(entry);
    }
    if (input.hookEventName === "SessionStart") {
      await entry.peer.ensureConnected().catch(() => {
        // Reconnect timer retries if broker startup is temporarily unavailable.
      });
    }
    return buildHookDispatchOutcome({ entry, response, batch, rollbackStatus });
  }

  private handleTitleRequest(request: Readonly<Record<string, unknown>>): void {
    const harness = request.harness;
    const sessionId = optionalNonEmptyString(request, "sessionId");
    if ((harness !== "claude" && harness !== "codex") || !isValidExternalSessionId(sessionId)) {
      return;
    }
    const entry = this.peers.get(peerKey(harness, sessionId));
    if (!entry) {
      return;
    }
    entry.peer.updateMetadata({
      cwd: optionalNonEmptyString(request, "cwd"),
      modelName: optionalNonEmptyString(request, "modelName"),
      transcriptPath: optionalNonEmptyString(request, "transcriptPath"),
      title: optionalNonEmptyString(request, "title"),
    });
  }

  private handleMcpDetach(request: Readonly<Record<string, unknown>>): void {
    const harness = request.harness;
    if (harness !== "claude" && harness !== "codex") {
      return;
    }
    const ownerPid = optionalPositivePid(request, "ownerPid");
    if (ownerPid !== undefined && isPidDead(ownerPid)) {
      this.sweepDeadOwners();
    }
  }

  private lookupClaudeCorrelation(context: ClaudeToolContext): ClaudeToolCorrelation | undefined {
    return context.toolUseId !== undefined ? this.claudeToolUses.get(context.toolUseId) : undefined;
  }

  private claudePeerInit(
    sessionId: string,
    context: ClaudeToolContext,
    correlation: ClaudeToolCorrelation | undefined,
  ) {
    return {
      harness: "claude" as const,
      sessionId,
      cwd: correlation?.cwd ?? context.cwd,
      transcriptPath: correlation?.transcriptPath,
      modelName: correlation?.modelName,
      ownerPid: context.ownerPid,
    };
  }

  private uniquePeerSessionForOwner(
    harness: DaemonHarness,
    ownerPid: number | undefined,
  ): string | undefined {
    if (ownerPid === undefined) {
      return undefined;
    }
    let matched: string | undefined;
    for (const entry of this.peers.values()) {
      if (entry.harness !== harness || entry.ownerPid !== ownerPid) {
        continue;
      }
      if (matched !== undefined) {
        return undefined;
      }
      matched = entry.sessionId;
    }
    return matched;
  }

  private resolveClaudePeerForTool(
    toolName: string,
    context: ClaudeToolContext,
  ): ManagedPeer | ToolResultLike {
    const correlation = this.lookupClaudeCorrelation(context);
    const agentId = context.agentId ?? correlation?.agentId;
    if (agentId !== undefined && agentId !== "") {
      return toolError(
        `${toolName} is available only to main Claude Code sessions. Ask the main session to coordinate.`,
      );
    }
    const sessionId =
      correlation?.sessionId ??
      context.sessionId ??
      this.uniquePeerSessionForOwner("claude", context.ownerPid);
    if (!isValidExternalSessionId(sessionId)) {
      return toolError(`Could not determine Claude Code session ID for ${toolName}.`);
    }
    return this.ensurePeer(this.claudePeerInit(sessionId, context, correlation));
  }

  private isCodexSubagentContext(context: CodexToolContext): boolean {
    if (context.parentThreadId !== undefined && context.parentThreadId !== "") {
      return true;
    }
    if (context.subagentKind !== undefined && context.subagentKind !== "") {
      return true;
    }
    return (
      context.threadId !== undefined &&
      context.sessionId !== undefined &&
      context.threadId !== context.sessionId
    );
  }

  private resolveCodexPeerForTool(
    toolName: string,
    context: CodexToolContext,
  ): ManagedPeer | ToolResultLike {
    if (this.isCodexSubagentContext(context)) {
      return toolError(
        `${toolName} is available only to main Codex sessions. Ask the main session to coordinate.`,
      );
    }
    const threadId = context.threadId ?? context.sessionId;
    if (!isValidExternalSessionId(threadId)) {
      return toolError(`Could not determine Codex thread ID for ${toolName}.`);
    }
    const entry = this.ensurePeer({
      harness: "codex",
      sessionId: threadId,
      cwd: context.cwd,
      modelName: context.model,
      codexHome: context.codexHome,
      ownerPid: context.ownerPid,
    });
    entry.peer.updateMetadata({
      modelName: context.model,
    });
    this.refreshCodexTitle(entry);
    return entry;
  }

  private executeOnPeer(
    peer: ExternalPeer,
    tool: "intercom" | "delegate" | "agent_runs",
    args: unknown,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const parsed = parseExternalToolCall({ name: tool, arguments: args });
    if (!parsed.ok) {
      return Promise.resolve(
        toolError(parsed.kind === "invalid" ? parsed.message : `Unknown tool: ${parsed.name}`),
      );
    }
    switch (parsed.tool) {
      case "intercom":
        return peer.executeTool(parsed.value, signal);
      case "delegate":
        return peer.executeDelegate(parsed.value, signal);
      case "agent_runs":
        return peer.executeAgentRuns(parsed.value, signal);
    }
  }

  private async handleToolRequest(
    request: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
  ): Promise<ToolResultLike> {
    const tool = request.tool;
    if (tool !== "intercom" && tool !== "delegate" && tool !== "agent_runs") {
      return toolError(`Unknown tool: ${String(tool)}`);
    }
    const rawContext = isRecord(request.context) ? request.context : {};
    if (request.harness === "claude") {
      const resolved = this.resolveClaudePeerForTool(tool, {
        sessionId: optionalNonEmptyString(rawContext, "sessionId"),
        toolUseId: optionalNonEmptyString(rawContext, "toolUseId"),
        agentId: optionalNonEmptyString(rawContext, "agentId"),
        cwd: optionalNonEmptyString(rawContext, "cwd"),
        ownerPid: optionalPositivePid(rawContext, "ownerPid"),
      });
      return "peer" in resolved
        ? await this.executeOnPeer(resolved.peer, tool, request.args, signal)
        : resolved;
    }
    if (request.harness === "codex") {
      const resolved = this.resolveCodexPeerForTool(tool, {
        threadId: optionalNonEmptyString(rawContext, "threadId"),
        sessionId: optionalNonEmptyString(rawContext, "sessionId"),
        parentThreadId: optionalNonEmptyString(rawContext, "parentThreadId"),
        subagentKind: optionalNonEmptyString(rawContext, "subagentKind"),
        model: optionalNonEmptyString(rawContext, "model"),
        cwd: optionalNonEmptyString(rawContext, "cwd"),
        codexHome: optionalNonEmptyString(rawContext, "codexHome"),
        ownerPid: optionalPositivePid(rawContext, "ownerPid"),
      });
      return "peer" in resolved
        ? await this.executeOnPeer(resolved.peer, tool, request.args, signal)
        : resolved;
    }
    return toolError(`Unsupported harness: ${String(request.harness)}`);
  }

  async executeToolDirect(options: {
    readonly harness: DaemonHarness;
    readonly tool: "intercom" | "delegate" | "agent_runs";
    readonly args: IntercomToolParams | DelegateInput | RunsInput;
    readonly context: ClaudeToolContext | CodexToolContext;
    readonly signal?: AbortSignal | undefined;
  }): Promise<ToolResultLike> {
    return await this.handleToolRequest(
      {
        type: "tool",
        harness: options.harness,
        tool: options.tool,
        args: options.args,
        context: options.context,
      },
      options.signal,
    );
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.clearIdleTimer();
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const entries = [...this.peers.values()];
    for (const entry of entries) {
      this.cancelWaiterByKey(entry.key);
    }
    this.peers.clear();
    this.codexAppServers.closeAll();
    await Promise.allSettled(entries.map((entry) => entry.peer.close()));
    const server = this.server;
    const ownedSocket = this.ownedSocket;
    this.server = null;
    this.ownedSocket = null;
    this.socketPath = null;
    if (server) {
      if (isOwnedEndpointCurrent(ownedSocket ?? undefined)) {
        removeOwnedEndpoint(ownedSocket ?? undefined);
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
        });
      } else {
        server.unref();
      }
    }
  }
}

async function runHarnessDaemon(): Promise<void> {
  preparePrivateSocketPath(harnessControlSocketPath());
  const release = acquireSpawnClaim(join(getHarnessRuntimeDir(), "hub.spawn.lock"));
  if (release === undefined) {
    return;
  }
  const hub = new ExternalHarnessHub({ autoShutdownOnIdle: true });
  let bound: string | null = null;
  try {
    bound = await hub.start();
  } finally {
    release();
  }
  if (bound === null) {
    await hub.close();
    return;
  }
  const stop = () => {
    void hub
      .close()
      .catch(() => {
        // Ignore shutdown errors when exiting on signal.
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

if (import.meta.main) {
  try {
    await runHarnessDaemon();
  } catch (error: unknown) {
    process.stderr.write(`pi-intercom harness hub daemon failed: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  }
}
