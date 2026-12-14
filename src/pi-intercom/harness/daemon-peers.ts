import type net from "node:net";
import { readClaudeLastMessage } from "../claude/transcript.ts";
import {
  defaultCodexHome,
  inferCodexHomeFromTranscript,
  readCodexLastMessage,
  readCodexThreadTitle,
} from "../codex/storage.ts";
import { sendViaCodexQueue } from "../codex/wake.ts";
import type { IntercomConfig } from "../config.ts";
import { writeJsonLineAndEndAsync, type DaemonHarness } from "./daemon-protocol.ts";
import type { PendingInboundBatch } from "./inbound-queue.ts";
import { ExternalPeer } from "./peer.ts";

export interface ManagedPeer {
  readonly key: string;
  readonly harness: DaemonHarness;
  readonly sessionId: string;
  readonly peer: ExternalPeer;
  ownerPid?: number | undefined;
  codexHome?: string | undefined;
  waiter?: net.Socket | undefined;
  suppressWaitUntil?: number | undefined;
}

export interface PeerInitialMetadata {
  readonly cwd: string;
  readonly transcriptPath?: string | undefined;
  readonly modelName?: string | undefined;
  readonly title?: string | undefined;
}

export interface HookDispatchOutcome {
  readonly response: Readonly<Record<string, unknown>>;
  readonly commit?: (() => void) | undefined;
  readonly rollback?: (() => void) | undefined;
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
        deliverWake: async (_id, _title, text) => {
          const waiter = entry.waiter;
          if (!waiter || waiter.destroyed || !waiter.writable) {
            return { ok: false, reason: "no_active_waiter" };
          }
          entry.waiter = undefined;
          return (await writeJsonLineAndEndAsync(waiter, { wake: true, text }))
            ? { ok: true }
            : { ok: false, reason: "waiter_write_failed" };
        },
        readLastMessage: (_id, transcriptPath, session, query) =>
          readClaudeLastMessage(transcriptPath, session, query),
      },
      initial,
    ),
  };
  return entry;
}

export function createManagedCodexPeer(
  config: IntercomConfig,
  sessionId: string,
  codexHome: string | undefined,
  initial: PeerInitialMetadata,
): ManagedPeer {
  const key = peerKey("codex", sessionId);
  const resolvedHome =
    codexHome ?? inferCodexHomeFromTranscript(initial.transcriptPath) ?? defaultCodexHome();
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
        wakeStatusNote: () => "Idle wake: Ready (codex queue + hook steering)",
        deliverWake: async (id, _title, text, context) => {
          if (!context.isIdle) {
            return { ok: false, reason: "session_busy" };
          }
          return await sendViaCodexQueue(id, text, {
            codexHome: entry.codexHome,
            cwd: initial.cwd,
          });
        },
        readLastMessage: (id, transcriptPath, session, query) =>
          readCodexLastMessage({
            threadId: id,
            transcriptPath,
            codexHome: entry.codexHome,
            session,
            query,
          }),
      },
      {
        ...initial,
        title: initial.title ?? readCodexThreadTitle(sessionId, resolvedHome),
      },
    ),
  };
  return entry;
}

export function buildHookDispatchOutcome(options: {
  readonly entry: ManagedPeer;
  readonly response: Readonly<Record<string, unknown>>;
  readonly batch: PendingInboundBatch | undefined;
  readonly rollbackStatus: string | undefined;
  readonly clearSuppressOnRollback?: boolean | undefined;
}): HookDispatchOutcome {
  const { entry, response, batch, rollbackStatus, clearSuppressOnRollback } = options;
  if (!batch) {
    return { response };
  }
  return {
    response,
    commit: () => batch.commit(),
    rollback: () => {
      batch.rollback();
      if (rollbackStatus !== undefined) {
        entry.peer.setStatus(rollbackStatus);
      }
      if (clearSuppressOnRollback === true) {
        entry.suppressWaitUntil = undefined;
      }
    },
  };
}
