import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import {
  commandSchema,
  escalationResolutionSchema,
  escalationSchema,
  resultSchema,
  successorSchema,
  waitingSchema,
  type Escalation,
  type Launch,
  type Result,
  type Waiting,
} from "./contracts.ts";
import { sameDirectory } from "./cwd.ts";
import { parkedAuthority } from "./generation.ts";
import { deadlineExceeded } from "./persistent.ts";
import {
  conversation,
  read,
  readAdmission,
  runDirectory,
  savedLaunch,
  type InventoryReader,
} from "./storage.ts";

type Admission = "pending" | "admitted";
export type RunState =
  | { readonly kind: "saved-unadmitted" | "admitted" }
  | { readonly kind: "settled"; readonly result: Result };
/** What a run's status can say; `unavailable` is an unreadable inventory row, not a run. */
export type RunStatus = Result["status"] | "running" | "interrupted";

let duration: Intl.DurationFormat | undefined;
export function narrowDuration(hours: number, minutes: number, seconds: number): string {
  duration ??= new Intl.DurationFormat("en", { style: "narrow" });
  const formatted = duration.format({ hours, minutes, seconds });
  return formatted.length === 0 ? "0s" : formatted;
}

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
  return narrowDuration(Math.floor(minutes / 60), minutes % 60, minutes === 0 ? seconds : 0);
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

function predecessorLaunch(base: string, launch: Launch): Launch | undefined {
  // Only non-root successors have a native predecessor whose ownership we must verify.
  return launch.id !== launch.rootId && launch.predecessor !== undefined
    ? savedLaunch(base, launch.predecessor, launch.owner)
    : undefined;
}

function parkedModelChanged(
  parked: NonNullable<ReturnType<typeof parkedAuthority>>,
  launch: Launch,
  previous: Launch | undefined,
): boolean {
  if (parked.provider !== undefined && parked.model !== undefined) {
    return parked.provider !== launch.provider || parked.model !== launch.model;
  }
  return (
    previous !== undefined &&
    (previous.provider !== launch.provider || previous.model !== launch.model)
  );
}

/** A failed startup can settle without ever adopting the new project. */
export function pendingCwdMove(base: string, launch: Launch): boolean {
  predecessorLaunch(base, launch);
  const parked = parkedAuthority(conversation(base, launch));
  return parked !== undefined && !sameDirectory(parked.cwd, launch.cwd);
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
  const previous = predecessorLaunch(base, launch);
  const parked = parkedAuthority(conversation(base, launch));
  return (
    parked !== undefined &&
    (!sameDirectory(parked.cwd, launch.cwd) || parkedModelChanged(parked, launch, previous))
  );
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

export function runStatus(
  base: string,
  launch: Launch,
  state: RunState,
  { live, reader }: { live: boolean; reader?: InventoryReader | undefined },
): RunStatus {
  if (state.kind === "settled") {
    return state.result.status;
  }
  const next = (reader?.metadata ?? read)(
    path.join(runDirectory(base, launch.id), "successor.json"),
    successorSchema,
  );
  return runStatusOf(undefined, live, next !== undefined);
}

export function runWaiting(
  base: string,
  launch: Launch,
  status: RunStatus,
  load: InventoryReader["metadata"] = read,
): Waiting | undefined {
  return status === "running"
    ? load(path.join(runDirectory(base, launch.id), "waiting.json"), waitingSchema)
    : undefined;
}

export function waitingLabel({ work }: Waiting): string {
  const more = work.length > 1 ? ` +${work.length - 1} more` : "";
  return `waiting on ${JSON.stringify(work[0]?.description ?? "")}${more}`;
}

export function checkpointKindLabel(escalation: Pick<Escalation, "kind">): string {
  switch (escalation.kind) {
    case "shape_check":
      return "early shape check";
    case "skeptic":
      return "reviewer flag";
    case "final_diff":
      return "final diff check";
    case "tool_errors":
      return "tool errors";
  }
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
  load: InventoryReader["metadata"] = read,
): Escalation | undefined {
  if (status !== "running") {
    return undefined;
  }
  const dir = runDirectory(base, launch.id);
  const active = load(path.join(dir, "escalation.json"), escalationSchema);
  if (active === undefined) {
    return undefined;
  }
  const resolution = load(path.join(dir, "escalation-resolution.json"), escalationResolutionSchema);
  return resolution?.escalationId === active.id ? undefined : active;
}
