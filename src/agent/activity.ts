import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { runActivitySchema, type Launch, type RunActivity } from "./contracts.ts";
import { narrowDuration, type RunStatus } from "./run-state.ts";
import { read, runDirectory, writeLiveSnapshot, writeLiveSnapshotText } from "./storage.ts";

function activityFile(base: string, launch: Launch): string {
  return path.join(runDirectory(base, launch.id), "activity.json");
}

export const stalledMarker = "model-stalled";

// Pi surfaces SDK and adapter deadlines and may append a transport cause.
function isModelTransportTimeout(error: string): boolean {
  // Google Interactions can wrap the transport error from an incomplete response's next hop.
  const transportError =
    /^Google Interactions ended with status "incomplete" .*Could not resume the incomplete response: (.+)\)$/s.exec(
      error,
    )?.[1] ?? error;
  return (
    /^Request timed out\.(?:$|: )/.test(transportError) ||
    /^WebSocket (?:idle|connect) timeout after \d+ms(?:$|: )/.test(transportError) ||
    /^(?:Unexpected HTTP client error: Error: )?[a-z][\w -]* response headers timed out after \d+ms$/i.test(
      transportError,
    ) ||
    /(?:^|: )(?:Body Timeout Error \(UND_ERR_BODY_TIMEOUT\)|Headers Timeout Error \(UND_ERR_HEADERS_TIMEOUT\))$/.test(
      transportError,
    ) ||
    /(?:^|: )Connect Timeout Error(?: \([^)\r\n]+\))? \(UND_ERR_CONNECT_TIMEOUT\)$/.test(
      transportError,
    ) ||
    /^(?:Body|Headers) Timeout Error$/.test(transportError)
  );
}

function hasStreamProgress(
  event: Extract<AgentSessionEvent, { type: "message_update" }>["assistantMessageEvent"],
): boolean {
  if (
    event.type === "text_delta" ||
    event.type === "thinking_delta" ||
    event.type === "toolcall_delta"
  ) {
    return event.delta.length > 0;
  }
  if (event.type === "text_end" || event.type === "thinking_end") {
    return event.content.length > 0;
  }
  return event.type === "toolcall_end";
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

export function formatActivityAge(since: number, now = Date.now()): string {
  if (!Number.isFinite(since) || !Number.isFinite(now) || now < since) {
    return "0s";
  }
  const seconds = Math.floor((now - since) / 1000);
  const minutes = Math.floor(seconds / 60);
  return narrowDuration(Math.floor(minutes / 60), minutes % 60, minutes < 60 ? seconds % 60 : 0);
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

export function writeRetryingActivity(base: string, launch: Launch, retrying: boolean): void {
  const file = activityFile(base, launch);
  try {
    if (retrying) {
      writeLiveSnapshot(file, {
        phase: "retrying",
        since: Date.now(),
        tools: [],
        running: 0,
        recentTools: [],
      });
    } else {
      fs.rmSync(file, { force: true });
    }
  } catch {
    // Activity is best effort and must never interrupt the child.
  }
}

export function trackRunActivity(
  base: string,
  launch: Launch,
  session: AgentSession,
): { setRetrying: (retrying: boolean) => void; close: () => void } {
  const file = activityFile(base, launch);
  const marker = path.join(path.dirname(file), stalledMarker);
  const runningTools = new Map<string, string>();
  let streaming = session.state.streamingMessage;
  let compacting = session.isCompacting;
  let retrying = session.isRetrying;
  let recoveryRetrying = false;
  let stalled: boolean | undefined;
  const setStalled = (value: boolean): void => {
    if (stalled === value) {
      return;
    }
    try {
      if (value) {
        writeLiveSnapshotText(marker, "");
      } else {
        fs.rmSync(marker, { force: true });
      }
      stalled = value;
    } catch {
      // Stall evidence is best effort and never stores the provider error.
    }
  };
  const activity: RunActivity = { phase: "working", since: Date.now(), tools: [], recentTools: [] };
  const nextPhase = (): RunActivity["phase"] => {
    const phase = classifyActivityPhase({
      runningTools: runningTools.size,
      streaming,
      compacting,
      retrying: retrying || recoveryRetrying,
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
      writeLiveSnapshot(file, activity);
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
    if (
      stalled === true &&
      event.type === "message_update" &&
      hasStreamProgress(event.assistantMessageEvent)
    ) {
      setStalled(false);
    }
    streaming = event.type === "message_end" ? undefined : event.message;
    sync();
  };
  const onLifecycle = (event: AgentSessionEvent): void => {
    const { type } = event;
    if (type === "compaction_start" || type === "compaction_end") {
      compacting = type === "compaction_start";
      sync();
    } else if (type === "auto_retry_start" || type === "auto_retry_end") {
      setStalled(type === "auto_retry_start" && isModelTransportTimeout(event.errorMessage));
      retrying = type === "auto_retry_start";
      sync();
    } else if (type === "agent_settled" || (type === "agent_end" && !event.willRetry)) {
      setStalled(false);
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
      setStalled(false);
      onTool(event);
    } else if (event.type === "tool_execution_update") {
      setStalled(false);
    } else if (event.type === "turn_end") {
      streaming = undefined;
      activity.lastTurnAt = Date.now();
      sync(true);
    } else {
      onLifecycle(event);
    }
  };
  setStalled(false);
  sync(true);
  const unsubscribe = session.subscribe(onEvent);
  return {
    setRetrying(value: boolean) {
      if (recoveryRetrying === value) {
        return;
      }
      recoveryRetrying = value;
      sync();
    },
    close() {
      unsubscribe();
      setStalled(false);
      try {
        fs.rmSync(file, { force: true });
      } catch {
        // Readers ignore leftover snapshots for settled runs.
      }
    },
  };
}
