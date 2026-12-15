import { addAbortListener } from "node:events";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { arr, int, num, obj, oneOf, opt, str, union, unknown } from "@earendil-works/pi-schema";
import {
  escalationResolutionSchema,
  escalationSchema,
  toolErrorTurnSchema,
  type Command,
  type Escalation,
  type EscalationResolution,
  type Launch,
} from "./contracts.ts";
import { read, runDirectory, write } from "./storage.ts";
import { DirectoryWatch, Wake } from "./wake.ts";
import { OVERSEER_STATE_FILE } from "./overseer.ts";
import { hasErrorCode } from "../shared/unknown.ts";

/** Pre-V2 escalation payload written by children launched before the checkpoint redesign. */
const legacyEscalationSchema = obj(
  {
    id: str(),
    runId: str(),
    owner: str(),
    at: num(),
    strikes: int({ minimum: 1 }),
    kind: oneOf(["scope_violation", "branch_violation", "primitive_violation", "loop_violation"]),
    summary: str(),
    changedFiles: arr(str()),
    diffExcerpt: str(),
    diffDigest: str(),
    since: opt(oneOf(["launch", "approval"])),
    stat: opt(str()),
    diffCommand: opt(str()),
    steers: opt(int({ minimum: 0 })),
    toolErrorTurns: opt(arr(toolErrorTurnSchema)),
    classifierReview: opt(unknown()),
  },
  { open: true },
);

const anyEscalationSchema = union([escalationSchema, legacyEscalationSchema]);

function legacyKind(kind: string, classifierReview: unknown): Escalation["kind"] {
  if (kind === "loop_violation") {
    return "tool_errors";
  }
  return classifierReview !== undefined ? "skeptic" : "final_diff";
}

export function readEscalation(file: string): Escalation | undefined {
  const parsed = read(file, anyEscalationSchema);
  if (parsed === undefined || "pauseNumber" in parsed) {
    return parsed;
  }
  const { strikes, kind, since, classifierReview, ...rest } = parsed;
  return {
    ...rest,
    pauseNumber: strikes,
    kind: legacyKind(kind, classifierReview),
    since: since === "approval" ? "checkpoint" : "launch",
  };
}

export const OVERSEER_CORRECTION = "overseer-correction";
export type SteerCommand = Extract<Command, { action: "steer" }>;

export type EscalationAnswer =
  | { readonly verdict: "stopped" }
  | { readonly verdict: "released" }
  | { readonly verdict: "approved" | "steered"; readonly commands: readonly SteerCommand[] };

export interface EscalationWaitOptions {
  readonly signal?: AbortSignal | undefined;
  readonly admitPending?: (() => void) | undefined;
  readonly admitInlineSteer?: ((command: SteerCommand) => void) | undefined;
  readonly shouldRelease?: (() => boolean) | undefined;
}

/** Record the inline correction before draining commands so its queued copy cannot replay. */
export function admitInlineSteer(
  conversationDir: string,
  started: Set<string>,
  command: SteerCommand,
): void {
  if (started.has(command.id)) {
    return;
  }
  const receipt = path.join(conversationDir, "admissions", `${command.id}.json`);
  started.add(command.id);
  if (fs.existsSync(receipt)) {
    return;
  }
  try {
    write(
      receipt,
      { id: command.id, runId: command.runId, action: "steer", state: "accepted", at: Date.now() },
      true,
    );
  } catch (error) {
    if (!hasErrorCode(error, "EEXIST")) {
      throw error;
    }
  }
}

function watchLiveState(
  base: string,
  shouldRelease: (() => boolean) | undefined,
  raise: () => void,
): DirectoryWatch | undefined {
  return shouldRelease === undefined
    ? undefined
    : new DirectoryWatch(base, (file) => file === null || file === OVERSEER_STATE_FILE, raise);
}

function resolveWaitAnswer(input: {
  readonly runId: string;
  readonly resolution: EscalationResolution | undefined;
  readonly admitInlineSteer?: ((command: SteerCommand) => void) | undefined;
}): EscalationAnswer {
  const { resolution } = input;
  const verdict = resolution?.verdict;
  if (verdict === "stopped") {
    return { verdict: "stopped" };
  }
  if (resolution === undefined) {
    // Only a live policy change exits the wait without a matching resolution.
    return { verdict: "released" };
  }
  const commands: SteerCommand[] = [];
  const { steer } = resolution;
  if (steer !== undefined) {
    const inline: SteerCommand = {
      id: steer.id,
      runId: input.runId,
      action: "steer",
      prompt: steer.prompt,
      createdAt: resolution.at,
    };
    input.admitInlineSteer?.(inline);
    commands.push(inline);
  }
  return {
    verdict: verdict === "steered" || commands.length > 0 ? "steered" : "approved",
    commands,
  };
}

function pauseResolution(file: string, id: string): EscalationResolution | undefined {
  const resolution = read(file, escalationResolutionSchema);
  return resolution?.escalationId === id ? resolution : undefined;
}

export function queueCorrections(session: AgentSession, commands: readonly SteerCommand[]): void {
  const { agent } = session;
  const messages = commands.map(({ id, prompt }) => ({
    role: "custom" as const,
    customType: OVERSEER_CORRECTION,
    content: prompt,
    display: true,
    details: { commandId: id },
    timestamp: Date.now(),
  }));
  const mode = agent.steeringMode;
  const last = messages.at(-1);
  if (mode !== "all" && last !== undefined) {
    // Drain this one batch in FIFO order so older steers cannot follow the correction.
    // Once Pi starts the last message, it has already selected the entire batch.
    agent.steeringMode = "all";
    const unsubscribe = session.subscribe((event) => {
      if (
        event.type === "agent_settled" ||
        (event.type === "message_start" && event.message === last)
      ) {
        agent.steeringMode = mode;
        unsubscribe();
      }
    });
  }
  for (const message of messages) {
    agent.steer(message);
  }
}

/** Only a resolution addressed to this checkpoint can approve or correct it. */
export class EscalationPause {
  private readonly wake = new Wake();
  private readonly runId: string;

  constructor(runId: string) {
    this.runId = runId;
  }

  steer(_command: SteerCommand): boolean {
    return false;
  }

  async wait(
    base: string,
    escalation: Escalation,
    isStopping: () => boolean,
    options?: EscalationWaitOptions,
  ): Promise<EscalationAnswer> {
    const runDir = runDirectory(base, this.runId);
    const escalationFile = path.join(runDir, "escalation.json");
    const resolutionFile = path.join(runDir, "escalation-resolution.json");
    const { signal, shouldRelease, admitInlineSteer: onInlineSteer } = options ?? {};
    const stopping = (): boolean => signal?.aborted === true || isStopping();
    write(escalationFile, escalation);
    const watchRun = new DirectoryWatch(runDir, () => true, this.wake.raise);
    const watchBase = watchLiveState(base, shouldRelease, this.wake.raise);
    const abort = signal === undefined ? undefined : addAbortListener(signal, this.wake.raise);
    let resolution: EscalationResolution | undefined;
    try {
      resolution = await this.waitForSignal({
        watchRun,
        watchBase,
        resolutionFile,
        escalationId: escalation.id,
        isStopping: stopping,
        shouldRelease,
      });
    } finally {
      abort?.[Symbol.dispose]();
      watchRun.close();
      watchBase?.close();
      fs.rmSync(escalationFile, { force: true });
    }
    if (stopping()) {
      return { verdict: "stopped" };
    }
    // A resolution can race a policy change while the checkpoint is still visible.
    const answer = resolveWaitAnswer({
      runId: this.runId,
      resolution: resolution ?? pauseResolution(resolutionFile, escalation.id),
      admitInlineSteer: onInlineSteer,
    });
    if (answer.verdict !== "stopped") {
      options?.admitPending?.();
    }
    return answer;
  }

  private async waitForSignal(input: {
    readonly watchRun: DirectoryWatch;
    readonly watchBase: DirectoryWatch | undefined;
    readonly resolutionFile: string;
    readonly escalationId: string;
    readonly isStopping: () => boolean;
    readonly shouldRelease: (() => boolean) | undefined;
  }): Promise<ReturnType<typeof pauseResolution>> {
    while (!input.isStopping()) {
      this.wake.take();
      const runWatch = input.watchRun.ensure();
      const baseWatch = input.watchBase?.ensure();
      const watched = runWatch !== "unwatched" && baseWatch !== "unwatched";
      const published = pauseResolution(input.resolutionFile, input.escalationId);
      if (published !== undefined || input.shouldRelease?.() === true) {
        return published;
      }
      await this.wake.sleep(watched ? 2000 : 200);
    }
    return undefined;
  }
}

export function resolveActiveEscalation(
  base: string,
  launch: Launch,
  verdict: "approved" | "steered" | "stopped",
  ...[steer, expectedEscalationId]: [
    steer?: { readonly id: string; readonly prompt: string },
    expectedEscalationId?: string,
  ]
): Escalation | undefined {
  const dir = runDirectory(base, launch.id);
  const active = readEscalation(path.join(dir, "escalation.json"));
  if (
    active === undefined ||
    (expectedEscalationId !== undefined && active.id !== expectedEscalationId)
  ) {
    return undefined;
  }
  const resolutionFile = path.join(dir, "escalation-resolution.json");
  if (pauseResolution(resolutionFile, active.id) !== undefined) {
    return undefined;
  }
  const effectiveVerdict = verdict === "approved" && steer !== undefined ? "steered" : verdict;
  write(resolutionFile, {
    escalationId: active.id,
    verdict: effectiveVerdict,
    ...(effectiveVerdict === "approved" ? { diffDigest: active.diffDigest } : {}),
    ...(effectiveVerdict === "steered" && steer !== undefined ? { steer } : {}),
    at: Date.now(),
  });
  return active;
}
