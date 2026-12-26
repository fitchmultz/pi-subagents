import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { runActivitySchema, type Launch, type RunActivity } from "./contracts.ts";
import type { RunStatus } from "./run-state.ts";
import { read, runDirectory, write } from "./storage.ts";

function activityFile(base: string, launch: Launch): string {
  return path.join(runDirectory(base, launch.id), "activity.json");
}

export function readRunActivity(
  base: string,
  launch: Launch,
  status: RunStatus,
): RunActivity | undefined {
  if (status !== "running") {
    return undefined;
  }
  try {
    return read(activityFile(base, launch), runActivitySchema);
  } catch {
    return undefined;
  }
}

const duration = new Intl.DurationFormat("en", { style: "narrow" });

export function formatActivityAge(since: number, now = Date.now()): string {
  if (!Number.isFinite(since) || !Number.isFinite(now) || now < since) {
    return "0s";
  }
  const seconds = Math.floor((now - since) / 1000);
  const minutes = Math.floor(seconds / 60);
  const formatted = duration.format({
    hours: Math.floor(minutes / 60),
    minutes: minutes % 60,
    seconds: minutes < 60 ? seconds % 60 : 0,
  });
  return formatted.length === 0 ? "0s" : formatted;
}

export function activityLabel(
  { phase, since, tools, running }: RunActivity,
  now = Date.now(),
): string {
  const age = formatActivityAge(since, now);
  if (phase === "tool" && tools.length > 0) {
    const shown = tools.slice(0, 2);
    const extra = Math.max(tools.length, running ?? 0) - shown.length;
    return `tool: ${shown.join(", ")}${extra > 0 ? ` (+${extra})` : ""} ${age}`;
  }
  if (phase === "responding") {
    return `waiting for model ${age}`;
  }
  return `${phase === "calling" ? "calling tool" : phase} ${age}`;
}

export function activitySummary(activity: RunActivity, now = Date.now()): string {
  const parts = [activityLabel(activity, now)];
  if (activity.lastTurnAt !== undefined) {
    parts.push(`last turn ${formatActivityAge(activity.lastTurnAt, now)} ago`);
  }
  if (activity.recentTools.length > 0) {
    const tools = activity.recentTools
      .slice(-3)
      .map(({ name, ok }) => `${name} (${ok ? "ok" : "err"})`);
    parts.push(`recent tools: ${tools.join(", ")}`);
  }
  return parts.join("; ");
}

const blockPhases = { text: "writing", thinking: "thinking", toolCall: "calling" } as const;

export interface ActivityPhaseInput {
  readonly runningTools: number;
  readonly streaming: AgentSession["state"]["streamingMessage"];
  readonly compacting: boolean;
  readonly retrying: boolean;
  readonly busy: boolean;
}

export function classifyActivityPhase(input: ActivityPhaseInput): RunActivity["phase"] | "idle" {
  if (input.runningTools > 0) {
    return "tool";
  }
  const content = input.streaming?.role === "assistant" ? input.streaming.content : undefined;
  if (content !== undefined) {
    const last = content.at(-1)?.type;
    return last === undefined ? "responding" : blockPhases[last];
  }
  if (input.compacting) {
    return "compacting";
  }
  if (input.retrying) {
    return "retrying";
  }
  return input.busy ? "working" : "idle";
}

export function trackRunActivity(
  base: string,
  launch: Launch,
  session: AgentSession,
): { close: () => void } {
  const file = activityFile(base, launch);
  const runningTools = new Map<string, string>();
  let streaming = session.state.streamingMessage;
  let compacting = session.isCompacting;
  let retrying = session.isRetrying;
  const activity: RunActivity = { phase: "working", since: Date.now(), tools: [], recentTools: [] };
  const nextPhase = (): RunActivity["phase"] => {
    const phase = classifyActivityPhase({
      runningTools: runningTools.size,
      streaming,
      compacting,
      retrying,
      busy: true,
    });
    return phase === "idle" ? "working" : phase;
  };
  const sync = (force = false): void => {
    const phase = nextPhase();
    if (!force && phase === activity.phase) {
      return;
    }
    if (phase !== activity.phase) {
      activity.phase = phase;
      activity.since = Date.now();
    }
    activity.tools = runningTools.values().take(3).toArray();
    activity.running = runningTools.size;
    try {
      write(file, activity);
    } catch {
      // Activity is best effort and must never interrupt the child.
    }
  };
  const onTool = (
    event: Extract<AgentSessionEvent, { type: "tool_execution_start" | "tool_execution_end" }>,
  ): void => {
    if (event.parentToolCallId !== undefined) {
      return;
    }
    const name = event.toolName.slice(0, 64);
    if (event.type === "tool_execution_start") {
      runningTools.set(event.toolCallId, name);
    } else {
      runningTools.delete(event.toolCallId);
      activity.recentTools.push({ name, ok: !event.isError, at: Date.now() });
      activity.recentTools = activity.recentTools.slice(-3);
    }
    sync(true);
  };
  const onMessage = (
    event: Extract<AgentSessionEvent, { type: "message_start" | "message_update" | "message_end" }>,
  ): void => {
    if (event.message.role !== "assistant") {
      return;
    }
    streaming = event.type === "message_end" ? undefined : event.message;
    sync();
  };
  const onLifecycle = (type: AgentSessionEvent["type"]): void => {
    if (type === "compaction_start" || type === "compaction_end") {
      compacting = type === "compaction_start";
      sync();
    } else if (type === "auto_retry_start" || type === "auto_retry_end") {
      retrying = type === "auto_retry_start";
      sync();
    }
  };
  const onEvent = (event: AgentSessionEvent): void => {
    if (
      event.type === "message_start" ||
      event.type === "message_update" ||
      event.type === "message_end"
    ) {
      onMessage(event);
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      onTool(event);
    } else if (event.type === "turn_end") {
      streaming = undefined;
      activity.lastTurnAt = Date.now();
      sync(true);
    } else {
      onLifecycle(event.type);
    }
  };
  sync(true);
  const unsubscribe = session.subscribe(onEvent);
  return {
    close() {
      unsubscribe();
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Readers ignore leftover snapshots for settled runs.
      }
    },
  };
}
