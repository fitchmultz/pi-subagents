import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { RunnerPreparation } from "./actor-spawn.ts";
import {
  commandSchema,
  type Attachment,
  type Escalation,
  type Launch,
  type OverseerLaunch,
} from "./contracts.ts";
import { retireAttachment, retainedForRuntime, forgetRetainedOwner } from "./attachment.ts";
import { loadSDK } from "./host.ts";
import { notifyInventory } from "./inventory-events.ts";
import {
  assertContinuationMode,
  continuationLaunch,
  continuationThinkingDiagnostics,
  resolveTargetTrust,
} from "./launch.ts";
import { assertReasoningChoice } from "./persistent.ts";
import { checkpointEvidenceLines } from "./overseer-evidence.ts";
import { resolveActiveEscalation } from "./overseer-pause.ts";
import { serializeLocalOwnership } from "./ownership-lock.ts";
import { awaitParkRestore } from "./parking.ts";
import { ensureActor, inspectActorClaim, possiblyLive } from "./process.ts";
import { continuationDecision, readRunState, runEscalation } from "./run-state.ts";
import { matchSavedRunIds } from "./saved.ts";
import { stopChildren, stopRun } from "./shutdown.ts";
import {
  ambiguousRunPrefixError,
  conversation,
  enqueue,
  hasSavedLaunch,
  latest,
  launchAt,
  list,
  matchingRunIds,
  read,
  resolveRunId,
  runDirectory,
  safeId,
  successor,
} from "./storage.ts";
import {
  assertSpawnCwd,
  repeatsCwdReset,
  resolveCwd,
  resolveDelegatedCwd,
  sameDirectory,
} from "./cwd.ts";
import type { RunsInput } from "./tool-schemas.ts";
import { renderInspection, renderInventory, renderReceipt, type ToolReply } from "./view.ts";

const CONTINUE_PROMPT_REQUIRED =
  'continue requires the entire new prompt. Pass prompt or use action: "inspect" to check whether the run is paused at a checkpoint.';
// One continue request holds the predecessor's local successor lock across both
// restore checks. Give it one minute to wait for an existing wake to adopt its cut
// so a stuck startup hook cannot block every retry. The wake itself has no deadline.
const CONTINUATION_RESTORE_WAIT_MS = 60_000;
const LAUNCH_ACCEPTED_NOTE =
  "Launch accepted, not completion or native receipt publication. Completion arrives as a notification; do other work or end the turn instead of polling.";

function preparationSignal(shutdown: AbortSignal, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([shutdown, signal]) : shutdown;
}

function refuseIfAborted(signal: AbortSignal, message: string): void {
  if (signal.aborted) {
    throw new Error(message);
  }
}

export interface OwnerDelegateContext {
  readonly base: string;
  readonly shutdown: AbortSignal;
  readonly signal: AbortSignal | undefined;
  readonly ctx?: ExtensionContext | undefined;
  readonly prepareLaunch: (signal: AbortSignal) => Promise<Launch>;
  readonly assertAttached: () => void;
  readonly onLaunched?: (() => void) | undefined;
  readonly diagnostics?: readonly string[] | undefined;
}

export async function executeOwnerDelegate(ownerCtx: OwnerDelegateContext): Promise<ToolReply> {
  const { base, shutdown, ctx } = ownerCtx;
  const signal = preparationSignal(shutdown, ownerCtx.signal);
  refuseIfAborted(signal, "Delegation cancelled before launch.");
  using preparation = new RunnerPreparation(signal);
  const launch = await ownerCtx.prepareLaunch(preparation.signal);
  ownerCtx.assertAttached();
  refuseIfAborted(signal, "Delegation cancelled after preparation; no run was started.");
  enqueue(base, launch, { action: "run" });
  preparation.bind(launch);
  await ensureActor(base, launch, shutdown);
  ownerCtx.onLaunched?.();
  return renderReceipt(base, launch, ctx, {
    receipt: "launch",
    note: LAUNCH_ACCEPTED_NOTE,
    ...(ownerCtx.diagnostics !== undefined && ownerCtx.diagnostics.length > 0
      ? { diagnostics: ownerCtx.diagnostics }
      : {}),
  });
}

export interface OwnerAttachmentRelease {
  readonly base: string;
  readonly owner: string;
  readonly matches: (attachment: Attachment) => boolean;
  readonly report: (message: string) => void;
  readonly ownerPid?: number | undefined;
}

export async function releaseOwnerAttachment(options: OwnerAttachmentRelease): Promise<void> {
  if (!retireAttachment(options)) {
    return;
  }
  await stopChildren(options.base, options.owner, options.report);
}

export async function releaseRetainedAttachments(
  runtime: string,
  report: (message: string) => void,
): Promise<void> {
  const errors: unknown[] = [];
  for (const retained of retainedForRuntime(runtime)) {
    try {
      await releaseOwnerAttachment({
        base: retained.base,
        owner: retained.owner,
        ownerPid: retained.ownerPid,
        matches: (attachment) =>
          attachment.generation === retained.generation && !attachment.attached,
        report,
      });
      forgetRetainedOwner(retained);
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length > 0) {
    throw new AggregateError(errors, "Could not release retained child sessions.");
  }
}

export interface OwnerRunContext {
  readonly base: string;
  readonly owner: string;
  readonly shutdown: AbortSignal;
  readonly ctx?: ExtensionContext | undefined;
  readonly executionCwd?: (() => string) | undefined;
  readonly activeOverseer: (launch: Launch) => OverseerLaunch | null | undefined;
  readonly standingRules?: (() => string | undefined) | undefined;
  readonly scanCompletions: () => void;
  readonly report: (message: string) => void;
  readonly continueSaved?:
    | ((input: RunsInput & { id: string }, signal: AbortSignal) => Promise<ToolReply>)
    | undefined;
}

function parentExecutionCwd(ownerCtx: OwnerRunContext): string {
  return ownerCtx.executionCwd?.() ?? ownerCtx.ctx?.cwd ?? process.cwd();
}

function resolveContinuationCwd(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
): string | undefined {
  if (input.cwd !== undefined) {
    const target = resolveDelegatedCwd(parentExecutionCwd(ownerCtx), input.cwd, "Continuation");
    // An alias requests a reset, not a new path to inherit the existing project's trust.
    return sameDirectory(target, launch.cwd) ? launch.cwd : target;
  }
  assertSpawnCwd(launch.cwd, "Saved child");
  return undefined;
}

function assertRetryOverridesUnchanged(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
): void {
  if (
    input.cwd !== undefined &&
    !repeatsCwdReset(launch, resolveCwd(parentExecutionCwd(ownerCtx), input.cwd))
  ) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission in ${launch.cwd}; cwd cannot be changed while retrying an unadmitted run. Omit cwd to replay the saved directory choice.`,
    );
  }
  if (input.readOnly !== undefined && input.readOnly !== (launch.readOnly === true)) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission; readOnly cannot be changed while retrying an unadmitted run.`,
    );
  }
  if (input.thinking !== undefined && input.thinking !== launch.thinking) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission; thinking cannot be changed while retrying an unadmitted run.`,
    );
  }
  if (input.persistent !== undefined && input.persistent !== (launch.persistent === true)) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission; persistent cannot be changed while retrying an unadmitted run.`,
    );
  }
}

async function retryContinuation(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
  signal: AbortSignal,
): Promise<ToolReply> {
  const { base, shutdown, ctx } = ownerCtx;
  assertRetryOverridesUnchanged(ownerCtx, launch, input);
  const command = read(
    path.join(conversation(base, launch), "commands", `${launch.id}.json`),
    commandSchema,
  );
  if (command?.id !== launch.id || command.runId !== launch.id || command.action !== "run") {
    throw new Error(
      `Run ${launch.id} is awaiting native admission but has no matching queued Run command. No retry was launched. Inspect with agent_runs inspect id=${launch.id} before delegating new work.`,
    );
  }
  const claim = inspectActorClaim(base, launch);
  if (claim.kind === "actor-live") {
    throw new Error(
      `Run ${launch.id} is awaiting native admission with a live actor. No retry was launched. Wait for the completion notification before sending another prompt.`,
    );
  }
  if (claim.kind === "uncertain" || claim.kind === "launcher-only") {
    throw new Error(
      `Actor launch is ambiguous for run ${launch.id}. No retry was launched. Check agent_runs inspect id=${launch.id} before retrying.`,
    );
  }
  if (input.prompt !== launch.prompt) {
    throw new Error(
      `Run ${launch.id} is awaiting native admission with no live actor. The prompt did not match; nothing was sent. Retry with agent_runs continue id=${launch.id} and the exact saved prompt.`,
    );
  }
  using preparation = new RunnerPreparation(signal);
  await assertContinuationMode(base, launch, preparation.signal);
  signal.throwIfAborted();
  preparation.bind(launch);
  await ensureActor(base, launch, shutdown);
  return renderReceipt(base, launch, ctx, { receipt: "continuation" });
}

function rejectClosedCheckpoint(id: string, checkpointId: string | undefined): void {
  if (checkpointId !== undefined) {
    throw new Error(
      `No active Overseer pause for run ${id}; checkpoint ${checkpointId} is already closed.`,
    );
  }
}

function queueGuidance(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  prompt: string | undefined,
  active?: Escalation,
): ToolReply {
  const { base, ctx } = ownerCtx;
  if (prompt === undefined) {
    if (active === undefined) {
      throw new Error(CONTINUE_PROMPT_REQUIRED);
    }
    throw new Error(
      [
        `Run ${launch.id} is paused on Overseer checkpoint ${active.id}.`,
        ...checkpointEvidenceLines(active),
        `Pass checkpointId: "${active.id}" to approve or include it with a prompt to steer.`,
      ].join("\n"),
    );
  }
  const command = enqueue(base, launch, { action: "steer", prompt });
  return renderReceipt(base, launch, ctx, {
    receipt: "guidance",
    command,
    note:
      active === undefined
        ? "Guidance queued, not actual completion or model consumption."
        : `Run paused: ${active.summary}\nSteer queued until you answer the pause with checkpointId: "${active.id}".`,
  });
}

function continuePausedCheckpoint(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  active: Escalation,
  prompt: string | undefined,
): ToolReply {
  const { base, ctx } = ownerCtx;
  const trimmed = prompt?.trim();
  if (trimmed === "") {
    throw new Error("Omit prompt to approve this checkpoint or provide a steering correction.");
  }
  const steer = trimmed === undefined ? undefined : { id: randomUUID(), prompt: trimmed };
  const released = resolveActiveEscalation(
    base,
    launch,
    steer === undefined ? "approved" : "steered",
    steer,
    active.id,
  );
  if (released === undefined) {
    throw new Error(
      `Checkpoint ${active.id} is no longer active for run ${launch.id}. Inspect the run before retrying.`,
    );
  }
  if (steer !== undefined) {
    enqueue(base, launch, { action: "steer", prompt: steer.prompt, id: steer.id });
  }
  notifyInventory(base, launch.id);
  if (steer !== undefined) {
    return renderReceipt(base, launch, ctx, {
      receipt: "guidance",
      command: steer.id,
      note: "Checkpoint released with steering correction (re-review required before settling).",
    });
  }
  return renderReceipt(base, launch, ctx, {
    receipt: "checkpoint-approved",
    note: "Checkpoint approved; child released to continue.",
  });
}

function continueLiveGuidance(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
): ToolReply {
  const active = runEscalation(ownerCtx.base, launch, "running");
  if (active === undefined) {
    rejectClosedCheckpoint(launch.id, input.checkpointId);
  } else if (input.checkpointId !== undefined) {
    if (input.checkpointId !== active.id) {
      throw new Error(
        `Checkpoint ${input.checkpointId} does not match active pause ${active.id} for run ${launch.id}.`,
      );
    }
    return continuePausedCheckpoint(ownerCtx, launch, active, input.prompt);
  }
  return queueGuidance(ownerCtx, launch, input.prompt, active);
}

function rejectGuidanceOverrides(launch: Launch, input: RunsInput): void {
  if (input.persistent !== undefined && input.persistent !== (launch.persistent === true)) {
    throw new Error(
      `Cannot change persistent while steering a live or paused child run (${launch.id}). persistent can only be changed when resuming a settled run.`,
    );
  }
  if (input.cwd !== undefined) {
    throw new Error(
      `Cannot change cwd while steering a live or paused child run (${launch.id}). cwd can only be changed when resuming a settled run.`,
    );
  }
  if (input.readOnly !== undefined && input.readOnly !== (launch.readOnly === true)) {
    throw new Error(
      `Cannot change readOnly while steering a live or paused child run (${launch.id}). readOnly can only be changed when resuming a settled run.`,
    );
  }
  if (input.thinking !== undefined && input.thinking !== launch.thinking) {
    throw new Error(
      `Cannot change thinking while steering a live or paused child run (${launch.id}). thinking can only be changed when resuming a settled run.`,
    );
  }
}

function existingSuccessor(ownerCtx: OwnerRunContext, winner: Launch, input: RunsInput): ToolReply {
  assertRetryOverridesUnchanged(ownerCtx, winner, input);
  if (input.prompt !== winner.prompt) {
    throw new Error(
      `Run ${winner.id} won the continuation and may still be awaiting native admission. Your prompt was not sent; inspect before retrying.`,
    );
  }
  return renderReceipt(ownerCtx.base, winner, ownerCtx.ctx, { receipt: "existing-successor" });
}

async function continuationTarget(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
  signal: AbortSignal,
) {
  const { base, ctx } = ownerCtx;
  const targetCwd = resolveContinuationCwd(ownerCtx, launch, input);
  const cwdChanged = targetCwd !== undefined && targetCwd !== launch.cwd;
  const trusted = cwdChanged
    ? resolveTargetTrust(await loadSDK(launch.sdk), targetCwd, launch.agentDir, ctx)
    : undefined;
  await assertContinuationMode(
    base,
    {
      ...launch,
      cwd: targetCwd ?? launch.cwd,
      trusted: trusted ?? launch.trusted,
      persistent: input.persistent ?? launch.persistent ?? false,
    },
    signal,
    launch,
  );
  return { targetCwd, trusted, cwdChanged };
}

async function continueSettled(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput & { prompt: string },
  signal: AbortSignal,
): Promise<ToolReply> {
  signal.throwIfAborted();
  const { base, shutdown, ctx } = ownerCtx;
  const current = latest(base, launch);
  if (current.id !== launch.id) {
    return existingSuccessor(ownerCtx, current, input);
  }
  const budget = AbortSignal.timeout(CONTINUATION_RESTORE_WAIT_MS);
  using preparation = new RunnerPreparation(signal);
  let target: Awaited<ReturnType<typeof continuationTarget>>;
  for (;;) {
    const before = await awaitParkRestore(base, launch, signal, budget);
    target = await continuationTarget(ownerCtx, launch, input, preparation.signal);
    // An Intercom wake can start, finish or fail during async model preflight.
    const after = await awaitParkRestore(base, launch, signal, budget);
    signal.throwIfAborted();
    if (before === after) {
      break;
    }
    preparation.discard();
  }
  const { targetCwd, trusted, cwdChanged } = target;
  const overseer = ownerCtx.activeOverseer(launch);
  const source = continuationLaunch(
    launch,
    overseer,
    ctx?.sessionManager,
    ownerCtx.standingRules?.(),
  );
  const next = successor(base, source, input.prompt, {
    overseer,
    cwd: targetCwd,
    trusted,
    readOnly: input.readOnly,
    thinking: input.thinking,
    persistent: input.persistent,
  });
  if (!next) {
    return existingSuccessor(ownerCtx, latest(base, launch), input);
  }
  enqueue(base, next, { action: "run" });
  preparation.bind(next);
  await ensureActor(base, next, shutdown, { replaceLiveActor: cwdChanged });
  const diagnostics = continuationThinkingDiagnostics({
    provider: launch.provider,
    modelId: launch.model,
    previousThinking: launch.thinking,
    nextThinking: input.thinking,
    ctx,
  });
  return renderReceipt(base, next, ctx, {
    receipt: "continuation",
    ...(diagnostics.length > 0 ? { diagnostics } : {}),
  });
}

async function continueRun(
  ownerCtx: OwnerRunContext,
  launch: Launch,
  input: RunsInput,
  signal: AbortSignal,
): Promise<ToolReply> {
  signal.throwIfAborted();
  const { base } = ownerCtx;
  assertReasoningChoice(input, launch.persistent);
  if (!fs.existsSync(launch.sessionFile)) {
    throw new Error("Missing saved native session; no process was launched.");
  }
  const state = readRunState(base, launch);
  const claim = state.kind === "admitted" ? inspectActorClaim(base, launch) : undefined;
  if (continuationDecision(state, possiblyLive(claim)) === "guidance") {
    rejectGuidanceOverrides(launch, input);
    return continueLiveGuidance(ownerCtx, launch, input);
  }
  rejectClosedCheckpoint(launch.id, input.checkpointId);
  if (input.prompt === undefined) {
    throw new Error(CONTINUE_PROMPT_REQUIRED);
  }
  if (state.kind === "saved-unadmitted") {
    return retryContinuation(ownerCtx, launch, input, signal);
  }
  // Async preflights must not reorder parallel prompts for the same predecessor.
  const request = { ...input, prompt: input.prompt };
  const key = path.join(runDirectory(base, launch.id), "successor.json");
  return serializeLocalOwnership(
    key,
    () => continueSettled(ownerCtx, launch, request, signal),
    signal,
  );
}

function stopOwnerRun(ownerCtx: OwnerRunContext, launch: Launch): ToolReply {
  const { base, ctx, report } = ownerCtx;
  const { targets, command, cooperativeActor } = stopRun(base, launch, report);
  let note = "No matching live actor or owned shell; no stop was requested.";
  if (cooperativeActor !== undefined) {
    note = "Cooperative stop requested; neither native admission nor process exit is implied.";
  } else if (command !== undefined || targets.length > 0) {
    note = "Stop requested; neither native admission nor process exit is implied.";
  }
  return renderReceipt(base, launch, ctx, {
    stopRequest: command,
    stopAcknowledged: false,
    note,
  });
}

export function assertContinueOnlyOverrides(input: RunsInput): void {
  if (input.action === "continue") {
    assertReasoningChoice(input);
    return;
  }
  if (input.checkpointId !== undefined) {
    throw new Error('checkpointId is only supported with action: "continue".');
  }
  if (input.cwd !== undefined) {
    throw new Error('cwd is only supported with action: "continue".');
  }
  if (input.readOnly !== undefined) {
    throw new Error('readOnly is only supported with action: "continue".');
  }
  if (input.thinking !== undefined) {
    throw new Error('thinking is only supported with action: "continue".');
  }
  if (input.persistent !== undefined) {
    throw new Error('persistent is only supported with action: "continue".');
  }
}

function resolveContinueTarget(
  ownerCtx: OwnerRunContext,
  id: string,
): { readonly kind: "native" | "legacy"; readonly id: string } {
  safeId(id);
  if (hasSavedLaunch(ownerCtx.base, id)) {
    return { kind: "native", id };
  }
  const legacy = matchSavedRunIds(ownerCtx.ctx, id);
  if (legacy.exact) {
    return { kind: "legacy", id };
  }
  const nativeMatches = matchingRunIds(ownerCtx.base, id);
  const combined = [...new Set([...nativeMatches, ...legacy.matches])];
  if (combined.length > 1) {
    throw ambiguousRunPrefixError(id, combined);
  }
  const [nativeMatch] = nativeMatches;
  if (nativeMatch !== undefined) {
    return { kind: "native", id: nativeMatch };
  }
  const [legacyMatch] = legacy.matches;
  return { kind: "legacy", id: legacyMatch ?? id };
}

export async function executeOwnerRuns(
  ownerCtx: OwnerRunContext,
  input: RunsInput,
  toolSignal?: AbortSignal,
): Promise<ToolReply> {
  const { base, owner, ctx } = ownerCtx;
  const signal = preparationSignal(ownerCtx.shutdown, toolSignal);
  signal.throwIfAborted();
  assertContinueOnlyOverrides(input);
  if (input.action === "list") {
    const all = list(base).map((id) => {
      try {
        return launchAt(base, id, owner);
      } catch {
        return { id, status: "unavailable" as const };
      }
    });
    return renderInventory(base, all, ctx, input);
  }
  ownerCtx.scanCompletions();
  if (input.id === undefined) {
    throw new Error("id is required.");
  }
  if (input.action === "continue" && ownerCtx.continueSaved !== undefined) {
    const target = resolveContinueTarget(ownerCtx, input.id);
    if (target.kind === "legacy") {
      rejectClosedCheckpoint(target.id, input.checkpointId);
      signal.throwIfAborted();
      return ownerCtx.continueSaved({ ...input, id: target.id }, signal);
    }
    const original = launchAt(base, target.id, owner);
    return continueRun(ownerCtx, latest(base, original), input, signal);
  }
  const resolvedId = resolveRunId(base, input.id);
  const original = launchAt(base, resolvedId, owner);
  if (input.action === "inspect") {
    return renderInspection(base, original, ctx, input);
  }
  const launch = latest(base, original);
  if (input.action === "stop") {
    signal.throwIfAborted();
    return stopOwnerRun(ownerCtx, launch);
  }
  return continueRun(ownerCtx, launch, input, signal);
}
