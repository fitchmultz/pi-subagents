import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { hasVisibleText } from "../shared/intercom-text.ts";
import { errorMessage, hasErrorCode } from "../shared/unknown.ts";
import {
  commandSchema,
  resultSchema,
  successorSchema,
  waitingSchema,
  type Launch,
  type Result,
  type Waiting,
} from "./contracts.ts";
import { sameDirectory } from "./cwd.ts";
import { parkedAuthority } from "./generation.ts";
import { retryableIO } from "./notification-scan-cache.ts";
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
  const total = Math.trunc(hours * 3600 + minutes * 60 + seconds);
  if (!Number.isSafeInteger(total) || total <= 0) {
    return "0s";
  }
  duration ??= new Intl.DurationFormat("en", { style: "narrow" });
  return duration.format({
    hours: Math.floor(total / 3600),
    minutes: Math.floor(total / 60) % 60,
    seconds: total % 60,
  });
}

/** Wall time since this run's launch, including waits and parent restarts. */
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
  const seconds = (end - createdAt) / 1000;
  return narrowDuration(0, 0, seconds >= 3600 ? Math.floor(seconds / 60) * 60 : seconds);
}

export function persistentLabel(elapsed?: string): string {
  return elapsed === undefined ? "persistent" : `persistent · ${elapsed} elapsed`;
}

const HANDLED_PROMPT_MESSAGE =
  "The delegated prompt was handled by an extension input hook before any model run started.";

export function runOutcome(
  stopping: boolean,
  message: AssistantMessage | undefined,
  error: string | undefined,
  handled = false,
): Pick<Result, "status" | "error"> {
  const failure = error ?? (handled ? HANDLED_PROMPT_MESSAGE : terminalError(message));
  // A checkout refusal aborts Pi before the request, but is still a failure.
  const stopped = stopping || (error === undefined && message?.stopReason === "aborted");
  const outcome = failure !== undefined || message?.stopReason === "error" ? "failed" : "completed";
  return {
    status: stopped ? "stopped" : outcome,
    ...(failure !== undefined ? { error: failure } : {}),
  };
}

export function stopReply(message: AssistantMessage): "visible" | "silent" | undefined {
  if (
    message.stopReason !== "stop" ||
    message.errorMessage !== undefined ||
    deadlineExceeded(message) ||
    message.content.some((block) => block.type === "toolCall")
  ) {
    return;
  }
  return message.content.some((block) => block.type === "text" && hasVisibleText(block.text))
    ? "visible"
    : "silent";
}

function terminalError(message: AssistantMessage | undefined): string | undefined {
  if (!message) {
    return "Native run produced no terminal assistant message.";
  }
  if (deadlineExceeded(message)) {
    return "Persistent deadline reached. Continue the run in persistent mode to renew it.";
  }
  if (message.errorMessage !== undefined || message.stopReason === "length") {
    return message.errorMessage ?? "The model reached its output limit.";
  }
  if (
    message.stopReason === "toolUse" ||
    (message.stopReason === "stop" && stopReply(message) !== "visible")
  ) {
    return "No final reply.";
  }
  return;
}

/** A startup failure can settle without an admission. Neither terminal nor superseded
 * commands may be replayed by a later wake or keep an expired snapshot alive. */
export function runCommandFenced(base: string, id: string): boolean {
  const dir = runDirectory(base, id);
  return (
    fs.lstatSync(path.join(dir, "result.json"), { throwIfNoEntry: false }) !== undefined ||
    fs.lstatSync(path.join(dir, "successor.json"), { throwIfNoEntry: false }) !== undefined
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

const MAX_ADMISSION_RETRIES = 5;
const ADMISSION_RETRY_BASE_MS = 100;
const ADMISSION_RETRY_MAX_MS = 1_600;

export type AdmissionWriteOutcome = "admitted" | "exists" | "deferred";

/** Bounds transient command-admission retries and deduplicates diagnostics per command ID. */
export class AdmissionRetries {
  private readonly pending = new Map<
    string,
    { attempts: number; nextAt: number; reported: boolean }
  >();

  tryPublish(
    commandId: string,
    publish: () => void,
    errors: string[],
    now: number = performance.now(),
  ): AdmissionWriteOutcome {
    const state = this.pending.get(commandId);
    if (state !== undefined && now < state.nextAt) {
      return "deferred";
    }
    try {
      publish();
      this.pending.delete(commandId);
      return "admitted";
    } catch (error) {
      if (hasErrorCode(error, "EEXIST")) {
        this.pending.delete(commandId);
        return "exists";
      }
      if (!retryableIO(error)) {
        this.pending.delete(commandId);
        throw error;
      }
      const attempts = (state?.attempts ?? 0) + 1;
      if (attempts > MAX_ADMISSION_RETRIES) {
        this.pending.delete(commandId);
        throw error;
      }
      if (state?.reported !== true) {
        errors.push(errorMessage(error));
      }
      const delayMs = Math.min(
        ADMISSION_RETRY_BASE_MS * 2 ** (attempts - 1),
        ADMISSION_RETRY_MAX_MS,
      );
      this.pending.set(commandId, {
        attempts,
        nextAt: now + delayMs,
        reported: true,
      });
      return "deferred";
    }
  }
}
