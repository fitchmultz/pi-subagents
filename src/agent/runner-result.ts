import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { getDeferredBranch } from "../shared/session-entries.ts";
import type { AccountingState, Launch, Result } from "./contracts.ts";
import { errorText } from "./host.ts";
import { deadlineExceeded } from "./persistent.ts";
import { runOutcome } from "./run-state.ts";
import { runDirectory, write } from "./storage.ts";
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

export interface EndedRun {
  readonly session: AgentSession;
  readonly baseline: ReadonlySet<string>;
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
  write(path.join(directory, "result.json"), {
    id: launch.id,
    owner: launch.owner,
    status: stopping ? "stopped" : "failed",
    endedAt: Date.now(),
    error,
  });
  if (!fs.existsSync(path.join(directory, "output.txt"))) {
    fs.writeFileSync(path.join(directory, "output.txt"), "", { mode: 0o600 });
  }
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
  const terminal = settledReply(getDeferredBranch(run.session.sessionManager), run.baseline);
  const message = terminal?.message;
  const outcome = runOutcome(run.stopping, message, run.error, run.handled === true);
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
    output: output(message),
    terminalFailure,
    ...(conversationUsage === undefined ? {} : { conversationUsage }),
  };
}

export function saveResult(
  base: string,
  settled: ReturnType<typeof captureResult>,
  changedFiles: string[] | undefined,
): void {
  const directory = runDirectory(base, settled.result.id);
  fs.writeFileSync(path.join(directory, "output.txt"), settled.output, {
    mode: 0o600,
  });
  write(path.join(directory, "result.json"), {
    ...settled.result,
    ...(changedFiles !== undefined ? { changedFiles } : {}),
  });
  if (settled.conversationUsage !== undefined) {
    writeConversationUsageSnapshot(
      base,
      settled.conversationUsage.rootId,
      settled.conversationUsage.snapshot,
    );
  }
}
