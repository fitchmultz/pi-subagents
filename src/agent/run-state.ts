import * as path from "node:path";
import {
  admissionSchema,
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
import { conversation, launchAt, read, runDirectory } from "./storage.ts";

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

/** Admission and result publication are separate durable facts. */
export function runAdmission(base: string, launch: Launch): Admission {
  const admission = read(
    path.join(conversation(base, launch), "admissions", `${launch.id}.json`),
    admissionSchema,
  );
  return admission?.id === launch.id && admission.action === "run" ? "admitted" : "pending";
}

/** Before publication the current launch is the prospective predecessor. On retry
 * and open, the saved predecessor matters only until the move is admitted. */
export function pendingCwdMove(base: string, launch: Launch, predecessor?: Launch): boolean {
  if (predecessor) {
    return !sameDirectory(predecessor.cwd, launch.cwd);
  }
  if (launch.predecessor === undefined || launch.rootId === launch.id) {
    return false;
  }
  const previous = launchAt(base, launch.predecessor, launch.owner);
  return !sameDirectory(previous.cwd, launch.cwd) && runAdmission(base, launch) === "pending";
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
  return runStatusOf(
    state.kind === "settled" ? state.result : undefined,
    live,
    hasSuccessor(base, launch),
  );
}

export function runWaiting(base: string, launch: Launch, status: RunStatus): Waiting | undefined {
  return status === "running"
    ? read(path.join(runDirectory(base, launch.id), "waiting.json"), waitingSchema)
    : undefined;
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
