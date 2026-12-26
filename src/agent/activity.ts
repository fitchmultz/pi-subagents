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

const blockPhases = { thinking: "thinking", text: "writing", toolCall: "calling" } as const;

export function trackRunActivity(
  base: string,
  launch: Launch,
  session: AgentSession,
): { close: () => void } {
  const file = activityFile(base, launch);
  const runningTools = new Map<string, string>();
  const activity: RunActivity = { phase: "working", since: Date.now(), tools: [], recentTools: [] };
  const publish = (phase?: RunActivity["phase"]): void => {
    if (phase !== undefined) {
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
  const canRespond = () => runningTools.size === 0 && !session.isCompacting && !session.isRetrying;
  const toolEvent = (
    event: Extract<AgentSessionEvent, { type: "tool_execution_start" | "tool_execution_end" }>,
  ): void => {
    if (event.parentToolCallId !== undefined) {
      return;
    }
    const name = event.toolName.slice(0, 64);
    if (event.type === "tool_execution_start") {
      runningTools.set(event.toolCallId, name);
      publish(activity.phase === "tool" ? undefined : "tool");
      return;
    }
    runningTools.delete(event.toolCallId);
    activity.recentTools.push({ name, ok: !event.isError, at: Date.now() });
    activity.recentTools = activity.recentTools.slice(-3);
    if (runningTools.size > 0) {
      publish();
    } else if (session.isCompacting) {
      publish("compacting");
    } else {
      publish(session.isRetrying ? "retrying" : "working");
    }
  };
  const messageEvent = (
    event: Extract<AgentSessionEvent, { type: "message_start" | "message_update" }>,
  ): void => {
    if (event.message.role !== "assistant") {
      return;
    }
    const block = event.message.content.at(-1)?.type;
    const phase = block === undefined ? "responding" : blockPhases[block];
    if (phase !== activity.phase && canRespond()) {
      publish(phase);
    }
  };
  const lifecycle = (type: AgentSessionEvent["type"]): void => {
    if (type === "compaction_start") {
      publish("compacting");
    } else if (type === "auto_retry_start") {
      publish("retrying");
    } else if (type === "compaction_end" && runningTools.size === 0 && !session.isRetrying) {
      publish("working");
    } else if (type === "auto_retry_end" && runningTools.size === 0 && !session.isCompacting) {
      publish("working");
    }
  };
  publish();
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" || event.type === "message_update") {
      messageEvent(event);
    } else if (event.type === "tool_execution_start" || event.type === "tool_execution_end") {
      toolEvent(event);
    } else if (event.type === "turn_end") {
      activity.lastTurnAt = Date.now();
      publish(canRespond() ? "working" : undefined);
    } else {
      lifecycle(event.type);
    }
  });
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
