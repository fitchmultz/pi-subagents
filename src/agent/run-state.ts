import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  commandSchema,
  escalationResolutionSchema,
  resultSchema,
  successorSchema,
  waitingSchema,
  type Escalation,
  type Launch,
  type Result,
  type Waiting,
} from "./contracts.ts";
import { checkpointKindLabel } from "./overseer-evidence.ts";
import { readEscalation } from "./overseer-pause.ts";
import { sameDirectory } from "./cwd.ts";
import { parkedAuthority } from "./generation.ts";
import { deadlineExceeded } from "./persistent.ts";
import { conversation, read, readAdmission, runDirectory, savedLaunch } from "./storage.ts";

type Admission = "pending" | "admitted";
export type RunState =
  | { readonly kind: "saved-unadmitted" | "admitted" }
  | { readonly kind: "settled"; readonly result: Result };
/** What a run's status can say; `unavailable` is an unreadable inventory row, not a run. */
export type RunStatus = Result["status"] | "running" | "interrupted";

const duration = new Intl.DurationFormat("en", { style: "narrow" });

/** Wall time since this run's launch, including waits, checkpoints and parent restarts. */
export function elapsedTime(
  createdAt: number,
  status: RunStatus,
  result: Result | undefined,
): string | undefined {
  const end = status === "running" ? Date.now() : result?.endedAt;
  if (
    end === undefined ||
    !Number.isFinite(end) ||
    !Number.isFinite(createdAt) ||
    createdAt <= 0 ||
    end < createdAt
  ) {
    return undefined;
  }
  const seconds = Math.floor((end - createdAt) / 1000);
  const minutes = Math.floor(seconds / 60);
  const formatted = duration.format({
    hours: Math.floor(minutes / 60),
    minutes: minutes % 60,
    seconds: minutes === 0 ? seconds : 0,
  });
  // Narrow formatting omits all zero units, including a newly started run.
  return formatted.length === 0 ? "0s" : formatted;
}

export function persistentLabel(elapsed?: string): string {
  return elapsed === undefined ? "persistent" : `persistent · ${elapsed} elapsed`;
}

export function runOutcome(
  stopping: boolean,
  message: AssistantMessage | undefined,
  error: string | undefined,
): Pick<Result, "status" | "error"> {
  const failure = error ?? terminalError(message);
  // A checkout refusal aborts Pi before the request, but is still a failure.
  const stopped = stopping || (error === undefined && message?.stopReason === "aborted");
  const outcome = failure !== undefined || message?.stopReason === "error" ? "failed" : "completed";
  return {
    status: stopped ? "stopped" : outcome,
    ...(failure !== undefined ? { error: failure } : {}),
  };
}

function terminalError(message: AssistantMessage | undefined): string | undefined {
  if (!message) {
    return "Native run produced no terminal assistant message.";
  }
  if (deadlineExceeded(message)) {
    return "Persistent deadline reached. Continue the run in persistent mode to renew it.";
  }
  return (
    message.errorMessage ??
    (message.stopReason === "length" ? "The model reached its output limit." : undefined)
  );
}

/** A startup failure can settle without an admission. Neither terminal nor superseded
 * commands may be replayed by a later wake or keep an expired snapshot alive. */
export function runCommandFenced(base: string, id: string): boolean {
  const dir = runDirectory(base, id);
  return (
    fs.existsSync(path.join(dir, "result.json")) || fs.existsSync(path.join(dir, "successor.json"))
  );
}

/** Admission and result publication are separate durable facts. */
export function runAdmission(base: string, launch: Launch, load = readAdmission): Admission {
  const admission = load(path.join(conversation(base, launch), "admissions", `${launch.id}.json`));
  return admission?.id === launch.id && admission.action === "run" ? "admitted" : "pending";
}

export function hasQueuedRun(base: string, launch: Launch): boolean {
  const command = read(
    path.join(conversation(base, launch), "commands", `${launch.id}.json`),
    commandSchema,
  );
  return command?.id === launch.id && command.runId === launch.id && command.action === "run";
}

/** A failed startup can settle without ever adopting the new project. */
export function pendingCwdMove(base: string, launch: Launch): boolean {
  // Only non-root successors have a native predecessor whose ownership we must verify.
  if (launch.id !== launch.rootId && launch.predecessor !== undefined) {
    savedLaunch(base, launch.predecessor, launch.owner);
  }
  const parked = parkedAuthority(conversation(base, launch));
  return parked !== undefined && !sameDirectory(parked.cwd, launch.cwd);
}

/** A failed startup can settle without adopting an explicitly requested model change. */
export function pendingModelChange(base: string, launch: Launch): boolean {
  const previous =
    launch.id !== launch.rootId && launch.predecessor !== undefined
      ? savedLaunch(base, launch.predecessor, launch.owner)
      : undefined;
  const parked = parkedAuthority(conversation(base, launch));
  if (parked === undefined) {
    return false;
  }
  if (parked.provider !== undefined && parked.model !== undefined) {
    return parked.provider !== launch.provider || parked.model !== launch.model;
  }
  return (
    previous !== undefined &&
    (previous.provider !== launch.provider || previous.model !== launch.model)
  );
}

/** True when a queued continuation matches the resident actor's cwd and model snapshot. */
export function matchesActorLaunch(
  launch: Pick<Launch, "cwd" | "provider" | "model">,
  initial: Pick<Launch, "cwd" | "provider" | "model">,
): boolean {
  return (
    sameDirectory(launch.cwd, initial.cwd) &&
    launch.provider === initial.provider &&
    launch.model === initial.model
  );
}

/** True when an explicit directory or model override invalidates any parked working state. */
export function pendingActorReset(base: string, launch: Launch): boolean {
  const cwdMoved = pendingCwdMove(base, launch);
  return cwdMoved || pendingModelChange(base, launch);
}

export function runState(result: Result | undefined, admission: Admission): RunState {
  return result === undefined
    ? { kind: admission === "admitted" ? "admitted" : "saved-unadmitted" }
    : { kind: "settled", result };
}

export function readRunState(base: string, launch: Launch): RunState {
  const result = read(path.join(runDirectory(base, launch.id), "result.json"), resultSchema);
  return result === undefined
    ? runState(result, runAdmission(base, launch))
    : { kind: "settled", result };
}

export function continuationDecision(
  state: RunState,
  live: boolean,
): "retry" | "guidance" | "successor" {
  switch (state.kind) {
    case "saved-unadmitted":
      return "retry";
    case "admitted":
      return live ? "guidance" : "successor";
    case "settled":
      return "successor";
  }
}

export function runStatusOf(
  result: Result | undefined,
  live: boolean,
  superseded: boolean,
): RunStatus {
  if (result !== undefined) {
    return result.status;
  }
  return live && !superseded ? "running" : "interrupted";
}

function hasSuccessor(base: string, launch: Launch): boolean {
  return (
    read(path.join(runDirectory(base, launch.id), "successor.json"), successorSchema) !== undefined
  );
}

export function runStatus(base: string, launch: Launch, state: RunState, live: boolean): RunStatus {
  return state.kind === "settled"
    ? state.result.status
    : runStatusOf(undefined, live, hasSuccessor(base, launch));
}

export function runWaiting(base: string, launch: Launch, status: RunStatus): Waiting | undefined {
  return status === "running"
    ? read(path.join(runDirectory(base, launch.id), "waiting.json"), waitingSchema)
    : undefined;
}

export function waitingLabel({ work }: Waiting): string {
  const more = work.length > 1 ? ` +${work.length - 1} more` : "";
  return `waiting on ${JSON.stringify(work[0]?.description ?? "")}${more}`;
}

export function pauseLabel(escalation: Escalation): string {
  const steers = escalation.steers ?? 0;
  const steered = steers === 0 ? "" : `, ${steers} steer${steers === 1 ? "" : "s"}`;
  return `${checkpointKindLabel(escalation)} #${escalation.pauseNumber}${steered}`;
}

export function runEscalation(
  base: string,
  launch: Launch,
  status: RunStatus,
): Escalation | undefined {
  if (status !== "running") {
    return undefined;
  }
  const dir = runDirectory(base, launch.id);
  const active = readEscalation(path.join(dir, "escalation.json"));
  if (active === undefined) {
    return undefined;
  }
  const resolution = read(path.join(dir, "escalation-resolution.json"), escalationResolutionSchema);
  return resolution?.escalationId === active.id ? undefined : active;
}
