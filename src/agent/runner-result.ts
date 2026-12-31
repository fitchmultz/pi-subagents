import * as fs from "node:fs";
import * as path from "node:path";
import type {
  AgentSession,
  SessionEntry,
  SessionMessageEntry,
} from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { readInboundEntry } from "../pi-intercom/inbound-record.ts";
import { isExplicitCompactionDetails } from "../pi-intercom/lifecycle.ts";
import { nativePeerId } from "../pi-intercom/session-targets.ts";
import { getDeferredBranch } from "../shared/session-entries.ts";
import { hasErrorCode } from "../shared/unknown.ts";
import type { AccountingState, Launch, Result } from "./contracts.ts";
import { errorText } from "./host.ts";
import { deadlineExceeded } from "./persistent.ts";
import { posthorseRecoveryReason } from "./reports.ts";
import { runOutcome, stopReply } from "./run-state.ts";
import { runDirectory, write, writeText } from "./storage.ts";
import {
  buildConversationUsageSnapshot,
  writeConversationUsageSnapshot,
  type ConversationUsageSnapshot,
} from "./session-usage.ts";
import { accountingFields, settledReply, type UsageIndex } from "./usage.ts";

function output(message: AssistantMessage | undefined): string {
  return (
    message?.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("\n") ?? ""
  );
}

function isSiblingNotification(
  entry: Extract<SessionEntry, { type: "custom_message" }>,
  owner: string,
  self: string,
): boolean {
  if (entry.customType !== "intercom_message" || !entry.display) {
    return false;
  }
  const inbound = readInboundEntry(entry);
  return (
    inbound !== undefined &&
    inbound.from.parentSessionId === owner &&
    inbound.from.id !== self &&
    inbound.message.human === undefined &&
    inbound.message.replyHint === undefined
  );
}

function isReportHousekeeping(
  entry: SessionEntry,
  automaticCompactions: ReadonlySet<string> | undefined,
): boolean {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" && entry.message.content === "";
    case "custom_message":
      return entry.customType === "intercom-siblings" && !entry.display;
    case "custom":
    case "usage":
    case "label":
    case "session_info":
      return true;
    case "compaction": {
      const reason = posthorseRecoveryReason(entry);
      return (
        reason === "threshold" ||
        reason === "overflow" ||
        (automaticCompactions?.has(entry.id) === true &&
          !isExplicitCompactionDetails(entry.details))
      );
    }
    case "branch_summary":
    case "context_edit":
    case "model_change":
    case "thinking_level_change":
      return false;
  }
}

type SiblingTail =
  | { readonly kind: "terminal" | "wake" | "reply" }
  | { readonly kind: "retry"; readonly targetId: string };

function scanTailMessage(
  { id, message }: SessionMessageEntry,
  tail: SiblingTail,
  terminalId: string,
): SiblingTail | { readonly kind: "report"; readonly message: AssistantMessage } | undefined {
  if (message.role !== "assistant") {
    return;
  }
  if (tail.kind === "retry") {
    return id === tail.targetId &&
      message.stopReason === "error" &&
      !message.content.some((block) => block.type === "toolCall")
      ? { kind: "wake" }
      : undefined;
  }
  if (id === terminalId) {
    return { kind: "wake" };
  }
  if (tail.kind !== "reply") {
    return;
  }
  switch (stopReply(message)) {
    case "visible":
      return { kind: "report", message };
    case "silent":
      return { kind: "wake" };
    case undefined:
      return;
  }
}

/** Walk only the active suffix. Every silent reply must have answered a sibling notification. */
function reportBeforeSiblingWakes(
  branch: readonly SessionEntry[],
  terminalId: string,
  { baseline, automaticCompactions }: EndedRun,
  { owner, sessionId }: Launch,
): AssistantMessage | undefined {
  const self = nativePeerId(sessionId);
  let tail: SiblingTail = { kind: "terminal" };
  for (let index = branch.length - 1; index >= 0; index--) {
    const entry = branch[index];
    if (entry === undefined || baseline.has(entry.id)) {
      break;
    }
    if (isReportHousekeeping(entry, automaticCompactions)) {
      continue;
    }
    if (entry.type === "message") {
      const next = scanTailMessage(entry, tail, terminalId);
      if (next === undefined) {
        return;
      }
      if (next.kind === "report") {
        return next.message;
      }
      tail = next;
      continue;
    }
    if (entry.type === "custom_message") {
      if (
        (tail.kind !== "wake" && tail.kind !== "reply") ||
        !isSiblingNotification(entry, owner, self)
      ) {
        return;
      }
      tail = { kind: "reply" };
      continue;
    }
    // The failed attempt must belong to this reply, before reaching its sibling input.
    if (entry.type !== "context_edit" || tail.kind !== "wake" || entry.replacement !== null) {
      return;
    }
    tail = { kind: "retry", targetId: entry.targetId };
  }
  return;
}

export interface EndedRun {
  readonly session: AgentSession;
  readonly baseline: ReadonlySet<string>;
  readonly automaticCompactions?: ReadonlySet<string>;
  readonly accounting: UsageIndex;
  readonly stopping: boolean;
  readonly error?: string | undefined;
  readonly handled?: boolean | undefined;
}

function usage(
  launch: Launch,
  run: EndedRun,
  reply: ReturnType<typeof settledReply>,
): AccountingState {
  const terminal = reply?.id;
  const trailingUsage = reply?.trailingUsage ?? [];
  try {
    return {
      kind: "verified",
      ...run.accounting.read(launch, run.baseline, terminal, trailingUsage),
      terminalEntryId: terminal,
    };
  } catch (error) {
    return terminal === undefined
      ? { kind: "unavailable", error: errorText(error), terminalEntryId: undefined }
      : {
          kind: "pending",
          error: errorText(error),
          pending: {
            terminalCandidate: terminal,
            baseline: [...run.baseline],
            ...(trailingUsage.length > 0 ? { trailingUsage } : {}),
          },
        };
  }
}

export function saveTerminalResult(
  base: string,
  launch: Launch,
  stopping: boolean,
  error: string,
): void {
  const directory = runDirectory(base, launch.id);
  if (fs.existsSync(path.join(directory, "result.json"))) {
    return;
  }
  try {
    writeText(path.join(directory, "output.txt"), "", true);
  } catch (writeError) {
    if (!hasErrorCode(writeError, "EEXIST")) {
      throw writeError;
    }
  }
  write(path.join(directory, "result.json"), {
    id: launch.id,
    owner: launch.owner,
    status: stopping ? "stopped" : "failed",
    endedAt: Date.now(),
    error,
  });
}

export function captureResult(
  launch: Launch,
  run: EndedRun,
): {
  result: Result;
  output: string;
  terminalFailure: boolean;
  conversationUsage?: { readonly rootId: string; readonly snapshot: ConversationUsageSnapshot };
} {
  const branch = getDeferredBranch(run.session.sessionManager);
  const terminal = settledReply(branch, run.baseline);
  const message = terminal?.message;
  const report =
    terminal !== undefined &&
    !run.stopping &&
    run.error === undefined &&
    run.handled !== true &&
    stopReply(terminal.message) === "silent"
      ? reportBeforeSiblingWakes(branch, terminal.id, run, launch)
      : undefined;
  const reply = report ?? message;
  const outcome = runOutcome(run.stopping, reply, run.error, run.handled === true);
  const accounting = usage(launch, run, terminal);
  const conversationUsage = buildConversationUsageSnapshot(launch, run.accounting.prefixView());
  const result: Result = {
    id: launch.id,
    owner: launch.owner,
    ...outcome,
    endedAt: Date.now(),
    ...accountingFields(accounting),
  };
  const terminalFailure =
    outcome.status === "failed" &&
    (run.error !== undefined || (message?.stopReason === "error" && !deadlineExceeded(message)));
  return {
    result,
    output: output(reply),
    terminalFailure,
    ...(conversationUsage === undefined ? {} : { conversationUsage }),
  };
}

export function saveResult(base: string, settled: ReturnType<typeof captureResult>): void {
  const directory = runDirectory(base, settled.result.id);
  writeText(path.join(directory, "output.txt"), settled.output);
  write(path.join(directory, "result.json"), settled.result);
  if (settled.conversationUsage !== undefined) {
    writeConversationUsageSnapshot(
      base,
      settled.conversationUsage.rootId,
      settled.conversationUsage.snapshot,
    );
  }
}
