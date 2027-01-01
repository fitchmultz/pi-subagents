import net from "node:net";
import { join } from "node:path";
import {
  isChildProcessReplaced,
  observeProcessExits,
  readChildProcessIdentity,
  readProcessClock,
} from "../../shared/post-exit-stdio-guard.ts";
import { MAX_FRAME_SIZE_BYTES } from "../broker/framing.ts";
import {
  getHarnessRuntimeDir,
  harnessControlSocketPath,
  preparePrivateSocketPath,
} from "../broker/paths.ts";
import { acquireSpawnClaim } from "../broker/spawn-claim.ts";
import { loadConfig, type IntercomConfig } from "../config.ts";
import { RemoteDevices } from "../devices.ts";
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
  createManagedClaudePeer,
  createManagedCodexPeer,
  peerKey,
  type ManagedPeer,
} from "./daemon-peers.ts";
import {
  isSocketLive,
  MCP_TOOL_TIMEOUT_MS,
  optionalNonEmptyString,
  optionalPositivePid,
  writeJsonLineAndEnd,
  writeHookResponse,
  type HookDispatchOutcome,
  type ClaudeToolContext,
  type CodexToolContext,
  type DaemonHarness,
} from "./daemon-protocol.ts";
import { BoundedLineBuffer } from "./line-buffer.ts";
import { parseExternalToolCall } from "./mcp-server.ts";
import type { ReportToolProgress } from "./peer-tools.ts";
import {
  captureEndpointIdentity,
  closeControlServer,
  listenControlServer,
  isPidDead,
  isPidMissing,
  removeOwnedEndpoint,
} from "./paths.ts";
import type { ExternalPeer } from "./peer.ts";
import { externalIntercomToolTimeout } from "./tool-budget.ts";
import { isValidExternalSessionId, type OwnedEndpoint } from "./types.ts";

const CODEX_TITLE_EVENTS: ReadonlySet<string> = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "Stop",
]);

interface ToolReports {
  readonly budget: ((params: IntercomToolParams) => void) | undefined;
  readonly progress: ReportToolProgress | undefined;
}

function shouldRefreshCodexTitle(event: string | undefined): boolean {
  return event !== undefined && CODEX_TITLE_EVENTS.has(event);
}

const IDLE_SHUTDOWN_MS = 5000;
const LIVENESS_SWEEP_MS = 5000;
const MAX_TOOL_CORRELATIONS = 512;
const CONTROL_DRAIN_MS = 350;

const CLAUDE_SUPPRESS_CLEAR_EVENTS = new Set([
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolBatch",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "StopFailure",
  "Interrupt",
  "SessionEnd",
]);

function isOwnerDead(entry: ManagedPeer): boolean {
  const { ownerPid, ownerIdentity } = entry;
  return (
    ownerPid !== undefined &&
    (isPidDead(ownerPid) ||
      (ownerIdentity !== undefined &&
        ownerIdentity.birth !== "unverified" &&
        isChildProcessReplaced(
          ownerPid,
          ownerIdentity.birth,
          ownerIdentity.observedAt,
          ownerIdentity.clock,
        )))
  );
}

function updateOwner(entry: ManagedPeer, pid: number | undefined): void {
  if (entry.ownerPid === pid) {
    return;
  }
  entry.ownerPid = pid;
  entry.ownerIdentity =
    pid === undefined
      ? undefined
      : {
          observedAt: Date.now(),
          clock: readProcessClock(),
          birth: readChildProcessIdentity(pid) ?? "unverified",
        };
}

export class ExternalHarnessHub {
  private readonly config: IntercomConfig;
  private readonly devices: RemoteDevices;
  private readonly autoShutdownOnIdle: boolean;
  private readonly peers = new Map<string, ManagedPeer>();
  private readonly claudeToolUses = new Map<string, ClaudeToolCorrelation>();
  private readonly activeSockets = new Set<net.Socket>();
  private readonly closingPeers = new Set<Promise<void>>();
  private closePromise?: Promise<void>;
  private readonly codexAppServers = new CodexAppServerPool();
  private binding: Promise<string | null> | null = null;
  private server: net.Server | null = null;
  private ownedSocket: OwnedEndpoint | null = null;
  private socketPath: string | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private ownerSweep: Promise<void> | undefined;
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
    this.devices = new RemoteDevices(this.config, false);
    this.autoShutdownOnIdle = options.autoShutdownOnIdle ?? false;
  }

  start(): Promise<string | null> {
    if (this.closed || this.server !== null) {
      return Promise.resolve(this.socketPath);
    }
    this.binding ??= this.bindControlSocket().finally(() => {
      this.binding = null;
    });
    return this.binding;
  }

  private async bindControlSocket(): Promise<string | null> {
    const socketPath = preparePrivateSocketPath(harnessControlSocketPath());
    const existing = captureEndpointIdentity(socketPath);
    if (existing) {
      if ((await isSocketLive(socketPath)) || this.closed) {
        return null;
      }
      removeOwnedEndpoint(existing);
    }
    const server = net.createServer((socket) => this.handleConnection(socket));
    let owned: OwnedEndpoint;
    try {
      owned = await listenControlServer(server, socketPath);
    } catch (error) {
      await server[Symbol.asyncDispose]();
      if (await isSocketLive(socketPath)) {
        return null;
      }
      throw error;
    }
    if (this.closed) {
      await closeControlServer(server, owned, this.activeSockets);
      return null;
    }
    this.server = server;
    this.ownedSocket = owned;
    this.socketPath = socketPath;
    server.on("error", (failure) => this.handleControlServerError(server, failure));
    this.sweepTimer = setInterval(() => this.sweepDeadOwners(), LIVENESS_SWEEP_MS);
    this.sweepTimer.unref();
    this.scheduleIdleCheck();
    return socketPath;
  }

  private handleControlServerError(server: net.Server, error: Error): void {
    if (this.server !== server || this.closed) {
      return;
    }
    process.stderr.write(`pi-intercom harness hub server error: ${errorMessage(error)}\n`);
    void this.close().catch(() => {
      // Ignore shutdown errors after control server failure.
    });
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
    if (this.closed || this.ownerSweep !== undefined) {
      return;
    }
    this.ownerSweep = this.retireExitedOwners()
      .catch((error: unknown) => {
        process.stderr.write(`pi-intercom harness owner sweep error: ${errorMessage(error)}\n`);
      })
      .finally(() => {
        this.ownerSweep = undefined;
      });
  }

  private async retireExitedOwners(): Promise<void> {
    const owners = [...this.peers.values()].flatMap((entry) => {
      const { ownerPid: pid, ownerIdentity: claim } = entry;
      return pid === undefined ? [] : [{ entry, pid, claim }];
    });
    const missing = new Set([...new Set(owners.map(({ pid }) => pid))].filter(isPidMissing));
    const live = owners.filter(({ pid }) => !missing.has(pid));
    const exits = await observeProcessExits(
      live.map(({ pid, claim }) => ({
        pid,
        identity: claim?.birth ?? "unverified",
        published: claim?.observedAt,
        clock: claim?.clock,
      })),
    );
    if (this.closed) {
      return;
    }
    const exited = [
      ...owners.filter(({ pid }) => missing.has(pid)),
      ...live.filter((_, index) => exits[index] === true),
    ];
    for (const { entry, pid, claim } of exited) {
      if (
        this.peers.get(entry.key) === entry &&
        entry.ownerPid === pid &&
        entry.ownerIdentity === claim
      ) {
        this.retirePeerByKey(entry.key);
      }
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
    const closing = entry.peer
      .close()
      .catch(() => {
        // Ignore cleanup errors for retired peers.
      })
      .finally(() => {
        this.closingPeers.delete(closing);
        this.scheduleIdleCheck();
      });
    this.closingPeers.add(closing);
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
        updateOwner(existing, options.ownerPid);
      } else if (isOwnerDead(existing)) {
        updateOwner(existing, undefined);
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
    updateOwner(entry, options.ownerPid);
    this.peers.set(key, entry);
    entry.peer.start();
    if (options.harness === "codex" && options.title === undefined) {
      this.refreshCodexTitle(entry);
    }
    return entry;
  }

  private refreshCodexTitle(entry: ManagedPeer): void {
    void this.codexAppServers
      .readThreadInfo(entry.sessionId, entry.codexHome)
      .then(({ title, createdAtMs }) => {
        const current = this.peers.get(entry.key);
        if (this.closed || current !== entry) {
          return;
        }
        current.codexThreadCreatedAtMs ??= createdAtMs;
        if (title !== undefined) {
          current.peer.updateTitle(title);
        }
      })
      .catch(() => {
        // Codex thread titles are best-effort.
      });
  }

  private handleConnection(socket: net.Socket): void {
    if (this.closed) {
      socket.destroy();
      return;
    }
    this.clearIdleTimer();
    this.activeSockets.add(socket);
    const buffer = new BoundedLineBuffer(MAX_FRAME_SIZE_BYTES);
    let handled = false;

    socket.on("close", () => {
      this.activeSockets.delete(socket);
      this.scheduleIdleCheck();
    });
    socket.on("error", () => {
      // Short-lived hook or cancelled waiter connections may close early.
    });
    socket.on("data", (chunk: Buffer) => {
      if (handled || this.closed) {
        return;
      }
      const newline = chunk.indexOf(10);
      if (!buffer.append(newline === -1 ? chunk : chunk.subarray(0, newline))) {
        handled = true;
        writeJsonLineAndEnd(socket, {});
        return;
      }
      if (newline === -1) {
        return;
      }
      handled = true;
      const line = buffer.take() ?? "";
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
    if (!isRecord(parsed) || typeof parsed["type"] !== "string") {
      writeJsonLineAndEnd(socket, {});
      return;
    }
    switch (parsed["type"]) {
      case "ping":
        writeJsonLineAndEnd(socket, { ok: true, listTimeoutMs: this.config.listTimeoutMs });
        return;
      case "wait_inbound":
        await this.handleWaitInbound(socket, parsed);
        return;
      case "hook": {
        await writeHookResponse(socket, await this.handleHookRequest(parsed));
        return;
      }
      case "title":
        this.handleTitleRequest(parsed);
        writeJsonLineAndEnd(socket, {});
        return;
      case "tool": {
        if (socket.closed || socket.destroyed) {
          return;
        }
        const controller = new AbortController();
        const onClose = () => controller.abort();
        socket.once("close", onClose);
        try {
          const reportBudget =
            parsed["reportToolBudget"] === true
              ? (params: IntercomToolParams) => {
                  const toolTimeoutMs = externalIntercomToolTimeout(
                    params,
                    this.config,
                    this.devices,
                  );
                  if (toolTimeoutMs > MCP_TOOL_TIMEOUT_MS) {
                    // Announce a long budget on the same socket before starting the operation.
                    socket.write(`${JSON.stringify({ toolTimeoutMs })}\n`);
                  }
                }
              : undefined;
          const reportProgress: ReportToolProgress | undefined =
            parsed["reportToolProgress"] === true
              ? (toolProgress) => {
                  if (!socket.destroyed && socket.writable && !controller.signal.aborted) {
                    socket.write(`${JSON.stringify({ toolProgress })}\n`);
                  }
                }
              : undefined;
          const result = await this.handleToolRequest(parsed, controller.signal, {
            budget: reportBudget,
            progress: reportProgress,
          });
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

  private isEntryLive(entry: ManagedPeer): boolean {
    return !this.closed && this.peers.get(entry.key) === entry;
  }

  private canArmWaiter(socket: net.Socket, entry: ManagedPeer): boolean {
    return !socket.closed && !socket.destroyed && this.isEntryLive(entry);
  }

  private async handleWaitInbound(
    socket: net.Socket,
    request: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    if (socket.closed || socket.destroyed || this.closed) {
      return;
    }
    const sessionId = optionalNonEmptyString(request, "sessionId");
    if (request["harness"] !== "claude" || !isValidExternalSessionId(sessionId)) {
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
      updateOwner(entry, ownerPid);
    }
    const suppressed =
      entry.suppressWaitUntil !== undefined && Date.now() < entry.suppressWaitUntil;
    if (!suppressed && entry.peer.isIdle) {
      const batch = entry.peer.queue.take();
      if (batch !== undefined) {
        const delivered = await writeHookResponse(socket, {
          response: { wake: true, text: batch.text },
          batch,
        });
        if (delivered && this.isEntryLive(entry)) {
          entry.peer.setStatus("working");
        }
        return;
      }
    }
    if (!this.canArmWaiter(socket, entry)) {
      return;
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
    if (request["harness"] === "claude") {
      return await this.handleClaudeHook(
        request["payload"],
        optionalPositivePid(request, "ownerPid"),
      );
    }
    if (request["harness"] === "codex") {
      return await this.handleCodexHook(
        request["payload"],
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
    const outcome = applyClaudeHookEvent(entry.peer, input, {
      cancelWaiter: () => this.cancelWaiterByKey(entry.key),
      closePeer: () => this.retirePeerByKey(entry.key),
    });
    const blockedStop = input.hookEventName === "Stop" && outcome.batch !== undefined;
    if (blockedStop) {
      entry.suppressWaitUntil = Date.now() + 2000;
    } else if (
      input.hookEventName !== undefined &&
      CLAUDE_SUPPRESS_CLEAR_EVENTS.has(input.hookEventName)
    ) {
      entry.suppressWaitUntil = undefined;
    }
    if (input.hookEventName === "SessionStart") {
      await entry.peer.ensureConnected().catch(() => {
        // Reconnect timer retries if broker startup is temporarily unavailable.
      });
    }
    if (!blockedStop) {
      return outcome;
    }
    return {
      ...outcome,
      onRollback: () => {
        outcome.onRollback?.();
        entry.suppressWaitUntil = undefined;
      },
    };
  }

  private async handleCodexHook(
    rawPayload: unknown,
    ownerPid: number | undefined,
    codexHome: string | undefined,
  ): Promise<HookDispatchOutcome> {
    const input = parseCodexHookInput(rawPayload);
    const sessionId = input.threadId ?? input.sessionId;
    if (
      !isValidExternalSessionId(sessionId) ||
      input.agentId !== undefined ||
      (input.threadId !== undefined &&
        input.sessionId !== undefined &&
        input.threadId !== input.sessionId)
    ) {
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
    entry.codexHooksObserved = true;
    const outcome = applyCodexHookEvent(entry.peer, input, {
      closePeer: () => this.retirePeerByKey(entry.key),
    });
    if (shouldRefreshCodexTitle(input.hookEventName)) {
      this.refreshCodexTitle(entry);
    }
    if (input.hookEventName === "SessionStart") {
      await entry.peer.ensureConnected().catch(() => {
        // Reconnect timer retries if broker startup is temporarily unavailable.
      });
    }
    return outcome;
  }

  private handleTitleRequest(request: Readonly<Record<string, unknown>>): void {
    const harness = request["harness"];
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
    const harness = request["harness"];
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
    if (entry.codexHooksObserved === true && entry.peer.isIdle) {
      entry.peer.setStatus("working");
    }
    if (!entry.peer.hasTitle) {
      this.refreshCodexTitle(entry);
    }
    return entry;
  }

  private executeOnPeer(
    peer: ExternalPeer,
    tool: "intercom" | "delegate" | "agent_runs",
    args: unknown,
    signal: AbortSignal | undefined,
    reports: ToolReports,
  ): Promise<ToolResultLike> {
    const parsed = parseExternalToolCall({ name: tool, arguments: args });
    if (!parsed.ok) {
      return Promise.resolve(
        toolError(parsed.kind === "invalid" ? parsed.message : `Unknown tool: ${parsed.name}`),
      );
    }
    switch (parsed.tool) {
      case "intercom":
        reports.budget?.(parsed.value);
        return peer.executeTool(parsed.value, signal, reports.progress);
      case "delegate":
        return peer.executeDelegate(parsed.value, signal);
      case "agent_runs":
        return peer.executeAgentRuns(parsed.value, signal);
    }
  }

  private async handleToolRequest(
    request: Readonly<Record<string, unknown>>,
    signal: AbortSignal | undefined,
    reports: ToolReports,
  ): Promise<ToolResultLike> {
    if (this.closed) {
      return toolError("The harness hub is shutting down.");
    }
    const tool = request["tool"];
    if (tool !== "intercom" && tool !== "delegate" && tool !== "agent_runs") {
      return toolError(`Unknown tool: ${String(tool)}`);
    }
    const rawContext = isRecord(request["context"]) ? request["context"] : {};
    if (request["harness"] === "claude") {
      const resolved = this.resolveClaudePeerForTool(tool, {
        sessionId: optionalNonEmptyString(rawContext, "sessionId"),
        toolUseId: optionalNonEmptyString(rawContext, "toolUseId"),
        agentId: optionalNonEmptyString(rawContext, "agentId"),
        cwd: optionalNonEmptyString(rawContext, "cwd"),
        ownerPid: optionalPositivePid(rawContext, "ownerPid"),
      });
      return "peer" in resolved
        ? await this.executeOnPeer(resolved.peer, tool, request["args"], signal, reports)
        : resolved;
    }
    if (request["harness"] === "codex") {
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
        ? await this.executeOnPeer(resolved.peer, tool, request["args"], signal, reports)
        : resolved;
    }
    return toolError(`Unsupported harness: ${String(request["harness"])}`);
  }

  close(): Promise<void> {
    this.closePromise ??= this.shutdown();
    return this.closePromise;
  }

  private async shutdown(): Promise<void> {
    this.closed = true;
    this.clearIdleTimer();
    if (this.sweepTimer !== null) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    const stopped = closeControlServer(
      this.server,
      this.ownedSocket,
      this.activeSockets,
      CONTROL_DRAIN_MS,
    );
    this.server = null;
    this.ownedSocket = null;
    this.socketPath = null;
    for (const key of this.peers.keys()) {
      this.cancelWaiterByKey(key);
    }
    await Promise.allSettled([stopped, this.binding, this.ownerSweep]);
    for (const key of this.peers.keys()) {
      this.retirePeerByKey(key);
    }
    await Promise.allSettled([this.codexAppServers[Symbol.asyncDispose](), ...this.closingPeers]);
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
