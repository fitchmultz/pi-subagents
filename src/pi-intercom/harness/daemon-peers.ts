import type net from "node:net";
import type { readProcessClock } from "../../shared/post-exit-stdio-guard.ts";
import { defaultCodexHome, type CodexAppServerPool } from "../codex/app-server.ts";
import { trySteerCodexDaemon } from "../codex/daemon-steer.ts";
import { sendViaCodexQueue } from "../codex/wake.ts";
import type { IntercomConfig } from "../config.ts";
import {
  writeJsonLineAndEndAsync,
  type DaemonHarness,
  type HookDispatchOutcome,
} from "./daemon-protocol.ts";
import { emptyExternalLastResult } from "./delivery.ts";
import { ExternalPeer } from "./peer.ts";

const MISSING_CLAUDE_ENTRY_ERROR =
  "Requested completed assistant response is not cached for this Claude Code session.";

export interface ManagedPeer {
  readonly key: string;
  readonly harness: DaemonHarness;
  readonly sessionId: string;
  readonly peer: ExternalPeer;
  ownerPid?: number | undefined;
  ownerIdentity?:
    | {
        readonly birth: string;
        readonly observedAt: number;
        readonly clock: ReturnType<typeof readProcessClock>;
      }
    | undefined;
  codexHome?: string | undefined;
  codexHooksObserved?: boolean | undefined;
  codexThreadCreatedAtMs?: number | undefined;
  waiter?: net.Socket | undefined;
  suppressWaitUntil?: number | undefined;
}

export interface PeerInitialMetadata {
  readonly cwd: string;
  readonly transcriptPath?: string | undefined;
  readonly modelName?: string | undefined;
  readonly title?: string | undefined;
}

export function peerKey(harness: DaemonHarness, sessionId: string): string {
  return `${harness}:${sessionId}`;
}

export function createManagedClaudePeer(
  config: IntercomConfig,
  sessionId: string,
  initial: PeerInitialMetadata,
): ManagedPeer {
  const key = peerKey("claude", sessionId);
  const entry: ManagedPeer = {
    key,
    harness: "claude",
    sessionId,
    peer: new ExternalPeer(
      sessionId,
      config,
      {
        harness: "claude",
        wakeStatusNote: () =>
          entry.waiter !== undefined && !entry.waiter.destroyed
            ? "Idle wake: Ready (asyncRewake hook)"
            : "Idle wake: Active-turn hook delivery active (arm Stop asyncRewake hook for instant idle wake)",
        deliverWake: async (_id, _title, text, context) => {
          if (
            !context.isIdle ||
            (entry.suppressWaitUntil !== undefined && Date.now() < entry.suppressWaitUntil)
          ) {
            return { ok: false, reason: "session_busy" };
          }
          const waiter = entry.waiter;
          if (!waiter || waiter.destroyed || !waiter.writable) {
            return { ok: false, reason: "no_active_waiter" };
          }
          entry.waiter = undefined;
          if (!(await writeJsonLineAndEndAsync(waiter, { wake: true, text }))) {
            return { ok: false, reason: "waiter_write_failed" };
          }
          entry.peer.setStatus("working");
          return { ok: true };
        },
        readLastMessage: (_id, _transcriptPath, session, query) =>
          emptyExternalLastResult({
            session,
            entryId: query.entryId,
            missingError: MISSING_CLAUDE_ENTRY_ERROR,
          }),
      },
      initial,
    ),
  };
  return entry;
}

export function createManagedCodexPeer(options: {
  readonly config: IntercomConfig;
  readonly appServers: CodexAppServerPool;
  readonly sessionId: string;
  readonly codexHome: string | undefined;
  readonly initial: PeerInitialMetadata;
}): ManagedPeer {
  const { config, appServers, sessionId, codexHome, initial } = options;
  const key = peerKey("codex", sessionId);
  const resolvedHome = codexHome !== undefined && codexHome !== "" ? codexHome : defaultCodexHome();
  async function hasCodexHooks(): Promise<boolean> {
    if (entry.codexHooksObserved === true) {
      return true;
    }
    const installedAt = await appServers.trustedCodexHooksMtimeMs(entry.codexHome);
    if (installedAt === undefined) {
      return false;
    }
    // MCP registration can publish the peer before the first title read finishes.
    if (entry.codexThreadCreatedAtMs === undefined) {
      const info = await appServers.readThreadInfo(sessionId, entry.codexHome);
      entry.codexThreadCreatedAtMs ??= info.createdAtMs;
      if (info.title !== undefined) {
        entry.peer.updateTitle(info.title);
      }
    }
    return (
      entry.codexThreadCreatedAtMs !== undefined && installedAt <= entry.codexThreadCreatedAtMs
    );
  }

  const entry: ManagedPeer = {
    key,
    harness: "codex",
    sessionId,
    codexHome: resolvedHome,
    peer: new ExternalPeer(
      sessionId,
      config,
      {
        harness: "codex",
        wakeStatusNote: () =>
          entry.codexHooksObserved === true
            ? "Idle wake: Ready (codex queue). Codex steering hooks active."
            : "No Codex hooks observed for this thread. Run node dist/pi-intercom/codex/install-hooks.js, then start a new thread or restart Codex.",
        deliverWake: async (id, _title, text) => {
          const steered = await trySteerCodexDaemon(id, text, entry.codexHome);
          if (steered.ok) {
            return steered;
          }
          // Stop may have marked the peer idle or closed while the daemon request was in flight.
          if (entry.peer.isClosed()) {
            return { ok: false, reason: "peer_closed" };
          }
          const { isIdle } = entry.peer;
          if (!isIdle) {
            return { ok: false, reason: "session_busy" };
          }
          if ((await hasCodexHooks()) && (await appServers.hasActiveTurn(id, entry.codexHome))) {
            if (!entry.peer.isClosed()) {
              entry.peer.setStatus("working");
            }
          }
          // A hook may have started a turn or closed the peer while the native probes were in flight.
          if (entry.peer.isClosed()) {
            return { ok: false, reason: "peer_closed" };
          }
          if (!entry.peer.isIdle) {
            return { ok: false, reason: "session_busy" };
          }
          return await sendViaCodexQueue(id, text, {
            codexHome: entry.codexHome,
            cwd: entry.peer.currentCwd,
          });
        },
        readLastMessage: (id, _transcriptPath, session, query) =>
          appServers.readLastMessage({
            threadId: id,
            codexHome: entry.codexHome,
            session,
            query,
          }),
      },
      initial,
    ),
  };
  return entry;
}

export function additionalContextResponse(
  peer: ExternalPeer,
  hookEventName: string,
): HookDispatchOutcome {
  const batch = peer.queue.take();
  if (!batch) {
    return { response: {} };
  }
  return {
    batch,
    response: { hookSpecificOutput: { hookEventName, additionalContext: batch.text } },
  };
}

export function stopResponse(peer: ExternalPeer, retryIdleWake?: () => void): HookDispatchOutcome {
  const batch = peer.queue.take();
  if (!batch) {
    peer.setStatus("idle");
    return { response: {} };
  }
  peer.setStatus("working");
  return {
    batch,
    response: { decision: "block", reason: batch.text },
    onRollback: () => {
      peer.setStatus("idle");
      retryIdleWake?.();
    },
  };
}
